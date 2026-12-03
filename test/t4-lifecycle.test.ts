import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { publishHandshake } from "#app/gateway/handshake";
import { startGateway, type GatewayOptions, type RunningGateway } from "#app/gateway/server";
import { RealAntigravityHost } from "#app/host/antigravity-host";
import { GatewayClient } from "#app/mcp/gateway-client";
import { GatewayDatabase } from "#app/state/database";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const PROJECT = "76da2dee-9a5a-48b5-84cd-000000000001";
const MISSING_PROJECT = "76da2dee-9a5a-48b5-84cd-000000000002";
const FIRST = "5ff1d54f-1234-4567-89ab-cdef01234567";
const SECOND = "aabbccdd-0000-4000-8000-000000000002";
const THIRD = "aabbccdd-0000-4000-8000-000000000003";
const OUTSIDE = "outside-of-project";
const FULL_MODEL_ID = "gemini-3.5-flash-lite";
const WRITE_TOKEN = "t4-write-only";
const READ_TOKEN = "t4-read-only";
const DELETE_PATH = "/v1/conversations/delete";
const BASE_TIME = Date.parse("2026-12-01T12:00:00.000Z");
const spec = readAgentCopySpec();

type Payload = Record<string, unknown>;

async function setup(t: TestContext, options: Partial<GatewayOptions> = {}) {
  const fixture = await createFakeAntigravityHost();
  const logs: string[] = [];
  const stderr: Buffer[] = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const client = new Client({ name: "t4-lifecycle-contract", version: "1.0.0" });
  let gateway: RunningGateway | undefined;
  t.after(async () => {
    try {
      await client.close();
      await gateway?.close();
    } finally {
      await fixture.close();
    }
    assertNoCsrf(logs.join("\n"));
    assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
  });
  gateway = await startGateway({
    pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN,
    logger: (line) => logs.push(line),
    scopedTokens: [{ token: WRITE_TOKEN, scopes: ["write"] }, { token: READ_TOKEN, scopes: ["read"] }],
    ...options,
  });
  await client.connect(transport);

  const call = async (name: string, args: Payload, expectedError?: string): Promise<Payload> => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
    assertNoCsrf(JSON.stringify(result));
    const payload = result.structuredContent as Payload | undefined;
    assert.ok(payload);
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(payload) }]);
    assert.equal(result.isError ?? false, expectedError !== undefined);
    assert.equal(payload.code, expectedError);
    if (expectedError === "INVALID_ARGUMENT") {
      assert.equal(payload.nextStep, spec.templates["参数校验错误兜底"].replace("{{toolName}}", name));
    }
    return payload;
  };

  const http = async (method: string, path: string, args: Payload, token = gateway!.handshake.token) => {
    const body = JSON.stringify(args);
    const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port: gateway!.handshake.port, method, path, agent: false,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode!, text }));
      });
      req.on("error", reject);
      req.setTimeout(3_000, () => req.destroy(new Error("Gateway HTTP timed out")));
      req.end(body);
    });
    assertNoCsrf(result.text);
    return { status: result.status, json: JSON.parse(result.text) as Payload };
  };
  return { fixture, gateway, client, call, http };
}

