import { z } from "zod";
import type { Directory } from "../../domain/directory.js";
import { conversationFilters, projectAliasInput, projectFilters, projectIdInput } from "../../domain/discovery-contract.js";
import { DomainError } from "../../domain/errors.js";
import type { Redactor } from "../../security/redaction.js";
import type { GatewayDatabase } from "../../state/database.js";
import { hasBody, readJsonBody, type HttpRoute } from "./http.js";

const aliasPath = /^\/v1\/project-aliases\/([^/]+)$/;
const aliasBody = z.strictObject({ projectId: projectIdInput });
const invalid = () => new DomainError("INVALID_ARGUMENT", "参数无效");

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
}

function decodeAlias(raw: string): string {
  let alias: string;
  try {
    alias = decodeURIComponent(raw);
  } catch {
    throw invalid();
  }
  return parse(projectAliasInput, alias);
}

function tagValues(values: string[]): unknown {
  if (values.length > 1) return values;
  const [value] = values;
  if (!value.trimStart().startsWith("[")) return value.includes(",") ? value.split(",").map((part) => part.trim()) : values;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw invalid();
  }
}

function queryValues(query: URLSearchParams, conversations = false): Record<string, unknown> {
  return Object.fromEntries([...new Set(query.keys())].map((key) => {
    const values = query.getAll(key);
    if (conversations && key === "tags") return [key, tagValues(values)];
    if (values.length !== 1) throw invalid();
    const [value] = values;
    if (key === "includeArchived" && (value === "true" || value === "false")) return [key, value === "true"];
    if (key === "pageSize" && /^[1-9]\d*$/.test(value)) return [key, Number(value)];
    return [key, value];
  }));
}

export function discoveryRoutes(
  directory: Directory,
  database: Pick<GatewayDatabase, "listProjectAliases" | "setProjectAlias" | "removeProjectAlias">,
  redactText: Redactor["text"],
): HttpRoute[] {
  return [
    { path: "/v1/projects", method: "GET", scope: "read", async run({ query, signal }) {
      return { projects: await directory.listProjects(parse(projectFilters, queryValues(query)), signal) };
    } },
    { path: "/v1/conversations", method: "GET", scope: "read", run({ query, signal }) {
      return directory.listConversations(parse(conversationFilters, queryValues(query, true)), signal);
    } },
    { path: "/v1/project-aliases", method: "GET", scope: "read", run() {
      return { aliases: database.listProjectAliases() };
    } },
    { path: aliasPath, method: "PUT", scope: "write", async run(context) {
      const alias = decodeAlias(context.captures[0]);
      if (redactText(alias) !== alias) throw invalid();
      const { projectId } = parse(aliasBody, await readJsonBody(context));
      return { alias: database.setProjectAlias(alias, projectId) };
    } },
    { path: aliasPath, method: "DELETE", scope: "write", run({ request, captures }) {
      if (hasBody(request)) throw invalid();
      return { removed: database.removeProjectAlias(decodeAlias(captures[0])) };
    } },
  ];
}
