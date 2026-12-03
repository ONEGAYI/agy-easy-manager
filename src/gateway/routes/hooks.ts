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
      return coordinator.waitReply(await readJsonBody(context), context.signal);
    } },
  ];
}