function readSqlite<T>(pluginDataDir: string, query: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(pluginDataDir, "gateway.sqlite"), { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

test("T4 创建：非空 prompt、模型透传与 Project 寻址", async (t) => {
  const { fixture, call, http } = await setup(t);
  fixture.conversations = [{ id: FIRST, metadata: { projectId: PROJECT } }];
  fixture.workspaces.set(PROJECT, { workspaceUris: ["file:///opt/t4-workspace"] });
  for (const invalid of [{}, { prompt: "" }, { prompt: " \r\n\t\u3000" }]) {
    const response = await call("create_conversation", invalid, "INVALID_ARGUMENT");
    assert.equal(response.error, "参数无效");
  }
  assert.equal((await http("POST", "/v1/conversations", { prompt: "\t" }, WRITE_TOKEN)).status, 400);
  assert.equal((await http("POST", "/v1/conversations", { prompt: "hello" }, READ_TOKEN)).status, 403);
  assert.equal(fixture.conversationCalls.length, 0);

  const setAlias = (alias: string, projectId: string) => call("manage_project_alias", { action: "set", alias, projectId });
  await setAlias("本地项目", PROJECT);
  const prompt = "  保留原文\n请检查迁移。  ";
  const aliased = await call("create_conversation", { prompt, project: "本地项目", title: "初始标题", tags: ["seed"] });
  assert.deepEqual(aliased, {
    id: aliased.id, title: "初始标题", summary: "", projectId: PROJECT, projectAliases: ["本地项目"],
    workspacePaths: ["/opt/t4-workspace"], runState: "RUN_STATE_RUNNING", archived: false, pinned: false,
    starred: false, metadataTags: ["seed"], annotationTags: [], conversationGroupId: null, updateTime: null,
  });
  const named = await call("create_conversation", { prompt, project: "t4-workspace", model: "flash_lite" });
  assert.equal(named.projectId, PROJECT);
  const unbound = await call("create_conversation", { prompt, project: OUTSIDE, model: "pro" });
  assert.equal(unbound.projectId, OUTSIDE);
  assert.deepEqual(unbound.workspacePaths, []);
  const implicitOutside = await call("create_conversation", { prompt, model: FULL_MODEL_ID });
  assert.equal(implicitOutside.projectId, OUTSIDE);
  const explicitFlash = await http("POST", "/v1/conversations", { prompt, project: PROJECT, model: "flash" }, WRITE_TOKEN);
  assert.equal(explicitFlash.status, 200);
  assert.equal(explicitFlash.json.projectId, PROJECT);
  assert.deepEqual(fixture.conversationCalls.filter(({ method }) => method === "CreateConversation").map(({ body }) => body), [
    { prompt: [{ text: prompt }], projectId: PROJECT, model: "flash", title: "初始标题", tags: ["seed"] },
    { prompt: [{ text: prompt }], projectId: PROJECT, model: "flash_lite" },
    { prompt: [{ text: prompt }], model: "pro" },
    { prompt: [{ text: prompt }], model: FULL_MODEL_ID },
    { prompt: [{ text: prompt }], projectId: PROJECT, model: "flash" },
  ]);

  const badModel = await call("create_conversation", { prompt, model: "no-such-model" }, "INVALID_ARGUMENT");
  assert.match(String(badModel.error), /Available models: flash_lite, flash, pro, gemini-3\.5-flash-lite/);
  assert.match(String(badModel.error), /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(badModel), /private diagnostic/);

  await setAlias("陈旧项目", MISSING_PROJECT);
  await call("create_conversation", { prompt, project: "陈旧项目" }, "NOT_FOUND");
  assert.ok(fixture.conversationCalls.some(({ method, body }) => method === "CreateConversation"
    && (body as Payload).projectId === MISSING_PROJECT));
});

test("T4 宿主只透出创建所需的有界 Connect JSON 字段，并脱敏", async (t) => {
  const expected = { code: "invalid_argument", message: `Available models: ${FULL_MODEL_ID} ${FAKE_CSRF_TOKEN}` };
  let variant = { status: 400, type: "application/json; charset=utf-8", body: JSON.stringify({ ...expected, details: ["private diagnostic"] }) };
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(variant.status, { "Content-Type": variant.type }).flushHeaders();
    res.end(variant.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = new RealAntigravityHost({ ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`, ANTIGRAVITY_CSRF_TOKEN: FAKE_CSRF_TOKEN });
  await assert.rejects(host.callConversationService("CreateConversation", {}), {
    status: 400, code: "invalid_argument", message: `Available models: ${FULL_MODEL_ID} [REDACTED]`,
  });
  await assert.rejects(host.callConversationService("ListConversations", {}), { message: "ConversationService request failed: HTTP 400" });

  for (variant of [
    { ...variant, body: JSON.stringify({ ...expected, details: "界".repeat(6_000) }) },
    { ...variant, body: JSON.stringify({ ...expected, message: { text: "private diagnostic" } }) },
    { ...variant, body: JSON.stringify({ ...expected, code: "unexpected" }) },
    { ...variant, type: "text/html" },
    { ...variant, status: 500 },
  ]) {
    await assert.rejects(host.callConversationService("CreateConversation", {}), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, `ConversationService request failed: HTTP ${variant.status}`);
      assertNoCsrf(error.stack ?? "");
      return true;
    });
  }
});

test("T4 更新：只合并显式标注，创建标签独立且支持清空分组", async (t) => {
  const { fixture, call, http } = await setup(t);
  const created = await call("create_conversation", { prompt: "开始审阅", title: "初始标题", tags: ["seed"] });
  const id = String(created.id);
  const before = fixture.conversationCalls.length;
  for (const args of [{ conversation: id }, { conversation: id, archived: "false" }, { pinned: true }]) {
    await call("update_conversation", args, "INVALID_ARGUMENT");
  }
  assert.equal(fixture.conversationCalls.length, before);

  const marked = await call("update_conversation", {
    conversation: id.slice(0, 8), pinned: true, starred: true, archived: true, tags: ["working"], conversationGroupId: "group-a",
  });
  assert.deepEqual(marked, {
    ...created, archived: true, pinned: true, starred: true, annotationTags: ["working"], conversationGroupId: "group-a",
  });
  assert.equal((await http("PUT", "/v1/conversations/annotations", { conversation: id, title: "越权" }, READ_TOKEN)).status, 403);
  const cleared = await http("PUT", "/v1/conversations/annotations", {
    conversation: "初始标题", title: "", pinned: false, conversationGroupId: "",
  }, WRITE_TOKEN);
  assert.deepEqual(cleared, { status: 200, json: { ...marked, title: "", pinned: false, conversationGroupId: null } });
  const noRuntimeTags = await call("update_conversation", { conversation: id, tags: [] });
  assert.deepEqual(noRuntimeTags, { ...cleared.json, annotationTags: [] });
  assert.deepEqual(fixture.conversationCalls.filter(({ method }) => method === "UpdateConversation").map(({ body }) => body), [
    { conversationId: id, annotations: { pinned: true, starred: true, archived: true, tags: ["working"], conversationGroupId: "group-a" } },
    { conversationId: id, annotations: { title: "", pinned: false, conversationGroupId: "" } },
    { conversationId: id, annotations: { tags: [] } },
  ]);
  assert.deepEqual((await call("list_conversations", { tags: ["seed"], includeArchived: true })).conversations, [noRuntimeTags]);
  assert.deepEqual((await call("list_conversations", { tags: ["working"], includeArchived: true })).conversations, []);
});

function seedTargets(fixture: Awaited<ReturnType<typeof createFakeAntigravityHost>>) {
  fixture.conversations = [
    { id: FIRST, metadata: { projectId: PROJECT }, annotations: { title: "甲", pinned: true, starred: true },
      state: { summary: "摘要 " + FAKE_CSRF_TOKEN, runState: "RUN_STATE_RUNNING", updateTime: "2026-12-01T11:59:00Z" } },
    { id: SECOND, annotations: { title: "同名" }, state: { runState: "RUN_STATE_IDLE" } },
    { id: THIRD, annotations: { title: "同名" } },
  ];
  fixture.workspaces.set(PROJECT, { workspaceUris: ["file:///opt/t4-workspace"] });
}

test("T4 删除预演：返回完整风险与回合数，零删除且 SQLite 只存令牌哈希", async (t) => {
  const { fixture, call, http } = await setup(t, { now: () => BASE_TIME });
  seedTargets(fixture);
  const logs = join(fixture.appDataDir, "brain", FIRST, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const path = join(logs, "transcript.jsonl");
  const transcript = [
    JSON.stringify({ type: "USER_INPUT", content: "第一轮" }),
    JSON.stringify({ type: "GENERIC", content: "USER_INPUT " + "界".repeat(25_000) }),
    "{",
    JSON.stringify({ type: "PLANNER_RESPONSE" }),
    JSON.stringify({ type: "SYSTEM_MESSAGE", content: "第二轮" }),
  ].join("\r\n");
  writeFileSync(path, transcript);

  for (const args of [{}, { conversations: [] }, { conversations: [FIRST, " \t"] }, { conversations: FIRST },
    { conversations: [FIRST], confirmToken: "" }]) {
    await call("delete_conversation", args, "INVALID_ARGUMENT");
  }
  assert.equal((await http("POST", DELETE_PATH, { conversations: [FIRST] }, WRITE_TOKEN)).status, 403);
  assert.equal(fixture.conversationCalls.length, 0);
  await call("delete_conversation", { conversations: [FIRST, "同名"] }, "AMBIGUOUS_CONVERSATION");
  await call("delete_conversation", { conversations: [FIRST, "不存在"] }, "NOT_FOUND");

  const preview = await call("delete_conversation", { conversations: [SECOND, "5ff1d54f", FIRST.toUpperCase()] });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.ttlSeconds, 120);
  const token = String(preview.confirmToken);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(preview.nextStep, spec.templates["`delete_conversation` (Dry-Run 预演)"].replace("{{ttlSeconds}}", "120"));
  assert.deepEqual(preview.targets, [
    { id: SECOND, title: "同名", summary: "", projectId: OUTSIDE, workspacePaths: [], runState: "RUN_STATE_IDLE",
      updateTime: null, turnCount: 0, risks: [] },
    { id: FIRST, title: "甲", summary: "摘要 [REDACTED]", projectId: PROJECT,
      workspacePaths: ["/opt/t4-workspace"], runState: "RUN_STATE_RUNNING", updateTime: "2026-12-01T11:59:00Z",
      turnCount: 2, risks: ["running", "pinned", "starred"] },
  ]);
  assert.deepEqual(fixture.conversations.map(({ id }) => id), [FIRST, SECOND, THIRD]);
  assert.ok(!fixture.conversationCalls.some(({ method }) => method === "DeleteConversation"));
  assert.equal(readFileSync(path, "utf8"), transcript);

  readSqlite(fixture.pluginDataDir, (db) => {
    const [row] = db.prepare("SELECT * FROM dry_run_tokens").all();
    assert.ok(row);
    assert.equal(row.token_hash, createHash("sha256").update(token).digest("hex"));
    assert.doesNotMatch(JSON.stringify(row), new RegExp(token));
    assert.equal(row.target_ids_json, JSON.stringify([SECOND, FIRST]));
    assert.equal(row.expires_at, "2026-12-01T12:02:00.000Z");
    assert.equal(row.consumed_at, null);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs").get()?.n, 0);
  });
});

test("T4 删除确认：拒绝过期、伪造及集合变化；并发仅一次删除并持久化审计", async (t) => {
  let now = BASE_TIME;
  const { fixture, call, http } = await setup(t, { now: () => now });
  seedTargets(fixture);
  const conversations = [FIRST, SECOND];
  const expired = await call("delete_conversation", { conversations });
  now += 120_001;
  await call("delete_conversation", { conversations, confirmToken: expired.confirmToken }, "DRY_RUN_TOKEN_EXPIRED");
  const { confirmToken } = await call("delete_conversation", { conversations });
  assert.notEqual(confirmToken, expired.confirmToken);
  assert.equal(readSqlite(fixture.pluginDataDir, (db) => db.prepare("SELECT COUNT(*) AS n FROM dry_run_tokens").get()?.n),
    1, "签发时回收过期记录");

  for (const changed of [[FIRST], [FIRST, SECOND, THIRD], [FIRST, THIRD]]) {
    await call("delete_conversation", { conversations: changed, confirmToken }, "DRY_RUN_TARGET_MISMATCH");
  }
  await call("delete_conversation", { conversations, confirmToken: "forged" }, "DRY_RUN_TOKEN_NOT_FOUND");
  await call("delete_conversation", { conversations: [FIRST, "不存在"], confirmToken }, "NOT_FOUND");
  assert.equal((await http("POST", DELETE_PATH, { conversations, confirmToken }, WRITE_TOKEN)).status, 403);
  assert.ok(!fixture.conversationCalls.some(({ method }) => method === "DeleteConversation"));

  const reversed = { conversations: [SECOND, FIRST, FIRST.toUpperCase()], confirmToken };
  const responses = await Promise.all([http("POST", DELETE_PATH, reversed), http("POST", DELETE_PATH, reversed)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const detail = { deletedIds: [SECOND, FIRST] };
  assert.deepEqual(responses.find(({ status }) => status === 200)?.json, { dryRun: false, ...detail });
  assert.equal(responses.find(({ status }) => status === 409)?.json.code, "DRY_RUN_TOKEN_CONSUMED");
  await call("delete_conversation", { conversations, confirmToken }, "DRY_RUN_TOKEN_CONSUMED");
  await assert.rejects(fixture.realHost.callConversationService("GetConversation", { conversationId: FIRST }), { status: 404 });
  assert.deepEqual(fixture.conversations.map(({ id }) => id), [THIRD]);
  assert.deepEqual(fixture.conversationCalls.filter(({ method }) => method === "DeleteConversation").map(({ body }) => body), [
    { conversationId: SECOND }, { conversationId: FIRST },
  ]);
  const state = new GatewayDatabase(fixture.pluginDataDir);
  try {
    const audit = state.listAuditLogs();
    assert.equal(audit.length, 2);
    assert.deepEqual(audit[0], {
      id: 2, action: "delete_conversation", actorConversationId: null,
      targetIds: [SECOND, FIRST], createdAt: audit[0].createdAt,
      detail: { phase: "result", intentAuditId: 1, ...detail,
        outcomes: [SECOND, FIRST].map((id) => ({ id, status: "deleted" })) },
    });
    assert.deepEqual(audit[1], { id: 1, action: "delete_conversation", actorConversationId: null,
      targetIds: [SECOND, FIRST], createdAt: new Date(now).toISOString(), detail: { phase: "intent", status: "in_progress" } });
    assert.ok(Number.isFinite(Date.parse(audit[0].createdAt)));
    state.appendAuditLog({ action: "other", actorConversationId: THIRD, targetIds: [], detail: {} });
    assert.deepEqual(state.listAuditLogs({ action: "delete_conversation" }), audit);
    assert.deepEqual(state.listAuditLogs({ limit: 1 }).map(({ action, actorConversationId }) => ({ action, actorConversationId })),
      [{ action: "other", actorConversationId: THIRD }]);
  } finally {
    state.close();
  }
  assert.equal(readSqlite(fixture.pluginDataDir, (db) => db.prepare("SELECT consumed_at FROM dry_run_tokens").get()?.consumed_at),
    new Date(now).toISOString());
});

test("T4 删除批次：宿主拒绝单个目标时继续，回传并审计各目标结果", async (t) => {
  const { fixture, call } = await setup(t);
  seedTargets(fixture);
  fixture.deleteFailureIds.add(FIRST);
  const conversations = [FIRST, SECOND];
  const { confirmToken } = await call("delete_conversation", { conversations });
  const result = await call("delete_conversation", { conversations, confirmToken });
  assert.deepEqual(result, {
    dryRun: false, deletedIds: [SECOND], failed: [{ id: FIRST, error: "删除 Conversation 失败（HTTP 503）" }],
  });
  assert.deepEqual(fixture.conversations.map(({ id }) => id), [FIRST, THIRD]);
  await call("delete_conversation", { conversations, confirmToken }, "DRY_RUN_TOKEN_CONSUMED");
  readSqlite(fixture.pluginDataDir, (db) => {
    const log = db.prepare("SELECT target_ids_json, detail_json FROM audit_logs WHERE action = 'delete_conversation' ORDER BY id DESC").get();
    assert.deepEqual(JSON.parse(String(log?.target_ids_json)), conversations);
    assert.deepEqual(JSON.parse(String(log?.detail_json)), { phase: "result", intentAuditId: 1,
      deletedIds: result.deletedIds, failed: result.failed,
      outcomes: [{ id: FIRST, status: "failed", error: "删除 Conversation 失败（HTTP 503）" }, { id: SECOND, status: "deleted" }] });
  });
});

test("删除确认在等待 SQLite 写锁期间跨过 120 秒时，令牌不消费、不触发删除", async (t) => {
  const shared = new Int32Array(new SharedArrayBuffer(8));
  const { fixture, call } = await setup(t, { now: () => BASE_TIME + Atomics.load(shared, 1) });
  seedTargets(fixture);
  const conversations = [FIRST];
  const { confirmToken } = await call("delete_conversation", { conversations });
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const { path, clock } = workerData;
    const db = new DatabaseSync(path);
    db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked');
    if (Atomics.wait(clock, 0, 0, 4000) !== 'timed-out') {
      Atomics.wait(clock, 0, 1, 150);
      Atomics.store(clock, 1, 120000);
    }
    db.exec('COMMIT');
    db.close();
  `, { eval: true, workerData: { path: join(fixture.pluginDataDir, "gateway.sqlite"), clock: shared } });
  t.after(async () => { await worker.terminate(); });
  await once(worker, "message");
  const original = fixture.host.callConversationService;
  fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
    const response = await original<TReq, TRes>(method, body, signal);
    if (method === "GetConversation") {
      Atomics.store(shared, 0, 1);
      Atomics.notify(shared, 0);
    }
    return response;
  };
  await call("delete_conversation", { conversations, confirmToken }, "DRY_RUN_TOKEN_EXPIRED");
  assert.equal(Atomics.load(shared, 1), 120_000);
  assert.ok(!fixture.conversationCalls.some(({ method }) => method === "DeleteConversation"));
  assert.equal(readSqlite(fixture.pluginDataDir, (db) => db.prepare("SELECT consumed_at FROM dry_run_tokens").get()?.consumed_at), null);
  assert.equal(readSqlite(fixture.pluginDataDir, (db) => db.prepare("SELECT count(*) AS n FROM audit_logs").get()?.n), 0);
});

test("宿主删除中途断连时，调用前已有持久化删除意图，未确认目标记 unknown", async (t) => {
  const { fixture, call } = await setup(t);
  seedTargets(fixture);
  const original = fixture.host.callConversationService;
  let observed: unknown;
  fixture.host.callConversationService = async (method, body, signal) => {
    if (method === "DeleteConversation") {
      observed = readSqlite(fixture.pluginDataDir, (db) => {
        const intent = db.prepare("SELECT detail_json FROM audit_logs").get();
        return [db.prepare("SELECT consumed_at FROM dry_run_tokens").get()?.consumed_at !== null,
          intent ? JSON.parse(String(intent.detail_json)) : undefined];
      });
      throw new Error("连接在宿主确认前断开");
    }
    return original(method, body, signal);
  };
  const conversations = [FIRST];
  const { confirmToken } = await call("delete_conversation", { conversations });
  await call("delete_conversation", { conversations, confirmToken });
  assert.deepEqual(observed, [true, { phase: "intent", status: "in_progress" }]);
  readSqlite(fixture.pluginDataDir, (db) => {
    const latest = db.prepare("SELECT detail_json FROM audit_logs ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(String(latest?.detail_json)).outcomes, [{ id: FIRST, status: "unknown", error: "删除 Conversation 失败" }]);
  });
});

for (const releaseAfterMs of [200, undefined]) {
  test(releaseAfterMs
    ? "宿主删除后短暂争锁：终态审计重试成功，删除不重放"
    : "宿主删除后争锁超时：MCP 返回实际结果和可追溯的意图审计 ID", async (t) => {
    const warnings: string[] = [];
    const { fixture, call } = await setup(t, { logger: (line) => warnings.push(line) });
    seedTargets(fixture);
    fixture.deleteFailureIds.add(FIRST);
    const conversations = [FIRST, SECOND];
    const { confirmToken } = await call("delete_conversation", { conversations });
    const lock = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"));
    const original = fixture.host.callConversationService;
    let release: NodeJS.Timeout | undefined;
    fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
      const response = await original<TReq, TRes>(method, body, signal);
      if (method === "DeleteConversation" && (body as { conversationId?: string }).conversationId === SECOND) {
        lock.exec("BEGIN IMMEDIATE");
        if (releaseAfterMs) release = setTimeout(() => lock.exec("COMMIT"), releaseAfterMs);
      }
      return response;
    };
    try {
      const result = await call("delete_conversation", { conversations, confirmToken });
      const detail = { deletedIds: [SECOND], failed: [{ id: FIRST, error: "删除 Conversation 失败（HTTP 503）" }] };
      assert.deepEqual(result, { ...detail, dryRun: false, ...(!releaseAfterMs && { auditPendingId: 1 }) });
      assert.deepEqual(fixture.conversationCalls.filter(({ method }) => method === "DeleteConversation").map(({ body }) => body),
        [{ conversationId: FIRST }, { conversationId: SECOND }]);
      readSqlite(fixture.pluginDataDir, (db) => {
        const audits = db.prepare("SELECT id, detail_json FROM audit_logs ORDER BY id").all()
          .map(({ id, detail_json }) => ({ id, ...JSON.parse(String(detail_json)) }));
        assert.deepEqual(audits[0], { id: 1, phase: "intent", status: "in_progress" });
        if (releaseAfterMs) {
          assert.equal(audits.length, 2);
          assert.deepEqual(audits[1], { id: 2, phase: "result", intentAuditId: 1, ...detail, outcomes: [
            { ...detail.failed[0], status: "failed" }, { id: SECOND, status: "deleted" },
          ] });
        } else {
          assert.equal(audits.length, 1);
          assert.equal(audits[0].id, result.auditPendingId);
          assert.ok(warnings.some((line) => /audit.*1/i.test(line)));
          assertNoCsrf(warnings.join("\n"));
        }
      });
    } finally {
      clearTimeout(release);
      lock.close();
    }
  });
}

test("停机等待已开始的删除终态审计落盘，绝不重放宿主删除", async (t) => {
  const { fixture, gateway, call, http } = await setup(t, { shutdownTimeoutMs: 5 });
  seedTargets(fixture);
  const conversations = [FIRST];
  const { confirmToken } = await call("delete_conversation", { conversations });
  const lock = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"));
  const deleted = Promise.withResolvers<void>();
  const original = fixture.host.callConversationService;
  fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
    const response = await original<TReq, TRes>(method, body, signal);
    if (method === "DeleteConversation") {
      lock.exec("BEGIN IMMEDIATE");
      deleted.resolve();
    }
    return response;
  };
  const confirmed = http("POST", DELETE_PATH, { conversations, confirmToken }).catch(() => undefined);
  try {
    await Promise.race([deleted.promise, confirmed.then(() => { throw new Error("删除请求未进入终态阶段"); })]);
    const release = delay(340).then(() => lock.exec("COMMIT"));
    await delay(14);
    assert.ok(!fixture.conversations.some(({ id }) => id === FIRST));
    const auditAfterShutdown = gateway.close().then(() => readSqlite(fixture.pluginDataDir, (db) =>
      db.prepare("SELECT detail_json FROM audit_logs ORDER BY id").all()
        .map(({ detail_json }) => JSON.parse(String(detail_json)))));
    const [audits] = await Promise.all([auditAfterShutdown, release, confirmed]);
    assert.deepEqual(audits, [
      { phase: "intent", status: "in_progress" },
      { phase: "result", intentAuditId: 1, deletedIds: [FIRST], outcomes: [{ id: FIRST, status: "deleted" }] },
    ]);
    assert.equal(fixture.conversationCalls.filter(({ method }) => method === "DeleteConversation").length, 1);
  } finally {
    lock.close();
  }
});

test("R4-I1 客户端断开且宿主删除挂起时，停机关库前保存全部结果", { timeout: 6_000 }, async (t) => {
  const { fixture, gateway, call } = await setup(t, { shutdownTimeoutMs: 5 });
  seedTargets(fixture);
  const conversations = [FIRST, SECOND, THIRD];
  const { confirmToken } = await call("delete_conversation", { conversations });
  const entered = Promise.withResolvers<void>();
  const hanging = Promise.withResolvers<void>();
  const submitted: string[] = [];
  const original = fixture.host.callConversationService;
  fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
    if (method === "DeleteConversation") {
      const id = (body as { conversationId: string }).conversationId;
      submitted.push(id);
      if (id === SECOND) {
        entered.resolve();
        await hanging.promise; // 模拟宿主既未确认结果，也不理会取消。
        return {} as TRes;
      }
    }
    return original<TReq, TRes>(method, body, signal);
  };

  const body = JSON.stringify({ conversations, confirmToken });
  const req = request({
    hostname: gateway.handshake.host, port: gateway.handshake.port, method: "POST", path: DELETE_PATH, agent: false,
    headers: { Authorization: "Bearer " + gateway.handshake.token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
  });
  req.on("error", () => {});
  const disconnected = new Promise<void>((resolve) => req.once("close", resolve));
  const auditRows = () => readSqlite(fixture.pluginDataDir, (db) =>
    db.prepare("SELECT detail_json FROM audit_logs ORDER BY id").all().map(({ detail_json }) => JSON.parse(String(detail_json))));
  req.end(body);
  try {
    await entered.promise;
    assert.deepEqual(auditRows(), [{ phase: "intent", status: "in_progress" }]);
    assert.ok(readSqlite(fixture.pluginDataDir, (db) => db.prepare("SELECT consumed_at FROM dry_run_tokens").get()?.consumed_at));
    req.destroy();
    await disconnected;
    await gateway.close();
    const failed = [SECOND, THIRD].map((id) => ({ id, error: "删除 Conversation 失败" }));
    assert.deepEqual(auditRows(), [
      { phase: "intent", status: "in_progress" },
      { phase: "result", intentAuditId: 1, deletedIds: [FIRST], failed, outcomes: [
        { id: FIRST, status: "deleted" },
        ...failed.map((entry) => ({ ...entry, status: "unknown" })),
      ] },
    ]);
    assert.deepEqual(submitted, [FIRST, SECOND], "不重放已发出的删除，也不发出取消后的目标");
  } finally {
    req.destroy();
    hanging.resolve();
  }
});

test("T4 MCP 三工具 description 与参数短注逐字匹配文案契约", async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  assertNoCsrf(JSON.stringify(tools));
  for (const [name, keys] of [
    ["create_conversation", ["project", "model"]], ["update_conversation", ["conversation"]], ["delete_conversation", ["confirmToken"]],
  ] as const) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool);
    assert.equal(tool.description, spec.descriptions[name]);
    const schema = tool.inputSchema.properties as Record<string, { description?: string }>;
    const described = Object.entries(schema).filter(([, value]) => value.description !== undefined);
    assert.deepEqual(Object.fromEntries(described.map(([key, value]) => [key, value.description])),
      Object.fromEntries(keys.map((key) => [key, spec.parameters[key]])));
  }
});

