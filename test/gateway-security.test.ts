import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { publishHandshake } from "#app/gateway/handshake";
import { startGateway, type RunningGateway } from "#app/gateway/server";
import { GatewayClient } from "#app/mcp/gateway-client";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const WRITE_TOKEN = "t1-test-write-only";
const READ_TOKEN = "t1-test-read-only";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sidecarCli = fileURLToPath(new URL("../gateway/cli.js", import.meta.url));

async function setup(t: TestContext) {
  const fixture = await createFakeAntigravityHost();
  const logs: string[] = [];
  const gateways: RunningGateway[] = [];
  t.after(async () => {
    try {
      for (const gateway of gateways.reverse()) await gateway.close();
    } finally {
      await fixture.close();
    }
  });
  const start = async (host = fixture.host, shutdownTimeoutMs?: number) => {
    const options = {
      host,
      shutdownTimeoutMs,
      pluginDataDir: fixture.pluginDataDir,
      csrfToken: FAKE_CSRF_TOKEN,
      logger: (line: string) => logs.push(line),
      scopedTokens: [{ token: WRITE_TOKEN, scopes: ["write"] }, { token: READ_TOKEN, scopes: ["read"] }] as const,
    };
    const gateway = await startGateway(options);
    gateways.push(gateway);
    return gateway;
  };
  return { fixture, logs, start };
}

async function rawHttp(port: number, lines: string[], connection = "close"): Promise<string> {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(3_000, () => socket.destroy(new Error("Raw HTTP response timed out")));
  socket.setEncoding("utf8");
  socket.write([...lines, `Connection: ${connection}`, "", ""].join("\r\n"));
  let response = "";
  for await (const chunk of socket) response += chunk;
  assertNoCsrf(response);
  return response;
}

async function availablePort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const closed = once(listener, "close");
  listener.close();
  await closed;
  return address.port;
}

async function call(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
  setHost = true,
) {
  const result = await new Promise<{ status: number; body: string; allow?: string }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers, setHost, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, body, allow: res.headers.allow }));
    });
    req.on("error", reject);
    req.end();
  });
  assertNoCsrf(result.body);
  return { status: result.status, json: JSON.parse(result.body) as Record<string, unknown>, allow: result.allow };
}

test("监听成功后才发布 Gateway 握手；旧实例退出不删除新实例握手", async (t) => {
  const { fixture, start } = await setup(t);
  const path = join(fixture.pluginDataDir, "gateway.json");
  assert.equal(existsSync(path), false);

  const first = await start();
  const record = readFileSync(path, "utf8");
  assertNoCsrf(record);
  assert.deepEqual(JSON.parse(record), first.handshake);
  assert.deepEqual(Object.keys(first.handshake).sort(), ["host", "pid", "port", "startedAt", "token", "version"]);
  assert.equal(first.handshake.pid, process.pid);
  assert.equal(first.handshake.host, "127.0.0.1");
  assert.match(first.handshake.token, /^(?:[0-9a-f]{64}|[A-Za-z0-9_-]{43})$/);
  assert.ok(Number.isFinite(Date.parse(first.handshake.startedAt)));
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(fixture.pluginDataDir).filter((name) => name.startsWith("gateway.json")), ["gateway.json"]);
  assert.equal((await call(first.handshake.port, "/healthz")).status, 200);

  const replacement = await start();
  assert.notEqual(replacement.handshake.token, first.handshake.token);
  assert.notEqual(replacement.handshake.port, first.handshake.port);
  await first.close();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), replacement.handshake);
  await replacement.close();
  assert.equal(existsSync(path), false);
});

function assertPrivateCredentialFile(path: string, aclPath: string) {
  if (process.platform !== "win32") {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    return;
  }

  const system32 = join(process.env.SystemRoot!, "System32");
  const whoami = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" });
  const sid = /"(S-1-[\d-]+)"\s*$/.exec(whoami)?.[1];
  assert.ok(sid, "whoami should report the current user SID");
  // /save 输出 SDDL，可跨 Windows 系统语言检查所有 ACE。
  execFileSync(join(system32, "icacls.exe"), [path, "/save", aclPath], { stdio: "ignore" });
  const [, dacl] = readFileSync(aclPath, "utf16le").trim().split(/\r?\n/);
  assert.match(dacl, /^D:P/, "credential file must not inherit ACLs");
  const sddlAliases = new Map([["S-1-5-18", "SY"], ["S-1-5-19", "LS"], ["S-1-5-20", "NS"]]);
  const currentUser = sddlAliases.get(sid) ?? sid;
  assert.deepEqual(dacl.match(/\([^)]*\)/g), [`(A;;FA;;;${currentUser})`],
    "only the current user may have an ACE; no Everyone, Users or Authenticated Users");
}

