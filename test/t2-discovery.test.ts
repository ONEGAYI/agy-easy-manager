import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Directory } from "#app/domain/directory";
import { publishHandshake } from "#app/gateway/handshake";
import { startGateway, type RunningGateway } from "#app/gateway/server";
import { GatewayClient } from "#app/mcp/gateway-client";
import { GatewayDatabase } from "#app/state/database";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const [WIN, POSIX, SOLO, ALIAS_ONLY, ARCHIVE_ONLY] = [1, 2, 3, 4, 5].map(
  (n) => "76da2dee-9a5a-48b5-84cd-00000000000" + n,
);
const OUTSIDE = "outside-of-project";
const PRIMARY = "5ff1d54f-1234-4567-89ab-cdef01234567";
const COLLISION = "aabbccdd-0000-4000-8000-00000000000";
const [FIRST, SECOND] = [COLLISION + "1", COLLISION + "2"];
const [ARCHIVED, UNBOUND, EXPLICIT_UNBOUND, ONLY_ARCHIVED] = [1, 2, 3, 4].map(
  (n) => "ee7df978-0000-4000-8000-00000000000" + n,
);
const WIN_PATH = "d:\\CODE\\甲\\Twin";
const POSIX_PATH = "/srv/beta/twin";
const SOLO_PATH = "/opt/solo";
const UPDATE_TIME = "2026-12-01T12:00:00Z";
const READ_TOKEN = "t2-read-only";
const WRITE_TOKEN = "t2-write-only";
const spec = readAgentCopySpec();

type Result = Record<string, unknown>;
type Conversation = { id: string; projectId: string; workspacePaths: string[] };

async function setup(t: TestContext) {
  const fixture = await createFakeAntigravityHost();
  const logs: string[] = [];
  const gateways: RunningGateway[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  const client = new Client({ name: "t2-discovery-contract", version: "1.0.0" });
  const stderr: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  t.after(async () => {
    try {
      await client.close();
      assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
      assertNoCsrf(logs.join("\n"));
    } finally {
      try {
        for (const gateway of gateways.reverse()) await gateway.close();
      } finally {
        await fixture.close();
      }
    }
  });
  const start = async (port?: number) => {
    const gateway = await startGateway({
      pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN, port,
      logger: (line) => logs.push(line),
      scopedTokens: [{ token: READ_TOKEN, scopes: ["read"] }, { token: WRITE_TOKEN, scopes: ["write"] }],
    });
    gateways.push(gateway);
    return gateway;
  };
  const gateway = await start();
  await client.connect(transport);
  const call = async (name: string, args: Result = {}, expectedError?: string): Promise<Result> => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
    assertNoCsrf(JSON.stringify(result));
    const payload = result.structuredContent as Result | undefined;
    assert.ok(payload, name + " must return structuredContent");
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(payload) }]);
    assert.equal(result.isError ?? false, expectedError !== undefined);
    assert.equal(payload.code, expectedError);
    if (expectedError === "INVALID_ARGUMENT") {
      assert.equal(payload.nextStep, spec.templates["参数校验错误兜底"].replace("{{toolName}}", name));
    }
    return payload;
  };
  const http = async (method: string, path: string, token: string | undefined, body?: string, chunked = false) => {
    const result = await new Promise<{ status: number; allow?: string; text: string }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port: gateways.at(-1)!.handshake.port, method, path, agent: false,
        headers: {
          ...(token && { Authorization: "Bearer " + token }),
          ...(body !== undefined && {
            "Content-Type": "application/json",
            ...(chunked ? { "Transfer-Encoding": "chunked" } : { "Content-Length": Buffer.byteLength(body) }),
          }),
        },
      }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode!, allow: response.headers.allow, text }));
      });
      req.on("error", reject);
      req.setTimeout(3_000, () => req.destroy(new Error("Gateway HTTP timed out")));
      req.end(body);
    });
    assertNoCsrf(result.text);
    return { status: result.status, allow: result.allow, json: JSON.parse(result.text) as Result };
  };
  return { fixture, gateway, start, client, call, http, logs };
}

function seed(fixture: Awaited<ReturnType<typeof createFakeAntigravityHost>>) {
  fixture.pageLimit = 2;
  fixture.conversations = [
    { id: SECOND, metadata: { projectId: POSIX, tags: ["draft"] }, annotations: { title: "共同标题" },
      state: { summary: "Cancel review", runState: "RUN_STATE_CANCELLING" } },
    { id: FIRST, metadata: { projectId: WIN, tags: ["draft"] }, annotations: { title: "共同标题" },
      state: { summary: "Review", runState: "RUN_STATE_RUNNING" } },
    { id: PRIMARY, metadata: { projectId: WIN, tags: ["verified", "release"] },
      annotations: { title: "Markdown 入门", pinned: true, starred: true, conversationGroupId: "grp", tags: ["draft"] },
      state: { summary: "Final checklist", runState: "RUN_STATE_IDLE", updateTime: UPDATE_TIME } },
    { id: ARCHIVED, metadata: { projectId: SOLO, tags: ["verified", "release"] },
      annotations: { title: "Markdown 归档", archived: true }, state: { runState: "RUN_STATE_IDLE" } },
    { id: UNBOUND, annotations: { title: "Unbound" } },
    { id: EXPLICIT_UNBOUND, metadata: { projectId: OUTSIDE }, annotations: { title: "Detached" } },
    { id: ONLY_ARCHIVED, metadata: { projectId: ARCHIVE_ONLY }, annotations: { archived: true } },
  ];
  fixture.workspaces.set(WIN, {
    workspaceUris: ["file:///d%3A/CODE/%E7%94%B2/Twin"],
    workspaces: [
      { workspaceFolderAbsoluteUri: "file:///d:/CODE/%E7%94%B2/Twin/" },
      { workspaceFolderAbsoluteUri: "file:///opt/shared" },
    ],
  });
  fixture.workspaces.set(POSIX, { workspaces: [{ workspaceFolderAbsoluteUri: "file:///srv/beta/twin" }] });
  fixture.workspaces.set(SOLO, { workspaceUris: ["file:///opt/solo"] });
  fixture.conversations.push({
    id: "ff7df978-0000-4000-8000-000000000001", metadata: { projectId: SOLO }, annotations: { title: "Solo" },
  });
}