test("T4 GatewayClient 不重放断线前可能已执行的创建，下一次调用使用新握手", async (t) => {
  const fixture = await createFakeAntigravityHost();
  let replacement: RunningGateway | undefined;
  let serverError: unknown;
  const original = createServer((req, res) => {
    req.once("end", () => {
      void (async () => {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v1/conversations");
        // 模拟旧 Gateway 已通知 LS，但未成功把 HTTP 结果返回给客户端。
        await fixture.realHost.callConversationService("CreateConversation", { model: "flash", prompt: [{ text: "第一条" }] });
        publishHandshake(fixture.pluginDataDir, replacement!.handshake);
      })().catch((error: unknown) => { serverError = error; }).finally(() => res.destroy());
    });
    req.resume();
  });
  t.after(async () => {
    try {
      await new Promise<void>((resolve) => original.close(() => resolve()));
      await replacement?.close();
    } finally {
      await fixture.close();
    }
  });
  replacement = await startGateway({ pluginDataDir: fixture.pluginDataDir, host: fixture.host });
  original.listen(0, "127.0.0.1");
  await once(original, "listening");
  const address = original.address();
  assert.ok(address && typeof address !== "string");
  publishHandshake(fixture.pluginDataDir, { ...replacement.handshake, port: address.port, token: "old-t4-gateway" });
  const client = new GatewayClient(fixture.pluginDataDir);
  await assert.rejects(client.createConversation({ prompt: "第一条" }), { message: /Gateway unavailable/ });
  assert.equal(serverError, undefined);
  assert.equal(fixture.conversations.length, 1);
  const created = await client.createConversation({ prompt: "第二条" });
  assert.equal(fixture.conversations.length, 2);
  assert.equal(created.id, fixture.conversations.at(-1)?.id);
});
