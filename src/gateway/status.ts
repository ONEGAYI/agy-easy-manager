import { z } from "zod";
import type { AntigravityHost } from "../host/antigravity-host.js";

export const gatewayStatusSchema = z.object({
  version: z.string().min(1),
  uptimeSec: z.number().int().nonnegative(),
  lsConnected: z.boolean(),
  projectCount: z.number().int().nonnegative(),
  projectCountTruncated: z.boolean().optional(),
  queuedEnvelopeCount: z.number().int().nonnegative(),
  activeWaiters: z.number().int().nonnegative(),
});
export type GatewayStatus = z.infer<typeof gatewayStatusSchema>;

const MAX_PAGES = 20;
const PAGE_SIZE = 100;
const conversationPage = z.object({
  conversations: z.array(z.object({
    metadata: z.object({ projectId: z.string().optional() }).optional(),
    projectId: z.string().optional(),
  })).default([]),
  nextPageToken: z.string().optional(),
});
const LS_UNAVAILABLE = { lsConnected: false, projectCount: 0 };

export async function readProjectStatus(
  host: AntigravityHost,
  onFailure: (error: unknown) => void,
  { signal, onWarning = console.warn }: { signal?: AbortSignal; onWarning?: (message: string) => void } = {},
): Promise<Pick<GatewayStatus, "lsConnected" | "projectCount" | "projectCountTruncated">> {
  try {
    signal?.throwIfAborted();
    if (!(await host.checkHealth(signal)).ok) return LS_UNAVAILABLE;

    const projects = new Set<string>();
    const cursors = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      signal?.throwIfAborted();
      if (pageToken) {
        if (cursors.has(pageToken)) throw new Error("ListConversations returned a repeated page token");
        cursors.add(pageToken);
      }
      const body = { pageSize: PAGE_SIZE, includeArchived: false, ...(pageToken && { pageToken }) };
      const result = await host.callConversationService<typeof body, unknown>("ListConversations", body, signal);
      signal?.throwIfAborted();
      const data = conversationPage.parse(result);
      for (const conversation of data.conversations) {
        const projectId = conversation.metadata?.projectId || conversation.projectId;
        if (projectId && projectId !== "outside-of-project") projects.add(projectId);
      }
      pageToken = data.nextPageToken;
      if (!pageToken) return { lsConnected: true, projectCount: projects.size };
    }
    onWarning("ListConversations reached the Gateway status page limit");
    return { lsConnected: true, projectCount: projects.size, projectCountTruncated: true };
  } catch (error) {
    if (!signal?.aborted) onFailure(error);
    return LS_UNAVAILABLE;
  }
}
