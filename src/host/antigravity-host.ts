import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { requestLoopbackJson } from "../security/loopback-http.js";
import { isLoopbackAuthority } from "../security/loopback.js";
import { createRedactor, type Redactor } from "../security/redaction.js";

const exec = promisify(execFile);
const HEALTH_TIMEOUT_MS = 750;
const RPC_TIMEOUT_MS = 1_250;
const CREATE_ERROR_BODY_BYTES = 16 * 1024;

type AgentApiOptions = { projectId?: string; signal?: AbortSignal };

export class ConversationServiceHttpError extends Error {
  constructor(readonly status: number, readonly code?: string, message?: string) {
    super(message ?? "ConversationService request failed: HTTP " + status);
  }
}

function creationError(status: number, body: unknown, redact: Redactor): ConversationServiceHttpError {
  const expectedCode = status === 400 ? "invalid_argument" : status === 404 ? "not_found" : undefined;
  if (expectedCode && typeof body === "object" && body !== null && "code" in body && body.code === expectedCode
    && "message" in body && typeof body.message === "string" && body.message.length > 0) {
    return new ConversationServiceHttpError(status, redact.text(expectedCode), redact.text(body.message));
  }
  return new ConversationServiceHttpError(status);
}

export interface AntigravityHost {
  checkHealth(signal?: AbortSignal): Promise<{ ok: boolean; instanceId?: string; status?: string }>;
  callConversationService<TReq, TRes>(method: string, body: TReq, signal?: AbortSignal): Promise<TRes>;
  runAgentApi(args: string[], options?: AgentApiOptions): Promise<unknown>;
  readonly appDataDir: string;
}

export class RealAntigravityHost implements AntigravityHost {
  readonly appDataDir: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #origin: URL;
  readonly #csrfToken: string;
  readonly #redact: Redactor;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token } = env;
    if (!isLoopbackAuthority(address)) {
      throw new Error("ANTIGRAVITY_LS_ADDRESS must be a loopback address");
    }
    if (!token) throw new Error("ANTIGRAVITY_CSRF_TOKEN is required");
    this.#env = { ...env };
    this.#origin = new URL(`http://${address}`);
    this.#csrfToken = token;
    this.#redact = createRedactor(token);
    this.appDataDir = env.ANTIGRAVITY_APP_DATA_DIR ?? join(homedir(), ".gemini", "antigravity");
  }

  async checkHealth(signal?: AbortSignal): ReturnType<AntigravityHost["checkHealth"]> {
    try {
      const response = await requestLoopbackJson(new URL("/healthz", this.#origin), {
        timeoutMs: HEALTH_TIMEOUT_MS,
        signal,
      });
      if (!response.ok) return { ok: false };
      const health = response.body as { instanceId?: unknown; status?: unknown } | null;
      const { status, instanceId } = health ?? {};
      return {
        ok: status === "ok",
        ...(typeof instanceId === "string" && { instanceId: this.#redact.text(instanceId) }),
        ...(typeof status === "string" && { status: this.#redact.text(status) }),
      };
    } catch {
      return { ok: false };
    }
  }

  async callConversationService<TReq, TRes>(method: string, body: TReq, signal?: AbortSignal): Promise<TRes> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) throw new Error("Invalid ConversationService method");
    try {
      const isCreate = method === "CreateConversation";
      const response = await requestLoopbackJson(new URL(`/product.v1.ConversationService/${method}`, this.#origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": this.#csrfToken,
        },
        body: JSON.stringify(body),
        ...(isCreate && { jsonErrorStatuses: [400, 404], maxJsonErrorBodyBytes: CREATE_ERROR_BODY_BYTES }),
        timeoutMs: RPC_TIMEOUT_MS,
        signal,
      });
      if (!response.ok) {
        throw isCreate ? creationError(response.status, response.body, this.#redact) : new ConversationServiceHttpError(response.status);
      }
      return response.body as TRes;
    } catch (error) {
      if (error instanceof ConversationServiceHttpError) throw error;
      throw this.#redact.error(error, "ConversationService request failed");
    }
  }

  async runAgentApi(args: string[], options?: AgentApiOptions): Promise<unknown> {
    const executable = this.#env.ANTIGRAVITY_AGENTAPI_EXE;
    if (!executable && process.platform === "win32") {
      throw new Error("ANTIGRAVITY_AGENTAPI_EXE is required on Windows");
    }
    const env = { ...this.#env };
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    delete env.ANTIGRAVITY_TRAJECTORY_ID;
    delete env.ANTIGRAVITY_SOURCE_METADATA;
    if (options?.projectId !== undefined) env.ANTIGRAVITY_PROJECT_ID = options.projectId;
    else delete env.ANTIGRAVITY_PROJECT_ID;

    let stdout: string;
    try {
      ({ stdout } = await exec(executable || "agentapi", executable ? ["agentapi", ...args] : args, {
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
        signal: options?.signal,
      }));
    } catch {
      // execFile 的异常包括命令参数和 stderr，均不透出。
      throw new Error("agentapi execution failed");
    }
    const output = this.#redact.text(stdout.trim());
    try {
      return JSON.parse(output) as unknown;
    } catch {
      return output;
    }
  }
}
