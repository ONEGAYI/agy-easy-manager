import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  conversationListing, conversationSummary, projectAliasRecord, projectSummary,
  type ConversationFilters, type ProjectAliasAction, type ProjectFilters,
} from "../domain/discovery-contract.js";
import { DomainError, domainErrorCodes } from "../domain/errors.js";
import {
  deleteConversationResult, type CreateConversationInput, type DeleteConversationInput, type UpdateConversationInput,
} from "../domain/lifecycle-contract.js";
import { messageViewResults, type MessageView, type MessageViewInput } from "../domain/message-view.js";
import { readHandshake, type GatewayHandshake } from "../gateway/handshake.js";
import { gatewayStatusSchema, type GatewayStatus } from "../gateway/status.js";
import { LoopbackTransportError, requestLoopbackJson, type LoopbackMethod } from "../security/loopback-http.js";
import { createRedactor } from "../security/redaction.js";

class RetryHandshake extends Error {}
class WriteOutcomeUnknown extends Error {}

const gatewayBusinessStatuses = [400, 404, 409, 410, 413, 503];
const gatewayError = z.object({
  error: z.string(),
  code: z.enum(domainErrorCodes),
  candidates: z.array(z.record(z.string(), z.unknown())).optional(),
});
const projectsResult = z.object({ projects: z.array(projectSummary) });
const aliasListResult = z.object({ aliases: z.array(projectAliasRecord) });
const aliasSetResult = z.object({ alias: projectAliasRecord });
const aliasRemoveResult = z.object({ removed: z.boolean() });

type JsonRequest<T> = {
  schema: z.ZodType<T>; method?: LoopbackMethod; body?: object; label?: string; retryAfterDisconnect?: boolean;
};

function sameConnection(a: GatewayHandshake, b: GatewayHandshake): boolean {
  return a.host === b.host && a.port === b.port && a.token === b.token;
}

function withQuery(path: string, filters: ProjectFilters | ConversationFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) params.set(key, Array.isArray(value) ? JSON.stringify(value) : String(value));
  }
  return params.size ? path + "?" + params.toString() : path;
}

async function send<T>(connection: GatewayHandshake, target: string, options: JsonRequest<T>, redact: ReturnType<typeof createRedactor>): Promise<T> {
  const { schema, method = "GET", body, label = "Gateway" } = options;
  let response: Awaited<ReturnType<typeof requestLoopbackJson>>;
  try {
    response = await requestLoopbackJson(new URL(`http://${connection.host}:${connection.port}`), {
      method,
      // 保留原始路径段，例如合法别名 "." / ".."，不让 URL 解析执行路径折叠。
      requestTarget: target,
      headers: {
        Authorization: `Bearer ${connection.token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      jsonErrorStatuses: gatewayBusinessStatuses,
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (error instanceof LoopbackTransportError) {
      // 断线不意味着 Gateway 未执行写入；401 则一定发生在业务处理之前。
      if (options.retryAfterDisconnect === false) throw new WriteOutcomeUnknown("Gateway disconnected before confirming the write result");
      throw new RetryHandshake("Gateway connection failed");
    }
    throw new Error(`Invalid ${label} response`);
  }
  if (!response.ok) {
    if (response.status === 401) throw new RetryHandshake("Gateway token rejected");
    const parsed = gatewayError.safeParse(response.body);
    if (parsed.success) {
      const { error, code, candidates } = JSON.parse(redact.json(parsed.data)) as z.infer<typeof gatewayError>;
      throw new DomainError(code, error, candidates);
    }
    throw new Error(`${label} HTTP ${response.status}`);
  }

  const result = schema.safeParse(response.body);
  if (!result.success) throw new Error(`Invalid ${label} response`);
  return result.data;
}

type GatewayClientOptions = { handshakeWaitMs?: number; handshakePollMs?: number };

export class GatewayClient {
  readonly #redact = createRedactor();
  readonly #handshakeWaitMs: number;
  readonly #handshakePollMs: number;
  #connection?: GatewayHandshake;

  constructor(
    private readonly pluginDataDir: string,
    { handshakeWaitMs = 600, handshakePollMs = 50 }: GatewayClientOptions = {},
  ) {
    this.#handshakeWaitMs = handshakeWaitMs;
    this.#handshakePollMs = handshakePollMs;
  }

  async #waitForHandshake(previous?: GatewayHandshake): Promise<GatewayHandshake | undefined> {
    const deadline = performance.now() + this.#handshakeWaitMs;
    while (true) {
      try {
        const latest = readHandshake(this.pluginDataDir);
        if (!previous || !sameConnection(previous, latest)) return latest;
      } catch {
        // 握手可能尚未发布或无效，不透出文件原文。
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return undefined;
      await delay(Math.min(remaining, this.#handshakePollMs));
    }
  }

  async requestJson<T>(target: string, options: JsonRequest<T>): Promise<T> {
    const attempt = async (connection: GatewayHandshake) => {
      try {
        return await send(connection, target, options, this.#redact);
      } catch (error) {
        if (error instanceof WriteOutcomeUnknown && this.#connection === connection) this.#connection = undefined;
        throw error;
      }
    };
    try {
      const used = this.#connection ?? await this.#waitForHandshake();
      if (!used) throw new Error("Gateway handshake unavailable or invalid");
      this.#connection ??= used;
      try {
        return await attempt(used);
      } catch (error) {
        if (!(error instanceof RetryHandshake)) throw error;
        const latest = await this.#waitForHandshake(used);
        if (!latest) throw error;
        this.#connection = latest;
        return await attempt(latest);
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw this.#redact.error(error, (options.label ?? "Gateway") + " unavailable");
    }
  }

  getStatus(): Promise<GatewayStatus> {
    return this.requestJson("/v1/status", { schema: gatewayStatusSchema, label: "Gateway status" });
  }

  listProjects(filters: ProjectFilters = {}) {
    return this.requestJson(withQuery("/v1/projects", filters), { schema: projectsResult });
  }

  listConversations(filters: ConversationFilters = {}) {
    return this.requestJson(withQuery("/v1/conversations", filters), { schema: conversationListing });
  }

  readConversationMessages(params: MessageViewInput): Promise<MessageView> {
    return this.requestJson<MessageView>("/v1/messages/read", {
      method: "POST", body: params, schema: messageViewResults[params.mode ?? "outline"],
    });
  }

  createConversation(body: CreateConversationInput) {
    return this.requestJson("/v1/conversations", { method: "POST", schema: conversationSummary, body, retryAfterDisconnect: false });
  }

  updateConversation(body: UpdateConversationInput) {
    return this.requestJson("/v1/conversations/annotations", { method: "PUT", schema: conversationSummary, body, retryAfterDisconnect: false });
  }

  deleteConversation(body: DeleteConversationInput) {
    return this.requestJson("/v1/conversations/delete", { method: "POST", schema: deleteConversationResult, body, retryAfterDisconnect: false });
  }

  manageProjectAlias(action: ProjectAliasAction) {
    if (action.action === "list") return this.requestJson("/v1/project-aliases", { schema: aliasListResult });
    const path = "/v1/project-aliases/" + encodeURIComponent(action.alias);
    if (action.action === "remove") return this.requestJson(path, { method: "DELETE", schema: aliasRemoveResult });
    return this.requestJson(path, { method: "PUT", body: { projectId: action.projectId }, schema: aliasSetResult });
  }
}
