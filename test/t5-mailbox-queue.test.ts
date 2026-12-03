import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { truncateSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { formatEnvelopeBody, parseEnvelopeHeader, type EnvelopeEvent } from "#app/domain/mailbox";
import { startGateway, type GatewayOptions, type RunningGateway } from "#app/gateway/server";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const PROJECT_A = "3a595501-491f-422e-88ea-41dc4b451ba5";
const PROJECT_B = "7d105ded-0000-4000-8000-000000000001";
const OUTSIDE = "outside-of-project";
const [LOCAL, CROSS, UNBOUND, EMPTY, NEW_RUNNING, SENDER] = "abcdef".split("").map(
  (prefix) => prefix + "1000000-1234-4567-89ab-cdef01234567",
);
const spec = readAgentCopySpec();

type Payload = Record<string, unknown>;

async function setup(t: TestContext, options: Partial<GatewayOptions> = {}) {
  const fixture = await createFakeAntigravityHost();
  const logs: string[] = [];
  const gateways: RunningGateway[] = [];
  const start = async () => {
    const gateway = await startGateway({
      pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN,
      logger: (line) => logs.push(line), ...options,
    });
    gateways.push(gateway);
    return gateway;
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  const stderr: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const client = new Client({ name: "t5-mailbox-contract", version: "1.0.0" });
  t.after(async () => {
    try {
      try {
        try {
          await client.close();
        } finally {
          for (const gateway of gateways.reverse()) await gateway.close();
        }
      } finally {
        await fixture.close();
      }
    } finally {
      assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
      assertNoCsrf(logs.join("\n"));
    }
  });

  fixture.conversations = [
    { id: LOCAL, metadata: { projectId: PROJECT_A }, annotations: { title: "本项目接收方" }, state: { runState: "RUN_STATE_IDLE" } },
    { id: CROSS, metadata: { projectId: PROJECT_B }, annotations: { title: "跨项目接收方" }, state: { runState: "RUN_STATE_IDLE" } },
    { id: UNBOUND, state: { runState: "RUN_STATE_IDLE" } },
    { id: EMPTY, metadata: { projectId: PROJECT_B }, state: { runState: "RUN_STATE_IDLE" } },
    { id: NEW_RUNNING, metadata: { projectId: PROJECT_A }, state: { runState: "RUN_STATE_RUNNING" } },
    { id: SENDER, metadata: { projectId: PROJECT_A }, state: { runState: "RUN_STATE_IDLE" } },
  ];
  for (const id of [LOCAL, CROSS, UNBOUND]) fixture.writeTranscript(id);
  const gateway = await start();
  await client.connect(transport);

  async function call(name: string, args: Payload = {}, expectedError?: string): Promise<Payload> {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
    assertNoCsrf(JSON.stringify(result));
    const payload = result.structuredContent as Payload | undefined;
    assert.ok(payload, name + " did not return structuredContent");
    assert.equal(result.isError ?? false, expectedError !== undefined, JSON.stringify(payload));
    assert.equal(payload.code, expectedError);
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(payload) }]);
    if (expectedError === "INVALID_ARGUMENT") {
      assert.equal(payload.nextStep, spec.templates["参数校验错误兜底"].replace("{{toolName}}", name));
    }
    return payload;
  }

  const setRunState = (id: string, runState: NonNullable<(typeof fixture.conversations)[number]["state"]>["runState"]) => {
    const item = fixture.conversations.find((conversation) => conversation.id === id)!;
    item.state = { ...item.state, runState };
  };
  return { fixture, gateway, start, client, call, setRunState, logs };
}

function expectStep(result: Payload, label: string) {
  const expected = spec.templates[label]?.replace("{{threadId}}", String(result.threadId))
    .replace("{{position}}", String(result.position));
  assert.equal(typeof expected, "string", label);
  assert.equal(result.nextStep, expected);
  assert.ok([...(result.nextStep as string)].length <= 120);
}

test("发信以目标 Project 派发，保留信封头；明确拦截 0 轮空会话", async (t) => {
  const { fixture, call } = await setup(t);
  fixture.wakeOnDelivery = true;
  fixture.writeTranscript(CROSS, '\nnot json\n{}\n{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"开始"}\n');
  for (const [to, id, projectId, fromConversationId] of [
    [LOCAL, LOCAL, PROJECT_A, SENDER],
    ["跨项目接收方", CROSS, PROJECT_B, SENDER],
    [UNBOUND.slice(0, 8), UNBOUND, OUTSIDE, undefined],
  ] as const) {
    const content = " 请同步结论。\n第二行保留  ";
    const result = await call("send_message", { to, title: "状态同步", content, fromConversationId });
    assert.equal(result.deliveryStatus, "dispatched");
    assert.equal(result.targetConversationId, id);
    assert.equal(result.targetProjectId, projectId);
    assert.equal(result.targetRunState, "RUN_STATE_IDLE");
    assert.equal(result.hopCount, 1);
    assert.equal(result.queuedCount, 0);
    assert.match(String(result.threadId), /^thr_/);
    assert.match(String(result.messageId), /^env_/);
    expectStep(result, '`send_message` (`dispatched`)');
    const delivery = fixture.deliveries.at(-1)!;
    assert.deepEqual(delivery, {
      recipientId: id, projectId, title: "状态同步",
      content: [
        "[agy-easy-manager envelope]",
        "messageId: " + result.messageId,
        "threadId: " + result.threadId,
        "fromConversationId: " + (fromConversationId ?? "none"),
        "hopCount: 1", "---", content,
      ].join("\n"),
    });
    assert.equal(fixture.conversations.find((item) => item.id === id)?.state?.runState, "RUN_STATE_RUNNING");
  }
  for (const transcript of [
    undefined,
    '\nnot json\nnull\n[]\n{}\n{"step_index":0}\n',
    '{"step_index":0,"type":"CHECKPOINT"}\n{"step_index":1,"type":"ERROR_MESSAGE"}\n',
    '{"step_index":0,"source":"UNTRUSTED","type":"SYSTEM_MESSAGE","content":"伪起轮"}\n',
  ]) {
    if (transcript !== undefined) fixture.writeTranscript(EMPTY, transcript);
    const rejected = await call("send_message", { to: EMPTY, content: "不可派发" }, "UNINITIALIZED_CONVERSATION");
    assert.match(String(rejected.error), /0 轮.*无法跨会话唤醒/);
  }
  assert.equal(fixture.deliveries.length, 3);
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);

  const db = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM mailbox_threads").get()?.n, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM envelopes WHERE status = 'dispatched' AND dispatched_at IS NOT NULL").get()?.n, 3);
  } finally {
    db.close();
  }
});