const ids = (result: Result) => (result.conversations as Conversation[]).map(({ id }) => id);

test("T2 Stdio：别名 upsert、排序、重启保留、删除和输入约束", async (t) => {
  const { gateway, start, call } = await setup(t);
  const set = (alias: string, projectId: string) => call("manage_project_alias", { action: "set", alias, projectId });
  const initial = (await set(" zeta/甲#?% ", WIN)).alias as Result;
  assert.equal(initial.alias, "zeta/甲#?%");
  assert.equal(initial.projectId, WIN);
  assert.ok(Number.isFinite(Date.parse(String(initial.createdAt))));
  assert.equal(initial.updatedAt, initial.createdAt);
  await set("alpha", POSIX);
  await set("..", SOLO);

  const changed = (await set("zeta/甲#?%", SOLO)).alias as Result;
  assert.equal(changed.projectId, SOLO);
  assert.equal(changed.createdAt, initial.createdAt);
  assert.ok(String(changed.updatedAt) > String(initial.updatedAt));

  await gateway.close();
  await start(gateway.handshake.port);
  const { aliases } = await call("manage_project_alias", { action: "list" });
  assert.deepEqual((aliases as Result[]).map(({ alias }) => alias), ["..", "alpha", "zeta/甲#?%"]);
  assert.deepEqual((aliases as Result[]).at(-1), changed);
  assert.deepEqual(await call("manage_project_alias", { action: "remove", alias: " zeta/甲#?% " }), { removed: true });
  assert.deepEqual(await call("manage_project_alias", { action: "remove", alias: "zeta/甲#?%" }), { removed: false });
  assert.deepEqual(await call("manage_project_alias", { action: "remove", alias: ".." }), { removed: true });
  for (const args of [
    { action: "set", projectId: WIN }, { action: "set", alias: "sample" }, { action: "remove" },
    { action: "rename" }, { action: "list", alias: "extra" },
    ...[" ", "\tgood", "bad\u0085alias", "x".repeat(129), "Outside-Of-Project"].map((alias) =>
      ({ action: "set", alias, projectId: WIN })),
    { action: "set", alias: "sample", projectId: "not-an-id" },
  ]) await call("manage_project_alias", args, "INVALID_ARGUMENT");
});

test("Project Alias 不会把已知 Bearer 作为任意文本落库", async (t) => {
  const { fixture, gateway, http } = await setup(t);
  const alias = "凭证 " + gateway.handshake.token;
  const response = await http("PUT", "/v1/project-aliases/" + encodeURIComponent(alias), WRITE_TOKEN, JSON.stringify({ projectId: WIN }));
  const state = new GatewayDatabase(fixture.pluginDataDir);
  try {
    assert.equal(response.status, 400);
    assert.equal(state.countProjectAliases(), 0);
  } finally {
    state.close();
  }
});

test("T2 Stdio：聚合活跃项目、跨平台工作区、同名消歧与搜索", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  await call("manage_project_alias", { action: "set", alias: "已登记", projectId: ALIAS_ONLY });
  const listing = await call("list_projects");
  const projects = listing.projects as Result[];
  assert.equal(listing.nextStep, spec.templates["\x60list_projects\x60"]);
  assert.equal(projects.length, 5);
  assert.deepEqual(projects.find(({ projectId }) => projectId === WIN), {
    projectId: WIN, defaultName: "Twin", aliases: [], workspacePaths: [WIN_PATH, "/opt/shared"], conversationCount: 2,
  });
  assert.deepEqual(projects.find(({ projectId }) => projectId === POSIX), {
    projectId: POSIX, defaultName: "twin", aliases: [], workspacePaths: [POSIX_PATH], conversationCount: 1,
  });
  assert.deepEqual(projects.find(({ projectId }) => projectId === SOLO), {
    projectId: SOLO, defaultName: "solo", aliases: [], workspacePaths: [SOLO_PATH], conversationCount: 1,
  });
  assert.deepEqual(projects.find(({ projectId }) => projectId === OUTSIDE), {
    projectId: OUTSIDE, defaultName: OUTSIDE, aliases: [], workspacePaths: [], conversationCount: 2,
  });
  assert.deepEqual(projects.find(({ projectId }) => projectId === ALIAS_ONLY), {
    projectId: ALIAS_ONLY, defaultName: ALIAS_ONLY, aliases: ["已登记"], workspacePaths: [], conversationCount: 0,
  });
  assert.deepEqual(fixture.conversationCalls.map(({ body }) => (body as Result).pageToken), [undefined, "2", "4"]);
  assert.equal(fixture.agentApiCalls.length, 3);

  const ambiguity = await call("list_conversations", { project: "TWIN" }, "AMBIGUOUS_PROJECT");
  assert.deepEqual((ambiguity.candidates as Result[]).map(({ projectId, workspacePaths }) => ({ projectId, workspacePaths })), [
    { projectId: WIN, workspacePaths: [WIN_PATH, "/opt/shared"] }, { projectId: POSIX, workspacePaths: [POSIX_PATH] },
  ]);
  await call("manage_project_alias", { action: "set", alias: "TWIN", projectId: POSIX });
  assert.deepEqual(ids(await call("list_conversations", { project: "TWIN" })), [SECOND]);
  const projectIds = async (query: string, matchMode?: string) =>
    ((await call("list_projects", { query, ...(matchMode && { matchMode }) })).projects as Result[]).map(({ projectId }) => projectId);
  assert.deepEqual(await projectIds("/SRV/BETA"), [POSIX]);
  assert.deepEqual(await projectIds("^twin$|^solo$", "regex"), [WIN, POSIX, SOLO]);
  assert.deepEqual(await projectIds("已登记"), [ALIAS_ONLY]);
  assert.deepEqual(await projectIds(WIN), [WIN]);
  assert.equal(fixture.agentApiCalls.length, 3, "项目工作区按 projectId 在请求间复用");
  assert.deepEqual(ids(await call("list_conversations", { project: "已登记" })), []);
  await call("list_conversations", { project: "不存在的项目" }, "NOT_FOUND");
});

