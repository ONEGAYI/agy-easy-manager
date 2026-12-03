import assert from "node:assert/strict";
import fs, { mkdirSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hasInitializedTurnPrefix, parseTranscriptTurns, readMessageView, readTranscriptTurns } from "#app/domain/message-view";
import { startGateway, type RunningGateway } from "#app/gateway/server";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, createFixtureDirectories, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const TOOL = "read_conversation_messages";
const TARGET = "5ff1d54f-1234-4567-89ab-cdef01234567";
const PROJECT = "acbd1234-5678-4012-9234-56789abcdef0";
const OTHER_PROJECT = "9a6b1234-5678-4012-9234-56789abcdef0";
const EMPTY = "25901234-5678-4012-9234-56789abcdef0";
const NO_STEPS = "20ab1234-5678-4012-9234-56789abcdef0";
const ABSENT = "8ad41234-5678-4012-9234-56789abcdef0";
const TITLE = "跨项目的调试记录";
const at = (step: number) => new Date(Date.UTC(2026, 11, 3, 1, 0, step)).toISOString();
const masked = (value: string) => value.replaceAll(FAKE_CSRF_TOKEN, "[REDACTED]");

function makeTranscript() {
  const compact: string[] = [];
  const full: string[] = [];
  const outline = [];
  const turns = [];
  let drillIndex = -1;
  function add(fields: Record<string, unknown>, short?: Record<string, unknown>, compactOnly = false) {
    const step_index = compact.length;
    const row = { step_index, created_at: at(step_index), status: "DONE", ...fields };
    compact.push(JSON.stringify({ ...row, ...short }));
    if (!compactOnly) full.push(short ? `  ${JSON.stringify(row)} ` : JSON.stringify(row));
    return step_index;
  }
  add({ source: "SYSTEM", type: "CHECKPOINT" });
  add({ source: "SYSTEM", type: "USER_INPUT", content: "不是真正的人类输入" });
  for (let turnIndex = 1; turnIndex <= 9; turnIndex++) {
    const inputKind = turnIndex % 3 === 0 ? "system" : "user";
    const inputPreview = turnIndex === 2 ? "包含 OldNeedle 42 的历史输入。"
      : turnIndex === 9 ? `预算🙂${FAKE_CSRF_TOKEN}。` : `输入 ${turnIndex}。`;
    const input = `${inputPreview}\n请求细节 ${turnIndex}`;
    const start = add({
      source: inputKind === "user" ? "USER_EXPLICIT" : "SYSTEM",
      type: inputKind === "user" ? "USER_INPUT" : "SYSTEM_MESSAGE",
      content: input,
    });
    add({ source: "MODEL", type: "PLANNER_RESPONSE", model: "planner-early", content: "不是最后回复" });
    const errorSteps: number[] = [];
    for (let i = 0; i < 12; i++) {
      add({
        source: "MODEL", type: "PLANNER_RESPONSE", model: "planner-late",
        content: "NEVER A FINAL REPLY", thinking: `THINKING_ONLY ${turnIndex}/${i} ${FAKE_CSRF_TOKEN}`,
        tool_calls: [
          { name: "read_file", args: { path: "TOOL_ARGS_ONLY" } },
          ...(i === 0 ? [{ name: "search", args: {} }] : []),
        ],
      });
      const generic = {
        source: "SYSTEM", type: "GENERIC", content: `GENERIC_ONLY🙂${FAKE_CSRF_TOKEN} ${"工具原始输出 ".repeat(750)}`,
      };
      if (turnIndex === 8 && i === 0) {
        drillIndex = add(generic, { content: "GENERIC_ONLY…", truncated_fields: ["content"] });
      } else if (turnIndex === 6 && i === 1) {
        errorSteps.push(add({ ...generic, status: "CORTEX_STEP_STATUS_FAILED" }));
      } else {
        add(generic);
      }
    }
    if (turnIndex === 3) errorSteps.push(add({ source: "SYSTEM", type: "ERROR_MESSAGE", error: "工具执行失败" }));
    const finalReplyPreview = `结论 ${turnIndex}。`;
    const finalReply = finalReplyPreview + (turnIndex === 1 ? "长".repeat(12_010)
      : turnIndex === 7 ? "\nFINAL_MATCH 73" : "\n回复细节");
    const model = turnIndex === 4 ? "planner-late" : "planner-final";
    const finalReplyStepIndex = add({
      source: "MODEL", type: "PLANNER_RESPONSE", content: finalReply, thinking: "THINKING_ONLY",
      ...(turnIndex !== 4 && { model }),
      ...(turnIndex % 2 === 0 && { tool_calls: [] }),
    });
    const end = add({ source: "SYSTEM", type: "CHECKPOINT" }, undefined, turnIndex === 9);
    const common = { turnIndex, stepRange: [start, end], startedAt: at(start), model, inputKind,
      hasError: errorSteps.length > 0, errorSteps };
    outline.push({ ...common, endedAt: at(end), inputPreview: masked(inputPreview), toolCallCount: 13, finalReplyPreview });
    turns.push({ ...common, input: masked(input), toolNames: ["read_file", "search"], finalReply, finalReplyStepIndex });
  }
  return { compact, full, outline, turns, drillIndex };
}

