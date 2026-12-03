import type { IncomingMessage, ServerResponse } from "node:http";
import { DomainError } from "../../domain/errors.js";
import type { Scope } from "../auth.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type RouteContext = {
  request: IncomingMessage;
  response: ServerResponse;
  query: URLSearchParams;
  captures: string[];
  signal: AbortSignal;
};

export type HttpRoute = {
  path: string | RegExp;
  method: HttpMethod;
  scope?: Scope;
  run: (context: RouteContext) => object | Promise<object>;
};

export const MAX_BODY_BYTES = 64 * 1024;

export function responseLifetime(response: ServerResponse, shutdown: AbortSignal) {
  const requestAbort = new AbortController();
  // IncomingMessage 的 close 也会在正常读完请求体时触发，不代表客户端已离开。
  const close = () => { if (!response.writableEnded) requestAbort.abort(); };
  response.once("close", close);
  if (response.destroyed) close();
  return {
    signal: AbortSignal.any([shutdown, requestAbort.signal]),
    dispose: () => response.off("close", close),
  };
}

export function hasBody(request: IncomingMessage): boolean {
  const headers = request.headersDistinct;
  return headers["transfer-encoding"] !== undefined || headers["content-length"]?.some((length) => length !== "0") === true;
}

export class RequestBodyTooLarge extends DomainError {
  constructor() {
    super("INVALID_ARGUMENT", "JSON 请求体不能超过 64 KiB");
  }
}

export async function readJsonBody({ request, response, signal }: RouteContext): Promise<unknown> {
  signal.throwIfAborted();
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) throw new RequestBodyTooLarge();
  if (request.headers.expect?.toLowerCase() === "100-continue") response.writeContinue();

  const chunks: Buffer[] = [];
  let bytes = 0;
  // 超限时保留 socket，先返回 413，再由 Gateway 关闭连接。
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new RequestBodyTooLarge();
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))) as unknown;
  } catch {
    throw new DomainError("INVALID_ARGUMENT", "请求体必须是有效的 JSON");
  }
}