test("R4-B2 握手与令牌文件均为私有 ACL；接班者先退出时保留祖先及共享 scoped 令牌", async (t) => {
  const { fixture, start } = await setup(t);
  const first = await start();
  const successor = await start();
  const handshakePath = join(fixture.pluginDataDir, "gateway.json");
  const tokensPath = join(fixture.pluginDataDir, "gateway-tokens-v2.json");
  assertPrivateCredentialFile(handshakePath, join(fixture.appDataDir, "gateway-acl.txt"));
  await successor.close();
  assert.equal(existsSync(handshakePath), false);
  assert.ok(existsSync(tokensPath), "祖先仍存活，令牌文件不能随握手删除");
  assertPrivateCredentialFile(tokensPath, join(fixture.appDataDir, "tokens-acl.txt"));
  const { tokens } = JSON.parse(readFileSync(tokensPath, "utf8")) as { tokens: { pid: number; token: string }[] };
  assert.equal(tokens.length, 3);
  assert.ok(tokens.every(({ pid }) => pid === process.pid));
  assert.ok([first.handshake.token, READ_TOKEN, WRITE_TOKEN].every((value) => tokens.some(({ token }) => token === value)));
  await first.close();
  assert.equal(existsSync(tokensPath), false);
});

test("R5-I1 Windows 大小写路径别名下，接班者退出不会卸载祖先共用的 scoped 令牌", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { fixture, start } = await setup(t);
  const first = await start();
  const pluginDataDir = fixture.pluginDataDir.toUpperCase();
  assert.notEqual(pluginDataDir, fixture.pluginDataDir);
  const handshakePath = join(pluginDataDir, "gateway.json");
  const tokensPath = join(pluginDataDir, "gateway-tokens-v2.json");
  assert.equal(JSON.parse(readFileSync(handshakePath, "utf8")).port, first.handshake.port);
  const registrations = () => (JSON.parse(readFileSync(tokensPath, "utf8")) as {
    tokens: { ownerId: string; pid: number; token: string }[];
  }).tokens;
  const options = { pluginDataDir, host: fixture.host, csrfToken: FAKE_CSRF_TOKEN };
  const successor = await startGateway({ ...options, scopedTokens: [{ token: READ_TOKEN, scopes: ["read"] }] });
  let both: ReturnType<typeof registrations>;
  try {
    both = registrations();
  } finally {
    await successor.close();
  }
  assert.equal(existsSync(handshakePath), false);
  const remaining = registrations();
  assert.ok(remaining.some(({ token }) => token === READ_TOKEN), "不得卸载祖先仍持有的共享令牌");
  const firstOwner = both.find(({ token }) => token === first.handshake.token)?.ownerId;
  const successorOwner = both.find(({ token }) => token === successor.handshake.token)?.ownerId;
  assert.match(firstOwner ?? "", UUID_V4);
  assert.match(successorOwner ?? "", UUID_V4);
  assert.notEqual(firstOwner, successorOwner);
  assert.deepEqual(both.filter(({ token }) => token === READ_TOKEN).map(({ ownerId }) => ownerId), [firstOwner, successorOwner]);
  assert.equal(remaining.length, 3);
  assert.ok(remaining.every(({ ownerId, pid }) => ownerId === firstOwner && pid === process.pid));

  // C 没有配置共享 scoped 令牌，必须从存活的 A 登记中取得脱敏值。
  fixture.conversations = [{
    id: "a1000000-1234-4567-89ab-cdef01234567", annotations: { title: `前 ${READ_TOKEN} / ${READ_TOKEN} 后` },
  }];
  const current = await startGateway(options);
  try {
    const { status, json } = await call(current.handshake.port, "/v1/conversations", {
      Authorization: `Bearer ${current.handshake.token}`,
    });
    assert.equal(status, 200);
    assert.equal((json.conversations as { title: string }[])[0].title, "前 [REDACTED] / [REDACTED] 后");
    await first.close();
    assert.equal(JSON.parse(readFileSync(handshakePath, "utf8")).port, current.handshake.port);
  } finally {
    await current.close();
  }
  assert.equal(existsSync(handshakePath), false);
  assert.equal(existsSync(tokensPath), false);
});

