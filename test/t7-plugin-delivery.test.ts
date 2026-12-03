import assert from "node:assert/strict";
import { exec, execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startGateway } from "#app/gateway/server";
import { installPlugin } from "#app/plugin/install";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost, FAKE_CSRF_TOKEN } from "./fixtures/fake-antigravity-host.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const expectedLogo = readFileSync(join(repoRoot, "assets", "logo.svg"));
const expectedReadme = readFileSync(join(repoRoot, "README.md"));
const expectedPrompts = [
  "查看 AGY Easy Manager 网关状态和全部活跃项目",
  "按三层渐进模式总结其他项目最近一次排查会话的结论",
  "给指定会话排队发送任务并等待本轮完成后返回结果",
];
const spec = readAgentCopySpec();
const sidecarPath = "sidecars/gateway/sidecar.json";
const hook = { type: "command", command: "node --no-warnings dist/hooks/cli.js", timeout: 5 };
const sidecar = {
  command: "node", args: ["main.mjs"], restart_policy: "always",
  display_name: "AGY Easy Manager Gateway",
  description: "Zero-intrusion local Conversation management gateway for Antigravity.",
  has_web_ui: false,
};
const mcp = {
  command: "node", args: ["${PLUGIN_ROOT}/dist/mcp/cli.js"], timeoutSeconds: 180,
  env: { PLUGIN_ROOT: "${PLUGIN_ROOT}", PLUGIN_DATA: "${PLUGIN_DATA}", NODE_NO_WARNINGS: "1" },
};
const { name, version, private: isPrivate, type, engines, dependencies } = json(join(repoRoot, "package.json"));
const runtimePackage = { name, version, private: isPrivate, type, engines, dependencies };
const entries = Object.entries(json(join(repoRoot, "package-lock.json")).packages) as
  Array<[string, { version: string; dev?: boolean; optional?: boolean }]>;

function json(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function scratchDirectory(t: TestContext) {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, "agy-t7-"));
  t.after(() => {
    const target = realpathSync(dir);
    const belowBase = relative(base, target);
    assert.ok(!isAbsolute(belowBase) && /^agy-t7-[^/\\]+$/.test(belowBase));
    rmSync(target, { recursive: true });
  });
  return dir;
}

function assertRuntime(dir: string) {
  assert.deepEqual(json(join(dir, "package.json")), runtimePackage);
  for (const entry of ["gateway", "mcp", "hooks"]) {
    assert.ok(fs.statSync(join(dir, "dist", entry, "cli.js")).isFile());
  }
  assert.ok(!existsSync(join(dir, "dist", "test")));
  assert.ok(!existsSync(join(dir, "dist", "build.log")));
  for (const [path, { version, dev, optional }] of entries) {
    if (!path) continue;
    if (dev) assert.ok(!existsSync(join(dir, path)), path);
    else if (!optional || existsSync(join(repoRoot, path))) {
      assert.equal(json(join(dir, path, "package.json")).version, version, path);
    }
  }
}

function assertManifests(dir: string) {
  assert.deepEqual(json(join(dir, "plugin.json")), {
    name: "agy-easy-manager", displayName: "AGY Easy Manager", version,
    description: "零侵入 Antigravity 本地会话管理网关插件，支持跨项目发现、三层结构化阅读、受控发信排队与两阶段安全删除。",
    logo: "assets/logo.svg",
    author: { name: "ONEGAYI" },
    repository: "https://github.com/ONEGAYI/agy-easy-manager",
    suggestedPrompts: expectedPrompts,
  });
  assert.deepEqual(readFileSync(join(dir, "assets", "logo.svg")), expectedLogo);
  assert.deepEqual(readFileSync(join(dir, "README.md")), expectedReadme);
  assert.deepEqual(json(join(dir, "mcp_config.json")), { mcpServers: { gateway: mcp } });
  assert.deepEqual(json(join(dir, "hooks.json")), { "agy-easy-manager": { SessionStart: [hook], Stop: [hook] } });
  const rules = readFileSync(join(dir, "rules", "AGENTS.md"), "utf8");
  assert.equal(rules, spec.rules);
  assert.ok(rules.split("\n").length <= 10);
  assert.equal(readFileSync(join(dir, "sidecars", "gateway", "main.mjs"), "utf8").trim(),
    'import "../../dist/gateway/cli.js";');
}

