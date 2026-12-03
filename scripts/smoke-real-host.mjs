import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { OUTSIDE_PROJECT, UUID } from "../dist/domain/discovery-contract.js";
import { createRedactor } from "../dist/security/redaction.js";

const required = ["ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_AGENTAPI_EXE"];
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const redact = createRedactor();

async function waitForTranscript(call, id) {
  const deadline = performance.now() + 60_000;
  const conversation = { conversation: id };
  do {
    const outline = await call("read_conversation_messages", { ...conversation, mode: "outline" }).catch((error) => {
      if (error.code !== "NOT_FOUND") throw error;
    });
    if (outline?.turns.some((turn) => turn.hasError)) throw new Error("测试会话的转录记录包含运行错误。");
    if (outline?.turns.some((turn) => turn.finalReplyPreview)) {
      const turns = await call("read_conversation_messages", { ...conversation, mode: "turns" });
      if (outline.conversationId !== id || turns.conversationId !== id || !turns.turns.some((turn) => turn.finalReply)) {
        throw new Error("outline 与 turns 没有返回本次测试会话的回复。");
      }
      return;
    }
    await delay(500);
  } while (performance.now() < deadline);
  throw new Error("60 秒内未读到 flash_lite 测试会话的回复。");
}

async function deleteSmokeConversation(call, id) {
  const args = { conversations: [id] };
  const preview = await call("delete_conversation", args).catch((error) => {
    if (error.code !== "NOT_FOUND") throw error;
  });
  if (!preview) return; // 前一次确认已生效，但结果可能未返回。
  if (!preview.dryRun || preview.targets.length !== 1 || preview.targets[0].id !== id
    || preview.targets[0].projectId !== OUTSIDE_PROJECT || !preview.confirmToken) {
    throw new Error("删除预演的目标与本次测试会话不一致。");
  }
  const result = await call("delete_conversation", { ...args, confirmToken: preview.confirmToken });
  if (result.dryRun !== false || result.deletedIds.length !== 1 || result.deletedIds[0] !== id || result.failed?.length) {
    throw new Error("宿主未确认删除本次测试会话。");
  }
}

async function smoke() {
  const tempBase = realpathSync(tmpdir());
  const dataDir = mkdtempSync(join(tempBase, "agy-real-host-"));
  const env = { PLUGIN_DATA: dataDir, NODE_NO_WARNINGS: "1" };
  const client = new Client({ name: "agy-real-host-smoke", version: "1.0.0" });
  const gateway = spawn(process.execPath, [join(repoRoot, "dist", "gateway", "cli.js")], {
    cwd: repoRoot, env: { ...process.env, ...env, AGY_GATEWAY_PORT: "0" },
    stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  const stopped = new Promise((resolve) => gateway.once("close", resolve));
  let spawnError;
  gateway.on("error", (error) => { spawnError = error; });

  const marker = "agy-t7-smoke-" + randomUUID();
  let id;
  let needsCleanup = false;
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 35_000 });
    const body = result.structuredContent;
    if (result.isError || !body) {
      throw Object.assign(new Error(name + "：" + (body?.error ?? "未收到结构化结果")), { code: body?.code });
    }
    return body;
  }

  async function cleanup() {
    if (!needsCleanup) return;
    if (!id) {
      // 创建可能已被 LS 接收，但响应丢失。只查由这次烟测生成的唯一标记。
      const { conversations, nextPageToken } = await call("list_conversations", {
        project: OUTSIDE_PROJECT, tags: [marker], includeArchived: true,
      });
      if (conversations.length > 1 || nextPageToken) throw new Error("烟测标记匹配到多个会话。");
      if (conversations.length === 1) {
        const candidate = conversations[0];
        if (candidate.projectId !== OUTSIDE_PROJECT || !candidate.metadataTags.includes(marker) || !UUID.test(candidate.id)) {
          throw new Error("无法确认回收目标属于本次烟测。");
        }
        id = candidate.id;
      }
    }
    if (id) await deleteSmokeConversation(call, id);
    needsCleanup = false;
  }

  try {
    const deadline = performance.now() + 8_000;
    while (!existsSync(join(dataDir, "gateway.json"))) {
      if (spawnError) throw spawnError;
      if (gateway.exitCode !== null || gateway.signalCode !== null || performance.now() >= deadline) {
        throw new Error("Gateway 未能发布握手，请检查宿主环境及上方日志。");
      }
      await delay(25);
    }
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(repoRoot, "dist", "mcp", "cli.js")],
      cwd: repoRoot,
      env: { ...env, ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN },
    }), { timeout: 8_000 });

    const status = await call("gateway_status");
    if (!status.lsConnected) throw new Error("Gateway 连不上真实 Antigravity Language Server。");
    const { projects } = await call("list_projects");
    console.log("Gateway 已连通；读取到 " + projects.length + " 个 Project，开始测试 flash_lite 会话。");

    needsCleanup = true;
    const created = await call("create_conversation", {
      project: OUTSIDE_PROJECT, model: "flash_lite", title: marker, tags: [marker],
      prompt: "这是本地烟测。只回复 AGY_SMOKE_OK，不调用工具，也不访问文件。",
    });
    if (created.projectId !== OUTSIDE_PROJECT || !UUID.test(created.id)) throw new Error("创建结果不是有效的测试会话。");
    id = created.id;
    await waitForTranscript(call, id);
    await cleanup();
  } finally {
    try {
      await cleanup();
    } catch (error) {
      throw new Error("未能清理本次测试会话 " + (id ?? marker) + "；请在 Antigravity 中核对 " + marker + "。\n"
        + redact.details(error));
    } finally {
      try {
        await client.close();
      } finally {
        gateway.kill();
        await stopped;
        const target = realpathSync(dataDir);
        if (relative(tempBase, target) !== basename(dataDir)) throw new Error("烟测数据目录已改变，未自动移除。");
        rmSync(target, { recursive: true });
      }
    }
  }
}

try {
  const missing = required.filter((key) => !process.env[key]?.trim());
  if (missing.length) {
    console.log("跳过真宿主烟测：请从 Antigravity 宿主环境运行。缺少 " + missing.join("、") + "。");
  } else if (!statSync(process.env.ANTIGRAVITY_AGENTAPI_EXE, { throwIfNoEntry: false })?.isFile()) {
    console.log("跳过真宿主烟测：ANTIGRAVITY_AGENTAPI_EXE 未指向可用的宿主可执行文件。");
  } else {
    await smoke();
    console.log("真宿主烟测通过：状态、项目列表、会话创建、分层阅读与两阶段删除均已完成。");
  }
} catch (error) {
  console.error("真宿主烟测失败：" + redact.details(error));
  process.exitCode = 1;
}