test("T2 Stdio：LS 创建标签、归档、运行状态、精确 UUID 与普通搜索", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  await call("manage_project_alias", { action: "set", alias: "Win Twin", projectId: WIN });
  const listing = await call("list_conversations", {
    project: "Win Twin", tags: ["verified", "release"], runState: "RUN_STATE_IDLE", query: "MARKdown",
  });
  assert.deepEqual(listing, {
    conversations: [{
      id: PRIMARY, title: "Markdown 入门", summary: "Final checklist", projectId: WIN,
      projectAliases: ["Win Twin"], workspacePaths: [WIN_PATH, "/opt/shared"], runState: "RUN_STATE_IDLE",
      archived: false, pinned: true, starred: true, metadataTags: ["verified", "release"], annotationTags: ["draft"],
      conversationGroupId: "grp", updateTime: UPDATE_TIME,
    }],
    nextStep: spec.templates["\x60list_conversations\x60 (末页)"],
  });
  assert.ok(fixture.conversationCalls.some(({ method, body }) => method === "ListConversations"
    && (body as Result).projectId === WIN && JSON.stringify((body as Result).tags) === '["verified","release"]'));
  assert.deepEqual(ids(await call("list_conversations", { project: WIN, tags: ["draft"] })), [FIRST]);
  assert.deepEqual(ids(await call("list_conversations", { project: WIN, tags: ["draft", "verified"] })), []);
  assert.deepEqual(ids(await call("list_conversations", { project: "SOLO" })), ["ff7df978-0000-4000-8000-000000000001"]);
  const outside = await call("list_conversations", { project: OUTSIDE });
  assert.deepEqual(ids(outside), [UNBOUND, EXPLICIT_UNBOUND]);
  for (const item of outside.conversations as Result[]) {
    assert.equal(item.projectId, OUTSIDE);
    assert.deepEqual(item.workspacePaths, []);
    assert.equal(item.runState, null);
    assert.equal(item.archived, false);
  }
  assert.deepEqual(ids(await call("list_conversations", { query: "^final\\s+checklist$", matchMode: "regex" })), [PRIMARY]);
  assert.deepEqual(ids(await call("list_conversations", { query: "review" })), [FIRST, SECOND]);
  assert.deepEqual(ids(await call("list_conversations", { query: "markdown", includeArchived: true })), [PRIMARY, ARCHIVED]);
  assert.deepEqual(ids(await call("list_conversations", { project: ARCHIVE_ONLY, includeArchived: true })), [ONLY_ARCHIVED]);
  assert.deepEqual(ids(await call("list_conversations", { runState: "RUN_STATE_CANCELLING" })), [SECOND]);
  assert.deepEqual(ids(await call("list_conversations", { runState: "RUN_STATE_RUNNING" })), [FIRST]);
  assert.deepEqual(ids(await call("list_conversations", { query: PRIMARY.toUpperCase() })), [PRIMARY]);
});

test("T2 Stdio：原生会话引用、短前缀、标题/摘要与歧义候选", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  for (const query of [
    "Conversation ID: <" + PRIMARY.toUpperCase() + ">, Title: 共同标题",
    "@[conversation] (" + PRIMARY + ")",
    "@[conversation:Markdown 入门] Conversation ID: " + PRIMARY + ", Title: Markdown 入门",
    "5FF1D54F", "5ff1", "5ff1d54f-123",
    "markdown 入门", "FINAL CHECKLIST",
  ]) {
    const { conversations } = await call("list_conversations", { query });
    const values = conversations as Conversation[];
    assert.equal(values.length, 1, query);
    const { id, projectId, workspacePaths } = values[0];
    assert.deepEqual({ id, projectId, workspacePaths }, { id: PRIMARY, projectId: WIN, workspacePaths: [WIN_PATH, "/opt/shared"] });
  }
  assert.deepEqual(ids(await call("list_conversations", { query: "5ff" })), []);
  assert.deepEqual(ids(await call("list_conversations", { query: "aabbccdd", project: POSIX })), [SECOND]);
  for (const query of ["AABBCCDD", "共同标题"]) {
    const result = await call("list_conversations", { query }, "AMBIGUOUS_CONVERSATION");
    assert.deepEqual((result.candidates as Conversation[]).map(({ id, projectId, workspacePaths }) => ({ id, projectId, workspacePaths })), [
      { id: FIRST, projectId: WIN, workspacePaths: [WIN_PATH, "/opt/shared"] },
      { id: SECOND, projectId: POSIX, workspacePaths: [POSIX_PATH] },
    ]);
  }
  await call("list_conversations", { query: "@[conversation] " + FIRST + " " + SECOND }, "INVALID_ARGUMENT");
});