test("R6-I2 旧版回写和删除旧登记不改变新版归属，接班时仍脱敏旧令牌", async (t) => {
  const { fixture, logs } = await setup(t);
  const { pluginDataDir, host } = fixture;
  const legacyPath = join(pluginDataDir, "gateway-tokens.json");
  const tokensPath = join(pluginDataDir, "gateway-tokens-v2.json");
  const legacyPid = process.pid + 1;
  const earlierPid = process.pid + 2;
  const legacyToken = "t1-legacy-registration-token";
  const handshakeToken = "t1-old-handshake-token";
  const earlierRegistration = { pid: earlierPid, token: "t1-earlier-registration-token" };
  const earlierHandshake = { pid: earlierPid, token: "t1-earlier-handshake-token" };
  mkdirSync(pluginDataDir, { recursive: true });
  writeFileSync(legacyPath, JSON.stringify({
    tokens: [{ pid: legacyPid, token: legacyToken }, { pid: legacyPid, token: READ_TOKEN }, earlierRegistration],
  }), { mode: 0o600 });
  publishHandshake(pluginDataDir, {
    pid: legacyPid, token: handshakeToken, previousTokens: [earlierHandshake],
    host: "127.0.0.1", port: 12345, startedAt: "2026-12-01T12:00:00Z", version: "0.1.0",
  });

  const alivePids = new Set([process.pid, legacyPid, earlierPid]);
  const gateway = await startGateway({
    pluginDataDir, host, csrfToken: FAKE_CSRF_TOKEN,
    logger: (line) => logs.push(line),
    isPidAlive: (pid) => alivePids.has(pid),
    scopedTokens: [{ token: READ_TOKEN, scopes: ["read"] }],
  });
  try {
    const secrets = [legacyToken, READ_TOKEN, earlierRegistration.token, handshakeToken, earlierHandshake.token];
    const title = secrets.join(" / ");
    const masked = secrets.map(() => "[REDACTED]").join(" / ");
    fixture.conversations = [{ id: "a1000000-1234-4567-89ab-cdef01234567", annotations: { title } }];
    const list = () => call(gateway.handshake.port, "/v1/conversations", { Authorization: `Bearer ${READ_TOKEN}` });
    const { status, json } = await list();
    assert.equal(status, 200);
    assert.equal((json.conversations as { title: string }[])[0].title, masked);
    host.callConversationService = async () => { throw new Error("宿主读取异常：" + title); };
    assert.equal((await list()).status, 500);
    assert.ok(logs.some((line) => line.includes("宿主读取异常：" + masked)));
    assert.ok(secrets.every((token) => !logs.join("\n").includes(token)));

    assert.ok(existsSync(tokensPath), "新版必须使用独立的登记文件");
    const registration = readFileSync(tokensPath, "utf8");
    const parsed = JSON.parse(registration) as {
      tokens: { ownerId: string; pid: number; token: string }[];
      legacyTokens?: { pid: number; token: string }[];
    };
    const { tokens } = parsed;
    assert.deepEqual(tokens.map(({ token }) => token).sort(), [gateway.handshake.token, READ_TOKEN].sort());
    assert.match(tokens[0].ownerId, UUID_V4);
    assert.ok(tokens.every(({ ownerId, pid }) => ownerId === tokens[0].ownerId && pid === process.pid));
    assert.deepEqual(parsed.legacyTokens, [{ pid: legacyPid, token: handshakeToken }, earlierHandshake]);

    // 模拟 2f9a13b 解析时只留下 pid/token，退出时回写仍存活的旧条目。
    const legacy = JSON.parse(readFileSync(legacyPath, "utf8")) as { tokens: { pid: number; token: string }[] };
    const remaining = legacy.tokens.filter(({ pid }) => pid !== legacyPid).map(({ pid, token }) => ({ pid, token }));
    assert.deepEqual(remaining, [earlierRegistration]);
    writeFileSync(legacyPath, JSON.stringify({ tokens: remaining }));
    alivePids.delete(legacyPid);
    assert.equal(readFileSync(tokensPath, "utf8"), registration);
    // 最后一个旧实例退出，旧登记文件也被删除。
    rmSync(legacyPath);
    alivePids.delete(earlierPid);
    assert.equal(readFileSync(tokensPath, "utf8"), registration);
  } finally {
    await gateway.close();
  }
  assert.equal(existsSync(tokensPath), false);
});

