import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeProjectId } from "./discovery-contract.js";

const workspaceMetadata = z.object({
  response: z.object({
    conversationMetadata: z.object({
      metadata: z.object({
        projectId: z.string().optional(),
        workspaceUris: z.array(z.string()).optional(),
        workspaces: z.array(z.object({ workspaceFolderAbsoluteUri: z.string().optional() })).optional(),
      }),
    }),
  }),
});

const pathFlavor = (path: string) => /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? win32 : posix;

export function workspaceBasename(path: string): string {
  return pathFlavor(path).basename(path);
}

export function normalizeWorkspacePaths(paths: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const path of paths) {
    const flavor = pathFlavor(path);
    if (!flavor.isAbsolute(path) || path.includes("\0")) continue;
    const normalized = flavor.normalize(path);
    const root = flavor.parse(normalized).root;
    const clean = normalized === root ? normalized : normalized.replace(flavor === win32 ? /\\+$/ : /\/+$/, "");
    const key = flavor === win32 ? clean.toLowerCase() : clean;
    if (!unique.has(key)) unique.set(key, clean);
  }
  return [...unique.values()];
}

function workspaceUriToPath(uri: string): string[] {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return [];
    url.pathname = url.pathname.replace(/^\/([a-z])%3a(?=\/)/i, "/$1:");
    return [fileURLToPath(url, { windows: Boolean(url.hostname) || /^\/[a-z]:\//i.test(url.pathname) })];
  } catch {
    return [];
  }
}

export function readWorkspacePaths(result: unknown, expectedProjectId: string): string[] {
  const { projectId, workspaceUris = [], workspaces = [] } = workspaceMetadata.parse(result).response.conversationMetadata.metadata;
  if (projectId && normalizeProjectId(projectId) !== expectedProjectId) {
    throw new Error("agentapi metadata belongs to a different project");
  }
  const uris = [
    ...workspaceUris,
    ...workspaces.flatMap(({ workspaceFolderAbsoluteUri }) => workspaceFolderAbsoluteUri ? [workspaceFolderAbsoluteUri] : []),
  ];
  return normalizeWorkspacePaths(uris.flatMap(workspaceUriToPath));
}