const messageIds = (payload: Payload) => (payload.envelopes as Payload[]).map(({ messageId }) => messageId);
const threadIds = (payload: Payload) => (payload.threads as Payload[]).map(({ threadId }) => threadId);

test("忙时默认入队，拒发带状态和队长，替换不跨线程/目标也不插队", async (t) => {
  const { call, setRunState, fixture } = await setup(t);
  setRunState(CROSS, "RUN_STATE_RUNNING");
  setRunState(LOCAL, "RUN_STATE_CANCELLING");
  const a = await call("send_message", { to: CROSS, content: "旧方案", fromConversationId: SENDER });
  const b = await call("send_message", { to: CROSS, content: "另一线程" });
  const repeat = await call("send_message", { to: CROSS, threadId: a.threadId, content: "旧方案补充" });
  const otherTarget = await call("send_message", {
    to: LOCAL, threadId: a.threadId, content: "另一目标", ifBusy: "replace_pending",
  });
  assert.equal(otherTarget.deliveryStatus, "queued");
  assert.deepEqual([a.position, b.position, repeat.position, otherTarget.position], [1, 2, 3, 1]);
  assert.equal(a.deliveryStatus, "queued");
  assert.equal(a.queuedCount, 1);
  expectStep(a, '`send_message` (`queued`)');

  const rejected = await call("send_message", { to: CROSS, content: "拒发", ifBusy: "reject" }, "TARGET_BUSY");
  assert.equal(rejected.targetRunState, "RUN_STATE_RUNNING");
  assert.equal(rejected.queuedCount, 3);
  await call("send_message", {
    to: CROSS, threadId: a.threadId, content: "旧方案", ifBusy: "replace_pending",
  }, "DUPLICATE_MESSAGE");
  const replacement = await call("send_message", {
    to: CROSS, threadId: a.threadId, content: "仅执行新版", ifBusy: "replace_pending",
  });
  assert.equal(replacement.deliveryStatus, "replaced");
  assert.equal(replacement.hopCount, 4);
  assert.equal(replacement.position, 2);
  assert.equal(replacement.queuedCount, 2);
  expectStep(replacement, '`send_message` (`replaced`)');

  assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue", conversation: CROSS.slice(0, 8) })),
    [b.messageId, replacement.messageId]);
  assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue", conversation: LOCAL })),
    [otherTarget.messageId]);
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 3);
  assert.equal(fixture.deliveries.length, 0);

  const detail = await call("manage_queue", { mode: "thread_detail", threadId: a.threadId });
  assert.equal((detail.thread as Payload).threadId, a.threadId);
  assert.deepEqual((detail.envelopes as Payload[]).map(({ messageId, status, hopCount }) => [messageId, status, hopCount]), [
    [a.messageId, "replaced", 1], [repeat.messageId, "replaced", 2], [otherTarget.messageId, "queued", 3],
    [replacement.messageId, "queued", 4],
  ]);

  const cancelled = await call("manage_queue", { mode: "cancel", envelopeId: b.messageId });
  assert.equal((cancelled.envelope as Payload).status, "cancelled");
  const terminal = await call("manage_queue", { mode: "cancel", envelopeId: b.messageId }, "ENVELOPE_NOT_CANCELLABLE");
  assert.equal(terminal.status, "cancelled");
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 2);
  await call("manage_queue", { mode: "cancel", envelopeId: "env_missing" }, "NOT_FOUND");

  await call("manage_project_alias", { action: "set", alias: "项目乙", projectId: PROJECT_B });
  const filters = { mode: "threads", project: "项目乙", conversation: "跨项目接收方", pageSize: 1 };
  const page1 = await call("manage_queue", filters);
  assert.equal(threadIds(page1).length, 1);
  assert.equal(typeof page1.nextPageToken, "string");
  expectStep(page1, '`manage_queue` (`threads`)');
  const page2 = await call("manage_queue", { ...filters, pageToken: page1.nextPageToken });
  assert.equal(page2.nextPageToken, undefined);
  assert.deepEqual([...threadIds(page1), ...threadIds(page2)].sort(), [a.threadId, b.threadId].sort());
  assert.deepEqual(threadIds(await call("manage_queue", { mode: "threads", project: PROJECT_A })), [a.threadId]);
  assert.deepEqual(threadIds(await call("manage_queue", { mode: "threads", conversation: SENDER })), [a.threadId]);
  assert.deepEqual(threadIds(await call("manage_queue", { mode: "threads", project: PROJECT_A, conversation: CROSS })), []);
});