test("普通标题内的 Conversation ID 不改写寻址；短前缀与精确标题合并判歧义", async (t) => {
  const { fixture, call } = await setup(t);
  const prefix = PRIMARY.slice(0, 8);
  const embedded = `旧排查笔记：Conversation ID: ${PRIMARY}, Title: 迁移记录`;
  fixture.conversations = [
    { id: FIRST, annotations: { title: embedded } },
    { id: SECOND, annotations: { title: prefix } },
    { id: PRIMARY, annotations: { title: "真正的 Conversation ID" }, state: { summary: prefix } },
  ];
  assert.deepEqual(ids(await call("list_conversations", { query: embedded })), [FIRST]);
  assert.equal((await call("update_conversation", { conversation: embedded, pinned: true })).id, FIRST);
  for (const [tool, args] of [
    ["list_conversations", { query: prefix }],
    ["update_conversation", { conversation: prefix, pinned: true }],
  ] as const) {
    const { candidates } = await call(tool, args, "AMBIGUOUS_CONVERSATION");
    assert.deepEqual((candidates as Conversation[]).map(({ id }) => id), [PRIMARY, SECOND]);
  }
  assert.deepEqual(ids(await call("list_conversations", { query: PRIMARY })), [PRIMARY]);
});

test("R4-I2 包含 Conversation ID 和多个 UUID 的普通标题仍按标题寻址和检索", async (t) => {
  const { fixture, call } = await setup(t);
  const title = `排查 Conversation ID: ${FIRST} 与 ${SECOND} 的日志`;
  const summary = `收到 ${FIRST} 和 ${SECOND} 的输出`;
  fixture.conversations = [{ id: PRIMARY, annotations: { title }, state: { summary } }];
  const directory = new Directory(fixture.host, { listProjectAliases: () => [] });
  assert.equal((await directory.resolveConversation(title)).id, PRIMARY);
  for (const query of [title, `${FIRST} 与 ${SECOND}`, summary]) {
    assert.deepEqual(ids(await call("list_conversations", { query })), [PRIMARY]);
  }
  const updated = await call("update_conversation", { conversation: title, pinned: true });
  assert.equal(updated.id, PRIMARY);
  assert.equal(updated.pinned, true);
});

test("R4-I2 原生引用只识别结构槽位：拒绝多槽位，不统计标题内的 UUID", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  const directory = new Directory(fixture.host, { listProjectAliases: () => [] });
  for (const reference of [
    `@[conversation] (${FIRST}) (${SECOND})`,
    `@[conversation] (${FIRST}) (${FIRST.toUpperCase()})`,
    `@[conversation:"共同标题"] (${FIRST}) (${SECOND})`,
    `Conversation ID: ${FIRST}\nConversation ID: ${SECOND}`,
    `(${FIRST}) (${SECOND})`,
    `${FIRST}, ${SECOND}`,
    `[${FIRST};\n${SECOND}]`,
  ]) {
    await assert.rejects(directory.resolveConversation(reference), { code: "INVALID_ARGUMENT" });
    await call("list_conversations", { query: reference }, "INVALID_ARGUMENT");
    await call("update_conversation", { conversation: reference, pinned: true }, "INVALID_ARGUMENT");
  }
  assert.equal(fixture.conversationCalls.length, 0);
  for (const reference of [
    `@[conversation] 共同标题 (${FIRST})`,
    `@[conversation:"对比 ${PRIMARY} 和 ${SECOND}"] (${FIRST})`,
    `@[conversation:${JSON.stringify(`有 ] 和 "(${SECOND})" 的标题`)}] (${FIRST})`,
    `Conversation ID: ${FIRST}, Title: 对比 ${PRIMARY} 和 ${SECOND}`,
    `Conversation ID: <${FIRST}>, Title: 另一个 Conversation ID: ${SECOND}`,
  ]) {
    assert.equal((await directory.resolveConversation(reference)).id, FIRST);
    assert.deepEqual(ids(await call("list_conversations", { query: reference })), [FIRST]);
    assert.equal((await call("update_conversation", { conversation: reference, pinned: true })).id, FIRST);
  }
});

test("R5-I2 原生引用拒绝拼接的边界和分散的显式槽位，保留引号内标题", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  const directory = new Directory(fixture.host, { listProjectAliases: () => [] });
  const first = `@[conversation:"甲"] (${FIRST})`;
  const second = `@[conversation:"乙"] (${SECOND})`;
  for (const reference of [
    ...["\n", " ", ", "].map((separator) => first + separator + second),
    `两条引用：${first}，${second}`,
    `@[conversation:"甲"] (${FIRST}) 和 (${SECOND})`,
    `@[conversation:甲 (${FIRST})] (${SECOND})`,
    `@[conversation:"甲"] 标题里多了 @[conversation (${SECOND})`,
  ]) {
    await assert.rejects(directory.resolveConversation(reference), { code: "INVALID_ARGUMENT" });
    await call("list_conversations", { query: reference }, "INVALID_ARGUMENT");
    await call("update_conversation", { conversation: reference, pinned: true }, "INVALID_ARGUMENT");
  }
  assert.equal(fixture.conversationCalls.length, 0);

  for (const reference of [
    `@[conversation:"对比 ${FIRST} 和 ${SECOND}"] (${PRIMARY})`,
    `@[conversation:${JSON.stringify(`标题内的 ${first}`)}] (${PRIMARY})`,
    `Conversation ID: ${PRIMARY}, Title: 对比 ${FIRST} 和 ${SECOND}`,
  ]) {
    assert.equal((await directory.resolveConversation(reference)).id, PRIMARY);
    assert.deepEqual(ids(await call("list_conversations", { query: reference })), [PRIMARY]);
    assert.equal((await call("update_conversation", { conversation: reference, pinned: true })).id, PRIMARY);
  }
});

