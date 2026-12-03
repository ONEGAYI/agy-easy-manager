import { Agent, request } from "node:http";
import type { LookupFunction } from "node:net";
import { isLoopbackAuthority } from "./loopback.js";

// 不使用可能启用了环境代理的 globalAgent。localhost 也不交给系统解析。
const directAgent = new Agent();
const MAX_ERROR_BODY_BYTES = 2 * 1024 * 1024;
const lookupLocalhost: LookupFunction = (_name, { all, family }, callback) => {
  if (all) return callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
  if (family === 6) return callback(null, "::1", 6);
  callback(null, "127.0.0.1", 4);
};

export type LoopbackMethod = "GET" | "POST" | "PUT" | "DELETE";

type RequestOptions = {
  method?: LoopbackMethod;
  requestTarget?: string;
  headers?: Record<string, string>;
  body?: string;
  jsonErrorStatuses?: readonly number[];
  maxJsonErrorBodyBytes?: number;
  timeoutMs: number;
  signal?: AbortSignal;
};

type JsonResponse = { ok: true; body: unknown } | { ok: false; status: number; body?: unknown };

export class LoopbackTransportError extends Error {}

export async function requestLoopbackJson(
  url: URL,
  { method = "GET", requestTarget, headers, body, jsonErrorStatuses,
    maxJsonErrorBodyBytes = MAX_ERROR_BODY_BYTES, timeoutMs, signal }: RequestOptions,
): Promise<JsonResponse> {
  if (url.protocol !== "http:" || !isLoopbackAuthority(url.host) || url.username || url.password) {
    throw new Error("An HTTP loopback URL without credentials is required");
  }
  if (requestTarget !== undefined && (!/^\/(?!\/)/.test(requestTarget) || /[#\x00-\x20\x7f]/.test(requestTarget))) {
    throw new Error("An origin-relative HTTP request target is required");
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;

  return new Promise((resolve, reject) => {
    // Node 的异常可能包含请求头或原始报文；只返回固定错误。
    const fail = () => reject(new LoopbackTransportError("Loopback HTTP connection failed or was aborted"));
    try {
      const req = request(url, {
        agent: directAgent,
        lookup: lookupLocalhost,
        method,
        ...(requestTarget !== undefined && { path: requestTarget }),
        headers: { ...headers, ...(body !== undefined && { "Content-Length": Buffer.byteLength(body) }) },
        signal: deadline,
      }, (response) => {
        response.on("error", fail);
        const status = response.statusCode!;
        const ok = status >= 200 && status < 300;
        const contentType = response.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
        // 不跟随重定向；仅为显式允许的状态读取有界 JSON 错误体。
        if (!ok && (status < 400 || !jsonErrorStatuses?.includes(status) || contentType !== "application/json"
          || Number(response.headers["content-length"]) > maxJsonErrorBodyBytes)) {
          resolve({ ok: false, status });
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (!ok && bytes > maxJsonErrorBodyBytes) {
            resolve({ ok: false, status });
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            const data = Buffer.concat(chunks, bytes);
            const payload = JSON.parse(ok ? data.toString("utf8") : new TextDecoder("utf8", { fatal: true }).decode(data)) as unknown;
            resolve(ok ? { ok: true, body: payload } : { ok: false, status, body: payload });
          } catch {
            if (ok) reject(new Error("Invalid loopback HTTP JSON response"));
            else resolve({ ok: false, status });
          }
        });
      });
      req.on("error", fail);
      req.end(body);
    } catch {
      fail();
    }
  });
}
