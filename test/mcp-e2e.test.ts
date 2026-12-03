import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, isJSONRPCErrorResponse, isJSONRPCResultResponse, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { startGateway, type RunningGateway } from "#app/gateway/server";
import { publishHandshake } from "#app/gateway/handshake";
import { GatewayClient } from "#app/mcp/gateway-client";
import { createMcpServer } from "#app/mcp/server";
import { createRedactor } from "#app/security/redaction";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

test("同一脱敏器按完整较长凭证优先匹配，并忽略空值", () => {
  const redact = createRedactor(["short.token", undefined, "", "short.token+long", "auth[secret]", "abc", "bcdef"]);
  assert.equal(redact.text("short.token+long / short.token / auth[secret]"), "[REDACTED] / [REDACTED] / [REDACTED]");
  assert.equal(redact.text("abcdef"), "a[REDACTED]");
});

test("GatewayClient 与 MCP 的错误日志兜底脱敏当前握手 Bearer 和环境 CSRF", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const bearer = "fake-handshake-bearer";
  const raw = bearer + " / " + FAKE_CSRF_TOKEN;
  const safe = "[REDACTED] / [REDACTED]";
  const previous = process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.ANTIGRAVITY_CSRF_TOKEN = FAKE_CSRF_TOKEN;
  const server = createServer((request, response) => {
    request.resume();
    const error = request.url !== "/v1/projects";
    response.writeHead(error ? 409 : 200, { "Content-Type": "application/json" }).end(JSON.stringify(error
      ? { error: raw, code: "AMBIGUOUS_CONVERSATION", candidates: [{ label: raw }] }
      : { projects: [{ projectId: "project1", defaultName: raw, aliases: [], workspacePaths: [], conversationCount: 1 }] }));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fixture.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  mkdirSync(fixture.pluginDataDir, { recursive: true });
  publishHandshake(fixture.pluginDataDir, {
    host: "127.0.0.1", port: address.port, token: bearer, version: "0.1.0", pid: process.pid, startedAt: new Date().toISOString(),
  });
  const client = new GatewayClient(fixture.pluginDataDir);
  assert.equal((await client.listProjects()).projects[0].defaultName, safe);
  await assert.rejects(client.listConversations(), { message: safe, candidates: [{ label: safe }] });
  const logs = t.mock.method(console, "error", () => {});
  createMcpServer(client).onerror?.(new Error(raw));
  const written = String(logs.mock.calls[0]?.arguments[0]);
  assert.match(written, /\[REDACTED\] \/ \[REDACTED\]/);
  assert.ok(!written.includes(bearer) && !written.includes(FAKE_CSRF_TOKEN));
});

test("Stdio MCP、真实 Gateway、SQLite 与本地 LS 构成 T1 闭环", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const gateways: RunningGateway[] = [];
  const options = { pluginDataDir: fixture.pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  const client = new Client({ name: "gateway-contract", version: "1.0.0" });
  const stderr: Buffer[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  t.after(async () => {
    try {
      await client.close();
      assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
    } finally {
      try {
        for (const gateway of gateways.reverse()) await gateway.close();
      } finally {
        await fixture.close();
      }
    }
  });

  fixture.pageLimit = 2;
  fixture.conversations = [
    { id: "c1", metadata: { projectId: "p1" } },
    { id: "c2", projectId: "p1" },
    { id: "c3", metadata: { projectId: "p2" } },
    { id: "c4", projectId: "" },
    { id: "c5", metadata: {} },
    { id: "c6", projectId: "outside-of-project" },
    { id: "c7", projectId: "p3" },
  ];
  const first = await startGateway(options);
  gateways.push(first);
  const state = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"));
  try {
    state.exec(`
      INSERT INTO mailbox_threads (thread_id, created_at, updated_at) VALUES ('thr_1', 'now', 'now');
      INSERT INTO envelopes
        (message_id, thread_id, to_conversation_id, to_project_id, content, content_hash, status, created_at, updated_at)
        VALUES ('env_1', 'thr_1', 'c1', 'p1', 'msg', 'abc', 'queued', 'now', 'now');
    `);
  } finally {
    state.close();
  }

  const spec = readAgentCopySpec();
  await client.connect(transport);
  const childPid = transport.pid;
  assert.ok(childPid && childPid !== process.pid);
  const call = async (name: string, args?: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
    assertNoCsrf(JSON.stringify(result));
    return result;
  };
  const getStatus = async () => {
    const result = await call("gateway_status", {});
    assert.notEqual(result.isError, true);
    const status = result.structuredContent;
    assert.ok(status && typeof status === "object");
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(status) }]);
    return status as Record<string, unknown>;
  };

  await t.test("tools/list 注册全部十二个工具，description 逐字一致", async () => {
    const { tools } = await client.listTools();
    assertNoCsrf(JSON.stringify(tools));
    assert.deepEqual(tools.map(({ name, description }) => ({ name, description })), [
      { name: "help", description: spec.descriptions.help },
      { name: "gateway_status", description: spec.descriptions.gateway_status },
      { name: "list_projects", description: spec.descriptions.list_projects },
      { name: "list_conversations", description: spec.descriptions.list_conversations },
      { name: "read_conversation_messages", description: spec.descriptions.read_conversation_messages },
      { name: "create_conversation", description: spec.descriptions.create_conversation },
      { name: "update_conversation", description: spec.descriptions.update_conversation },
      { name: "delete_conversation", description: spec.descriptions.delete_conversation },
      { name: "manage_project_alias", description: spec.descriptions.manage_project_alias },
      { name: "send_message", description: spec.descriptions.send_message },
      { name: "wait_reply", description: spec.descriptions.wait_reply },
      { name: "manage_queue", description: spec.descriptions.manage_queue },
    ]);
    assert.deepEqual(tools[0].inputSchema.properties, { tool: { type: "string" } });
    assert.equal(tools[0].inputSchema.additionalProperties, false);
    assert.deepEqual(tools[1].inputSchema.properties, {});
    assert.equal(tools[1].inputSchema.additionalProperties, false);
  });

  await t.test("gateway_status 实时分页去重 Project，并保留 SQLite 队列计数", async () => {
    const status = await getStatus();
    assert.ok(Number.isInteger(status.uptimeSec) && Number(status.uptimeSec) >= 0);
    assert.deepEqual(status, {
      version: first.handshake.version, uptimeSec: status.uptimeSec, lsConnected: true,
      projectCount: 3, queuedEnvelopeCount: 1, activeWaiters: 0,
    });
    assert.deepEqual(fixture.conversationCalls.map(({ body }) => (body as { pageToken?: string }).pageToken),
      [undefined, "2", "4", "6"]);
    fixture.online = false;
    try {
      const offline = await getStatus();
      assert.deepEqual(offline, {
        version: status.version, uptimeSec: offline.uptimeSec, lsConnected: false,
        projectCount: 0, queuedEnvelopeCount: 1, activeWaiters: 0,
      });
      assert.equal(fixture.conversationCalls.length, 4);
    } finally {
      fixture.online = true;
    }
  });

  await t.test("Gateway 换端口、换 Token 后，同一 MCP 进程自动恢复", async () => {
    const replacement = await startGateway(options);
    gateways.push(replacement);
    assert.notEqual(replacement.handshake.port, first.handshake.port);
    assert.notEqual(replacement.handshake.token, first.handshake.token);
    await first.close();
    assert.equal((await getStatus()).projectCount, 3);
    assert.equal(transport.pid, childPid);
  });

  await t.test("help 支持空参和全部十二份未膨胀的手册", async () => {
    assert.deepEqual((await call("help")).content, [{ type: "text", text: spec.index }]);
    assert.deepEqual((await call("help", {})).content, [{ type: "text", text: spec.index }]);
    for (const [tool, text] of Object.entries(spec.manuals)) {
      const result = await call("help", { tool });
      assert.notEqual(result.isError, true);
      assert.deepEqual(result.content, [{ type: "text", text }]);
    }
  });

  await t.test("非法工具参数保留锁定 nextStep，不回显原参数", async () => {
    for (const [name, args] of [
      ["help", { tool: "unknown_tool" }],
      ["help", { tool: 123 }],
      ["help", { tool: "constructor" }],
      ["help", { tool: FAKE_CSRF_TOKEN }],
      ["help", { unexpected: true }],
      ["gateway_status", { unexpected: true }],
    ] as const) {
      const result = await call(name, args);
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, {
        error: "参数无效",
        code: "INVALID_ARGUMENT",
        nextStep: spec.templates["参数校验错误兜底"].replace("{{toolName}}", name),
      });
      assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    }
  });

  await t.test("Gateway 不可达时，MCP 返回结构化错误，help 仍可用", async () => {
    await gateways.at(-1)!.close();
    const unavailable = await call("gateway_status");
    assert.equal(unavailable.isError, true);
    assert.equal((unavailable.structuredContent as Record<string, unknown>)?.code, "GATEWAY_UNAVAILABLE");
    assert.deepEqual((await call("help")).content, [{ type: "text", text: spec.index }]);
  });
});