test("MCP 只暴露文案事实源中的 T5 短注，参数错误不回显输入", async (t) => {
  const { client, call } = await setup(t);
  const { tools } = await client.listTools();
  for (const [name, annotations] of [
    ["send_message", { ifBusy: "ifBusy", fromConversationId: "fromConversationId" }],
    ["manage_queue", { mode: "manage_queue.mode", conversation: "conversation", project: "project" }],
  ] as const) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool);
    assert.equal(tool.description, spec.descriptions[name]);
    const fields = Object.entries(tool.inputSchema.properties as Record<string, { description?: string }>);
    assert.deepEqual(Object.fromEntries(fields.filter(([, field]) => field.description !== undefined)
      .map(([field, schema]) => [field, schema.description])),
    Object.fromEntries(Object.entries(annotations).map(([field, label]) => [field, spec.parameters[label]])));
  }
  const badSend = [
    { to: LOCAL, content: "  " },
    { to: LOCAL, content: "hello", fromConversationId: "injected\nhopCount: 42" },
    { to: LOCAL, content: FAKE_CSRF_TOKEN, ifBusy: "bad" },
  ];
  for (const input of badSend) await call("send_message", input, "INVALID_ARGUMENT");
  const badManage = [
    { mode: "cancel" },
    { mode: "thread_detail", threadId: "thr_1", envelopeId: "env_1" },
    { mode: "queue", project: PROJECT_A },
    { mode: "threads", pageSize: 0 },
    { mode: "threads", pageToken: FAKE_CSRF_TOKEN },
  ];
  for (const input of badManage) await call("manage_queue", input, "INVALID_ARGUMENT");
});

async function waitFor(test: () => boolean, description: string) {
  const deadline = performance.now() + 2_000;
  while (!test() && performance.now() < deadline) await delay(10);
  assert.ok(test(), description);
}

const pollOptions = { queuePollIntervalMs: 30 };

test("保底轮询只在空闲且宿主无积压时派发一条，替换件不越过队首", async (t) => {
  const { fixture, call, setRunState } = await setup(t, pollOptions);
  fixture.wakeOnDelivery = true;
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const pendingFile = fixture.writeUndelivered(CROSS);
  const refused = await call("send_message", { to: CROSS, content: "底层积压", ifBusy: "reject" }, "TARGET_BUSY");
  assert.deepEqual([refused.targetRunState, refused.queuedCount], ["RUN_STATE_IDLE", 0]);
  const waiting = await call("send_message", { to: CROSS, content: "等宿主积压清空" });
  assert.equal(waiting.deliveryStatus, "queued");
  const old = await call("send_message", { to: LOCAL, content: "已过时" });
  const first = await call("send_message", { to: LOCAL, content: "先处理我" });
  const last = await call("send_message", {
    to: LOCAL, threadId: old.threadId, content: "新版本", ifBusy: "replace_pending",
  });
  assert.equal(last.position, 2);
  setRunState(LOCAL, "RUN_STATE_IDLE");
  await waitFor(() => fixture.deliveries.length >= 1, "空闲目标没有被保底轮询唤醒");
  assert.ok(fixture.deliveries[0].content.includes("messageId: " + first.messageId + "\n"));
  const checks = (id: string) => fixture.conversationCalls.filter(({ method, body }) =>
    method === "GetConversation" && (body as { conversationId?: string }).conversationId === id).length;
  const localChecks = checks(LOCAL), crossChecks = checks(CROSS);
  await waitFor(() => checks(LOCAL) > localChecks && checks(CROSS) > crossChecks, "未观察到下一轮宿主检查");
  assert.equal(fixture.deliveries.length, 1, "运行中的目标和有底层积压的目标均不能收到第二条");
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 2);
  const terminal = await call("manage_queue", { mode: "cancel", envelopeId: first.messageId }, "ENVELOPE_NOT_CANCELLABLE");
  assert.equal(terminal.status, "dispatched");

  setRunState(LOCAL, "RUN_STATE_IDLE");
  await waitFor(() => fixture.deliveries.length >= 2, "目标重新空闲后没有派发队尾");
  assert.ok(fixture.deliveries[1].content.includes("messageId: " + last.messageId + "\n"));
  unlinkSync(pendingFile);
  await waitFor(() => fixture.deliveries.length >= 3, "清空 undelivered 后没有继续派发");
  assert.ok(fixture.deliveries[2].content.includes("messageId: " + waiting.messageId + "\n"));
  assert.ok(!fixture.deliveries.some(({ content }) => content.includes("messageId: " + old.messageId + "\n")));
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
});

