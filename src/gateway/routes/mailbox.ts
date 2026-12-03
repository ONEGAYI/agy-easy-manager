import type { z } from "zod";
import { DomainError } from "../../domain/errors.js";
import { mailboxId, queueFilters, sendMessageInput, threadFilters } from "../../domain/mailbox-contract.js";
import type { MailboxService } from "../../domain/mailbox.js";
import { hasBody, readJsonBody, type HttpRoute } from "./http.js";

const invalid = () => new DomainError("INVALID_ARGUMENT", "参数无效");

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
}

function queryValues(query: URLSearchParams): Record<string, unknown> {
  if (query.size !== new Set(query.keys()).size) throw invalid();
  return Object.fromEntries([...query].map(([key, value]) => [
    key, key === "pageSize" && /^[1-9]\d*$/.test(value) ? Number(value) : value,
  ]));
}

function decodeId(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw invalid();
  }
  return parse(mailboxId, decoded);
}

export function mailboxRoutes(mailbox: MailboxService): HttpRoute[] {
  return [
    { path: "/v1/messages/send", method: "POST", scope: "write", async run(context) {
      if (context.query.size) throw invalid();
      return mailbox.sendMessage(parse(sendMessageInput, await readJsonBody(context)), context.signal);
    } },
    { path: "/v1/queue", method: "GET", scope: "read", run({ query }) {
      return mailbox.manageQueue({ mode: "queue", ...parse(queueFilters, queryValues(query)) });
    } },
    { path: "/v1/threads", method: "GET", scope: "read", run({ query }) {
      return mailbox.manageQueue({ mode: "threads", ...parse(threadFilters, queryValues(query)) });
    } },
    { path: /^\/v1\/threads\/([^/]+)$/, method: "GET", scope: "read", run({ captures, query }) {
      if (query.size) throw invalid();
      return mailbox.manageQueue({ mode: "thread_detail", threadId: decodeId(captures[0]) });
    } },
    { path: /^\/v1\/queue\/([^/]+)\/cancel$/, method: "POST", scope: "write", run({ request, captures, query }) {
      if (hasBody(request) || query.size) throw invalid();
      return mailbox.manageQueue({ mode: "cancel", envelopeId: decodeId(captures[0]) });
    } },
  ];
}
