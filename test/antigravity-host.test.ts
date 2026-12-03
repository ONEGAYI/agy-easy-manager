import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startGateway, type RunningGateway } from "#app/gateway/server";
import { assertNoCsrf, createFakeAntigravityHost } from "./fixtures/fake-antigravity-host.js";

test("真实宿主读取 healthz，并用 Connect 语义访问 ConversationService", async (t) => {
  const fixture = await createFakeAntigravityHost();
  t.after(() => fixture.close());
  assert.equal(fixture.realHost.appDataDir, fixture.appDataDir);
  assert.deepEqual(await fixture.realHost.checkHealth(), { ok: true, instanceId: "fake-ls", status: "ok" });
  fixture.conversations = [{ id: "c1", metadata: { projectId: "p1" } }];
  assert.deepEqual(await fixture.realHost.callConversationService("ListConversations", { pageSize: 1 }), {
    conversations: fixture.conversations,
  });
  assert.deepEqual(fixture.conversationCalls, [{ method: "ListConversations", body: { pageSize: 1 } }]);

  fixture.listFailure = "http";
  await assert.rejects(fixture.realHost.callConversationService("ListConversations", {}), (error: unknown) => {
    assert.ok(error instanceof Error);
    assertNoCsrf(error.message);
    assertNoCsrf(error.stack ?? "");
    assert.match(error.message, /500/);
    return true;
  });
  fixture.online = false;
  assert.equal((await fixture.realHost.checkHealth()).ok, false);
});

test("环境代理已启用的 Node 子进程仍直连 LS 与 Gateway", async (t) => {
  const fixture = await createFakeAntigravityHost();
  let gateway: RunningGateway | undefined;
  let proxyRequests = 0;
  const proxy = createServer((_request, response) => {
    proxyRequests++;
    response.writeHead(502).end();
  });
  proxy.on("connect", (_request, socket) => {
    proxyRequests++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  });
  t.after(async () => {
    try {
      await gateway?.close();
    } finally {
      if (proxy.listening) {
        const closed = once(proxy, "close");
        proxy.close();
        await closed;
      }
      await fixture.close();
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  fixture.conversations = [{ id: "c1", projectId: "p1" }];
  gateway = await startGateway({ pluginDataDir: fixture.pluginDataDir, host: fixture.host });

  const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
    import { RealAntigravityHost } from ${JSON.stringify(new URL("../host/antigravity-host.js", import.meta.url).href)};
    import { GatewayClient } from ${JSON.stringify(new URL("../mcp/gateway-client.js", import.meta.url).href)};
    const host = new RealAntigravityHost();
    const gateway = new GatewayClient(process.env.PLUGIN_DATA);
    const results = await Promise.allSettled([
      host.checkHealth(),
      host.callConversationService("ListConversations", {}),
      gateway.getStatus(),
    ]);
    process.stdout.write(JSON.stringify(results));
  `], {
    env: {
      ...process.env, ...fixture.env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, ALL_PROXY: proxyUrl,
      NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1",
    },
    timeout: 5_000,
  });
  assert.equal(proxyRequests, 0, "loopback requests must never reach the environment proxy");
  assertNoCsrf(stdout);
  assertNoCsrf(stderr);
  const [health, rpc, status] = JSON.parse(stdout);
  assert.deepEqual(health, { status: "fulfilled", value: { ok: true, instanceId: "fake-ls", status: "ok" } });
  assert.deepEqual(rpc, { status: "fulfilled", value: { conversations: fixture.conversations } });
  assert.equal(status.status, "fulfilled");
  assert.equal(status.value.lsConnected, true);
  assert.equal(status.value.projectCount, 1);
  assert.equal(fixture.conversationCalls.length, 2);
});

test("agentapi 优先执行指定可执行入口、传 Project 环境且不泄露子进程错误", async (t) => {
  const fixture = await createFakeAntigravityHost();
  t.after(() => fixture.close());
  mkdirSync(fixture.pluginDataDir, { recursive: true });
  // 用 Node 代替 language_server.exe 验证 argv 与 env，不启动用户运行时。
  writeFileSync(join(fixture.pluginDataDir, "agentapi"), `
    if (process.argv[2] === "--fail") {
      process.stderr.write(process.env.ANTIGRAVITY_CSRF_TOKEN);
      process.exitCode = 1;
    } else {
      process.stdout.write(JSON.stringify({
        args: process.argv.slice(2),
        projectId: process.env.ANTIGRAVITY_PROJECT_ID ?? null,
        conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,
        trajectoryId: process.env.ANTIGRAVITY_TRAJECTORY_ID ?? null,
        sourceMetadata: process.env.ANTIGRAVITY_SOURCE_METADATA ?? null,
      }));
    }
  `);
  const moduleUrl = new URL("../host/antigravity-host.js", import.meta.url).href;
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", `
      import { RealAntigravityHost } from ${JSON.stringify(moduleUrl)};
      const host = new RealAntigravityHost();
      const result = await host.runAgentApi(["get-conversation-metadata", "conversation-id"], { projectId: "p2" });
      let failure;
      try { await host.runAgentApi(["--fail"]); }
      catch (error) { failure = { message: error.message, stack: error.stack }; }
      process.stdout.write(JSON.stringify({ result, failure, original: process.env.ANTIGRAVITY_PROJECT_ID }));
    `],
    {
      cwd: fixture.pluginDataDir,
      env: {
        ...process.env, ...fixture.env, ANTIGRAVITY_AGENTAPI_EXE: process.execPath, ANTIGRAVITY_PROJECT_ID: "p1",
        ANTIGRAVITY_CONVERSATION_ID: "c1", ANTIGRAVITY_TRAJECTORY_ID: "t1", ANTIGRAVITY_SOURCE_METADATA: "meta",
      },
      timeout: 5_000,
    },
  );
  assertNoCsrf(stdout);
  assertNoCsrf(stderr);
  const { result, failure, original } = JSON.parse(stdout);
  assert.deepEqual(result, {
    args: ["get-conversation-metadata", "conversation-id"],
    projectId: "p2",
    conversationId: null,
    trajectoryId: null,
    sourceMetadata: null,
  });
  assert.equal(original, "p1");
  assert.match(failure.message, /agentapi/);
});
