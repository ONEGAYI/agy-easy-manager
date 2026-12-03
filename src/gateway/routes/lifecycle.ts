import type { ConversationLifecycle } from "../../domain/lifecycle.js";
import { readJsonBody, type HttpRoute } from "./http.js";

export function lifecycleRoutes(lifecycle: ConversationLifecycle): HttpRoute[] {
  return [
    { path: "/v1/conversations", method: "POST", scope: "write", async run(context) {
      return lifecycle.createConversation(await readJsonBody(context));
    } },
    { path: "/v1/conversations/annotations", method: "PUT", scope: "write", async run(context) {
      return lifecycle.updateConversation(await readJsonBody(context));
    } },
    { path: "/v1/conversations/delete", method: "POST", scope: "admin", async run(context) {
      return lifecycle.deleteConversation(await readJsonBody(context), context.signal);
    } },
  ];
}