test("手动出队不重入、在途信封不可撤回或替换，订阅收到已提交的状态", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const events: EnvelopeEvent[] = [];
  const unsubscribe = gateway.mailbox.onEnvelopeEvent((event) => { events.push(event); });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const first = await call("send_message", { to: LOCAL, fromConversationId: SENDER, content: "正在发送" });
  const second = await call("send_message", { to: LOCAL, threadId: first.threadId, content: "待发旧版" });
  setRunState(LOCAL, "RUN_STATE_IDLE");
  const release = Promise.withResolvers<void>();
  let started = 0;
  fixture.beforeDelivery = () => { started++; return release.promise; };
  const inflight = gateway.mailbox.drainTarget(LOCAL);
  let revised: Payload;
  try {
    await waitFor(() => started === 1, "队首未进入宿主派发");
    await gateway.mailbox.drainTarget(LOCAL.toUpperCase());
    assert.equal(started, 1);
    const refused = await call("send_message", { to: LOCAL, content: "不可插队", ifBusy: "reject" }, "TARGET_BUSY");
    assert.deepEqual([refused.targetRunState, refused.queuedCount], ["RUN_STATE_IDLE", 2]);
    await call("manage_queue", { mode: "cancel", envelopeId: first.messageId }, "ENVELOPE_NOT_CANCELLABLE");
    revised = await call("send_message", {
      to: LOCAL, threadId: first.threadId, content: "替换待发旧版", ifBusy: "replace_pending",
    });
    assert.equal(revised.deliveryStatus, "replaced");
    assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue" })), [first.messageId, revised.messageId]);
  } finally {
    release.resolve();
    await inflight;
  }
  assert.equal(fixture.deliveries.length, 1);
  const delivery = fixture.deliveries[0].content;
  const header = {
    messageId: String(first.messageId), threadId: String(first.threadId), fromConversationId: SENDER, hopCount: 1,
  };
  assert.equal(formatEnvelopeBody(header, "正在发送"), delivery);
  assert.deepEqual(parseEnvelopeHeader(delivery.replaceAll("\n", "\r\n")), header);
  assert.equal(parseEnvelopeHeader("引用信封\n" + delivery), null);
  assert.equal(parseEnvelopeHeader(delivery.replace("hopCount: 1", "hopCount: 0")), null);
  assert.equal(parseEnvelopeHeader(delivery.split("\n正在发送")[0]), null);

  await call("manage_queue", { mode: "cancel", envelopeId: revised.messageId });
  assert.deepEqual(events.map(({ type, envelope }) => [type, envelope.messageId, envelope.status]), [
    ["enqueued", first.messageId, "queued"], ["enqueued", second.messageId, "queued"],
    ["replaced", second.messageId, "replaced"], ["enqueued", revised.messageId, "queued"],
    ["dispatched", first.messageId, "dispatched"], ["cancelled", revised.messageId, "cancelled"],
  ]);
  const replaced = events.find((event) => event.type === "replaced")!;
  assert.equal(replaced.replacementMessageId, revised.messageId);
  unsubscribe();
  await call("send_message", { to: LOCAL, content: "订阅已取消" });
  assert.equal(events.length, 6);
});