test("R6-I1 混合显式 ID 槽位和跨行拼接在三个入口都被拒绝", async (t) => {
  const { fixture, call } = await setup(t);
  seed(fixture);
  const directory = new Directory(fixture.host, { listProjectAliases: () => [] });
  for (const reference of [
    `@[conversation:甲 (${PRIMARY})] Conversation ID: ${FIRST}, Title: 甲`,
    `@[conversation:甲 (${PRIMARY})] Conversation ID: ${PRIMARY}, Title: 甲`,
    `@[conversation:"甲"] (${PRIMARY}) Conversation ID: ${FIRST}`,
    `@[conversation:"甲"] Conversation ID: ${PRIMARY} (${FIRST})`,
    `@[conversation:甲 Conversation ID: ${PRIMARY}] (${FIRST})`,
    `@[conversation:甲 Conversation ID: <${PRIMARY}>。] (${FIRST})`,
    `Conversation ID: ${PRIMARY} (${FIRST})`,
    `Conversation ID: ${PRIMARY}, Conversation ID: <${FIRST}>`,
    `@[conversation:"甲"] Conversation ID: ${PRIMARY}, Title: 甲\n@[conversation:"乙"] (${FIRST})`,
  ]) {
    await assert.rejects(directory.resolveConversation(reference), {
      code: "INVALID_ARGUMENT", message: "请传入一个明确的 Conversation ID",
    }, reference);
    await call("list_conversations", { query: reference }, "INVALID_ARGUMENT");
    await call("update_conversation", { conversation: reference, pinned: true }, "INVALID_ARGUMENT");
  }
  assert.deepEqual(fixture.conversationCalls, []);
});

test("R6-I1 单行引用的 Title 文本与普通多括号/标签标题不误判为多槽位", async (t) => {
  const { fixture, call } = await setup(t);
  const plainTitle = `Conversation ID: ${FIRST} 与 ${SECOND}`;
  const bracketTitle = `对比 (${FIRST}) 与 (${SECOND}) 的日志`;
  const doubleLabelTitle = `排查 Conversation ID: ${FIRST} 与 Conversation ID: ${SECOND}`;
  const labelPrefixTitle = `Conversation ID: 分析 (${FIRST}) 与 (${SECOND}) 的记录`;
  const mixedMentionLiteralTitle = `说明：@[conversation:"甲"] (${FIRST}) 与未闭合 @[conversation 片段`;
  const FOURTH = "44444444-1234-4567-89ab-cdef01234567";
  const FIFTH = "55555555-1234-4567-89ab-cdef01234567";
  fixture.conversations = [
    { id: PRIMARY, annotations: { title: plainTitle } },
    { id: FIRST, annotations: { title: bracketTitle } },
    { id: SECOND, annotations: { title: doubleLabelTitle } },
    { id: FOURTH, annotations: { title: labelPrefixTitle } },
    { id: FIFTH, annotations: { title: mixedMentionLiteralTitle } },
  ];
  const directory = new Directory(fixture.host, { listProjectAliases: () => [] });
  for (const [reference, expectedId] of [
    [`@[conversation:"甲"] Conversation ID: ${PRIMARY}, Title: 比较 (${FIRST}) 与 (${SECOND})`, PRIMARY],
    [`@[conversation:甲] Conversation ID: ${PRIMARY}, Title: 比较 (${FIRST}) 与 (${SECOND})`, PRIMARY],
    [`@[conversation:"甲"] Conversation ID: <${PRIMARY}>, Title: 另一个 Conversation ID: ${FIRST}`, PRIMARY],
    [`Conversation ID: ${PRIMARY}, Title: 比较 (${FIRST}) 与 (${SECOND})`, PRIMARY],
    [`@[conversation:"甲"] Conversation ID: ${PRIMARY}, Title: 引用了 @[conversation:"乙"] (${FIRST})`, PRIMARY],
    [plainTitle, PRIMARY],
    [bracketTitle, FIRST],
    [doubleLabelTitle, SECOND],
    [labelPrefixTitle, FOURTH],
    [mixedMentionLiteralTitle, FIFTH],
  ] as const) {
    assert.equal((await directory.resolveConversation(reference)).id, expectedId, reference);
    assert.deepEqual(ids(await call("list_conversations", { query: reference })), [expectedId], reference);
    assert.equal((await call("update_conversation", { conversation: reference, pinned: true })).id, expectedId, reference);
  }
});