test("R6-I2 新版启动和退出都不改写或删除仍有存活记录的旧登记", async (t) => {
  const { fixture: { pluginDataDir, host } } = await setup(t);
  const tokensPath = join(pluginDataDir, "gateway-tokens.json");
  const legacy = { pid: process.pid, token: READ_TOKEN };
  const dead = { pid: process.pid + 1, token: "t1-dead-legacy-token" };
  mkdirSync(pluginDataDir, { recursive: true });
  const original = JSON.stringify({ tokens: [legacy, dead] }, null, 2) + "\n";
  writeFileSync(tokensPath, original, { mode: 0o600 });
  const gateway = await startGateway({
    pluginDataDir, host, csrfToken: FAKE_CSRF_TOKEN, isPidAlive: (pid) => pid === process.pid,
    scopedTokens: [{ token: READ_TOKEN, scopes: ["read"] }],
  });
  try {
    assert.equal(readFileSync(tokensPath, "utf8"), original);
  } finally {
    await gateway.close();
  }
  assert.equal(readFileSync(tokensPath, "utf8"), original);
  assert.equal(existsSync(join(pluginDataDir, "gateway-tokens-v2.json")), false);
});

test("R6-I2 旧登记损坏或新版登记缺少归属时安全拒绝启动", async (t) => {
  const { fixture: { pluginDataDir }, logs, start } = await setup(t);
  mkdirSync(pluginDataDir, { recursive: true });
  const token = "t1-credential-in-invalid-registration";
  const unowned = JSON.stringify({ tokens: [{ pid: process.pid, token }] });
  const v2Path = join(pluginDataDir, "gateway-tokens-v2.json");
  for (const [path, contents] of [
    [join(pluginDataDir, "gateway-tokens.json"), unowned.slice(0, -1)],
    [v2Path, unowned],
  ]) {
    writeFileSync(path, contents, { mode: 0o600 });
    await assert.rejects(start(), { message: "Gateway startup failed: Cannot read the Gateway credential file" });
    assert.equal(existsSync(join(pluginDataDir, "gateway.json")), false);
    if (path !== v2Path) assert.equal(existsSync(v2Path), false, "拒绝启动前不得发布新版登记");
    assert.ok(readFileSync(path, "utf8") === contents, "损坏的登记不能被覆盖");
    rmSync(path);
  }
  assert.ok([token, READ_TOKEN, WRITE_TOKEN].every((secret) => !logs.join("\n").includes(secret)));
});

test("R7-I2 同 PID 旧握手与接班者 scoped 令牌相同时先迁移旧握手，接班者退出后下任继续脱敏", async (t) => {
  const { fixture } = await setup(t);
  const { pluginDataDir, host } = fixture;
  const tokensPath = join(pluginDataDir, "gateway-tokens-v2.json");
  mkdirSync(pluginDataDir, { recursive: true });
  publishHandshake(pluginDataDir, {
    pid: process.pid, token: READ_TOKEN,
    host: "127.0.0.1", port: 12346, startedAt: "2026-12-01T12:00:00Z", version: "0.1.0",
  });

  let legacyAlive = true;
  const isPidAlive = (pid: number) => (pid === process.pid ? legacyAlive : false);
  const successor = await startGateway({
    pluginDataDir, host, csrfToken: FAKE_CSRF_TOKEN, isPidAlive,
    scopedTokens: [{ token: READ_TOKEN, scopes: ["read"] }],
  });
  await successor.close();

  assert.ok(existsSync(tokensPath), "旧握手令牌仍存活，接班者退出后不能丢失迁移记录");
  assert.deepEqual(JSON.parse(readFileSync(tokensPath, "utf8")), {
    tokens: [], legacyTokens: [{ pid: process.pid, token: READ_TOKEN }],
  });

  fixture.conversations = [{ id: "a1000000-1234-4567-89ab-cdef01234567", annotations: { title: `旧令牌 ${READ_TOKEN}` } }];
  const next = await startGateway({ pluginDataDir, host, csrfToken: FAKE_CSRF_TOKEN, isPidAlive });
  try {
    const { status, json } = await call(next.handshake.port, "/v1/conversations", {
      Authorization: `Bearer ${next.handshake.token}`,
    });
    assert.equal(status, 200);
    assert.equal((json.conversations as { title: string }[])[0].title, "旧令牌 [REDACTED]");
    legacyAlive = false;
  } finally {
    await next.close();
  }
  assert.equal(existsSync(tokensPath), false);
});

