import type { Directory } from "../../domain/directory.js";
import { DomainError } from "../../domain/errors.js";
import { messageViewInput, readMessageView } from "../../domain/message-view.js";
import type { Redactor } from "../../security/redaction.js";
import { readJsonBody, type HttpRoute } from "./http.js";

export function messageReadRoute(directory: Directory, appDataDir: string, redactText: Redactor["text"], workerOwner: AbortSignal): HttpRoute {
  return { path: "/v1/messages/read", method: "POST", scope: "read", async run(context) {
    const parsed = messageViewInput.safeParse(await readJsonBody(context));
    if (!parsed.success) throw new DomainError("INVALID_ARGUMENT", "参数无效");
    return readMessageView(parsed.data, { directory, appDataDir, redactText, signal: context.signal, workerOwner });
  } };
}
