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
import {
  cancelEnvelopeResult, queueResult, sendMessageResult, threadDetailResult, threadsResult,
  type ManageQueueAction, type SendMessageInput,
} from "../domain/mailbox-contract.js";
import { messageViewResults, type MessageView, type MessageViewInput } from "../domain/message-view.js";
import { DEFAULT_WAIT_REPLY_SEC, waitReplyResult, type WaitReplyInput } from "../domain/wait-reply-contract.js";
import { readHandshake, type GatewayHandshake } from "../gateway/handshake.js";
import { gatewayStatusSchema, type GatewayStatus } from "../gateway/status.js";
import { LoopbackTransportError, requestLoopbackJson, type LoopbackMethod } from "../security/loopback-http.js";
import { createRedactor } from "../security/redaction.js";

class RetryHandshake extends Error {
  constructor(message: string, readonly outcomeUnknown = false) { super(message); }
}

const gatewayBusinessStatuses = [400, 404, 409, 410, 413, 429, 502, 503];
const gatewayError = z.object({
  error: z.string(),
  code: z.enum(domainErrorCodes),
  candidates: z.array(z.record(z.string(), z.unknown())).optional(),
  targetRunState: z.string().nullable().optional(),
  queuedCount: z.number().int().nonnegative().optional(),
  status: z.string().optional(),
  messageId: z.string().optional(),
  threadId: z.string().optional(),
});
const projectsResult = z.object({ projects: z.array(projectSummary) });
const aliasListResult = z.object({ aliases: z.array(projectAliasRecord) });
const aliasSetResult = z.object({ alias: projectAliasRecord });
const aliasRemoveResult = z.object({ removed: z.boolean() });

type JsonRequest<T> = {
  schema: z.ZodType<T>; method?: LoopbackMethod; body?: object; label?: string; replayOnTransportError?: boolean;
  timeoutMs?: number; signal?: AbortSignal;
};

function sameConnection(a: GatewayHandshake, b: GatewayHandshake): boolean {
  return a.host === b.host && a.port === b.port && a.token === b.token;
}

function withQuery(path: string, filters: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) params.set(key, Array.isArray(value) ? JSON.stringify(value) : String(value));
  }
  return params.size ? path + "?" + params.toString() : path;
}

async function send<T>(connection: GatewayHandshake, target: string, options: JsonRequest<T>, redact: ReturnType<typeof createRedactor>): Promise<T> {
  const { schema, method = "GET", body, label = "Gateway", timeoutMs = 30_000, signal } = options;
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
      timeoutMs, signal,
    });
  } catch (error) {
    if (error instanceof LoopbackTransportError) throw new RetryHandshake("Gateway connection failed", true);
    throw new Error(`Invalid ${label} response`);
  }
  if (!response.ok) {
    if (response.status === 401) throw new RetryHandshake("Gateway token rejected");
    const parsed = gatewayError.safeParse(response.body);
    if (parsed.success) {
      const { error, code, candidates, ...details } = JSON.parse(redact.json(parsed.data)) as z.infer<typeof gatewayError>;
      throw new DomainError(code, error, candidates, details);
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

  async #waitForHandshake(previous?: GatewayHandshake, signal?: AbortSignal): Promise<GatewayHandshake | undefined> {
    const deadline = performance.now() + this.#handshakeWaitMs;
    while (true) {
      signal?.throwIfAborted();
      try {
        const latest = readHandshake(this.pluginDataDir);
        if (!previous || !sameConnection(previous, latest)) return latest;
      } catch {
        // 握手可能尚未发布或无效，不透出文件原文。
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return undefined;
      await delay(Math.min(remaining, this.#handshakePollMs), undefined, { signal });
    }
  }

  async requestJson<T>(target: string, options: JsonRequest<T>): Promise<T> {
    const { signal } = options;
    try {
      signal?.throwIfAborted();
      // 非幂等写操作前读最新握手；连接中断后不能假定操作尚未落库，同时失效本地缓存。
      const used = (options.replayOnTransportError === false ? undefined : this.#connection)
        ?? await this.#waitForHandshake(undefined, signal);
      if (!used) throw new Error("Gateway handshake unavailable or invalid");
      this.#connection = used;
      try {
        return await send(used, target, options, this.#redact);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof RetryHandshake)) throw error;
        if (error.outcomeUnknown && options.replayOnTransportError === false) {
          if (this.#connection === used) this.#connection = undefined;
          throw error;
        }
        const latest = await this.#waitForHandshake(used, signal);
        if (!latest) throw error;
        this.#connection = latest;
        return await send(latest, target, options, this.#redact);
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
    return this.requestJson("/v1/conversations", { method: "POST", schema: conversationSummary, body, replayOnTransportError: false });
  }

  updateConversation(body: UpdateConversationInput) {
    return this.requestJson("/v1/conversations/annotations", { method: "PUT", schema: conversationSummary, body, replayOnTransportError: false });
  }

  deleteConversation(body: DeleteConversationInput) {
    return this.requestJson("/v1/conversations/delete", { method: "POST", schema: deleteConversationResult, body, replayOnTransportError: false });
  }

  sendMessage(input: SendMessageInput) {
    return this.requestJson("/v1/messages/send", {
      method: "POST", body: input, schema: sendMessageResult, replayOnTransportError: false,
    });
  }

  waitReply(input: WaitReplyInput, signal?: AbortSignal) {
    return this.requestJson("/v1/wait-reply", {
      method: "POST", body: input, schema: waitReplyResult, signal,
      timeoutMs: ((input.timeoutSec ?? DEFAULT_WAIT_REPLY_SEC) + 10) * 1_000,
    });
  }

  manageQueue(action: ManageQueueAction) {
    switch (action.mode) {
      case "queue":
        return this.requestJson(withQuery("/v1/queue", { conversation: action.conversation }), { schema: queueResult });
      case "threads": {
        const { mode: _, ...filters } = action;
        return this.requestJson(withQuery("/v1/threads", filters), { schema: threadsResult });
      }
      case "thread_detail":
        return this.requestJson("/v1/threads/" + encodeURIComponent(action.threadId), { schema: threadDetailResult });
      case "cancel":
        return this.requestJson("/v1/queue/" + encodeURIComponent(action.envelopeId) + "/cancel", {
          method: "POST", schema: cancelEnvelopeResult, replayOnTransportError: false,
        });
    }
  }

  manageProjectAlias(action: ProjectAliasAction) {
    if (action.action === "list") return this.requestJson("/v1/project-aliases", { schema: aliasListResult });
    const path = "/v1/project-aliases/" + encodeURIComponent(action.alias);
    if (action.action === "remove") return this.requestJson(path, { method: "DELETE", schema: aliasRemoveResult });
    return this.requestJson(path, { method: "PUT", body: { projectId: action.projectId }, schema: aliasSetResult });
  }
}