test("Sidecar CLI 按固定端口更换握手，SIGTERM 关闭监听并清理文件", { timeout: 10_000 }, async (t) => {
  const { fixture, start } = await setup(t);
  const first = await start();
  const path = join(fixture.pluginDataDir, "gateway.json");
  // Windows 的 child.kill(SIGTERM) 会直接结束进程，改用 IPC 驱动同一个 Node 处理器。
  const signalBridge = 'process.once("message", () => { process.emit("SIGTERM"); process.disconnect(); });';
  const isWindows = process.platform === "win32";
  const fixedPort = await availablePort();
  const child = fork(sidecarCli, [], {
    execArgv: isWindows ? [`--import=data:text/javascript,${encodeURIComponent(signalBridge)}`] : [],
    env: { ...process.env, ...fixture.env, AGY_GATEWAY_PORT: String(fixedPort) },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exit = once(child, "close");
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  try {
    const published = await t.waitFor(() => {
      const contents = readFileSync(path, "utf8");
      assertNoCsrf(contents);
      const record = JSON.parse(contents) as { pid: number; port: number };
      assert.equal(record.pid, child.pid);
      return record;
    }, { timeout: 5_000 });
    assert.equal(published.port, fixedPort);
    assert.equal((await call(fixedPort, "/healthz")).status, 200);
    await first.close();
    assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, child.pid);
    if (isWindows) child.send("SIGTERM");
    else child.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
    assert.equal(existsSync(path), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
    assertNoCsrf(Buffer.concat(stderr).toString("utf8"));
  }
});

test("Sidecar CLI 非法端口配置退出 1 且不发布握手", async (t) => {
  const { fixture } = await setup(t);
  for (const port of ["abc", "-1", "08080", "65536", "0x50", "1.0", " 80", "80\n"]) {
    await assert.rejects(promisify(execFile)(process.execPath, [sidecarCli], {
      env: { ...process.env, ...fixture.env, AGY_GATEWAY_PORT: port },
      timeout: 3_000,
    }), { code: 1, stderr: /AGY_GATEWAY_PORT/ }, `must reject ${JSON.stringify(port)}`);
    assert.equal(existsSync(join(fixture.pluginDataDir, "gateway.json")), false);
  }
});

test("HTTP Gateway 先校验 Host 和 Origin，只放行白名单路由及授权 scope", async (t) => {
  const { fixture, start } = await setup(t);
  const { handshake: { port, version, token } } = await start();
  for (const authority of ["127.0.0.1", `localhost:${port}`, `[::1]:${port}`]) {
    const health = await call(port, "/healthz", { Host: authority });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { status: "ok", version, uptimeSec: health.json.uptimeSec });
    assert.ok(Number.isInteger(health.json.uptimeSec) && Number(health.json.uptimeSec) >= 0);
  }
  assert.equal((await call(port, "/healthz", {}, "GET", false)).status, 403);
  for (const authority of ["gateway.example", "127.0.0.1.example", "127.0.0.2", "localhost:65536", "127.0.0.1:0", "localhost:080"]) {
    assert.equal((await call(port, "/healthz", { Host: authority })).status, 403);
  }
  for (const origin of ["https://example.test", "null", ""]) {
    assert.equal((await call(port, "/healthz", { Origin: origin })).status, 403);
    assert.equal((await call(port, "/v1/status", { Origin: origin, Authorization: `Bearer ${token}` })).status, 403);
  }

  assert.equal((await call(port, "/v1/status")).status, 401);
  assert.equal((await call(port, "/v1/status", {}, "POST")).status, 401);
  assert.equal((await call(port, "/v1/status", { Authorization: "Bearer not-the-token" })).status, 401);
  assert.equal((await call(port, "/v1/status", { Authorization: `Bearer ${FAKE_CSRF_TOKEN}` })).status, 401);
  assert.equal((await call(port, "/v1/status", { Authorization: `Bearer ${WRITE_TOKEN}` })).status, 403);
  assert.equal((await call(port, "/product.v1.ConversationService/ListConversations", {
    Authorization: `Bearer ${token}`,
  }, "POST")).status, 404);
  assert.equal((await call(port, "/not-a-route")).status, 404);
  for (const path of ["/healthz", "/v1/status"]) {
    const invalidMethod = await call(port, path, { Authorization: `Bearer ${token}` }, "POST");
    assert.equal(invalidMethod.status, 405);
    assert.equal(invalidMethod.allow, "GET");
  }
  assert.deepEqual(fixture.conversationCalls, []);
  assert.equal((await call(port, "/v1/status", { Authorization: `Bearer ${READ_TOKEN}` })).status, 200);
});

test("16 KiB 内的大量请求头不会遮住尾部 Origin 或重复安全头", async (t) => {
  const { start } = await setup(t);
  const { handshake: { port, token } } = await start();
  // 跨过 Node 默认条数上限，仍在 16 KiB 字节上限内。
  const headers = Array.from({ length: 2_020 }, (_, i) => `x${i.toString(36)}:1`);
  const base = ["GET /v1/status HTTP/1.1", "Host: localhost", `Authorization: Bearer ${token}`, ...headers];
  for (const [tail, expected] of [
    ["Origin: https://evil.example", 403],
    ["Host: localhost", 403],
    [`Authorization: Bearer ${token}`, 401],
  ] as const) {
    const response = await rawHttp(port, [...base, tail]);
    assert.match(response, new RegExp(`^HTTP/1.1 ${expected} `));
  }
});

test("已登记 GET 路由拒绝有请求体的消息并关闭连接", async (t) => {
  const { fixture, start } = await setup(t);
  const { handshake: { port, token } } = await start();
  for (const path of ["/healthz", "/v1/status"]) {
    const base = [`GET ${path} HTTP/1.1`, "Host: localhost", `Authorization: Bearer ${token}`];
    for (const framing of [["Content-Length: 1"], ["Transfer-Encoding: chunked"],
      ["Content-Length: 1", "Expect: 100-continue"]]) {
      const response = await rawHttp(port, [...base, ...framing], "keep-alive");
      assert.match(response, /^HTTP\/1.1 400 /);
      assert.match(response, /^Connection: close\r?$/im);
    }
    assert.match(await rawHttp(port, [...base, "Content-Length: 0"]), /^HTTP\/1.1 200 /);
  }
  assert.equal(fixture.conversationCalls.length, 1);
});

test("停机取消正在等待 LS 响应正文的状态探针并清除握手", async (t) => {
  const { fixture, start } = await setup(t);
  fixture.listFailure = "pending";
  const gateway = await start(fixture.host, 200);
  const { port, token } = gateway.handshake;
  const inFlight = call(port, "/v1/status", { Authorization: `Bearer ${token}` }).catch(() => undefined);
  await t.waitFor(() => assert.equal(fixture.conversationCalls.length, 1));

  const startedAt = performance.now();
  await gateway.close();
  await t.waitFor(() => assert.equal(fixture.closedPendingCalls, 1), { timeout: 400 });
  assert.ok(performance.now() - startedAt < 750, "shutdown should not wait for the LS request timeout");
  assert.equal(existsSync(join(fixture.pluginDataDir, "gateway.json")), false);
  await inFlight;
});

test("停机期限到期时关闭不响应取消的在途连接", async (t) => {
  const { fixture, start } = await setup(t);
  const probing = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<{ ok: boolean }>();
  const gateway = await start({
    ...fixture.host,
    checkHealth() {
      probing.resolve();
      return probe.promise;
    },
  }, 100);
  const { port, token } = gateway.handshake;
  const inFlight = call(port, "/v1/status", { Authorization: `Bearer ${token}` }).catch(() => undefined);
  try {
    await probing.promise;
    assert.equal(await Promise.race([gateway.close().then(() => true), delay(750, false, { ref: false })]), true);
    assert.equal(existsSync(join(fixture.pluginDataDir, "gateway.json")), false);
    await inFlight;
  } finally {
    probe.resolve({ ok: false });
  }
});

test("短暂 SQLite 写锁释放后，停机仍成功核对并删除握手", async (t) => {
  const { fixture, start } = await setup(t);
  const gateway = await start();
  const holder = new DatabaseSync(join(fixture.pluginDataDir, "gateway.sqlite"));
  try {
    holder.exec("BEGIN IMMEDIATE");
    const release = delay(250).then(() => holder.exec("COMMIT"));
    const [closed, released] = await Promise.allSettled([gateway.close(), release]);
    assert.deepEqual(released, { status: "fulfilled", value: undefined });
    if (closed.status === "rejected") throw closed.reason;
    assert.equal(existsSync(join(fixture.pluginDataDir, "gateway.json")), false);
  } finally {
    holder.close();
  }
});

test("LS 离线、拒绝、回包异常或分页不前进时，状态有界降级且不带 CSRF", async (t) => {
  const { fixture, logs, start } = await setup(t);
  const { handshake: { port, token } } = await start();
  const getStatus = () => call(port, "/v1/status", { Authorization: `Bearer ${token}` });
  fixture.online = false;
  const offline = await getStatus();
  assert.equal(offline.status, 200);
  assert.equal(offline.json.lsConnected, false);
  assert.equal(offline.json.projectCount, 0);
  assert.deepEqual(fixture.conversationCalls, []);

  fixture.online = true;
  fixture.conversations = [{ id: "c1", metadata: { projectId: "p1" } }];
  for (const failure of ["http", "malformed", "repeated-page"] as const) {
    fixture.listFailure = failure;
    fixture.conversationCalls.length = 0;
    const degraded = await getStatus();
    assert.equal(degraded.status, 200);
    assert.equal(degraded.json.lsConnected, false);
    assert.equal(degraded.json.projectCount, 0);
    assert.ok(fixture.conversationCalls.length <= 3, "must stop on a repeated cursor");
  }
  assert.ok(logs.length > 0, "LS failures should be diagnosable");
  assertNoCsrf(logs.join("\n"));
});

for (const pageCount of [20, 21]) {
  test(pageCount === 20 ? "第 20 页是末页时不附带截断标记" : "分页触顶时 LS 仍在线，并报告已统计的 Project 数", async (t) => {
    const { fixture, logs, start } = await setup(t);
    fixture.pageLimit = 1;
    fixture.conversations = Array.from({ length: pageCount }, (_, i) => ({ id: `c${i}`, projectId: `p${i}` }));
    await start();
    const status = await new GatewayClient(fixture.pluginDataDir).getStatus();
    assert.equal(status.lsConnected, true);
    assert.equal(status.projectCount, 20);
    assert.equal(fixture.conversationCalls.length, 20);
    if (pageCount === 20) {
      assert.equal(Object.hasOwn(status, "projectCountTruncated"), false);
      assert.deepEqual(logs, []);
    } else {
      assert.deepEqual(Object.entries(status).find(([key]) => key === "projectCountTruncated"), ["projectCountTruncated", true]);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /page limit/);
    }
  });
}

test("宿主异常中的 CSRF 在日志和启动错误中脱敏", async (t) => {
  const { fixture, logs, start } = await setup(t);
  const { handshake: { port, token } } = await start({
    ...fixture.host,
    async callConversationService() {
      throw new Error(`fake LS error containing ${FAKE_CSRF_TOKEN}`);
    },
  });
  const degraded = await call(port, "/v1/status", { Authorization: `Bearer ${token}` });
  assert.equal(degraded.status, 200);
  assert.equal(degraded.json.lsConnected, false);
  assertNoCsrf(logs.join("\n"));
  assert.ok(logs.some((line) => line.includes("[REDACTED]")));

  let failure: unknown;
  try {
    await startGateway({ host: fixture.host, pluginDataDir: join(fixture.appDataDir, FAKE_CSRF_TOKEN, "\0"), csrfToken: FAKE_CSRF_TOKEN });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof Error);
  assertNoCsrf(failure.message);
  assertNoCsrf(failure.stack ?? "");
});