const describedFields = {
  help: [],
  gateway_status: [],
  list_projects: ["query", "matchMode"],
  list_conversations: ["query", "matchMode", "project"],
  read_conversation_messages: ["query", "matchMode", "conversation", "mode"],
  create_conversation: ["project", "model"],
  update_conversation: ["conversation"],
  delete_conversation: ["confirmToken"],
  manage_project_alias: [],
  send_message: ["ifBusy", "fromConversationId"],
  wait_reply: [],
  manage_queue: ["conversation", "project", "mode"],
} as const;

function schemaDescriptions(value: unknown, path = ""): Array<[string, unknown]> {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "description" ? [[path, item]] : schemaDescriptions(item, path ? path + "." + key : key));
}

test("两个真实 CLI 并发隔离构建同一目标，最终插件可独立运行且无构建或锁残留", { timeout: 60_000 }, async (t) => {
  const scratch = scratchDirectory(t);
  const source = join(scratch, "source");
  const targetDir = join(scratch, "plugins", "AGY 插件");
  const configPath = join(scratch, "config.json");
  mkdirSync(join(source, "assets"), { recursive: true });
  mkdirSync(join(source, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "src"), join(source, "src"), { recursive: true });
  for (const path of [
    "assets/logo.svg", "README.md", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json", "scripts/install-plugin.mjs",
  ]) {
    copyFileSync(join(repoRoot, path), join(source, path));
  }
  symlinkSync(join(repoRoot, "node_modules"), join(source, "node_modules"), "junction");
  // 共享 dist 故意只有哨兵：安装必须既不依赖也不修改它。
  mkdirSync(join(source, "dist"));
  const sentinel = join(source, "dist", "keep.txt");
  writeFileSync(sentinel, "共享 dist 保持原样");
  writeFileSync(configPath, '{"unrelated":true}\n');
  const install = (target: string, ...args: string[]) =>
    promisify(execFile)(process.execPath, [join(source, "scripts", "install-plugin.mjs"), "--target", target, ...args], {
      cwd: scratch, encoding: "utf8", windowsHide: true, timeout: 40_000,
    });
  await assert.rejects(install(targetDir, "--skip-build"), { code: 1, stderr: /dist.*cli\.js/ });
  const outputs = await Promise.allSettled([install(targetDir), install(targetDir + "/../AGY 插件")]);
  for (const result of outputs) {
    if (result.status === "rejected") throw result.reason;
    const { stdout } = result.value;
    assert.match(stdout, /sidecars\.agy-easy-manager\/gateway/);
    assert.ok(stdout.includes(targetDir));
  }
  assert.deepEqual(readdirSync(join(source, "dist")), ["keep.txt"]);
  assert.equal(readFileSync(sentinel, "utf8"), "共享 dist 保持原样");
  assert.deepEqual(readdirSync(dirname(targetDir)), ["AGY 插件"]);
  assert.deepEqual(readdirSync(scratch).sort(), ["config.json", "plugins", "source"]);
  assert.equal(readFileSync(configPath, "utf8"), '{"unrelated":true}\n');
  assertRuntime(targetDir);
  assertManifests(targetDir);
  const gatewayDir = join(targetDir, "sidecars", "gateway");
  const sidecarConfig: typeof sidecar = json(join(targetDir, sidecarPath));
  assert.deepEqual(sidecarConfig, sidecar);

  const fixture = await createFakeAntigravityHost();
  try {
    const id = "74e3c6b3-697d-4e45-a4b1-bcb4f1f97401";
    const projectId = "74e3c6b3-697d-4e45-a4b1-bcb4f1f97402";
    fixture.conversations = [{ id, projectId }];
    const dataDir = join(scratch, "plugin-data");
    const env = {
      ...fixture.env, PLUGIN_DATA: dataDir, PLUGIN_ROOT: targetDir, NODE_NO_WARNINGS: "1",
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    };
    const gateway = spawn(process.execPath, sidecarConfig.args, {
      cwd: gatewayDir, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
    });
    const closed = new Promise<void>((resolve) => gateway.once("close", () => resolve()));
    let spawnError: Error | undefined;
    let stderr = "";
    gateway.on("error", (error) => { spawnError = error; });
    gateway.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const client = new Client({ name: "t7-installed-plugin", version: "1.0.0" });
    try {
      const deadline = performance.now() + 8_000;
      while (!existsSync(join(dataDir, "gateway.json"))) {
        if (spawnError) throw spawnError;
        assert.ok(gateway.exitCode === null && gateway.signalCode === null, stderr);
        assert.ok(performance.now() < deadline, "安装后的 Sidecar 未发布握手：" + stderr);
        await delay(20);
      }

      const config: typeof mcp = json(join(targetDir, "mcp_config.json")).mcpServers.gateway;
      const expand = (value: string) => value.replaceAll("${PLUGIN_ROOT}", targetDir).replaceAll("${PLUGIN_DATA}", dataDir);
      await client.connect(new StdioClientTransport({
        command: process.execPath, cwd: targetDir, args: config.args.map(expand),
        env: Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, expand(value)])),
      }), { timeout: 8_000 });
      const call = async (name: string, args?: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        assertNoCsrf(JSON.stringify(result));
        return result;
      };

      const { structuredContent: status } = await call("gateway_status");
      assert.ok(typeof status === "object" && status && "uptimeSec" in status && typeof status.uptimeSec === "number");
      assert.deepEqual(status, {
        version, uptimeSec: status.uptimeSec, lsConnected: true,
        projectCount: 1, queuedEnvelopeCount: 0, activeWaiters: 0,
      });

      const hooks = json(join(targetDir, "hooks.json"))["agy-easy-manager"];
      for (const hookEventName of ["SessionStart", "Stop"]) {
        const previousCalls = fixture.conversationCalls.length;
        const run = promisify(exec)(hooks[hookEventName][0].command, {
          cwd: targetDir, env, windowsHide: true, timeout: 5_000,
        });
        run.child.stdin!.end(JSON.stringify({
          hookEventName, conversationId: id, workspacePaths: [scratch], fullyIdle: false,
        }));
        assert.deepEqual(await run, { stdout: "{}", stderr: "" });
        assert.deepEqual(fixture.conversationCalls.slice(previousCalls), [
          { method: "GetConversation", body: { conversationId: id } },
        ]);
      }

      await t.test("安装包暴露的 12 个工具、Schema 短注与全部 help 文案逐字符合事实源", async () => {
        const { tools, nextCursor } = await client.listTools({}, { timeout: 5_000 });
        const names = Object.keys(spec.descriptions).sort();
        assert.equal(names.length, 12);
        assert.equal(nextCursor, undefined);
        assert.deepEqual(tools.map(({ name }) => name).sort(), names);
        assert.deepEqual(Object.keys(spec.manuals).sort(), names);
        function assertShort(text: string, limit: number) {
          assert.doesNotMatch(text, /[\r\n]/);
          assert.ok([...text].length <= limit, text);
        }
        for (const tool of tools) {
          assert.equal(tool.description, spec.descriptions[tool.name], tool.name);
          assertShort(tool.description!, 80);
          const expected = describedFields[tool.name as keyof typeof describedFields].map((field) => {
            const text = spec.parameters[tool.name + "." + field] ?? spec.parameters[field];
            assert.equal(typeof text, "string", field);
            assertShort(text, 45);
            return ["properties." + field, text];
          });
          assert.deepEqual(schemaDescriptions(tool.inputSchema).sort(), expected.sort(), tool.name);
        }
        assert.ok(spec.index.split("\n").length <= 20);
        assert.deepEqual((await call("help")).content, [{ type: "text", text: spec.index }]);
        for (const tool of names) {
          const manual = spec.manuals[tool];
          assert.ok(manual.split("\n").length <= 25, tool);
          assert.deepEqual((await call("help", { tool })).content, [{ type: "text", text: manual }], tool);
        }
      });
    } finally {
      try {
        await client.close();
      } finally {
        gateway.kill();
        await closed;
        assertNoCsrf(stderr);
      }
    }
  } finally {
    await fixture.close();
  }
});