function writeTranscripts(appDataDir: string, id: string, compact: string[], full?: string[]) {
  const dir = join(appDataDir, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript.jsonl"), compact.join("\n"));
  if (full) writeFileSync(join(dir, "transcript_full.jsonl"), full.join("\r\n"));
}

test("T3 通过 Stdio MCP 与真实 Gateway 读取跨 Project 的三层 Message View", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const client = new Client({ name: "t3-message-view-contract", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  const stderr: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  let gateway: RunningGateway | undefined;
  t.after(async () => {
    try {
      await client.close();
      assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
    } finally {
      try {
        await gateway?.close();
      } finally {
        await fixture.close();
      }
    }
  });

  const data = makeTranscript();
  assert.ok(data.compact.length > 200 && data.full.length > 200);
  fixture.conversations = [
    { id: EMPTY, projectId: OTHER_PROJECT, annotations: { title: "尚未初始化" } },
    { id: TARGET, metadata: { projectId: PROJECT }, annotations: { title: TITLE } },
    { id: NO_STEPS, projectId: PROJECT },
  ];
  fixture.workspaces.set(PROJECT, { workspaceUris: ["file:///D:/T3/remote"] });
  writeTranscripts(fixture.appDataDir, TARGET, [...data.compact, '{"step_index":999'], data.full);
  writeTranscripts(fixture.appDataDir, NO_STEPS, ["", "{not-json", '{"type":"CHECKPOINT"}']);
  const readToken = "t3/reader";
  const writeToken = "t3-writer";
  const live = gateway = await startGateway({
    pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN,
    scopedTokens: [{ token: readToken, scopes: ["read"] }, { token: writeToken, scopes: ["write"] }],
  });
  const spec = readAgentCopySpec();
  const next = (branch: string, values: Record<string, number | string> = { id: TARGET }) =>
    spec.templates[branch].replace(/\{\{(\w+)\}\}/g, (_match, key) => String(values[key]));
  const header = { conversationId: TARGET, projectId: PROJECT, workspacePaths: ["D:\\T3\\remote"], totalTurns: 9 };
  const turnsNext = next('`read_conversation_messages` (`turns`, 未截断)');
  const truncatedNext = next('`read_conversation_messages` (`turns`, 已截断)');
  await client.connect(transport);
  assert.ok(transport.pid && transport.pid !== process.pid);
  const call = async (params: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: TOOL, arguments: { conversation: TARGET, ...params } });
    assertNoCsrf(JSON.stringify(result));
    assert.ok(result.structuredContent, JSON.stringify(result));
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    return { isError: result.isError, payload: result.structuredContent as Record<string, unknown> };
  };
  const read = async (params?: Record<string, unknown>) => {
    const { isError, payload } = await call(params);
    assert.notEqual(isError, true, JSON.stringify(payload));
    return payload;
  };

  await t.test("工具说明、四条参数短注和按需手册逐字匹配事实源", async () => {
    const { tools } = await client.listTools();
    assertNoCsrf(JSON.stringify(tools));
    const tool = tools.find(({ name }) => name === TOOL);
    assert.ok(tool);
    assert.equal(tool.description, spec.descriptions[TOOL]);
    assert.deepEqual(tool.inputSchema.required, ["conversation"]);
    assert.deepEqual(Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {})
      .flatMap(([name, field]) => typeof field === "object" && field !== null && "description" in field
        ? [[name, field.description]] : [])), {
      conversation: spec.parameters.conversation, mode: spec.parameters[`${TOOL}.mode`],
      query: spec.parameters.query, matchMode: spec.parameters.matchMode,
    });
    const manual = await client.callTool({ name: "help", arguments: { tool: TOOL } });
    assertNoCsrf(JSON.stringify(manual));
    assert.deepEqual(manual.content, [{ type: "text", text: spec.manuals[TOOL] }]);
  });

  await t.test("outline 汇总回合、折叠工具、错误与时间，三种非 UUID 寻址与 UUID 等价", async () => {
    const expected = { ...header, turns: data.outline, nextStep: next('`read_conversation_messages` (`outline`)') };
    assert.deepEqual(await read(), expected);
    for (const conversation of [TARGET.slice(0, 8), TITLE, `@[conversation] ${TITLE} (${TARGET})`]) {
      assert.deepEqual(await read({ conversation, mode: "outline" }), expected);
    }
  });

  await t.test("turns 只保留对话正文与工具名，支持 tail、闭区间及正文搜索", async () => {
    const check = async (params: Record<string, unknown>, expected: typeof data.turns) => {
      const result = await read({ mode: "turns", ...params });
      assert.doesNotMatch(JSON.stringify(result), /THINKING_ONLY|GENERIC_ONLY|TOOL_ARGS_ONLY|NEVER A FINAL REPLY/);
      assert.deepEqual(result, { ...header, turns: expected, truncated: false, nextStep: turnsNext });
    };
    await check({}, data.turns.slice(-5));
    await check({ tail: 2 }, data.turns.slice(-2));
    await check({ turnRange: [3, 6], tail: 1 }, data.turns.slice(2, 6));
    await check({ query: "oldneedle", matchMode: "substring" }, [data.turns[1]]);
    await check({ turnRange: [4, 9], query: "FINAL_MATCH\\s+7[0-9]$", matchMode: "regex" }, [data.turns[6]]);
    await check({ turnRange: [4, 9], query: "OldNeedle" }, []);
    await check({ query: "GENERIC_ONLY" }, []);
  });

  await t.test("turns 在脱敏后按字符预算截断，保留可钻取的步号", async () => {
    const result = await read({ mode: "turns", turnRange: [9, 9], maxChars: 5 });
    assert.deepEqual(result, { ...header, truncated: true, nextStep: truncatedNext, turns: [
      { ...data.turns[8], input: "预算🙂[R", finalReply: "" },
    ] });
    const { turns, truncated, nextStep } = await read({ mode: "turns", turnRange: [1, 1] });
    const [long] = turns as typeof data.turns;
    assert.equal([...long.input, ...long.finalReply].length, 12_000);
    assert.equal(long.finalReplyStepIndex, data.turns[0].finalReplyStepIndex);
    assert.equal(truncated, true);
    assert.equal(nextStep, truncatedNext);
    const two = await read({ mode: "turns", turnRange: [7, 8], maxChars: 40 });
    const body = (two.turns as typeof data.turns).flatMap(({ input, finalReply }) => [...input, ...finalReply]);
    assert.equal(body.length, 40);
    assert.equal(two.truncated, true);
  });

  await t.test("step 优先取完整原文，脱敏后分页，完整文件缺步时回退", async () => {
    const raw = data.full[data.drillIndex];
    const chars = [...masked(raw)];
    const limit = [...raw.slice(0, raw.indexOf(FAKE_CSRF_TOKEN))].length + 4;
    const args = { mode: "step", stepIndex: data.drillIndex, limit };
    const identity = { conversationId: TARGET, projectId: PROJECT, stepIndex: data.drillIndex,
      sourceFile: "transcript_full.jsonl", totalChars: chars.length };
    assert.deepEqual(await read(args), { ...identity, offset: 0, limit, content: chars.slice(0, limit).join(""),
      hasMore: true, nextOffset: limit,
      nextStep: next('`read_conversation_messages` (`step`, 有剩余分片)', { nextOffset: limit }),
    });
    assert.deepEqual(await read({ ...args, offset: limit, limit: 32_000 }), { ...identity,
      offset: limit, limit: 32_000, content: chars.slice(limit).join(""), hasMore: false,
    });
    const index = data.full.length;
    assert.deepEqual(await read({ mode: "step", stepIndex: index }), {
      conversationId: TARGET, projectId: PROJECT, stepIndex: index, sourceFile: "transcript.jsonl",
      totalChars: data.compact[index].length, offset: 0, limit: 4_000, content: data.compact[index], hasMore: false,
    });
  });

  await t.test("L2 跨页前遮蔽转义凭证，逐字保留大整数和原始 JSON 格式", async () => {
    const token = live.handshake.token;
    const escape = (secret: string) => [...secret].map((char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("");
    const prefix = String.raw`  { "step_index" : 900, "type" : "GENERIC", "large": 9007199254740993, "precise": 1.2300e+02, "kept": "\u672a\/x", "on": true, `;
    const row = prefix + `"content": ["${escape(FAKE_CSRF_TOKEN)}", { "${escape(token)}": "${escape(token)}" }], `
      + `"nested" : { "${escape(FAKE_CSRF_TOKEN)}":"${escape(token)}" }, "scoped": "${readToken.replaceAll("/", "\\/")}" } \t `;
    const expected = prefix + '"content": ["[REDACTED]", { "[REDACTED]": "[REDACTED]" }], '
      + '"nested" : { "[REDACTED]":"[REDACTED]" }, "scoped": "[REDACTED]" } \t ';
    writeTranscripts(fixture.appDataDir, TARGET, data.compact, [...data.full, row]);
    let content = "", offset = 0;
    for (;;) {
      const page = await read({ mode: "step", stepIndex: 900, offset, limit: 11 });
      content += page.content;
      if (!page.hasMore) {
        assert.equal(page.totalChars, [...content].length);
        break;
      }
      assert.equal(page.nextOffset, offset += 11);
    }
    assert.match(content, /"large": 9007199254740993\b/, "大整数不能经浮点数重序列化");
    assert.ok(content === expected, "分页拼接仅允许改动命中凭证的字符串字面量");
    const malformed = `{"step_index":901,"type":"GENERIC","content":"${escape(FAKE_CSRF_TOKEN)} / ${token}`;
    writeTranscripts(fixture.appDataDir, TARGET, data.compact, [...data.full, row, malformed]);
    assert.equal((await read({ mode: "step", stepIndex: 901 })).content,
      '{"step_index":901,"type":"GENERIC","content":"[REDACTED] / [REDACTED]');
  });

  await t.test("零轮、无有效步骤、未知会话与不存在的步号均报告 NOT_FOUND", async () => {
    for (const args of [{ conversation: EMPTY }, { conversation: NO_STEPS }, { conversation: EMPTY, mode: "step", stepIndex: 0 }]) {
      const { isError, payload } = await call(args);
      assert.equal(isError, true);
      assert.equal(payload.code, "NOT_FOUND");
      assert.match(String(payload.error), /尚无.*转录|无有效.*转录|未初始化/);
    }
    for (const args of [{ conversation: ABSENT }, { mode: "step", stepIndex: 10_000 }]) {
      const { isError, payload } = await call(args);
      assert.equal(isError, true);
      assert.equal(payload.code, "NOT_FOUND");
      assert.match(String(payload.error), /未找到/);
    }
  });

  await t.test("非法参数和无效正则返回锁定 nextStep；HTTP 强制 read scope 与 64 KiB 上限", async () => {
    const invalid = { error: "参数无效", code: "INVALID_ARGUMENT", nextStep: next("参数校验错误兜底", { toolName: TOOL }) };
    for (const args of [
      { conversation: " " }, { mode: "raw" }, { mode: "step" }, { mode: "step", stepIndex: -1 },
      { mode: "step", stepIndex: 0, offset: -1 }, { mode: "step", stepIndex: 0, limit: 32_001 },
      { mode: "turns", turnRange: [4, 2] }, { mode: "turns", turnRange: [0, 1] }, { mode: "turns", tail: 0 },
      { mode: "turns", maxChars: 0 }, { mode: "turns", query: "[", matchMode: "regex" },
      { mode: "turns", query: "(a+)+$", matchMode: "regex" }, { extra: FAKE_CSRF_TOKEN },
    ]) {
      assert.deepEqual(await call(args), { isError: true, payload: invalid });
    }
    const post = async (token: string | undefined, args: object) => {
      const response = await fetch(`http://127.0.0.1:${live.handshake.port}/v1/messages/read`, {
        method: "POST", body: JSON.stringify(args),
        headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
      });
      const text = await response.text();
      assertNoCsrf(text);
      return { status: response.status, payload: JSON.parse(text) };
    };
    assert.equal((await post(undefined, { conversation: TARGET })).status, 401);
    assert.equal((await post(writeToken, { conversation: TARGET })).status, 403);
    assert.equal((await post(readToken, { conversation: TARGET })).status, 200);
    const oversized = await post(readToken, { conversation: TARGET, mode: "turns", query: "字".repeat(22_000) });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.payload.code, "INVALID_ARGUMENT");
  });
});