test("T2 Stdio：分页游标在宿主重排和删除锚点后仍不漏页，nextStep 逐字对齐", async (t) => {
  const { fixture, call } = await setup(t);
  const expected = Array.from({ length: 105 }, (_, index) =>
    "93aa3981-3001-4191-8663-" + String(index).padStart(12, "0"));
  fixture.pageLimit = 51;
  fixture.conversations = expected.toReversed().map((id) => ({ id, metadata: { projectId: OUTSIDE } }));
  const defaultPage = await call("list_conversations");
  assert.deepEqual(ids(defaultPage), expected.slice(0, 20));
  const page = await call("list_conversations", { pageSize: 100 });
  assert.deepEqual(ids(page), expected.slice(0, 100));
  const token = page.nextPageToken;
  assert.ok(typeof token === "string" && token.length > 0);
  assert.equal((await call("list_conversations", { pageSize: 100 })).nextPageToken, token);
  assert.equal(page.nextStep, spec.templates["\x60list_conversations\x60 (有 \x60nextPageToken\x60)"].replace("{{nextPageToken}}", token));
  assert.ok(typeof page.nextStep === "string" && [...page.nextStep].length <= 120);
  fixture.conversations = fixture.conversations.toReversed().filter(({ id }) => id !== expected[99]);
  const tail = await call("list_conversations", { pageSize: 100, pageToken: token });
  assert.deepEqual(ids(tail), expected.slice(100));
  assert.equal(Object.hasOwn(tail, "nextPageToken"), false);
  assert.equal(tail.nextStep, spec.templates["\x60list_conversations\x60 (末页)"]);
});

test("T2 Stdio：工具描述、参数短注、手册与非法参数兜底保持锁定", async (t) => {
  const { client, fixture, call } = await setup(t);
  const { tools } = await client.listTools();
  assertNoCsrf(JSON.stringify(tools));
  for (const name of ["list_projects", "list_conversations", "manage_project_alias"]) {
    const tool = tools.find((value) => value.name === name);
    assert.ok(tool);
    assert.equal(tool.description, spec.descriptions[name]);
    const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
    const described = Object.entries(properties).flatMap(([key, value]) =>
      value.description === undefined ? [] : [[key, value.description]]);
    const expected = name === "manage_project_alias" ? []
      : name === "list_projects" ? ["query", "matchMode"] : ["project", "query", "matchMode"];
    assert.deepEqual(Object.fromEntries(described), Object.fromEntries(expected.map((key) => [key, spec.parameters[key]])));
    const help = await client.callTool({ name: "help", arguments: { tool: name } });
    assert.deepEqual(help.content, [{ type: "text", text: spec.manuals[name] }]);
  }

  for (const name of ["list_projects", "list_conversations"]) {
    for (const query of ["[", "x".repeat(257), "x".repeat(17_000), "(x+)+", "(?:xy|x)+", "((xy){2}){3}"]) {
      await call(name, { query, matchMode: "regex" }, "INVALID_ARGUMENT");
    }
  }
  for (const args of [
    { matchMode: "glob" }, { pageSize: 101 }, { pageSize: 0 }, { pageToken: "not-a-cursor" },
    { includeArchived: "true" }, { runState: "RUNNING" }, { tags: [""] }, { unknown: true },
  ]) await call("list_conversations", args, "INVALID_ARGUMENT");
  assert.equal(fixture.conversationCalls.length, 0, "无效搜索参数不得访问宿主");
  assert.deepEqual(ids(await call("list_conversations")), []);
});

test("T2 HTTP：读写 scope、先认证后方法、JSON 请求体上限与 tags 三种编码", async (t) => {
  const { fixture, http } = await setup(t);
  seed(fixture);
  const path = "/v1/project-aliases/twin";
  const body = JSON.stringify({ projectId: WIN });
  assert.equal((await http("GET", "/v1/projects", WRITE_TOKEN)).status, 403);
  assert.equal((await http("GET", "/v1/projects", READ_TOKEN)).status, 200);
  assert.equal((await http("GET", "/v1/projects", READ_TOKEN, "{}")).status, 400);
  assert.equal((await http("GET", "/v1/project-aliases", READ_TOKEN)).status, 200);
  assert.equal((await http("PUT", path, READ_TOKEN, body)).status, 403);
  assert.equal((await http("DELETE", path, READ_TOKEN)).status, 403);
  assert.equal((await http("DELETE", path, WRITE_TOKEN, "{}")).status, 400);
  assert.equal((await http("POST", path, undefined)).status, 401);
  assert.deepEqual(await http("POST", path, WRITE_TOKEN), {
    status: 405, allow: "PUT, DELETE", json: { error: "Method Not Allowed" },
  });
  assert.equal((await http("PUT", path, WRITE_TOKEN, "{")).json.code, "INVALID_ARGUMENT");
  assert.equal((await http("PUT", "/v1/project-aliases/%", WRITE_TOKEN, body)).json.code, "INVALID_ARGUMENT");
  for (const chunked of [false, true]) {
    const oversized = await http("PUT", path, WRITE_TOKEN, " ".repeat(65_537), chunked);
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.code, "INVALID_ARGUMENT");
  }
  assert.equal((await http("PUT", path, WRITE_TOKEN, body)).status, 200);
  assert.equal((await http("DELETE", path, WRITE_TOKEN)).status, 200);
  for (const tags of ["tags=verified&tags=release", "tags=verified,release", "tags=%5B%22verified%22%2C%22release%22%5D"]) {
    const hit = await http("GET", "/v1/conversations?" + tags, READ_TOKEN);
    assert.equal(hit.status, 200);
    assert.deepEqual(ids(hit.json), [PRIMARY]);
  }
  for (const params of ["query=%5B&matchMode=regex", "includeArchived=1", "pageSize=1&pageSize=2", "tags=%5Bbroken"]) {
    const invalid = await http("GET", "/v1/conversations?" + params, READ_TOKEN);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, "INVALID_ARGUMENT");
  }
  assert.equal((await http("GET", "/v1/conversations?project=twin", READ_TOKEN)).status, 409);
});

