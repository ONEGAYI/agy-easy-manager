import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Directory } from "../domain/directory.js";
import { DomainError, type DomainErrorCode } from "../domain/errors.js";
import { ConversationLifecycle } from "../domain/lifecycle.js";
import { MailboxService, type MailboxSafetyOptions } from "../domain/mailbox.js";
import { shutdownSearchWorkers } from "../domain/search.js";
import { WaitReplyCoordinator } from "../domain/wait-reply.js";
import type { AntigravityHost } from "../host/antigravity-host.js";
import { isLoopbackAuthority } from "../security/loopback.js";
import { createRedactor } from "../security/redaction.js";
import { GatewayDatabase } from "../state/database.js";
import { VERSION } from "../version.js";
import { issueGatewayToken, TokenRegistry, type ScopedToken } from "./auth.js";
import { publishHandshake, registerGatewayTokens, removeOwnedHandshake, type GatewayHandshake } from "./handshake.js";
import { discoveryRoutes } from "./routes/discovery.js";
import { hooksRoutes } from "./routes/hooks.js";
import { hasBody, RequestBodyTooLarge, responseLifetime, type HttpRoute } from "./routes/http.js";
import { lifecycleRoutes } from "./routes/lifecycle.js";
import { mailboxRoutes } from "./routes/mailbox.js";
import { messageReadRoute } from "./routes/messages.js";
import { readProjectStatus, type GatewayStatus } from "./status.js";

const GATEWAY_HOST = "127.0.0.1";
const HANDSHAKE_CLEANUP_RETRY = { timeoutMs: 1_000, retryDelayMs: 25 };
const DOMAIN_STATUS: Record<DomainErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  AMBIGUOUS_PROJECT: 409,
  AMBIGUOUS_CONVERSATION: 409,
  GATEWAY_UNAVAILABLE: 503,
  DRY_RUN_TOKEN_NOT_FOUND: 404,
  DRY_RUN_TOKEN_EXPIRED: 410,
  DRY_RUN_TOKEN_CONSUMED: 409,
  DRY_RUN_TARGET_MISMATCH: 409,
  UNINITIALIZED_CONVERSATION: 409,
  TARGET_BUSY: 409,
  ENVELOPE_NOT_CANCELLABLE: 409,
  HOP_LIMIT_EXCEEDED: 409,
  RATE_LIMITED: 429,
  DUPLICATE_MESSAGE: 409,
  DISPATCH_FAILED: 502,
  TRANSCRIPT_LIMIT_EXCEEDED: 422,
};

export type GatewayOptions = {
  pluginDataDir: string;
  host: AntigravityHost;
  port?: number;
  shutdownTimeoutMs?: number;
  csrfToken?: string;
  scopedTokens?: readonly ScopedToken[];
  isPidAlive?: (pid: number) => boolean;
  logger?: (line: string) => void;
  now?: () => number;
  mailboxOptions?: MailboxSafetyOptions;
  queuePollIntervalMs?: number;
};

export type RunningGateway = {
  readonly handshake: GatewayHandshake;
  readonly mailbox: Pick<MailboxService, "drainTarget" | "onEnvelopeEvent">;
  close(): Promise<void>;
};