test("T6 可复用未裁剪回合与步号，且读取入口拒绝不安全的 Conversation ID", async (t) => {
  const { appDataDir, remove } = createFixtureDirectories();
  t.after(remove);
  const input = "[Mailbox Envelope]\nmessageId=env-17\n请回复这个信封";
  const rows = [
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: input, created_at: at(0) },
    { step_index: 1, source: "MODEL", type: "SYSTEM_MESSAGE", content: "不是新一轮" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "lookup", args: {} }] },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "信封 env-17 的最终回复", model: "planner", created_at: at(3) },
    { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", content: "仍在等待回复", created_at: at(4) },
    { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", thinking: "未完成草稿" },
  ].map((step) => JSON.stringify(step));
  const expected = [
    { turnIndex: 1, stepRange: [0, 3], startedAt: at(0), endedAt: at(3), model: "planner", inputKind: "system",
      input, toolNames: ["lookup"], toolCallCount: 1, finalReply: "信封 env-17 的最终回复", finalReplyStepIndex: 3,
      hasError: false, errorSteps: [] },
    { turnIndex: 2, stepRange: [4, 5], startedAt: at(4), endedAt: at(4), model: null, inputKind: "user",
      input: "仍在等待回复", toolNames: [], toolCallCount: 0, finalReply: null, finalReplyStepIndex: null,
      hasError: false, errorSteps: [] },
  ];
  assert.deepEqual(await parseTranscriptTurns(rows.join("\r\n")), expected);
  const id = "channel-123";
  writeTranscripts(appDataDir, id, [], rows);
  assert.deepEqual(await readTranscriptTurns(appDataDir, id), expected);
  for (const unsafe of ["..", "../channel-123", "channel-123\\other", "channel-123\n"]) {
    await assert.rejects(readTranscriptTurns(appDataDir, unsafe), { code: "INVALID_ARGUMENT" });
  }
});