test("T2 HTTP/MCP：宿主数据、分页错误与日志均不泄露 CSRF", async (t) => {
  const { fixture, call, http } = await setup(t);
  seed(fixture);
  fixture.conversations[0].state!.summary = "summary " + FAKE_CSRF_TOKEN;
  fixture.conversations[0].annotations!.title = FAKE_CSRF_TOKEN;
  const { conversations } = await call("list_conversations", { project: POSIX });
  assert.equal((conversations as Result[])[0].summary, "summary [REDACTED]");
  const ambiguity = await call("list_conversations", { query: "aabbccdd" }, "AMBIGUOUS_CONVERSATION");
  assert.equal((ambiguity.candidates as Result[])[1].title, "[REDACTED]");
  fixture.listFailure = "repeated-page";
  const result = await http("GET", "/v1/projects", READ_TOKEN);
  assert.ok(result.status >= 500);
  await call("list_conversations", {}, "GATEWAY_UNAVAILABLE");
});

test("T2 Stdio：扫描触顶不报告完整结果，精确 UUID 仍可直接寻址", async (t) => {
  const { fixture, call } = await setup(t);
  fixture.pageLimit = 1;
  fixture.conversations = Array.from({ length: 21 }, (_, index) =>
    ({ id: "93aa3981-3001-4191-8663-" + String(index).padStart(12, "0") }));
  await call("list_conversations", {}, "GATEWAY_UNAVAILABLE");
  assert.equal(fixture.conversationCalls.length, 20);
  assert.equal(fixture.agentApiCalls.length, 0);
  const target = fixture.conversations.at(-1)!.id;
  assert.deepEqual(ids(await call("list_conversations", { query: target })), [target]);
  assert.deepEqual(fixture.conversationCalls.at(-1), { method: "GetConversation", body: { conversationId: target } });
});

test("T2 Directory：解析器可供其他工具直接调用，精确 ID 优先于短前缀和标题", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const database = new GatewayDatabase(fixture.pluginDataDir);
  t.after(async () => { database.close(); await fixture.close(); });
  seed(fixture);
  const directory = new Directory(fixture.host, database);
  assert.equal(await directory.resolveProject(WIN.toUpperCase()), WIN);
  assert.equal(await directory.resolveProject(OUTSIDE), OUTSIDE);
  assert.equal(await directory.resolveProject("sOlO"), SOLO);
  await assert.rejects(directory.resolveProject("Twin"), { code: "AMBIGUOUS_PROJECT" });
  // 自定义别名优先于同名目录；真实 Project ID 始终保留确定性。
  database.setProjectAlias("Twin", POSIX);
  database.setProjectAlias(WIN, POSIX);
  assert.equal(await directory.resolveProject("Twin"), POSIX);
  assert.equal(await directory.resolveProject(WIN), WIN);

  fixture.wrapGetConversation = true;
  const direct = await directory.resolveConversation("Conversation ID: \"" + PRIMARY + "\", Title: 共同标题");
  assert.equal(direct.id, PRIMARY);
  assert.deepEqual(direct.workspacePaths, [WIN_PATH, "/opt/shared"]);
  assert.equal(direct.projectId, WIN);
  assert.equal((await directory.resolveConversation(ARCHIVED)).archived, true);
  const missing = "53a2e3e3-16a0-4bc2-bc63-7f83127f239d";
  fixture.conversations.find(({ id }) => id === EXPLICIT_UNBOUND)!.annotations!.title = missing;
  await assert.rejects(directory.resolveConversation(missing), { code: "NOT_FOUND" });
  fixture.wrapGetConversation = false;
  fixture.conversations.find(({ id }) => id === UNBOUND)!.annotations!.title = "5ff1d54f";
  await assert.rejects(directory.resolveConversation("5FF1D54F"), { code: "AMBIGUOUS_CONVERSATION" });
  assert.equal((await directory.resolveConversation("fInAl ChEcKlIsT")).id, PRIMARY);
  await assert.rejects(directory.resolveConversation("Markdown"), { code: "NOT_FOUND" });
  await assert.rejects(directory.resolveConversation("共同标题"), { code: "AMBIGUOUS_CONVERSATION" });
});

test("T2 Directory：Hook 写入可覆盖工作区缓存，迟到的宿主响应不会回滚它", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const database = new GatewayDatabase(fixture.pluginDataDir);
  t.after(async () => { database.close(); await fixture.close(); });
  seed(fixture);
  const directory = new Directory(fixture.host, database);
  assert.equal((await directory.resolveConversation(PRIMARY)).workspacePaths[0], WIN_PATH);
  assert.equal(fixture.agentApiCalls.length, 1);
  assert.deepEqual((await directory.resolveConversation(FIRST)).workspacePaths, [WIN_PATH, "/opt/shared"]);
  assert.equal(fixture.agentApiCalls.length, 1);

  fixture.workspaces.set(WIN, { workspaceUris: ["file:///D:/new/Twin"] });
  assert.deepEqual(await directory.refreshProjectWorkspaces(WIN, PRIMARY), ["D:\\new\\Twin"]);
  const oldProbe = Promise.withResolvers<object>();
  fixture.agentApiResponse = () => oldProbe.promise;
  const pending = directory.refreshProjectWorkspaces(WIN, PRIMARY);
  directory.setProjectWorkspaces(WIN, ["D:/new/Hook/", "d:\\new\\hook", "/srv/recent/"]);
  oldProbe.resolve({
    response: { conversationMetadata: { metadata: { projectId: WIN, workspaceUris: ["file:///d:/stale"] } } },
  });
  assert.deepEqual(await pending, ["D:\\new\\Hook", "/srv/recent"]);
  fixture.agentApiResponse = undefined;
  assert.deepEqual((await directory.resolveConversation(PRIMARY)).workspacePaths, ["D:\\new\\Hook", "/srv/recent"]);
  assert.equal(await directory.resolveProject("hook"), WIN);
});

