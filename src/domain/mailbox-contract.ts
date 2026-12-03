import { z } from "zod";
import { conversationSummary, UUID } from "./discovery-contract.js";

const cliText = z.string().refine((value) => value.isWellFormed() && !value.includes("\0"));
const selector = cliText.trim().min(1);
const recordIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const mailboxId = z.string().regex(recordIdPattern);
export const envelopeStatus = z.enum(["queued", "dispatching", "dispatched", "delivery_unknown", "failed", "cancelled", "replaced"]);

export const sendMessageInput = z.strictObject({
  to: selector,
  content: cliText.refine((value) => value.trim().length > 0),
  title: cliText.optional(),
  fromConversationId: z.string().trim().regex(UUID).toLowerCase().optional(),
  threadId: mailboxId.optional(),
  ifBusy: z.enum(["queue", "reject", "replace_pending"]).optional(),
});

const count = z.number().int().nonnegative();
const position = z.number().int().positive();
export const sendMessageResult = z.object({
  messageId: mailboxId,
  threadId: mailboxId,
  targetConversationId: conversationSummary.shape.id,
  targetProjectId: z.string(),
  targetRunState: conversationSummary.shape.runState,
  queuedCount: count,
  position: position.optional(),
  deliveryStatus: z.enum(["dispatched", "queued", "replaced"]),
  hopCount: position,
  nextStep: z.string(),
});

export const mailboxThread = z.object({
  threadId: mailboxId,
  subject: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const envelopeRecord = z.object({
  messageId: mailboxId,
  threadId: mailboxId,
  fromConversationId: z.string().nullable(),
  toConversationId: z.string(),
  toProjectId: z.string(),
  title: z.string().nullable(),
  content: z.string(),
  contentHash: z.string(),
  hopCount: count,
  status: envelopeStatus,
  queueOrder: position.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  dispatchedAt: z.string().nullable(),
});

export const queueFilters = z.strictObject({ conversation: selector.optional() });
export const threadPageToken = z.string().regex(/^t1\.\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\/[A-Za-z0-9_-]{1,128}$/);
export const threadFilters = queueFilters.extend({
  project: selector.optional(),
  pageSize: position.max(100).optional(),
  pageToken: threadPageToken.optional(),
});
export const manageQueueInput = threadFilters.extend({
  mode: z.enum(["queue", "threads", "thread_detail", "cancel"]),
  threadId: mailboxId.optional(),
  envelopeId: mailboxId.optional(),
});
export const manageQueueAction = z.discriminatedUnion("mode", [
  queueFilters.extend({ mode: z.literal("queue") }),
  threadFilters.extend({ mode: z.literal("threads") }),
  z.strictObject({ mode: z.literal("thread_detail"), threadId: mailboxId }),
  z.strictObject({ mode: z.literal("cancel"), envelopeId: mailboxId }),
]);

export const queueResult = z.object({ envelopes: z.array(envelopeRecord) });
export const threadsResult = z.object({
  threads: z.array(mailboxThread), nextPageToken: threadPageToken.optional(), nextStep: z.string(),
});
export const threadDetailResult = queueResult.extend({ thread: mailboxThread });
export const cancelEnvelopeResult = z.object({ envelope: envelopeRecord });

export type SendMessageInput = z.infer<typeof sendMessageInput>;
export type SendMessageResult = z.infer<typeof sendMessageResult>;
export type MailboxThread = z.infer<typeof mailboxThread>;
export type Envelope = z.infer<typeof envelopeRecord>;
export type EnvelopeStatus = z.infer<typeof envelopeStatus>;
export type ManageQueueAction = z.infer<typeof manageQueueAction>;
