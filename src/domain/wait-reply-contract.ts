import { z } from "zod";
import { envelopeRecord, mailboxId } from "./mailbox-contract.js";

export const DEFAULT_WAIT_REPLY_SEC = 30;

export const waitReplyInput = z.strictObject({
  threadId: mailboxId,
  timeoutSec: z.number().int().min(1).max(120).optional(),
});

// Stdio 对模型仍暴露整数秒；HTTP 传输用小数秒保留同一绝对截止时间。
export const waitReplyRequest = waitReplyInput.extend({ timeoutSec: z.number().positive().max(120).optional() });

const stepIndex = z.number().int().nonnegative();
export const waitReplyResult = z.union([
  envelopeRecord.pick({
    threadId: true, messageId: true, fromConversationId: true, toConversationId: true,
    title: true, content: true, createdAt: true,
  }).extend({ status: z.literal("replied"), replyKind: z.literal("explicit") }),
  z.object({
    status: z.literal("replied"), replyKind: z.literal("turn_completed"),
    threadId: mailboxId, messageId: mailboxId, conversationId: z.string(),
    turnIndex: z.number().int().positive(), stepRange: z.tuple([stepIndex, stepIndex]),
    model: z.string().nullable(), finalReply: z.string().min(1), hasError: z.boolean(),
  }),
  z.object({
    status: z.literal("timed_out"), threadId: mailboxId, waitedSec: z.number().int().positive(), nextStep: z.string(),
  }),
]);

export type WaitReplyInput = z.infer<typeof waitReplyInput>;
export type WaitReplyResult = z.infer<typeof waitReplyResult>;
