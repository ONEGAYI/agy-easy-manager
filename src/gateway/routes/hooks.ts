import { DomainError } from "../../domain/errors.js";
import { lifecycleHookEvent } from "../../domain/lifecycle-contract.js";
import type { WaitReplyCoordinator } from "../../domain/wait-reply.js";
import { readJsonBody, type HttpRoute } from "./http.js";

export function hooksRoutes(coordinator: WaitReplyCoordinator): HttpRoute[] {
  return [
    { path: "/v1/hooks/lifecycle", method: "POST", scope: "write", async run(context) {
      if (context.query.size) throw new DomainError("INVALID_ARGUMENT", "参数无效");
      const parsed = lifecycleHookEvent.safeParse(await readJsonBody(context));
      if (!parsed.success) throw new DomainError("INVALID_ARGUMENT", "参数无效");
      await coordinator.handleLifecycleHook(parsed.data);
      return { ok: true };
    } },
    { path: "/v1/wait-reply", method: "POST", scope: "read", async run(context) {
      if (context.query.size) throw new DomainError("INVALID_ARGUMENT", "参数无效");
      const disconnected = new AbortController();
      const close = () => disconnected.abort();
      const { response } = context;
      // IncomingMessage 的 close 也会在请求体正常读完时触发；等待跨越的是响应的生命周期。
      response.once("close", close);
      if (response.destroyed) close();
      const signal = AbortSignal.any([context.signal, disconnected.signal]);
      try {
        return await coordinator.waitReply(await readJsonBody({ ...context, signal }), signal);
      } finally {
        response.off("close", close);
      }
    } },
  ];
}