test("同一 MCP 进程跨过首次及重启发布空窗，握手一直缺失时快速失败", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/cli.js", import.meta.url))],
    env: fixture.env,
    stderr: "pipe",
  });
  const client = new Client({ name: "handshake-gap-contract", version: "1.0.0" });
  let gateway: RunningGateway | undefined;
  t.after(async () => {
    try {
      await client.close();
      await gateway?.close();
    } finally {
      await fixture.close();
    }
  });
  await client.connect(transport);
  const childPid = transport.pid;
  const path = join(fixture.pluginDataDir, "gateway.json");
  const status = () => client.callTool({ name: "gateway_status" }, undefined, { timeout: 3_000 });
  const duringGap = async (projectCount: number) => {
    assert.equal(existsSync(path), false);
    const [result, published] = await Promise.allSettled([
      status(),
      delay(150).then(async () => {
        gateway = await startGateway({ pluginDataDir: fixture.pluginDataDir, host: fixture.host });
      }),
    ]);
    if (published.status === "rejected") throw published.reason;
    if (result.status === "rejected") throw result.reason;
    assert.notEqual(result.value.isError, true);
    assert.equal((result.value.structuredContent as Record<string, unknown>)?.projectCount, projectCount);
    assert.equal(transport.pid, childPid);
  };

  await duringGap(0);
  await gateway!.close();
  fixture.conversations = [{ id: "c1", projectId: "p1" }];
  await duringGap(1);
  await gateway!.close();

  const start = performance.now();
  const unavailable = await status();
  assert.equal(unavailable.isError, true);
  assert.equal((unavailable.structuredContent as Record<string, unknown>)?.code, "GATEWAY_UNAVAILABLE");
  assert.ok(performance.now() - start < 1_500, "a missing handshake must fail within the short wait window");
  assert.equal(transport.pid, childPid);
});

