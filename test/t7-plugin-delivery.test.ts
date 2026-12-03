import assert from "node:assert/strict";
import { exec, execFileSync, spawn } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { installPlugin } from "#app/plugin/install";
import { readAgentCopySpec } from "./fixtures/agent-copy-spec.js";
import { assertNoCsrf, createFakeAntigravityHost } from "./fixtures/fake-antigravity-host.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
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
    author: { name: "ONEGAYI" },
    repository: "https://github.com/ONEGAYI/agy-easy-manager",
  });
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

test("安装 CLI 在临时目录生成可脱离仓库运行的完整插件", { timeout: 40_000 }, async (t) => {
  const scratch = scratchDirectory(t);
  const targetDir = join(scratch, "plugins", "AGY 插件");
  const configPath = join(scratch, "config.json");
  writeFileSync(configPath, '{"unrelated":true}\n');
  const output = execFileSync(process.execPath, [join(repoRoot, "scripts", "install-plugin.mjs"), "--target", targetDir], {
    cwd: scratch, encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  assert.match(output, /sidecars\.agy-easy-manager\/gateway/);
  assert.ok(output.includes(targetDir));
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
  writeFileSync(manifest, '{"old":true}\n');
  const options = { targetDir, includeProdDependencies: false };
  assert.throws(() => installPlugin({ ...options, repoRoot: join(scratch, "unbuilt") }), /dist.*cli\.js/);
  assert.deepEqual(json(manifest), { old: true });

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
});
