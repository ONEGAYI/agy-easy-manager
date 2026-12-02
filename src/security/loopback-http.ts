import { Agent, request } from "node:http";
import type { LookupFunction } from "node:net";
import { isLoopbackAuthority } from "./loopback.js";

// 不使用可能启用了环境代理的 globalAgent。localhost 也不交给系统解析。
const directAgent = new Agent();
const lookupLocalhost: LookupFunction = (_name, { all, family }, callback) => {
  if (all) return callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
  if (family === 6) return callback(null, "::1", 6);
  callback(null, "127.0.0.1", 4);
};

type RequestOptions = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

type JsonResponse = { ok: true; body: unknown } | { ok: false; status: number };

export class LoopbackTransportError extends Error {}

export async function requestLoopbackJson(
  url: URL,
  { method = "GET", headers, body, timeoutMs, signal }: RequestOptions,
): Promise<JsonResponse> {
  if (url.protocol !== "http:" || !isLoopbackAuthority(url.host) || url.username || url.password) {
    throw new Error("An HTTP loopback URL without credentials is required");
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
        headers: { ...headers, ...(body !== undefined && { "Content-Length": Buffer.byteLength(body) }) },
        signal: deadline,
      }, (response) => {
        response.on("error", fail);
        const status = response.statusCode!;
        // 3xx 和其他错误一样只返回状态码，不跟随跳转、不读取错误正文。
        if (status < 200 || status >= 300) {
          resolve({ ok: false, status });
          response.destroy();
          return;
        }
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { text += chunk; });
        response.on("end", () => {
          try {
            resolve({ ok: true, body: JSON.parse(text) as unknown });
          } catch {
            reject(new Error("Invalid loopback HTTP JSON response"));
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