test("T2 HTTP：停机可取消正在读取的 agentapi 工作区信息", { timeout: 5_000 }, async (t) => {
  const { gateway, fixture, http } = await setup(t);
  seed(fixture);
  const reading = Promise.withResolvers<AbortSignal>();
  fixture.host.runAgentApi = async (_args, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    reading.resolve(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const response = http("GET", "/v1/conversations?project=" + WIN, READ_TOKEN).catch(() => undefined);
  const signal = await reading.promise;
  await gateway.close();
  assert.equal(signal.aborted, true);
  await response;
});

test("并发正则查询达到 Worker 上限后拒绝新请求，Gateway 等待现有 Worker 真正退出", async (t) => {
  const { gateway, fixture, http } = await setup(t);
  seed(fixture);
  const ActualWorker = workerThreads.Worker;
  const active = new Set<InstanceType<typeof ActualWorker>>();
  const entered = Promise.withResolvers<void>();
  workerThreads.Worker = class extends ActualWorker {
    constructor() {
      super("setInterval(() => {}, 1000)", { eval: true });
      active.add(this);
      this.once("exit", () => active.delete(this));
      if (active.size === 2) entered.resolve();
    }
    override async terminate() {
      await delay(60);
      return super.terminate();
    }
  };
  syncBuiltinESMExports();
  const path = "/v1/projects?query=review&matchMode=regex";
  const pending = Promise.allSettled([http("GET", path, READ_TOKEN), http("GET", path, READ_TOKEN)]);
  try {
    await entered.promise;
    const extra = await http("GET", path, READ_TOKEN);
    assert.equal(extra.status, 503);
    assert.equal(active.size, 2);
    await gateway.close();
    assert.equal(active.size, 0, "close 须等 Worker 退出");
  } finally {
    workerThreads.Worker = ActualWorker;
    syncBuiltinESMExports();
    await gateway.close();
    await pending;
  }
});

test("HTTP 正则请求断连立即终止 Worker，额满时腾出槽位给后续请求", { timeout: 6_000 }, async (t) => {
  const { gateway, fixture, http } = await setup(t);
  seed(fixture);
  const ActualWorker = workerThreads.Worker;
  const stalled = new Set<InstanceType<typeof ActualWorker>>();
  const entered = Promise.withResolvers<void>();
  let workers = 0;
  workerThreads.Worker = class extends ActualWorker {
    constructor(filename: string | URL, options?: ConstructorParameters<typeof ActualWorker>[1]) {
      const hold = ++workers <= 2;
      super(hold ? "setInterval(() => {}, 1000)" : filename, hold ? { eval: true } : options);
      if (hold) {
        stalled.add(this);
        this.once("exit", () => stalled.delete(this));
        if (stalled.size === 2) entered.resolve();
      }
    }
  };
  syncBuiltinESMExports();
  const path = "/v1/conversations?query=review&matchMode=regex";
  const requests = Array.from({ length: 2 }, () => {
    const req = request({ hostname: "127.0.0.1", port: gateway.handshake.port, path, agent: false,
      headers: { Authorization: "Bearer " + READ_TOKEN } });
    req.on("error", () => {});
    return req.end();
  });
  try {
    await entered.promise;
    assert.equal((await http("GET", path, READ_TOKEN)).status, 503);
    requests[0].destroy();
    await t.waitFor(() => assert.equal(stalled.size, 1), { timeout: 650 });
    const later = await http("GET", path, READ_TOKEN);
    assert.equal(later.status, 200);
    assert.deepEqual(ids(later.json), [FIRST, SECOND]);
    requests[1].destroy();
    await t.waitFor(() => assert.equal(stalled.size, 0), { timeout: 650 });
  } finally {
    for (const req of requests) req.destroy();
    workerThreads.Worker = ActualWorker;
    syncBuiltinESMExports();
  }
});

test("别名 set 和 remove 已落库但连接断开时，不在新握手上重放写入", async (t) => {
  const { fixture, gateway } = await setup(t);
  const executed: string[] = [];
  const server = createServer((request, response) => {
    request.resume().on("end", () => {
      const method = request.method!;
      executed.push(method);
      const state = new GatewayDatabase(fixture.pluginDataDir);
      try {
        if (method === "PUT") state.setProjectAlias("not-replayed", WIN);
        else state.removeProjectAlias("not-replayed");
      } finally {
        state.close();
      }
      publishHandshake(fixture.pluginDataDir, gateway.handshake);
      response.destroy();
    });
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const stale = { ...gateway.handshake, port: address.port };
  const client = new GatewayClient(fixture.pluginDataDir);
  for (const action of ["set", "remove"] as const) {
    publishHandshake(fixture.pluginDataDir, stale);
    await assert.rejects(client.manageProjectAlias(action === "set"
      ? { action, alias: "not-replayed", projectId: WIN } : { action, alias: "not-replayed" }),
    { message: /Gateway unavailable/ });
    const result = await client.manageProjectAlias({ action: "list" });
    assert.ok("aliases" in result);
    assert.deepEqual(result.aliases.map(({ alias }) => alias), action === "set" ? ["not-replayed"] : []);
  }
  assert.deepEqual(executed, ["PUT", "DELETE"]);
});