function closeServer(server: Server, probes: AbortController, timeoutMs: number): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  probes.abort();
  server.closeIdleConnections();
  const deadline = setTimeout(() => server.closeAllConnections(), timeoutMs);
  return closed.finally(() => clearTimeout(deadline));
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const { pluginDataDir, host, shutdownTimeoutMs = 1_000, scopedTokens = [], logger = console.error } = options;
  const csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN;
  const ownerId = randomUUID();
  const token = issueGatewayToken();
  const ownTokens = [token, ...scopedTokens.map((entry) => entry.token)];
  const redact = createRedactor([csrfToken, ...ownTokens]);
  const log = (context: string, error: unknown) => logger(`${context}: ${redact.details(error)}`);
  const probes = new AbortController();
  let db: GatewayDatabase | undefined;
  let mailbox: MailboxService | undefined;
  let lifecycle: ConversationLifecycle | undefined;
  let server: Server | undefined;
  let removeOwnedTokens: (() => void) | undefined;

  const release = async () => {
    try {
      const closing = server?.listening ? closeServer(server, probes, shutdownTimeoutMs) : undefined;
      if (!closing) probes.abort();
      const results = await Promise.allSettled([closing, shutdownSearchWorkers(probes.signal)]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      try {
        await Promise.allSettled([mailbox?.settleDispatches(), lifecycle?.settlePendingDeletes()]);
        if (removeOwnedTokens) {
          await db?.withWriteLockRetry(() => {
            mailbox?.recoverInterruptedDispatches();
            try {
              removeOwnedHandshake(pluginDataDir, token);
            } finally {
              removeOwnedTokens?.();
            }
          }, HANDSHAKE_CLEANUP_RETRY);
        }
      } finally {
        db?.close();
      }
    }
  };

  try {
    if (token === csrfToken || scopedTokens.some((entry) => entry.token === csrfToken)) {
      throw new Error("Gateway tokens must differ from the Antigravity CSRF token");
    }
    const tokens = new TokenRegistry([{ token, scopes: ["read", "write", "admin"] }, ...scopedTokens]);
    const database = db = new GatewayDatabase(pluginDataDir);
    const started = performance.now();
    const uptimeSec = () => Math.floor((performance.now() - started) / 1_000);
    const directory = new Directory(host, database, {
      signal: probes.signal,
      onWorkspaceError: (error) => log("Antigravity workspace discovery failed", error),
    });
    mailbox = new MailboxService(host, directory, database, {
      ...options.mailboxOptions, signal: probes.signal,
      redactText: redact.text,
      onError: (error) => log("Antigravity mailbox failed", error),
    });
    mailbox.recoverInterruptedDispatches();
    const waitReplies = new WaitReplyCoordinator(host, directory, database, mailbox, {
      signal: probes.signal,
      onError: (error) => log("Antigravity lifecycle check failed", error),
    });
    lifecycle = new ConversationLifecycle(host, directory, database, {
      signal: probes.signal, now: options.now,
      onAuditError: (id, error) => log("Delete result audit pending (intent audit " + id + ")", error),
    });
    const routes: HttpRoute[] = [
      { path: "/healthz", method: "GET", run: () => ({ status: "ok", version: VERSION, uptimeSec: uptimeSec() }) },
      { path: "/v1/status", method: "GET", scope: "read", async run({ signal }): Promise<GatewayStatus> {
        const projectStatus = await readProjectStatus(host, (error) => log("Antigravity LS status failed", error), {
          signal,
          onWarning: (message) => log("Antigravity LS status warning", message),
        });
        signal.throwIfAborted();
        return {
          version: VERSION, uptimeSec: uptimeSec(), ...projectStatus,
          queuedEnvelopeCount: database.countQueuedEnvelopes(),
          activeWaiters: waitReplies.activeWaiterCount,
        };
      } },
      ...discoveryRoutes(directory, database, redact.text),
      messageReadRoute(directory, host.appDataDir, redact.text, probes.signal),
      ...lifecycleRoutes(lifecycle),
      ...mailboxRoutes(mailbox),
      ...hooksRoutes(waitReplies),
    ];

    function sendJson(response: ServerResponse, code: number, payload: object) {
      response.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      }).end(redact.json(payload));
    }

    async function handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal) {
      const headers = request.headersDistinct;
      const authority = headers.host?.length === 1 ? headers.host[0] : undefined;
      if (!isLoopbackAuthority(authority) || headers.origin !== undefined) {
        return sendJson(response, 403, { error: "Forbidden" });
      }

      const target = request.url ?? "";
      const [path] = target.split("?", 1);
      const candidates = routes.flatMap((route) => {
        const match = typeof route.path === "string" ? (route.path === path ? [] : null) : route.path.exec(path)?.slice(1);
        return match ? [{ route, captures: match }] : [];
      });
      if (candidates.length === 0) {
        return sendJson(response, 404, { error: "Not Found" });
      }
      if (request.method === "GET" && hasBody(request)) {
        response.setHeader("Connection", "close");
        return sendJson(response, 400, { error: "Bad Request" });
      }
      const matched = candidates.find(({ route }) => route.method === request.method);
      const { scope } = (matched ?? candidates[0]).route;
      if (scope) {
        const authorization = headers.authorization?.length === 1 ? headers.authorization[0] : undefined;
        const access = tokens.authorize(authorization, scope);
        if (access !== "allowed" && hasBody(request)) response.setHeader("Connection", "close");
        if (access === "unauthorized") {
          response.setHeader("WWW-Authenticate", "Bearer");
          return sendJson(response, 401, { error: "Unauthorized" });
        }
        if (access === "forbidden") return sendJson(response, 403, { error: "Forbidden" });
      }
      if (!matched) {
        if (hasBody(request)) response.setHeader("Connection", "close");
        response.setHeader("Allow", candidates.map(({ route }) => route.method).join(", "));
        return sendJson(response, 405, { error: "Method Not Allowed" });
      }
      const payload = await matched.route.run({
        request,
        response,
        query: new URLSearchParams(target.slice(path.length + 1)),
        captures: matched.captures,
        signal,
      });
      if (signal.aborted || response.destroyed) return response.destroy();
      return sendJson(response, 200, payload);
    }

    function dispatch(request: IncomingMessage, response: ServerResponse) {
      const { signal, dispose } = responseLifetime(response, probes.signal);
      void handle(request, response, signal).catch((error: unknown) => {
        if (signal.aborted || response.destroyed || response.headersSent) return response.destroy();
        if (error instanceof DomainError) {
          if (error instanceof RequestBodyTooLarge || (hasBody(request) && !request.readableEnded)) {
            response.setHeader("Connection", "close");
          }
          return sendJson(response, error instanceof RequestBodyTooLarge ? 413 : DOMAIN_STATUS[error.code], {
            error: error.message,
            code: error.code,
            ...(error.candidates && { candidates: error.candidates }),
            ...error.details,
          });
        }
        log("Gateway request failed", error);
        return sendJson(response, 500, { error: "Internal Server Error" });
      }).finally(dispose);
    }
    server = createServer({ requireHostHeader: false, maxHeaderSize: 16_384 }, dispatch);
    server.maxHeadersCount = 0;
    // 不让 Node 在路由拒绝请求体之前自动发送 100 Continue。
    server.on("checkContinue", dispatch);
    server.listen(options.port ?? 0, GATEWAY_HOST);
    await once(server, "listening");
    server.on("error", (error) => log("Gateway server error", error));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Gateway TCP address unavailable");

    const handshake: GatewayHandshake = database.withWriteLock(() => {
      const registration = registerGatewayTokens(pluginDataDir, ownerId, ownTokens, options.isPidAlive);
      removeOwnedTokens = registration.removeOwned;
      redact.addSecrets(registration.secrets);
      const handshake = Object.freeze({
        pid: process.pid,
        host: GATEWAY_HOST,
        port: address.port,
        token,
        version: VERSION,
        startedAt: new Date().toISOString(),
      });
      publishHandshake(pluginDataDir, handshake);
      return handshake;
    });
    waitReplies.startPolling(options.queuePollIntervalMs);
    let closing: Promise<void> | undefined;
    return {
      handshake,
      mailbox,
      close() {
        return closing ??= release().catch((error: unknown) => {
          throw redact.error(error, "Gateway shutdown failed");
        });
      },
    };
  } catch (error) {
    try {
      await release();
    } catch (cleanupError) {
      log("Gateway startup cleanup failed", cleanupError);
    }
    throw redact.error(error, "Gateway startup failed");
  }
}
