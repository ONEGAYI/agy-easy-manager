import { z } from "zod";
import { ConversationServiceHttpError, type AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase } from "../state/database.js";
import {
  CURSOR_PREFIX, hostConversation, hostConversationReply, normalizeProjectId, OUTSIDE_PROJECT, UUID, UUID_SOURCE,
  type ConversationFilters, type ConversationListing, type ConversationSummary, type HostConversation,
  type ProjectAliasRecord, type ProjectFilters, type ProjectSummary,
} from "./discovery-contract.js";
import { DomainError } from "./errors.js";
import { createTextFilter } from "./search.js";
import { normalizeWorkspacePaths, readWorkspacePaths, workspaceBasename } from "./workspaces.js";

const LS_PAGE_SIZE = 100;
const LS_MAX_PAGES = 20;
const WORKSPACE_BATCH_SIZE = 8;
const GUI_MENTION_BODY = /@\[conversation(?::(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|((?!")[^\]\r\n]+)))?\][ \t]*/.source;
const GUI_MENTION_PREFIX = new RegExp("^" + GUI_MENTION_BODY, "i");
const GUI_FULL_MENTION = new RegExp(GUI_MENTION_BODY, "gi");
const GUI_MENTION_MARKER = /@\[conversation/gi;
const GUI_MENTION_ID = "\\((" + UUID_SOURCE + ")\\)";
const GUI_MENTION_SUFFIX = new RegExp("^[^\\r\\n]*" + GUI_MENTION_ID + "$", "i");
const GUI_LABEL_PREFIX = /Conversation ID[ \t]*:[ \t]*/.source;
const GUI_LABEL_SLOT = GUI_LABEL_PREFIX + '(?:('
  + UUID_SOURCE + ')(?![\\w-])|<(' + UUID_SOURCE + ')>|"(' + UUID_SOURCE + ')")';
const GUI_LABEL_SLOT_START = new RegExp("^" + GUI_LABEL_SLOT, "i");
const GUI_LABEL = new RegExp("^" + GUI_LABEL_SLOT + "[ \\t]*(,[ \\t]*Title:[^\\r\\n\\u2028\\u2029]*)?$", "i");
const GUI_ID_SLOTS = new RegExp(GUI_MENTION_ID + "|\\b" + GUI_LABEL_SLOT, "gi");
const hostPage = z.object({
  conversations: z.array(hostConversation).max(LS_PAGE_SIZE).default([]),
  nextPageToken: z.string().optional(),
});
type HostFilters = { projectId?: string; tags?: string[]; includeArchived: boolean };
type ProjectEntry = { aliases: string[]; conversationCount: number; sample?: HostConversation };
type DirectoryOptions = { signal?: AbortSignal; onWorkspaceError?: (error: unknown) => void };

function projectOf(conversation: HostConversation): string {
  return normalizeProjectId(conversation.metadata?.projectId || conversation.projectId || OUTSIDE_PROJECT);
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function explicitReferenceId(input: string): string | undefined {
  const multipleIds = () => new DomainError("INVALID_ARGUMENT", "请传入一个明确的 Conversation ID");
  const mention = GUI_MENTION_PREFIX.exec(input);
  const selector = mention ? input.slice(mention[0].length) : input;
  const label = GUI_LABEL.exec(selector);
  const titleSuffix = label?.[4];
  // 仅合法单行标签的 Title 后缀和 mention 引号内的标题是文本，不参与槽位检查。
  const structure = (mention?.[1] ?? "") + "\n" + (titleSuffix ? selector.slice(0, -titleSuffix.length) : selector);
  const labelSlotStart = GUI_LABEL_SLOT_START.test(selector);
  const explicit = Boolean(mention || labelSlotStart);
  // 显式引用只允许已消费的边界和单个 ID 槽位；普通标题允许最多一个完整 mention（忽略未闭合字面片段）。
  const markers = structure.match(explicit ? GUI_MENTION_MARKER : GUI_FULL_MENTION)?.length ?? 0;
  if (markers > (explicit ? 0 : 1) || (explicit && (structure.match(GUI_ID_SLOTS)?.length ?? 0) > 1)) {
    throw multipleIds();
  }
  if (labelSlotStart) return label?.[1] ?? label?.[2] ?? label?.[3];
  const ids = selector.split(/[\s,;()[\]]+/).filter(Boolean);
  if (ids.length > 1 && ids.every((id) => UUID.test(id))) throw multipleIds();
  if (mention) return GUI_MENTION_SUFFIX.exec(selector)?.[1];
}

function lookupKey(identifier: string) {
  const trimmed = identifier.trim();
  const value = trimmed.toLowerCase();
  const referenceId = explicitReferenceId(trimmed)?.toLowerCase();
  return { value, referenceId, id: referenceId ?? (UUID.test(value) ? value : undefined) };
}

function hasPrefix(id: string, prefix: string): boolean {
  if (/^[0-9a-f]{4,32}$/.test(prefix)) return id.replaceAll("-", "").startsWith(prefix);
  return prefix.length < id.length && prefix.replaceAll("-", "").length >= 4 && id.startsWith(prefix);
}

function conversationText(item: HostConversation): [title: string, summary: string] {
  return [item.annotations?.title ?? "", item.state?.summary ?? ""];
}

export class Directory {
  readonly #workspaces = new Map<string, readonly string[]>();
  readonly #workspaceLoads = new Map<string, Promise<readonly string[]>>();

  constructor(
    private readonly host: AntigravityHost,
    private readonly database: Pick<GatewayDatabase, "listProjectAliases">,
    private readonly options: DirectoryOptions = {},
  ) {}

  setProjectWorkspaces(projectId: string, paths: readonly string[]): void {
    const id = normalizeProjectId(projectId);
    if (id !== OUTSIDE_PROJECT) this.#workspaces.set(id, normalizeWorkspacePaths(paths));
  }

  async refreshProjectWorkspaces(projectId: string, conversationId: string): Promise<readonly string[]> {
    const id = normalizeProjectId(projectId);
    if (id === OUTSIDE_PROJECT) return [];
    const inFlight = this.#workspaceLoads.get(id);
    if (inFlight) return inFlight;
    const pending = this.#readWorkspace(id, conversationId);
    this.#workspaceLoads.set(id, pending);
    try {
      return await pending;
    } finally {
      this.#workspaceLoads.delete(id);
    }
  }

  async listProjects({ query, matchMode }: ProjectFilters = {}, signal = this.options.signal): Promise<ProjectSummary[]> {
    const filter = query === undefined ? undefined : createTextFilter(query, matchMode, this.options.signal);
    const projects = await this.#projectEntries(this.#aliases(), false, signal);
    const summaries = await this.#describeProjects(projects);
    return filter ? filter(summaries, (item) => [item.projectId, item.defaultName, ...item.aliases, ...item.workspacePaths],
      signal) : summaries;
  }

  async resolveProject(identifier: string): Promise<string> {
    return this.#resolveProject(identifier, this.#aliases(), false);
  }

  async listConversations(filters: ConversationFilters = {}, signal = this.options.signal): Promise<ConversationListing> {
    const { project, query, matchMode, tags, includeArchived = false, runState, pageSize = 20, pageToken } = filters;
    const filter = query === undefined ? undefined : createTextFilter(query, matchMode, this.options.signal);
    const key = query === undefined || matchMode === "regex" ? undefined : lookupKey(query);
    const aliases = this.#aliases();
    const projectId = project === undefined ? undefined : await this.#resolveProject(project, aliases, includeArchived, signal);
    const exact = key?.id ? await this.#getById(key.id, signal) : undefined;
    if (!exact && key?.referenceId) throw new DomainError("NOT_FOUND", "未找到 Conversation");
    const rows = key?.id ? (exact ? [exact] : []) : await this.#listFromHost({
      includeArchived, tags, ...(projectId !== OUTSIDE_PROJECT && { projectId }),
    }, signal);
    let matches = rows.filter((item) =>
      (projectId === undefined || projectOf(item) === projectId)
      && (includeArchived || !item.annotations?.archived)
      && (runState === undefined || item.state?.runState === runState)
      && (!tags || tags.every((tag) => item.metadata?.tags?.includes(tag))));
    if (!exact && filter) {
      const addressed = key?.value ? await this.#matchConversation(matches, key.value, aliases) : undefined;
      matches = addressed && key && hasPrefix(addressed.id.toLowerCase(), key.value) ? [addressed] : await filter(matches, (item) =>
        matchMode === "regex" ? [...conversationText(item), item.id] : conversationText(item), signal);
    }
    // 按不可变 ID 做 keyset 分页，不依赖 LS 行序或上一页锚点仍存在。
    const cursor = pageToken?.slice(CURSOR_PREFIX.length);
    if (cursor) matches = matches.filter(({ id }) => id.toLowerCase() > cursor);
    const page = matches.slice(0, pageSize);
    const conversations = await this.#summarizeConversations(page, aliases);
    return {
      conversations,
      ...(matches.length > pageSize && { nextPageToken: CURSOR_PREFIX + page.at(-1)!.id.toLowerCase() }),
    };
  }

  async resolveConversation(identifier: string, signal = this.options.signal): Promise<ConversationSummary> {
    const key = lookupKey(identifier);
    if (!key.value) throw new DomainError("INVALID_ARGUMENT", "Conversation 标识不能为空");
    const aliases = this.#aliases();
    const addressed = key.id ? await this.#getById(key.id, signal) : await this.#matchConversation(
      await this.#listFromHost({ includeArchived: true }, signal), key.value, aliases,
    );
    if (!addressed) throw new DomainError("NOT_FOUND", "未找到 Conversation");
    const [summary] = await this.#summarizeConversations([addressed], aliases);
    signal?.throwIfAborted();
    return summary;
  }

  async getConversationRouting(id: string, signal = this.options.signal): Promise<
    Pick<ConversationSummary, "projectId" | "runState" | "updateTime"> | undefined
  > {
    // 生命周期信号只需要 LS 标识和运行状态，不触发工作区的 agentapi 探测。
    const item = await this.#getById(id.toLowerCase(), signal);
    return item && { projectId: projectOf(item), runState: item.state?.runState ?? null, updateTime: item.state?.updateTime ?? null };
  }

  async summarizeConversation(conversation: HostConversation): Promise<ConversationSummary> {
    const [summary] = await this.#summarizeConversations([conversation], this.#aliases());
    return summary;
  }

  async #readWorkspace(projectId: string, conversationId: string): Promise<readonly string[]> {
    const { signal, onWorkspaceError } = this.options;
    const previous = this.#workspaces.get(projectId);
    try {
      signal?.throwIfAborted();
      const result = await this.host.runAgentApi(["get-conversation-metadata", conversationId], { signal });
      signal?.throwIfAborted();
      const paths = readWorkspacePaths(result, projectId);
      // Hook 在请求进行中写入的新值比本次探测更新。
      if (this.#workspaces.get(projectId) === previous) this.#workspaces.set(projectId, paths);
    } catch (error) {
      signal?.throwIfAborted();
      onWorkspaceError?.(error);
    }
    return this.#workspaces.get(projectId) ?? [];
  }

  async #hydrateWorkspaces(samples: ReadonlyMap<string, HostConversation>): Promise<void> {
    const uncached = [...samples].filter(([id]) => id !== OUTSIDE_PROJECT && !this.#workspaces.has(id));
    for (let i = 0; i < uncached.length; i += WORKSPACE_BATCH_SIZE) {
      await Promise.all(uncached.slice(i, i + WORKSPACE_BATCH_SIZE).map(([projectId, { id }]) => {
        if (!this.#workspaces.has(projectId)) return this.refreshProjectWorkspaces(projectId, id);
      }));
    }
  }

  #aliases(): ProjectAliasRecord[] {
    this.options.signal?.throwIfAborted();
    return this.database.listProjectAliases();
  }

  async #page(body: HostFilters & { pageSize: number; pageToken?: string }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = await this.host.callConversationService<typeof body, unknown>("ListConversations", body, signal);
    signal?.throwIfAborted();
    return hostPage.parse(result);
  }

  async #listFromHost(filters: HostFilters, signal?: AbortSignal): Promise<HostConversation[]> {
    const rows = new Map<string, HostConversation>();
    const seen = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < LS_MAX_PAGES; page++) {
      const result = await this.#page({ ...filters, pageSize: LS_PAGE_SIZE, pageToken }, signal);
      for (const item of result.conversations) rows.set(item.id.toLowerCase(), item);
      pageToken = result.nextPageToken;
      if (!pageToken) {
        return [...rows.entries()].sort(([a], [b]) => compare(a, b)).map(([, item]) => item);
      }
      if (seen.has(pageToken)) throw new Error("ListConversations returned a repeated page token");
      seen.add(pageToken);
    }
    // 不用不完整索引作唯一性判断。
    throw new Error("ListConversations reached the discovery page limit");
  }

  async #getById(id: string, signal = this.options.signal): Promise<HostConversation | undefined> {
    signal?.throwIfAborted();
    const body = { conversationId: id };
    try {
      const conversation = hostConversationReply.parse(
        await this.host.callConversationService<typeof body, unknown>("GetConversation", body, signal),
      );
      signal?.throwIfAborted();
      if (conversation.id.toLowerCase() !== id) throw new Error("GetConversation returned a different ID");
      return conversation;
    } catch (error) {
      if (error instanceof ConversationServiceHttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  async #projectEntries(aliases: readonly ProjectAliasRecord[], includeArchived: boolean, signal?: AbortSignal): Promise<Map<string, ProjectEntry>> {
    const projects = new Map<string, ProjectEntry>();
    function entryFor(projectId: string) {
      const existing = projects.get(projectId);
      if (existing) return existing;
      const entry: ProjectEntry = { aliases: [], conversationCount: 0 };
      projects.set(projectId, entry);
      return entry;
    }
    for (const item of await this.#listFromHost({ includeArchived }, signal)) {
      if (!includeArchived && item.annotations?.archived) continue;
      const entry = entryFor(projectOf(item));
      entry.conversationCount++;
      entry.sample ??= item;
    }
    for (const { alias, projectId } of aliases) entryFor(normalizeProjectId(projectId)).aliases.push(alias);
    return projects;
  }

  async #describeProjects(projects: ReadonlyMap<string, ProjectEntry>): Promise<ProjectSummary[]> {
    const samples = new Map<string, HostConversation>();
    for (const [id, { sample }] of projects) if (sample) samples.set(id, sample);
    await this.#hydrateWorkspaces(samples);
    return [...projects].sort(([a], [b]) => compare(a, b)).map(([projectId, { aliases, conversationCount }]) => {
      const workspacePaths = [...(this.#workspaces.get(projectId) ?? [])];
      const defaultName = workspacePaths.map(workspaceBasename).find(Boolean) ?? projectId;
      return { projectId, defaultName, aliases, workspacePaths, conversationCount };
    });
  }

  async #resolveProject(
    identifier: string, aliases: ProjectAliasRecord[], includeArchived: boolean, signal = this.options.signal,
  ): Promise<string> {
    const value = identifier.trim();
    if (!value) throw new DomainError("INVALID_ARGUMENT", "Project 标识不能为空");
    if (value.toLowerCase() === OUTSIDE_PROJECT) return OUTSIDE_PROJECT;
    const id = normalizeProjectId(value);
    if (UUID.test(id)) {
      if (aliases.some((row) => normalizeProjectId(row.projectId) === id)) return id;
      // 真实 UUID 可定位只有已归档会话的项目，不需要探测其他项目工作区。
      const { conversations } = await this.#page({ projectId: id, includeArchived: true, pageSize: 1 }, signal);
      if (conversations.some((item) => projectOf(item) === id)) return id;
    }
    const alias = aliases.find((row) => row.alias === value);
    if (alias) return normalizeProjectId(alias.projectId);

    const projects = await this.#projectEntries(aliases, includeArchived, signal);
    if (projects.has(id)) return id;
    const candidates = (await this.#describeProjects(projects)).filter((item) =>
      item.workspacePaths.length > 0 && item.defaultName.toLowerCase() === value.toLowerCase());
    if (candidates.length > 1) {
      throw new DomainError("AMBIGUOUS_PROJECT", "多个 Project 同名；请使用 projectId 或通过 manage_project_alias 设置别名", candidates);
    }
    if ([...projects].some(([key, entry]) => key !== OUTSIDE_PROJECT && entry.sample && !this.#workspaces.has(key))) {
      throw new DomainError("GATEWAY_UNAVAILABLE", "部分项目工作区不可用；请使用 projectId 或自定义别名");
    }
    if (candidates.length === 1) return candidates[0].projectId;
    throw new DomainError("NOT_FOUND", "未找到 Project");
  }

  async #matchConversation(rows: HostConversation[], value: string, aliases: ProjectAliasRecord[]) {
    const matches = [...new Map(rows.filter((item) => hasPrefix(item.id.toLowerCase(), value)
      || conversationText(item).some((field) => field.toLowerCase() === value))
      .map((item) => [item.id.toLowerCase(), item])).values()];
    if (matches.length > 1) {
      const candidates = (await this.#summarizeConversations(matches, aliases)).map(({ id, title, projectId, workspacePaths }) =>
        ({ id, title, projectId, workspacePaths }));
      throw new DomainError("AMBIGUOUS_CONVERSATION", "匹配多个 Conversation；请使用精确 UUID", candidates);
    }
    return matches[0];
  }

  async #summarizeConversations(rows: readonly HostConversation[], aliases: ProjectAliasRecord[]): Promise<ConversationSummary[]> {
    const samples = new Map<string, HostConversation>();
    for (const item of rows) {
      const id = projectOf(item);
      if (!samples.has(id)) samples.set(id, item);
    }
    await this.#hydrateWorkspaces(samples);
    return rows.map((item) => {
      const projectId = projectOf(item);
      const [title, summary] = conversationText(item);
      return {
        id: item.id,
        title,
        summary,
        projectId,
        projectAliases: aliases.filter((row) => normalizeProjectId(row.projectId) === projectId).map(({ alias }) => alias),
        workspacePaths: [...(this.#workspaces.get(projectId) ?? [])],
        runState: item.state?.runState ?? null,
        archived: item.annotations?.archived ?? false,
        pinned: item.annotations?.pinned ?? false,
        starred: item.annotations?.starred ?? false,
        metadataTags: item.metadata?.tags ?? [],
        annotationTags: item.annotations?.tags ?? [],
        conversationGroupId: item.annotations?.conversationGroupId ?? null,
        updateTime: item.state?.updateTime ?? null,
      };
    });
  }
}