test("跳数沿线程跨目标累计；60 秒频控、30 秒去重不计已撤回或被替换的信封", async (t) => {
  let now = Date.parse("2026-12-01T12:00:00.000Z");
  const { fixture, call, setRunState } = await setup(t, { mailboxOptions: { now: () => now }, queuePollIntervalMs: 60_000 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  setRunState(CROSS, "RUN_STATE_RUNNING");
  const initial = await call("send_message", { to: LOCAL, content: "hello" });
  for (let hop = 2; hop <= 5; hop++) {
    const { hopCount } = await call("send_message", {
      to: hop % 2 ? LOCAL : CROSS, threadId: initial.threadId, content: hop === 2 ? "hello" : "跳数 " + hop,
    });
    assert.equal(hopCount, hop);
  }
  await call("send_message", { to: CROSS, threadId: initial.threadId, content: "第六跳" }, "HOP_LIMIT_EXCEEDED");
  const history = await call("manage_queue", { mode: "thread_detail", threadId: initial.threadId });
  assert.equal((history.envelopes as Payload[]).length, 5);
  assert.equal((history.envelopes as Payload[])[0].contentHash, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");

  // NEW_RUNNING 没有转录，但首轮已启动，应当可以入队。
  const queued = [];
  for (let n = 0; n < 6; n++) {
    queued.push(await call("send_message", { to: NEW_RUNNING, content: "消息 " + n }));
  }
  await call("send_message", { to: NEW_RUNNING, content: "消息 0", title: "新标题" }, "DUPLICATE_MESSAGE");
  await call("send_message", { to: NEW_RUNNING, content: "不同内容" }, "RATE_LIMITED");
  assert.equal(threadIds(await call("manage_queue", { mode: "threads", conversation: NEW_RUNNING })).length, 6);
  const revised = await call("send_message", {
    to: NEW_RUNNING, threadId: queued[0].threadId, content: "新版", ifBusy: "replace_pending",
  });
  assert.equal(revised.deliveryStatus, "replaced");
  assert.equal(revised.queuedCount, 6);
  await call("manage_queue", { mode: "cancel", envelopeId: queued[1].messageId });
  assert.equal((await call("send_message", { to: NEW_RUNNING, content: "消息 1" })).queuedCount, 6);
  now += 30_001;
  await call("send_message", { to: NEW_RUNNING, content: "消息 2" }, "RATE_LIMITED");
  now += 30_000;
  assert.equal((await call("send_message", { to: NEW_RUNNING, content: "消息 2" })).deliveryStatus, "queued");
  assert.equal(fixture.deliveries.length, 0);
});

test("派发失败写入终态，错误及日志不含宿主 CSRF", async (t) => {
  const { fixture, call, logs, gateway } = await setup(t, { queuePollIntervalMs: 60_000 });
  fixture.beforeDelivery = () => { throw new Error("宿主输出：" + FAKE_CSRF_TOKEN); };
  const result = await call("send_message", { to: LOCAL, content: "故障探针" }, "DISPATCH_FAILED");
  const history = await call("manage_queue", { mode: "thread_detail", threadId: result.threadId });
  const [envelope] = history.envelopes as Payload[];
  assert.equal(envelope.messageId, result.messageId);
  assert.equal(envelope.status, "failed");
  assert.equal(envelope.dispatchedAt, null);
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
  assert.ok(logs.some((line) => line.includes("[REDACTED]")));
  await gateway.mailbox.drainTarget(LOCAL);
  assert.equal(fixture.agentApiCalls.filter(({ args }) => args[0] === "send-message").length, 1);
});

test("关闭停止轮询，重启后的 Gateway 继续派发持久化待发信封", async (t) => {
  const { fixture, gateway, start, call, setRunState } = await setup(t, pollOptions);
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const queued = await call("send_message", { to: LOCAL, content: "重启后继续" });
  const checks = fixture.conversationCalls.length;
  await waitFor(() => fixture.conversationCalls.length > checks, "关闭前应有保底轮询");
  await gateway.close();
  setRunState(LOCAL, "RUN_STATE_IDLE");
  const atClose = fixture.conversationCalls.length;
  await delay(pollOptions.queuePollIntervalMs * 3);
  assert.equal(fixture.conversationCalls.length, atClose, "关闭后不能再探测宿主");
  assert.equal(fixture.deliveries.length, 0);

  await start();
  await waitFor(() => fixture.deliveries.length === 1, "重启丢失待发信封");
  assert.equal(parseEnvelopeHeader(fixture.deliveries[0].content)?.messageId, queued.messageId);
  assert.equal((await call("send_message", { to: CROSS, content: "换握手后首次发信" })).deliveryStatus, "dispatched");
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
});

test("首轮未写入有效步骤前不会出队唤醒", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const queued = await call("send_message", { to: NEW_RUNNING, content: "等首轮初始化" });
  assert.equal(queued.deliveryStatus, "queued");
  setRunState(NEW_RUNNING, "RUN_STATE_IDLE");
  await gateway.mailbox.drainTarget(NEW_RUNNING);
  assert.equal(fixture.deliveries.length, 0);
  assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue" })), [queued.messageId]);
  fixture.writeTranscript(NEW_RUNNING);
  await gateway.mailbox.drainTarget(NEW_RUNNING);
  assert.equal(parseEnvelopeHeader(fixture.deliveries[0].content)?.messageId, queued.messageId);
});

test("转录超过读取体积上限时，首行有效仍可立即发信和出队", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const transcript = fixture.writeTranscript(LOCAL);
  // 仅扩展文件长度：起轮探测不需要读取后续内容。
  truncateSync(transcript, 64 * 1024 * 1024 + 1);
  await call("read_conversation_messages", { conversation: LOCAL }, "TRANSCRIPT_LIMIT_EXCEEDED");
  const immediate = await call("send_message", { to: LOCAL, content: "大历史仍可立即发信" });
  assert.equal(immediate.deliveryStatus, "dispatched");
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const queued = await call("send_message", { to: LOCAL, content: "大历史仍可排队" });
  assert.equal(queued.deliveryStatus, "queued");
  setRunState(LOCAL, "RUN_STATE_IDLE");
  await gateway.mailbox.drainTarget(LOCAL);
  assert.deepEqual(fixture.deliveries.map(({ content }) => parseEnvelopeHeader(content)?.messageId),
    [immediate.messageId, queued.messageId]);
});

test("起轮探测越过 150 行或超长单行，发信和出队都只在真实 EOF 判定零轮", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const checkpoints = Array.from({ length: 150 }, (_, step_index) =>
    JSON.stringify({ step_index, type: step_index % 2 ? "GENERIC" : "CHECKPOINT" })).join("\n");
  const oversized = JSON.stringify({
    step_index: 0, type: "CHECKPOINT", content: "x".repeat(2 * 1024 * 1024),
    nested: { type: "USER_INPUT", source: "USER_EXPLICIT" }, note: '"type":"SYSTEM_MESSAGE","source":"SYSTEM"',
  });
  for (const [to, transcript] of [
    [LOCAL, checkpoints + '\n{"step_index":150,"type":"USER_INPUT","source":"USER_EXPLICIT"}'],
    [CROSS, oversized + '\r\n{"step_index":1,"type":"SYSTEM_MESSAGE","source":"SYSTEM"}\r\n'],
  ]) {
    fixture.writeTranscript(to, transcript);
    const immediate = await call("send_message", { to, content: "起轮在前缀之后" });
    assert.equal(immediate.deliveryStatus, "dispatched");
    setRunState(to, "RUN_STATE_RUNNING");
    const queued = await call("send_message", { to, content: "空闲后使用同一份转录" });
    assert.equal(queued.deliveryStatus, "queued");
    setRunState(to, "RUN_STATE_IDLE");
    await gateway.mailbox.drainTarget(to);
    assert.deepEqual(fixture.deliveries.filter(({ recipientId }) => recipientId === to)
      .map(({ content }) => parseEnvelopeHeader(content)?.messageId), [immediate.messageId, queued.messageId]);
  }
  fixture.writeTranscript(EMPTY, oversized + '\n{"step_index":1,"type":"ERROR_MESSAGE"}');
  await call("send_message", { to: EMPTY, content: "没有有效起轮" }, "UNINITIALIZED_CONVERSATION");
  assert.equal(fixture.deliveries.length, 4);

  const original = fixture.host.callConversationService;
  fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
    const snapshot = await original<TReq, TRes>(method, body, signal);
    if (method === "GetConversation" && (body as { conversationId?: string }).conversationId === EMPTY) {
      setRunState(EMPTY, "RUN_STATE_RUNNING");
    }
    return snapshot;
  };
  const starting = await call("send_message", { to: EMPTY, content: "首轮已开始但转录尚未更新" });
  assert.equal(starting.deliveryStatus, "queued");
  assert.equal(starting.targetRunState, "RUN_STATE_RUNNING");
});