test("首次安装和覆盖安装均最后原子发布，覆盖前先撤下旧 Sidecar", (t) => {
  const targetDir = join(scratchDirectory(t), "plugin");
  const install = () => {
    const events: string[] = [];
    const manifest = join(targetDir, sidecarPath);
    const upgrade = existsSync(manifest);
    const renameSync = fs.renameSync;
    const rename = t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof fs.renameSync>) => {
      if (to === manifest) {
        assert.equal(existsSync(manifest), false);
        assert.equal(dirname(String(from)), dirname(manifest));
        assert.deepEqual(json(String(from)), sidecar);
        assertRuntime(targetDir);
        assertManifests(targetDir);
        events.push("rename");
      }
      return renameSync(from, to);
    });
    syncBuiltinESMExports();
    try {
      installPlugin({ repoRoot, targetDir, onStep(step) {
        events.push(step);
        assert.equal(existsSync(manifest), step === "sidecar-published");
        if (step === "sidecar-withdrawn") {
          assert.equal(existsSync(join(targetDir, "package.json")), upgrade);
          assert.equal(existsSync(join(targetDir, "dist", "build.log")), upgrade);
          assert.equal(existsSync(join(targetDir, "node_modules", "typescript")), upgrade);
          if (upgrade) assert.deepEqual(json(join(targetDir, "package.json")), { old: true });
        }
        if (step === "runtime-synced") assertRuntime(targetDir);
        if (step === "manifests-written") assertManifests(targetDir);
      } });
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(events, [
      "sidecar-withdrawn", "runtime-synced", "manifests-written", "verified", "rename", "sidecar-published",
    ]);
    assert.deepEqual(readdirSync(dirname(manifest)).sort(), ["main.mjs", "sidecar.json"]);
    assert.deepEqual(json(manifest), sidecar);
  };
  install();
  writeFileSync(join(targetDir, "package.json"), '{"old":true}\n');
  writeFileSync(join(targetDir, "dist", "build.log"), "stale log");
  mkdirSync(join(targetDir, "dist", "test"));
  mkdirSync(join(targetDir, "node_modules", "typescript"));
  writeFileSync(join(targetDir, "keep.txt"), "用户文件");
  install();
  assert.equal(readFileSync(join(targetDir, "keep.txt"), "utf8"), "用户文件");
});

