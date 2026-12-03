import { z } from "zod";
import { conversationSummary, UUID } from "./discovery-contract.js";

const identifier = z.string().trim().min(1);

export const createConversationInput = z.strictObject({
  prompt: z.string().min(1).regex(/\S/u),
  project: identifier.optional(),
  model: z.string().optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export const updateConversationInput = z.strictObject({
  conversation: identifier,
  title: z.string().optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  starred: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  conversationGroupId: z.string().optional(),
}).refine(({ conversation: _, ...annotations }) => Object.values(annotations).some((value) => value !== undefined));

export const deleteConversationInput = z.strictObject({
  conversations: z.array(identifier).min(1),
  confirmToken: z.string().min(1).optional(),
});

export const lifecycleHookEvent = z.object({
  hookEventName: z.enum(["SessionStart", "Stop"]),
  conversationId: z.string().regex(UUID).toLowerCase(),
  workspacePaths: z.array(z.string()).optional(),
  transcriptPath: z.string().optional(),
  fullyIdle: z.boolean().optional(),
  terminationReason: z.string().optional(),
  executionNum: z.number().int().nonnegative().optional(),
  error: z.unknown().optional(),
  continuationActive: z.boolean().optional(),
});

export const DELETE_DRY_RUN_TTL_SECONDS = 120;
const dryRunTarget = conversationSummary.pick({
  id: true, title: true, summary: true, projectId: true, workspacePaths: true, runState: true, updateTime: true,
}).extend({
  turnCount: z.number().int().nonnegative(),
  risks: z.array(z.enum(["running", "pinned", "starred"])),
});

export const deleteConversationResult = z.discriminatedUnion("dryRun", [
  z.object({
    dryRun: z.literal(true), ttlSeconds: z.literal(DELETE_DRY_RUN_TTL_SECONDS), confirmToken: z.string().regex(/^[0-9a-f]{64}$/),
    targets: z.array(dryRunTarget), nextStep: z.string(),
  }),
  z.object({
    dryRun: z.literal(false), deletedIds: z.array(conversationSummary.shape.id),
    failed: z.array(z.object({ id: conversationSummary.shape.id, error: z.string() })).optional(),
    auditPendingId: z.int().positive().optional(),
  }),
]);

export type CreateConversationInput = z.infer<typeof createConversationInput>;
export type UpdateConversationInput = z.infer<typeof updateConversationInput>;
export type DeleteConversationInput = z.infer<typeof deleteConversationInput>;
export type DeleteConversationResult = z.infer<typeof deleteConversationResult>;
export type DryRunTarget = z.infer<typeof dryRunTarget>;
export type LifecycleHookEvent = z.infer<typeof lifecycleHookEvent>;