test("R4-I3 唯一起轮超过 2 MiB，字段在大正文前后都可发信和出队", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const content = '\t"\\世界'.repeat(250_000);
  for (const [to, transcript] of [
    [LOCAL, JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content }) + "\r\n"],
    [CROSS, '{"step_index":0,"content":' + JSON.stringify(content)
      + ',"other":[1.5e-9,true,null,{"type":"CHECKPOINT"}],"sourc\\u0065":"SYSTEM","type":"SYSTEM_MESSAGE"}'],
  ]) {
    fixture.writeTranscript(to, transcript);
    await call("read_conversation_messages", { conversation: to }, "TRANSCRIPT_LIMIT_EXCEEDED");
    const immediate = await call("send_message", { to, content: "用超长起轮立即派发" });
    assert.equal(immediate.deliveryStatus, "dispatched");
    setRunState(to, "RUN_STATE_RUNNING");
    const queued = await call("send_message", { to, content: "用超长起轮确认出队" });
    assert.equal(queued.deliveryStatus, "queued");
    setRunState(to, "RUN_STATE_IDLE");
    await gateway.mailbox.drainTarget(to);
    assert.deepEqual(fixture.deliveries.filter(({ recipientId }) => recipientId === to)
      .map(({ content }) => parseEnvelopeHeader(content)?.messageId), [immediate.messageId, queued.messageId]);
  }
});

test("R5-I3 短行和超长起轮都要求顶层 step_index 为非负安全整数", async (t) => {
  const { fixture, call } = await setup(t, { queuePollIntervalMs: 60_000 });
  const oversized = "x".repeat(2 * 1024 * 1024);
  let attempt = 0;
  for (const [head, tail, initialized] of [
    ["", "", false],
    ["", ',"step_index":-1', false],
    ['"step_index":1.5,', "", false],
    ["", ',"step_index":1e-1', false],
    ["", ',"step_index":1e309', false],
    ['"step_index":9007199254740992,', "", false],
    ["", ',"step_index":"0"', false],
    ["", ',"nested":{"step_index":0}', false],
    ['"step_index":0,', ',"step_index":null', false],
    ['"step_index":0,', "", true],
    ["", ',"step_index":0', true],
    ["", ',"step_index":10.0e-1', true],
  ] as const) {
    for (const content of ["x", oversized]) {
      fixture.writeTranscript(EMPTY, `{${head}"type":"USER_INPUT","source":"USER_EXPLICIT","content":"${content}"${tail}}\n`);
      const result = await call("send_message", { to: EMPTY, content: `校验起轮探测 ${++attempt}` },
        initialized ? undefined : "UNINITIALIZED_CONVERSATION");
      if (initialized) assert.equal(result.deliveryStatus, "dispatched");
      else assert.match(String(result.error), /0 轮.*无法跨会话唤醒/);
    }
  }
  assert.equal(fixture.deliveries.length, 6);
});

test("R4-I3 损坏的超长起轮明确报不可判定，不认领队首；找到有效后续行后恢复", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  const damaged = '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"' + "x".repeat(2 * 1024 * 1024);
  fixture.writeTranscript(LOCAL, damaged);
  const error = await call("send_message", { to: LOCAL, content: "不允许误报零轮或直接发出" }, "GATEWAY_UNAVAILABLE");
  assert.match(String(error.error), /无法判定.*超长/);
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const queued = await call("send_message", { to: LOCAL, content: "等待可判定的转录" });
  setRunState(LOCAL, "RUN_STATE_IDLE");
  await assert.rejects(gateway.mailbox.drainTarget(LOCAL), { code: "GATEWAY_UNAVAILABLE", message: /无法判定.*超长/ });
  assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue" })), [queued.messageId]);
  assert.equal(fixture.deliveries.length, 0);

  fixture.writeTranscript(LOCAL, damaged + '\n{"step_index":1,"type":"USER_INPUT","source":"USER_EXPLICIT"}\n');
  await gateway.mailbox.drainTarget(LOCAL);
  assert.equal(parseEnvelopeHeader(fixture.deliveries[0].content)?.messageId, queued.messageId);
});

