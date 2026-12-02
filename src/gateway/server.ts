import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AntigravityHost } from "../host/antigravity-host.js";
import { isLoopbackAuthority } from "../security/loopback.js";
import { createRedactor } from "../security/redaction.js";
import { GatewayDatabase } from "../state/database.js";
import { VERSION } from "../version.js";
import { issueGatewayToken, TokenRegistry, type ScopedToken } from "./auth.js";
import { publishHandshake, removeOwnedHandshake, type GatewayHandshake } from "./handshake.js";
import { readProjectStatus, type GatewayStatus } from "./status.js";

const GATEWAY_HOST = "127.0.0.1";
const HANDSHAKE_CLEANUP_RETRY = { timeoutMs: 1_000, retryDelayMs: 25 };

export type GatewayOptions = {
  pluginDataDir: string;
  host: AntigravityHost;
  port?: number;
  shutdownTimeoutMs?: number;
  csrfToken?: string;
  scopedTokens?: readonly ScopedToken[];
  logger?: (line: string) => void;
};

export type RunningGateway = {
  readonly handshake: GatewayHandshake;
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
  const redact = createRedactor(csrfToken);
  const log = (context: string, error: unknown) => logger(`${context}: ${redact.details(error)}`);
  const token = issueGatewayToken();
  const probes = new AbortController();
  let db: GatewayDatabase | undefined;
  let server: Server | undefined;
  let published = false;

  const release = async () => {
    try {
      if (server?.listening) await closeServer(server, probes, shutdownTimeoutMs);
    } finally {
      try {
        if (published) {
          await db?.withWriteLockRetry(() => removeOwnedHandshake(pluginDataDir, token), HANDSHAKE_CLEANUP_RETRY);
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

    function sendJson(response: ServerResponse, code: number, payload: object) {
      response.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      }).end(redact.json(payload));
    }

    async function handle(request: IncomingMessage, response: ServerResponse) {
      const headers = request.headersDistinct;
      const authority = headers.host?.length === 1 ? headers.host[0] : undefined;
      if (!isLoopbackAuthority(authority) || headers.origin !== undefined) {
        return sendJson(response, 403, { error: "Forbidden" });
      }

      const path = request.url?.split("?", 1)[0];
      if (path !== "/healthz" && path !== "/v1/status") {
        return sendJson(response, 404, { error: "Not Found" });
      }
      if (request.method === "GET" && (headers["transfer-encoding"] !== undefined
        || headers["content-length"]?.some((length) => length !== "0"))) {
        response.setHeader("Connection", "close");
        return sendJson(response, 400, { error: "Bad Request" });
      }
      if (path === "/v1/status") {
        const authorization = headers.authorization?.length === 1 ? headers.authorization[0] : undefined;
        const access = tokens.authorize(authorization, "read");
        if (access === "unauthorized") {
          response.setHeader("WWW-Authenticate", "Bearer");
          return sendJson(response, 401, { error: "Unauthorized" });
        }
        if (access === "forbidden") return sendJson(response, 403, { error: "Forbidden" });
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return sendJson(response, 405, { error: "Method Not Allowed" });
      }
      if (path === "/healthz") {
        return sendJson(response, 200, { status: "ok", version: VERSION, uptimeSec: uptimeSec() });
      }

      const projectStatus = await readProjectStatus(host, (error) => log("Antigravity LS status failed", error), {
        signal: probes.signal,
        onWarning: (message) => log("Antigravity LS status warning", message),
      });
      if (probes.signal.aborted || response.destroyed) return response.destroy();
      const status: GatewayStatus = {
        version: VERSION,
        uptimeSec: uptimeSec(),
        ...projectStatus,
        queuedEnvelopeCount: database.countQueuedEnvelopes(),
        activeWaiters: 0,
      };
      return sendJson(response, 200, status);
    }

    function dispatch(request: IncomingMessage, response: ServerResponse) {
      void handle(request, response).catch((error: unknown) => {
        log("Gateway request failed", error);
        if (!response.destroyed && !response.headersSent) sendJson(response, 500, { error: "Internal Server Error" });
        else response.destroy();
      });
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

    const handshake: GatewayHandshake = Object.freeze({
      pid: process.pid,
      host: GATEWAY_HOST,
      port: address.port,
      token,
      version: VERSION,
      startedAt: new Date().toISOString(),
    });
    database.withWriteLock(() => {
      publishHandshake(pluginDataDir, handshake);
      published = true;
    });
    let closing: Promise<void> | undefined;
    return {
      handshake,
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