test("畸形 tools/call arguments 返回协议 InvalidParams，合法对象仍用锁定工具错误", { timeout: 3_000 }, async (t) => {
  const server = createMcpServer(new GatewayClient("unused"));
  const [client, transport] = InMemoryTransport.createLinkedPair();
  t.after(() => server.close());
  await server.connect(transport);

  let id = 0;
  const call = async (args: unknown) => {
    const response = Promise.withResolvers<JSONRPCMessage>();
    client.onmessage = response.resolve;
    await client.send({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "help", arguments: args } });
    return response.promise;
  };
  for (const args of [null, []]) {
    const response = await call(args);
    assert.ok(isJSONRPCErrorResponse(response));
    assert.equal(response.id, id);
    assert.equal(response.error.code, ErrorCode.InvalidParams);
  }

  const nextStep = readAgentCopySpec().templates["参数校验错误兜底"].replace("{{toolName}}", "help");
  for (const args of [{ tool: 123 }, { tool: "unknown" }]) {
    const response = await call(args);
    assert.ok(isJSONRPCResultResponse(response));
    assert.equal(response.id, id);
    assert.equal(response.result.isError, true);
    assert.deepEqual(response.result.structuredContent, { error: "参数无效", code: "INVALID_ARGUMENT", nextStep });
  }
});

test("GatewayClient 对原端口上的 401 刷新 Token，只使用新握手", async (t) => {
  const fixture = await createFakeAntigravityHost();
  const gateways: RunningGateway[] = [];
  t.after(async () => {
    try {
      for (const gateway of gateways.reverse()) await gateway.close();
    } finally {
      await fixture.close();
    }
  });
  const options = { pluginDataDir: fixture.pluginDataDir, host: fixture.host };
  const first = await startGateway(options);
  gateways.push(first);
  const client = new GatewayClient(fixture.pluginDataDir);
  assert.equal((await client.getStatus()).projectCount, 0);
  await first.close();

  const port = first.handshake.port;
  const replacement = await startGateway({ ...options, port });
  gateways.push(replacement);
  const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
    headers: { Authorization: `Bearer ${first.handshake.token}` },
  });
  assert.equal(response.status, 401);
  assertNoCsrf(await response.text());

  fixture.conversations = [{ id: "c1", projectId: "p1" }];
  assert.equal((await client.getStatus()).projectCount, 1);
});