test("没有完整编译产物时保持现有 Sidecar；中途写入失败时不发布", (t) => {
  const scratch = scratchDirectory(t);
  const targetDir = join(scratch, "plugin");
  const manifest = join(targetDir, sidecarPath);
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(join(targetDir, "plugin.json"), JSON.stringify({ name }));
  writeFileSync(manifest, '{"old":true}\n');
  const options = { targetDir, includeProdDependencies: false };
  assert.throws(() => installPlugin({ ...options, repoRoot: join(scratch, "unbuilt") }), /dist.*cli\.js/);
  assert.deepEqual(json(manifest), { old: true });

  const noLogoRepo = join(scratch, "no-logo");
  mkdirSync(noLogoRepo, { recursive: true });
  copyFileSync(join(repoRoot, "package.json"), join(noLogoRepo, "package.json"));
  copyFileSync(join(repoRoot, "README.md"), join(noLogoRepo, "README.md"));
  symlinkSync(join(repoRoot, "src"), join(noLogoRepo, "src"), "junction");
  symlinkSync(join(repoRoot, "dist"), join(noLogoRepo, "dist"), "junction");
  assert.throws(() => installPlugin({ ...options, repoRoot: noLogoRepo }), /assets.*logo\.svg/);
  assert.deepEqual(json(manifest), { old: true });

  const noReadmeRepo = join(scratch, "no-readme");
  mkdirSync(join(noReadmeRepo, "assets"), { recursive: true });
  copyFileSync(join(repoRoot, "package.json"), join(noReadmeRepo, "package.json"));
  copyFileSync(join(repoRoot, "assets", "logo.svg"), join(noReadmeRepo, "assets", "logo.svg"));
  symlinkSync(join(repoRoot, "src"), join(noReadmeRepo, "src"), "junction");
  symlinkSync(join(repoRoot, "dist"), join(noReadmeRepo, "dist"), "junction");
  assert.throws(() => installPlugin({ ...options, repoRoot: noReadmeRepo }), /README\.md/);
  assert.deepEqual(json(manifest), { old: true });

  writeFileSync(join(targetDir, "assets"), "not a directory");
  assert.throws(() => installPlugin({ ...options, repoRoot }), /assets/);
  assert.deepEqual(json(manifest), { old: true });
  rmSync(join(targetDir, "assets"));

  mkdirSync(join(targetDir, "hooks.json"));
  const events: string[] = [];
  assert.throws(() => installPlugin({ ...options, repoRoot, onStep: (step) => events.push(step) }), /hooks\.json/);
  assert.deepEqual(events, ["sidecar-withdrawn", "runtime-synced"]);
  assert.ok(!existsSync(manifest));
  assert.ok(!existsSync(join(targetDir, "node_modules")));

  const incomplete = join(scratch, "incomplete");
  assert.throws(() => installPlugin({
    ...options, targetDir: incomplete, repoRoot,
    onStep(step) {
      if (step === "manifests-written") rmSync(join(incomplete, "dist", "hooks", "cli.js"));
    },
  }), /dist.*hooks.*cli\.js/);
  assert.ok(!existsSync(join(incomplete, sidecarPath)));

  const missingLogoTarget = join(scratch, "missing-logo-target");
  assert.throws(() => installPlugin({
    ...options, targetDir: missingLogoTarget, repoRoot,
    onStep(step) {
      if (step === "manifests-written") rmSync(join(missingLogoTarget, "assets", "logo.svg"));
    },
  }), /assets.*logo\.svg/);
  assert.ok(!existsSync(join(missingLogoTarget, sidecarPath)));

  const missingReadmeTarget = join(scratch, "missing-readme-target");
  assert.throws(() => installPlugin({
    ...options, targetDir: missingReadmeTarget, repoRoot,
    onStep(step) {
      if (step === "manifests-written") rmSync(join(missingReadmeTarget, "README.md"));
    },
  }), /README\.md/);
  assert.ok(!existsSync(join(missingReadmeTarget, sidecarPath)));
});

