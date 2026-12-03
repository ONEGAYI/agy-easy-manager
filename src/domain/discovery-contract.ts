import { z } from "zod";

export const OUTSIDE_PROJECT = "outside-of-project";
export const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID = new RegExp("^" + UUID_SOURCE + "$", "i");
export const CURSOR_PREFIX = "c1.";
const cursorPattern = new RegExp("^c1\\." + UUID_SOURCE + "$");

export const normalizeProjectId = (id: string) => UUID.test(id) ? id.toLowerCase() : id;
export const projectIdInput = z.string().trim().regex(UUID).toLowerCase();
export const projectAliasInput = z.string()
  .refine((alias) => alias.isWellFormed() && !/\p{Cc}/u.test(alias))
  .trim().min(1).max(128)
  .refine((alias) => alias.toLowerCase() !== OUTSIDE_PROJECT);

const runState = z.enum(["RUN_STATE_IDLE", "RUN_STATE_RUNNING", "RUN_STATE_CANCELLING"]);
const tagList = z.array(z.string().min(1));

export const projectFilters = z.strictObject({
  query: z.string().optional(),
  matchMode: z.enum(["substring", "regex"]).optional(),
});

export const conversationFilters = projectFilters.extend({
  project: z.string().trim().min(1).optional(),
  tags: tagList.optional(),
  includeArchived: z.boolean().optional(),
  runState: runState.optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  pageToken: z.string().regex(cursorPattern).optional(),
});

export const projectAliasRecord = z.object({
  alias: z.string(),
  projectId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const projectSummary = z.object({
  projectId: z.string(),
  defaultName: z.string(),
  aliases: z.array(z.string()),
  workspacePaths: z.array(z.string()),
  conversationCount: z.number().int().nonnegative(),
});

export const conversationSummary = z.object({
  id: z.string().regex(UUID),
  title: z.string(),
  summary: z.string(),
  projectId: z.string(),
  projectAliases: z.array(z.string()),
  workspacePaths: z.array(z.string()),
  runState: runState.nullable(),
  archived: z.boolean(),
  pinned: z.boolean(),
  starred: z.boolean(),
  metadataTags: z.array(z.string()),
  annotationTags: z.array(z.string()),
  conversationGroupId: z.string().nullable(),
  updateTime: z.string().nullable(),
});

export const conversationListing = z.object({
  conversations: z.array(conversationSummary),
  nextPageToken: z.string().regex(cursorPattern).optional(),
});

export const hostConversation = z.object({
  id: z.string().regex(UUID),
  projectId: z.string().optional(),
  metadata: z.object({ projectId: z.string().optional(), tags: z.array(z.string()).optional() }).optional(),
  annotations: z.object({
    title: z.string().optional(),
    tags: z.array(z.string()).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    starred: z.boolean().optional(),
    conversationGroupId: z.string().optional(),
  }).optional(),
  state: z.object({ summary: z.string().optional(), runState: runState.optional(), updateTime: z.string().optional() }).optional(),
});

export const hostConversationReply = z.union([z.object({ conversation: hostConversation }), hostConversation])
  .transform((reply) => "conversation" in reply ? reply.conversation : reply);

export type ProjectFilters = z.infer<typeof projectFilters>;
export type ConversationFilters = z.infer<typeof conversationFilters>;
export type ProjectAliasRecord = z.infer<typeof projectAliasRecord>;
export type ProjectSummary = z.infer<typeof projectSummary>;
export type ConversationSummary = z.infer<typeof conversationSummary>;
export type ConversationListing = z.infer<typeof conversationListing>;
export type HostConversation = z.infer<typeof hostConversation>;

export type ProjectAliasAction =
  | { action: "list" }
  | { action: "set"; alias: string; projectId: string }
  | { action: "remove"; alias: string };