for (const busyBy of ["RUN_STATE_RUNNING", "undelivered"]) {
  test("R4-I4 起轮扫描中出现 " + busyBy + " 时不认领队首，恢复空闲后仅派发一次", async (t) => {
    const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
    setRunState(LOCAL, "RUN_STATE_RUNNING");
    const queued = await call("send_message", { to: LOCAL, content: "扫描竞争期间保留队首" });
    const transcript = fixture.writeTranscript(LOCAL);
    setRunState(LOCAL, "RUN_STATE_IDLE");
    let pendingFile: string | undefined;
    let scanned = false;
    const open = fs.createReadStream;
    const mock = t.mock.method(fs, "createReadStream", (...args: Parameters<typeof open>) => {
      const stream = open(...args);
      if (args[0] === transcript) {
        stream.once("data", () => {
          scanned = true;
          if (busyBy === "RUN_STATE_RUNNING") setRunState(LOCAL, "RUN_STATE_RUNNING");
          else pendingFile = fixture.writeUndelivered(LOCAL);
        });
      }
      return stream;
    });
    syncBuiltinESMExports();
    try {
      await gateway.mailbox.drainTarget(LOCAL);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(scanned, "必须在起轮扫描期间改变宿主状态");
    assert.equal(fixture.deliveries.length, 0);
    const { envelopes } = await call("manage_queue", { mode: "thread_detail", threadId: queued.threadId });
    assert.deepEqual((envelopes as Payload[]).map(({ messageId, status }) => [messageId, status]), [[queued.messageId, "queued"]]);

    setRunState(LOCAL, "RUN_STATE_IDLE");
    if (pendingFile) unlinkSync(pendingFile);
    await gateway.mailbox.drainTarget(LOCAL);
    assert.deepEqual(fixture.deliveries.map(({ content }) => parseEnvelopeHeader(content)?.messageId), [queued.messageId]);
  });
}

test("关闭时在途派发停止等待，未确认的信封不自动重派", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000, shutdownTimeoutMs: 150 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const queued = await call("send_message", { to: LOCAL, content: "等待宿主确认" });
  setRunState(LOCAL, "RUN_STATE_IDLE");
  const resume = Promise.withResolvers<void>();
  let dispatchStarted = false;
  fixture.beforeDelivery = async () => {
    dispatchStarted = true;
    await resume.promise;
    throw new Error("宿主取消");
  };
  const draining = gateway.mailbox.drainTarget(LOCAL).catch((error: unknown) => error);
  try {
    await waitFor(() => dispatchStarted, "派发没有开始");
    const closed = await Promise.race([gateway.close().then(() => true), delay(750, false, { ref: false })]);
    assert.equal(closed, true, "宿主未响应取消时，关闭不能无限等待");
    const db = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT status FROM envelopes WHERE message_id = ?").get(String(queued.messageId))?.status, "delivery_unknown");
    } finally {
      db.close();
    }
  } finally {
    resume.resolve();
    await draining;
  }
});