test("安装 CLI 拒绝非本插件的非空 --target，原有文件不变", (t) => {
  const scratch = scratchDirectory(t);
  const directory = join(scratch, "unrelated");
  const untouched = [
    ["dist/main.js", "现有编译产物"],
    ["node_modules/keep/package.json", '{"name":"keep"}'],
    ["package.json", '{"name":"some-other-project"}'],
  ];
  for (const [path, contents] of untouched) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), contents);
  }
  assert.throws(() => execFileSync(process.execPath, [join(repoRoot, "scripts", "install-plugin.mjs"), "--target", directory], {
    cwd: scratch, encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: "pipe",
  }), { status: 1, stderr: /非空.*不属于/ });
  for (const [path, contents] of untouched) assert.equal(readFileSync(join(directory, path), "utf8"), contents);
  assert.deepEqual(readdirSync(directory).sort(), ["dist", "node_modules", "package.json"]);
  assert.deepEqual(readdirSync(scratch), ["unrelated"]);
});

for (const failsMidCopy of [false, true]) {
  test(`双进程并发安装同一目标：${failsMidCopy ? "首进程复制中途失败后" : "首进程发布后"}第二个才能进入`, { timeout: 20_000 }, async (t) => {
    const scratch = scratchDirectory(t);
    const directory = join(scratch, "plugin");
    const manifest = join(directory, sidecarPath);
    const copyStarted = join(scratch, "copy-started");
    const release = join(scratch, "release");
    const competitorReady = join(scratch, "competitor-ready");
    const competitorEntered = join(scratch, "competitor-entered");
    const worker = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      import { join } from 'node:path';
      const [repoRoot, targetDir, role, started, release, ready, entered, fail] = process.argv.slice(1);
      const { installPlugin } = await import(pathToFileURL(join(repoRoot, "dist", "plugin", "install.js")));
      if (role === "first") {
        const copy = fs.copyFileSync;
        let paused = false;
        fs.copyFileSync = (...args) => {
          copy(...args);
          if (paused) return;
          paused = true;
          fs.writeFileSync(started, "");
          const word = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 7000;
          while (!fs.existsSync(release)) {
            if (Date.now() >= deadline) throw new Error("test release missing");
            Atomics.wait(word, 0, 0, 10);
          }
          if (fail === "true") throw new Error("模拟复制中途失败");
        };
        syncBuiltinESMExports();
      } else fs.writeFileSync(ready, "");
      installPlugin({ repoRoot, targetDir, onStep(step) {
        if (role === "second" && step === "sidecar-withdrawn") fs.writeFileSync(entered, "");
      } });
    `;
    function run(role: "first" | "second", target: string) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", worker, repoRoot, target, role,
        copyStarted, release, competitorReady, competitorEntered, String(failsMidCopy)], {
        cwd: scratch, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], timeout: 10_000,
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      return once(child, "close").then(([code]) => ({ code, stderr }));
    }
    const first = run("first", directory);
    let second: ReturnType<typeof run> | undefined;
    try {
      await t.waitFor(() => assert.ok(existsSync(copyStarted)), { timeout: 5_000 });
      assert.ok(!existsSync(manifest));
      second = run("second", directory + "/../plugin");
      await t.waitFor(() => assert.ok(existsSync(competitorReady)), { timeout: 5_000 });
      await delay(200);
      assert.ok(!existsSync(competitorEntered), "不能在首进程仍复制时进入安装");
      assert.ok(!existsSync(manifest), "复制半途不可发布 sidecar.json");
    } finally {
      writeFileSync(release, "");
      await Promise.allSettled([first, second]);
    }
    const original = await first;
    const replacement = await second!;
    assert.equal(original.code, failsMidCopy ? 1 : 0, original.stderr);
    if (failsMidCopy) assert.match(original.stderr, /模拟复制中途失败/);
    assert.equal(replacement.code, 0, replacement.stderr);
    assertRuntime(directory);
    assertManifests(directory);
    assert.deepEqual(json(manifest), sidecar);
    assert.deepEqual(readdirSync(scratch).sort(), ["competitor-entered", "competitor-ready", "copy-started", "plugin", "release"]);
  });
}

const SMOKE_SCRIPT = join(repoRoot, "scripts", "smoke-real-host.mjs");
const [SMOKE_A, SMOKE_B, SEED_A, SEED_B] = ["a", "b", "c", "d"].map((prefix) => prefix + "cdf1230-0000-4000-8000-000000000000");

test("烟测 CLI 连接已安装插件的托管握手，跨 Project 派发、读到 L2 分片并删除两条带标记会话", { timeout: 30_000 }, async (t) => {
  const directory = join(scratchDirectory(t), "plugin");
  installPlugin({ repoRoot, targetDir: directory });
  const installedMcp = join(directory, "dist", "mcp", "cli.js");
  const proof = join(directory, "used-installed-mcp");
  const cli = readFileSync(installedMcp, "utf8");
  writeFileSync(installedMcp, cli.replace(/^#!.*\r?\n/, "") + `\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(proof)}, "installed");\n`);

  const fixture = await createFakeAntigravityHost();
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  t.after(async () => {
    try { await gateway?.close(); } finally { await fixture.close(); }
  });
  fixture.conversations = [{ id: SEED_A, projectId: SMOKE_A }, { id: SEED_B, projectId: SMOKE_B }];
  const original = fixture.host.callConversationService;
  const created: string[] = [];
  const startRows = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "初始化" },
    { type: "PLANNER_RESPONSE", source: "MODEL", content: "AGY_SMOKE_READY" },
  ];
  const asJsonl = (rows: Record<string, unknown>[]) => rows.map((row, step_index) => JSON.stringify({ ...row, step_index })).join("\n");
  const transcript = (id: string, rows: Record<string, unknown>[]) => fixture.writeTranscript(id, asJsonl(rows));
  fixture.host.callConversationService = async <TReq, TRes>(method: string, body: TReq, signal?: AbortSignal) => {
    const result = await original<TReq, TRes>(method, body, signal);
    if (method === "CreateConversation") {
      const { id } = (result as { conversation: { id: string } }).conversation;
      created.push(id);
      fixture.conversations.find((item) => item.id === id)!.state = { runState: "RUN_STATE_IDLE" };
      transcript(id, startRows);
    }
    return result;
  };
  let corruptStep = false;
  const markers: string[] = [];
  fixture.beforeDelivery = ({ recipientId, content }) => {
    const wakeMarker = /AGY_SMOKE_WAKE_OK(?:_[a-z0-9-]+)?/.exec(content)?.[0];
    assert.ok(wakeMarker);
    markers.push(wakeMarker);
    const rows = [...startRows, { type: "SYSTEM_MESSAGE", source: "SYSTEM", content },
      { type: "PLANNER_RESPONSE", source: "MODEL", content: wakeMarker + "🙂" }];
    const compact = transcript(recipientId, rows);
    if (corruptStep) {
      rows.at(-1)!.content = markers[0] + "🙂"; // 步号、类型均正确，只有正文属于上一次唤醒。
      writeFileSync(join(dirname(compact), "transcript_full.jsonl"), asJsonl(rows));
    }
  };
  gateway = await startGateway({ host: fixture.host, pluginDataDir: fixture.pluginDataDir, csrfToken: FAKE_CSRF_TOKEN });
  const env = { ...process.env };
  for (const name of ["ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_AGENTAPI_EXE", "PLUGIN_DATA"]) delete env[name];
  const run = () => promisify(execFile)(process.execPath, [SMOKE_SCRIPT,
    "--plugin-dir", directory, "--plugin-data", fixture.pluginDataDir, "--project-a", SMOKE_A, "--project-b", SMOKE_B,
  ], { cwd: directory, env, encoding: "utf8", windowsHide: true, timeout: 20_000 });
  const { stdout, stderr } = await run();
  assert.match(stdout, /跨项目/);
  assert.match(stdout, /L2 分片/);
  assert.match(stdout, /两阶段删除/);
  assert.equal(stderr, "");
  assert.equal(readFileSync(proof, "utf8"), "installed");
  const calls = fixture.conversationCalls.filter(({ method }) => method === "CreateConversation")
    .map(({ body }) => body as { projectId: string; model: string; tags: string[] });
  assert.deepEqual(calls.map(({ projectId, model }) => [projectId, model]), [[SMOKE_A, "flash_lite"], [SMOKE_B, "flash_lite"]]);
  assert.notEqual(calls[0].tags[0], calls[1].tags[0]);
  assert.equal(fixture.deliveries.length, 1);
  assert.deepEqual([fixture.deliveries[0].recipientId, fixture.deliveries[0].projectId], [created[1], SMOKE_B]);
  assert.ok(fixture.deliveries[0].content.includes("fromConversationId: " + created[0]));
  assert.deepEqual(fixture.conversations.map(({ id }) => id), [SEED_A, SEED_B]);

  await t.test("L2 步号正确却返回上一轮正文时，命令报错并清理本次会话", async () => {
    corruptStep = true;
    await assert.rejects(run(), { code: 1, stderr: /L2 step.*预期.*标记/ });
    assert.equal(markers.length, 2);
    assert.notEqual(markers[0], markers[1]);
    assert.deepEqual(fixture.conversations.map(({ id }) => id), [SEED_A, SEED_B]);
  });
});

type SmokeArgs = Record<string, unknown>;
type RunSmokeScenario = (call: (name: string, args?: SmokeArgs) => Promise<object>, options: {
  projectA?: string; projectB?: string; cleanupTimeoutMs: number; pollMs: number; log: (message: string) => void; warn: (message: string) => void;
}) => Promise<void>;

for (const outcome of ["late", "unknown", "mutable-only"] as const) {
  test(`烟测创建响应丢失：${outcome === "late" ? "多次空查后回收迟到会话" : outcome === "unknown" ? "窗口耗尽保留人工清理标记" : "仅有可变标签不执行删除"}`, async () => {
    const { runSmokeScenario } = await import(new URL("../../scripts/smoke-real-host.mjs", import.meta.url).href) as {
      runSmokeScenario: RunSmokeScenario;
    };
    const warnings: string[] = [];
    const deletes: SmokeArgs[] = [];
    let polls = 0;
    let tag: string | undefined;
    const call = async (name: string, args: SmokeArgs = {}) => {
      switch (name) {
        case "gateway_status": return { lsConnected: true };
        case "list_projects": return { projects: [{ projectId: SMOKE_A }, { projectId: SMOKE_B }] };
        case "create_conversation":
          assert.equal(args.project, SMOKE_A);
          tag = (args.tags as string[])[0];
          throw new Error("创建响应已断开");
        case "list_conversations": {
          const candidate = { id: SEED_A, projectId: SMOKE_A, metadataTags: outcome === "mutable-only" ? [] : [tag], annotationTags: [tag] };
          if (args.query !== undefined) {
            assert.equal(args.query, SEED_A);
            return { conversations: [candidate] };
          }
          assert.deepEqual(args.tags, [tag]);
          assert.equal(args.project, SMOKE_A);
          polls++;
          return { conversations: polls >= 3 && outcome !== "unknown" ? [candidate] : [] };
        }
        case "delete_conversation":
          deletes.push(args);
          return args.confirmToken
            ? { dryRun: false, deletedIds: [SEED_A] }
            : { dryRun: true, targets: [{ id: SEED_A, projectId: SMOKE_A }], confirmToken: "confirmation-token" };
        default: throw new Error("意外工具调用：" + name);
      }
    };
    await assert.rejects(runSmokeScenario(call, {
      projectA: SMOKE_A, projectB: SMOKE_B, cleanupTimeoutMs: 200, pollMs: 15,
      log: () => {}, warn: (line) => warnings.push(line),
    }), /创建响应已断开/);
    assert.ok(polls >= 3);
    if (outcome === "late") {
      assert.deepEqual(deletes, [{ conversations: [SEED_A] }, { conversations: [SEED_A], confirmToken: "confirmation-token" }]);
      assert.deepEqual(warnings, []);
    } else {
      assert.deepEqual(deletes, []);
      assert.ok(tag && warnings.some((warning) => warning.includes(tag!) && warning.includes(SMOKE_A) && warning.includes("metadata.tags")));
    }
  });
}