test("转录拒绝超大单行与超大文件；L2 命中首行也不能绕过文件上限", async (t) => {
  const { appDataDir, remove } = createFixtureDirectories();
  t.after(remove);
  const row = { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT" };
  writeTranscripts(appDataDir, TARGET, [JSON.stringify({ ...row, content: "界".repeat(1_000_000) })]);
  await assert.rejects(readTranscriptTurns(appDataDir, TARGET), { code: "TRANSCRIPT_LIMIT_EXCEEDED", message: /单行.*上限/ });

  writeTranscripts(appDataDir, TARGET, [JSON.stringify(row)], [JSON.stringify(row), ""]);
  truncateSync(join(appDataDir, "brain", TARGET, ".system_generated", "logs", "transcript_full.jsonl"), 65 * 1024 * 1024);
  const source = {
    appDataDir, redactText: (text: string) => text,
    directory: { resolveConversation: async () => ({
      id: TARGET, projectId: PROJECT, workspacePaths: [], title: "", summary: "", projectAliases: [],
      runState: null, archived: false, pinned: false, starred: false, metadataTags: [], annotationTags: [],
      conversationGroupId: null, updateTime: null,
    }) },
  };
  await assert.rejects(readMessageView({ conversation: TARGET, mode: "step", stepIndex: 0 }, source),
    { code: "TRANSCRIPT_LIMIT_EXCEEDED", message: /文件.*上限/ });
});

test("R5-I3 超长行中的长数字按 JSON.parse 的数值语义判定起轮", async (t) => {
  const { appDataDir, remove } = createFixtureDirectories();
  t.after(remove);
  const zeros = "0".repeat(900);
  const midpoint = "1.00000000000000011102230246251565404236316680908203125";
  const oversized = "x".repeat(2 * 1024 * 1024);
  for (const [literal, initialized] of [
    [`1${zeros}e-900`, true],
    [`1${zeros}e-901`, false],
    [`${midpoint}${zeros}`, true],
    [`${midpoint}${zeros}1`, false],
    [`-1e-${"9".repeat(900)}`, true],
  ] as const) {
    const row = `{"type":"USER_INPUT","source":"USER_EXPLICIT","step_index":${literal}}`;
    assert.equal((await parseTranscriptTurns(row)).length, initialized ? 1 : 0);
    writeTranscripts(appDataDir, TARGET, [row.slice(0, -1) + `,"content":"${oversized}"}`]);
    assert.equal(await hasInitializedTurnPrefix(appDataDir, TARGET), initialized);
  }
});

test("起轮扫描未到 EOF 时传播可重试 I/O 错误，取消也不返回零轮", async (t) => {
  const { appDataDir, remove } = createFixtureDirectories();
  t.after(remove);
  const transcript = join(appDataDir, "brain", TARGET, ".system_generated", "logs", "transcript.jsonl");
  const rows = Array(512).fill('{"step_index":0,"type":"CHECKPOINT"}');
  writeTranscripts(appDataDir, TARGET, rows);
  const original = fs.createReadStream;
  const controller = new AbortController();
  const cancelled = new Error("取消起轮探测");
  let reading: ReturnType<typeof original> | undefined;
  const mock = t.mock.method(fs, "createReadStream", (...[path, options]: Parameters<typeof original>) => {
    if (path !== transcript || !options || typeof options === "string") return original(path, options);
    if (!options.signal) {
      unlinkSync(transcript); // 模拟文件在 stat 成功后、打开前被宿主轮替。
      return original(path, options);
    }
    reading = original(path, { ...options, highWaterMark: 256 });
    reading.once("data", () => controller.abort(cancelled));
    return reading;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(hasInitializedTurnPrefix(appDataDir, TARGET), { code: "GATEWAY_UNAVAILABLE" });
    writeTranscripts(appDataDir, TARGET, rows);
    await assert.rejects(hasInitializedTurnPrefix(appDataDir, TARGET, { signal: controller.signal }), (error) => error === cancelled);
    await t.waitFor(() => assert.equal(reading?.closed, true));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("HTTP 请求断连关闭在读转录流，不继续扫描剩余内容", { timeout: 5_000 }, async (t) => {
  const fixture = await createFakeAntigravityHost();
  t.after(() => fixture.close());
  fixture.conversations = [{ id: TARGET }];
  const line = JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "x".repeat(1000) });
  const raw = (line + "\n").repeat(4_000);
  const transcript = fixture.writeTranscript(TARGET, raw);
  const gateway = await startGateway({ pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN });
  try {
    const original = fs.createReadStream;
    const started = Promise.withResolvers<{ stream: ReturnType<typeof original>; signal?: AbortSignal }>();
    const mock = t.mock.method(fs, "createReadStream", (...[path, options]: Parameters<typeof original>) => {
      if (path !== transcript || !options || typeof options === "string") return original(path, options);
      const stream = original(path, { ...options, highWaterMark: 1_024 });
      started.resolve({ stream, signal: options.signal ?? undefined });
      return stream;
    });
    syncBuiltinESMExports();
    const body = JSON.stringify({ conversation: TARGET });
    const req = request({ hostname: "127.0.0.1", port: gateway.handshake.port, path: "/v1/messages/read", method: "POST", agent: false,
      headers: { Authorization: "Bearer " + gateway.handshake.token, "Content-Length": Buffer.byteLength(body) } });
    req.on("error", () => {});
    req.end(body);
    try {
      const { stream, signal } = await started.promise;
      req.destroy();
      await t.waitFor(() => {
        assert.equal(signal?.aborted, true);
        assert.equal(stream.closed, true);
      }, { timeout: 700 });
      assert.ok(stream.bytesRead < raw.length);
    } finally {
      req.destroy();
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    await gateway.close();
  }
});