test("两个 Gateway 共享 SQLite：在途队首只能认领一次，其他实例不可撤回或替换", async (t) => {
  const { fixture, gateway, start, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const sent = await call("send_message", { to: LOCAL, content: "唯一队首" });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  fixture.beforeDelivery = () => { calls++; entered.resolve(); return release.promise; };
  setRunState(LOCAL, "RUN_STATE_IDLE");
  const first = gateway.mailbox.drainTarget(LOCAL);
  let second: Promise<void> | undefined;
  try {
    await entered.promise;
    // 第二实例在首个实例仍活跃时启动，不得误把活跃认领视作崩溃遗留。
    const peer = await start();
    second = peer.mailbox.drainTarget(LOCAL);
    // 竞争方须在首个宿主调用仍挂起时返回，不能等待第二次送达。
    assert.equal(await Promise.race([second.then(() => calls), delay(500, -1, { ref: false })]), 1);
    const refused = await call("manage_queue", { mode: "cancel", envelopeId: sent.messageId }, "ENVELOPE_NOT_CANCELLABLE");
    assert.equal(refused.status, "dispatching");
    const revised = await call("send_message", {
      to: LOCAL, threadId: sent.threadId, content: "不是在途件的替换", ifBusy: "replace_pending",
    });
    assert.equal(revised.deliveryStatus, "queued");
    assert.equal(revised.position, 2);
    const history = (await call("manage_queue", { mode: "thread_detail", threadId: sent.threadId })).envelopes as Payload[];
    assert.deepEqual(history.map(({ messageId, status }) => [messageId, status]),
      [[sent.messageId, "dispatching"], [revised.messageId, "queued"]]);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
  }
  assert.equal(fixture.deliveries.length, 1);
  assert.equal(parseEnvelopeHeader(fixture.deliveries[0].content)?.messageId, sent.messageId);
});

test("Gateway 启动恢复崩溃遗留的 dispatching；不重派、不撤回且保留去重", async (t) => {
  const { fixture, gateway, start, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const sent = await call("send_message", { to: LOCAL, content: "进程崩溃时未确认" });
  await gateway.close();
  const databaseModule = new URL("../state/database.js", import.meta.url).href;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { GatewayDatabase } from ${JSON.stringify(databaseModule)};
    const [dir, target, messageId] = process.argv.slice(1);
    const db = new GatewayDatabase(dir);
    if (db.claimNextQueuedEnvelope(target, process.pid + ":crashed", new Date().toISOString())?.messageId !== messageId) {
      throw new Error("fixture did not claim the persisted head");
    }
    process.exit(42); // 模拟未写入任何派发结果的进程退出。
  `, fixture.pluginDataDir, LOCAL, String(sent.messageId)], {
    windowsHide: true, stdio: "pipe", timeout: 5_000,
  }), { status: 42 });
  setRunState(LOCAL, "RUN_STATE_IDLE");
  const restarted = await start();
  await restarted.mailbox.drainTarget(LOCAL);
  const cancelled = await call("manage_queue", { mode: "cancel", envelopeId: sent.messageId }, "ENVELOPE_NOT_CANCELLABLE");
  assert.equal(cancelled.status, "delivery_unknown");
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
  await call("send_message", { to: LOCAL, content: "进程崩溃时未确认" }, "DUPLICATE_MESSAGE");
  assert.equal(fixture.deliveries.length, 0);
});

test("旧认领者在新 Gateway 启动后退出，下轮认领只派发下一条排队信封", { timeout: 12_000 }, async (t) => {
  const { fixture, gateway, start, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const first = await call("send_message", { to: LOCAL, content: "旧实例在途" });
  const next = await call("send_message", { to: LOCAL, threadId: first.threadId, content: "交接后派发" });
  const databaseModule = new URL("../state/database.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { GatewayDatabase } from ${JSON.stringify(databaseModule)};
    const [dir, target, messageId] = process.argv.slice(1);
    const db = new GatewayDatabase(dir);
    if (db.claimNextQueuedEnvelope(target, "pid:" + process.pid + ":old", new Date().toISOString())?.messageId !== messageId)
      throw new Error("fixture did not claim the persisted head");
    process.stdout.write("claimed");
    process.stdin.resume().once("end", () => process.exit(42));
  `, fixture.pluginDataDir, LOCAL, String(first.messageId)], {
    windowsHide: true, stdio: "pipe", timeout: 8_000,
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  try {
    assert.deepEqual(await Promise.race([once(child.stdout, "data").then(([chunk]) => String(chunk).trim()),
      closed.then(() => stderr)]), "claimed");
    const peer = await start();
    setRunState(LOCAL, "RUN_STATE_IDLE");
    await peer.mailbox.drainTarget(LOCAL);
    assert.equal(fixture.deliveries.length, 0, "活着的旧认领所有者不得被回收");
    const history = async () => ((await call("manage_queue", { mode: "thread_detail", threadId: first.threadId }))
      .envelopes as Payload[]).map(({ messageId, status }) => [messageId, status]);
    assert.deepEqual(await history(), [[first.messageId, "dispatching"], [next.messageId, "queued"]]);

    child.stdin.end();
    assert.deepEqual(await closed, [42, null], stderr);
    // 原服务仍在，但真正持有 DB 认领的子进程已退出。两实例都可检查，仍只能派发一次。
    await Promise.all([gateway.mailbox.drainTarget(LOCAL), peer.mailbox.drainTarget(LOCAL)]);
    assert.deepEqual(await history(), [[first.messageId, "delivery_unknown"], [next.messageId, "dispatched"]]);
    assert.deepEqual(fixture.deliveries.map(({ content }) => parseEnvelopeHeader(content)?.messageId), [next.messageId]);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});

test("删除目标使挂起信封不可投递并停止探测；宿主暂不可用时保留队列", async (t) => {
  const { fixture, gateway, call, setRunState } = await setup(t, { queuePollIntervalMs: 60_000 });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const sent = await call("send_message", { to: LOCAL, content: "删档后不可投递" });
  fixture.online = false;
  await assert.rejects(gateway.mailbox.drainTarget(LOCAL), { status: 503 });
  fixture.online = true;
  assert.deepEqual(messageIds(await call("manage_queue", { mode: "queue" })), [sent.messageId]);
  fixture.conversations = fixture.conversations.filter(({ id }) => id !== LOCAL);
  await gateway.mailbox.drainTarget(LOCAL);
  const { envelopes } = await call("manage_queue", { mode: "thread_detail", threadId: sent.threadId });
  assert.equal((envelopes as Payload[])[0].status, "failed");
  const calls = fixture.conversationCalls.length;
  await gateway.mailbox.drainTarget(LOCAL);
  assert.equal(fixture.conversationCalls.length, calls);
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
  assert.equal(fixture.deliveries.length, 0);
});

test("HTTP 信箱与队列路由按 read/write scope 授权", async (t) => {
  const reader = "t5-read-only", writer = "t5-write-only";
  const { gateway, call, setRunState, fixture } = await setup(t, {
    scopedTokens: [{ token: reader, scopes: ["read"] }, { token: writer, scopes: ["write"] }],
  });
  setRunState(LOCAL, "RUN_STATE_RUNNING");
  const queued = await call("send_message", { to: LOCAL, content: "仅写权限能够取消" });
  const base = "http://127.0.0.1:" + gateway.handshake.port;
  async function http(path: string, token: string, method = "GET", body?: object) {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    assertNoCsrf(await response.text());
    return response.status;
  }
  for (const path of ["/v1/queue", "/v1/threads", "/v1/threads/" + queued.threadId]) {
    assert.equal(await http(path, reader), 200);
    assert.equal(await http(path, writer), 403);
    assert.equal(await http(path, FAKE_CSRF_TOKEN), 401);
  }
  assert.equal(await http("/v1/messages/send", reader, "POST", { to: CROSS, content: "不可写" }), 403);
  const cancelPath = "/v1/queue/" + queued.messageId + "/cancel";
  assert.equal(await http(cancelPath, reader, "POST"), 403);
  assert.equal(await http(cancelPath, writer, "POST"), 200);
  assert.equal((await call("gateway_status")).queuedEnvelopeCount, 0);
  assert.equal(fixture.deliveries.length, 0);
});
