import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { OUTSIDE_PROJECT, UUID } from "../dist/domain/discovery-contract.js";
import { parseEnvelopeHeader } from "../dist/domain/mailbox.js";
import { readHandshake } from "../dist/gateway/handshake.js";
import { createRedactor } from "../dist/security/redaction.js";
import { PACKAGE_NAME } from "../dist/version.js";

const required = ["ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_AGENTAPI_EXE"];
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const sameId = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
let redact = createRedactor();

function chooseProjects(projects, projectA, projectB) {
  const listed = projects.map(({ projectId }) => projectId).filter((id) => UUID.test(id));
  const explicit = [projectA, projectB].map((id) => id?.trim().toLowerCase());
  for (const id of explicit) {
    if (id !== undefined && id !== OUTSIDE_PROJECT && !listed.includes(id)) {
      throw new Error("未在 list_projects 找到指定 Project：" + id + "。请传入精确 projectId。");
    }
  }
  const [a, b] = explicit;
  if (a !== undefined && a === b) throw new Error("--project-a 与 --project-b 应指定不同的 Project。");
  if (a !== undefined || b !== undefined) {
    return [a ?? listed.find((id) => id !== b) ?? OUTSIDE_PROJECT, b ?? listed.find((id) => id !== a) ?? OUTSIDE_PROJECT];
  }
  return listed.length >= 2 ? listed.slice(0, 2) : [OUTSIDE_PROJECT, OUTSIDE_PROJECT];
}

function assertIdentity(candidate, target) {
  if (!candidate || !UUID.test(candidate.id) || (target.id && !sameId(candidate.id, target.id))
    || candidate.projectId !== target.project || !Array.isArray(candidate.metadataTags) || !candidate.metadataTags.includes(target.tag)) {
    throw new Error("会话的精确 ID、Project 或创建时的 metadata.tags 不匹配。");
  }
  return candidate;
}

function oneConversation({ conversations, nextPageToken }) {
  if (conversations.length > 1 || nextPageToken) throw new Error("测试会话寻址不唯一。");
  return conversations[0];
}

async function readIdentity(call, target, timeoutMs) {
  const row = oneConversation(await call("list_conversations", { query: target.id, includeArchived: true }, timeoutMs));
  return row && assertIdentity(row, target);
}

async function pollWithin(timeoutMs, intervalMs, attempt) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const found = await attempt(Math.max(1, Math.ceil(deadline - performance.now())));
    if (found) return found;
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(intervalMs, remaining));
  }
}

async function waitForReady(call, target, pollMs) {
  const ready = await pollWithin(60_000, pollMs, async (remaining) => {
    const row = await readIdentity(call, target, remaining);
    if (row?.runState !== "RUN_STATE_IDLE") return;
    let outline;
    try {
      outline = await call("read_conversation_messages", { conversation: target.id, mode: "outline" }, remaining);
    } catch (error) {
      if (error.code !== "NOT_FOUND") throw error;
    }
    if (outline?.turns.some((turn) => turn.hasError)) throw new Error("flash_lite 初始化回合包含运行错误。");
    return outline?.turns.some((turn) => turn.finalReplyPreview?.trim());
  });
  if (!ready) throw new Error("60 秒内未看到 flash_lite 初始化回合完成且目标空闲。");
}

async function readWakeTurn(call, target, reply, sent, wakeMarker) {
  const conversation = target.id;
  const outline = await call("read_conversation_messages", { conversation, mode: "outline" });
  const pointed = outline.turns.find(({ turnIndex }) => turnIndex === reply.turnIndex);
  if (!sameId(outline.conversationId, conversation) || outline.projectId !== target.project
    || outline.totalTurns !== outline.turns.length || !pointed?.finalReplyPreview || pointed.inputKind !== "system"
    || pointed.hasError || pointed.stepRange.some((part, index) => part !== reply.stepRange[index])) {
    throw new Error("完整 outline 未定位到这次跨会话唤醒对应的系统回合。");
  }

  const turns = await call("read_conversation_messages", {
    conversation, mode: "turns", turnRange: [reply.turnIndex, reply.turnIndex], maxChars: 32_000,
  });
  const turn = turns.turns[0];
  const header = turn && parseEnvelopeHeader(turn.input);
  if (!sameId(turns.conversationId, conversation) || turns.projectId !== target.project || turns.turns.length !== 1
    || turn.turnIndex !== reply.turnIndex || turn.finalReply !== reply.finalReply
    || header?.messageId !== sent.messageId || header?.threadId !== sent.threadId
    || !Number.isInteger(turn.finalReplyStepIndex) || turn.finalReplyStepIndex < pointed.stepRange[0]
    || turn.finalReplyStepIndex > pointed.stepRange[1]) {
    throw new Error("L1 turns 未返回本次信封对应的最终回复步号。");
  }
  if (!turn.finalReply?.includes(wakeMarker)) throw new Error("L1 turns 最终回复缺少本次唤醒的预期标记。");

  const stepIndex = turn.finalReplyStepIndex;
  const parts = [];
  let offset = 0, totalChars, sourceFile;
  const stepDeadline = performance.now() + 30_000;
  for (;;) {
    const remaining = stepDeadline - performance.now();
    if (remaining <= 0) throw new Error("30 秒内未读完 L2 step 分片。");
    const page = await call("read_conversation_messages", {
      conversation, mode: "step", stepIndex, offset, limit: parts.length ? 32_000 : 32,
    }, Math.ceil(remaining));
    totalChars ??= page.totalChars;
    sourceFile ??= page.sourceFile;
    const length = typeof page.content === "string" ? [...page.content].length : 0;
    if (!sameId(page.conversationId, conversation) || page.projectId !== target.project || page.stepIndex !== stepIndex
      || page.offset !== offset || page.totalChars !== totalChars || page.sourceFile !== sourceFile
      || !length || offset + length > totalChars) throw new Error("L2 step 分片身份、长度或偏移不一致。");
    parts.push(page.content);
    offset += length;
    if (!page.hasMore) break;
    if (page.nextOffset !== offset || offset >= totalChars) throw new Error("L2 step nextOffset 未前进。");
  }
  if (parts.length < 2 || offset !== totalChars) throw new Error("未完整读取 L2 step 的多个分片。");
  const row = JSON.parse(parts.join(""));
  if (row.step_index !== stepIndex || row.type !== "PLANNER_RESPONSE" || typeof row.content !== "string" || !row.content.trim()
    || (Array.isArray(row.tool_calls) && row.tool_calls.length > 0)) {
    throw new Error("L2 step 不是本次唤醒的最终回复。");
  }
  if (!row.content.includes(wakeMarker)) throw new Error("L2 step 最终回复缺少本次唤醒的预期标记。");
}

async function recoverIdentity(call, target, timeoutMs, pollMs) {
  let lastError;
  const row = await pollWithin(timeoutMs, pollMs, async (remaining) => {
    let page;
    try {
      page = await call("list_conversations", { project: target.project, tags: [target.tag], includeArchived: true }, Math.min(2_000, remaining));
    } catch (error) {
      lastError = error;
      return;
    }
    const candidate = oneConversation(page);
    return candidate && assertIdentity(candidate, target);
  });
  if (!row) throw new Error("核对窗口结束，仍无法确认是否创建成功。" + (lastError ? " 最后一次查询：" + lastError.message : ""));
  target.id = row.id.toLowerCase();
}

async function cleanupConversation(call, target, timeoutMs, pollMs) {
  if (!target.id) await recoverIdentity(call, target, timeoutMs, pollMs);
  if (!await readIdentity(call, target)) return;
  const args = { conversations: [target.id] };
  const preview = await call("delete_conversation", args);
  if (!preview.dryRun || preview.targets.length !== 1 || !sameId(preview.targets[0].id, target.id)
    || preview.targets[0].projectId !== target.project || !preview.confirmToken) {
    throw new Error("删除 Dry-Run 未返回精确的测试目标。");
  }
  let result;
  try {
    result = await call("delete_conversation", { ...args, confirmToken: preview.confirmToken });
  } catch (error) {
    // 确认响应可能丢失：只做精确核对，不自动重放删除。
    if (!await readIdentity(call, target).catch(() => true)) return;
    throw error;
  }
  if (result.dryRun !== false || result.deletedIds.length !== 1 || !sameId(result.deletedIds[0], target.id) || result.failed?.length) {
    throw new Error("宿主未确认删除本次测试会话。");
  }
}

export async function runSmokeScenario(call, {
  projectA, projectB, cleanupTimeoutMs = 10_000, pollMs = 300, log = console.log, warn = console.error,
} = {}) {
  if (!(await call("gateway_status")).lsConnected) throw new Error("Gateway 连不上真实 Antigravity Language Server。");
  const { projects } = await call("list_projects");
  const selected = chooseProjects(projects, projectA, projectB);
  const crossProject = selected[0] !== selected[1] && !selected.includes(OUTSIDE_PROJECT);
  log(crossProject ? "跨项目烟测：Project A " + selected[0] + " → Project B " + selected[1]
    : "未选出两个独立 Project；回退为双会话烟测，不验收跨项目路由。可用 --project-a / --project-b 指定。");

  const marker = "agy-smoke-" + randomUUID();
  const wakeMarker = "AGY_SMOKE_WAKE_OK_" + marker;
  const attempts = [];
  let cleanupFailed = false;
  try {
    for (const [index, project] of selected.entries()) {
      const target = { project, tag: marker + (index === 0 ? "-a" : "-b") };
      // 先登记创建意图，保证响应失联也能按不可变标签核对。
      attempts.push(target);
      const created = assertIdentity(await call("create_conversation", {
        project, model: "flash_lite", title: target.tag, tags: [target.tag],
        prompt: "这是本地烟测。只回复 AGY_SMOKE_READY，不调用工具，不访问文件。",
      }), target);
      target.id = created.id.toLowerCase();
    }
    await Promise.all(attempts.map((target) => waitForReady(call, target, pollMs)));
    const [source, target] = attempts;
    const sent = await call("send_message", {
      to: target.id, fromConversationId: source.id, ifBusy: "reject",
      content: "验证本地跨会话唤醒。只回复 " + wakeMarker + "；不调用工具，不访问文件。",
    });
    if (sent.deliveryStatus !== "dispatched" || !sameId(sent.targetConversationId, target.id) || sent.targetProjectId !== target.project) {
      throw new Error("send_message 未向 Project B 的测试会话派发。");
    }
    const reply = await call("wait_reply", { threadId: sent.threadId, timeoutSec: 60 }, 65_000);
    if (reply.status !== "replied" || reply.replyKind !== "turn_completed" || reply.threadId !== sent.threadId
      || reply.messageId !== sent.messageId || !sameId(reply.conversationId, target.id)) {
      throw new Error("wait_reply 未确认本次唤醒对应的完成回执。");
    }
    await readWakeTurn(call, target, reply, sent, wakeMarker);
    log("已验证 send_message → wait_reply → 完整 outline → turns → L2 分片。");
  } finally {
    for (const target of attempts) {
      try {
        await cleanupConversation(call, target, cleanupTimeoutMs, pollMs);
      } catch (error) {
        cleanupFailed = true;
        warn("待人工清理：Project " + target.project + "；metadata.tags=" + target.tag
          + (target.id ? "；Conversation ID=" + target.id : "")
          + "。请用 list_conversations 按 Project 与该创建标签（含归档）核对，确认精确 ID 后再 Dry-Run 和确认删除。"
          + " 原因：" + error.message);
      }
    }
  }
  if (cleanupFailed) throw new Error("烟测链路完成，但有测试会话未确认清理。");
  log("烟测通过：状态、项目列表、创建、唤醒、分层阅读和两阶段删除均已完成。");
}

function pluginRootOf(values) {
  const root = values["plugin-dir"] ?? process.env.PLUGIN_ROOT;
  if (!root) return repoRoot;
  const path = resolve(root);
  try {
    const { name } = JSON.parse(readFileSync(join(path, "plugin.json"), "utf8"));
    if (name === PACKAGE_NAME) return path;
  } catch {
    // 只有显式指定安装目录才必须符合安装格式。
  }
  if (values["plugin-dir"] !== undefined) throw new Error("--plugin-dir 不是 agy-easy-manager 的安装目录：" + path);
  return repoRoot;
}

async function smoke(options) {
  const cwd = pluginRootOf(options);
  const client = new Client({ name: "agy-real-host-smoke", version: "1.0.0" });
  let dataDir = options["plugin-data"] ?? process.env.PLUGIN_DATA ?? options["plugin-dir"];
  let sandbox;
  let tempBase;
  let child;
  let stopped;
  try {
    if (!options.sandbox && dataDir && existsSync(join(dataDir, "gateway.json"))) {
      redact = createRedactor([process.env.ANTIGRAVITY_CSRF_TOKEN, readHandshake(dataDir).token]);
      console.log("正在使用已运行的托管 Gateway。");
    } else {
      if (options["plugin-data"] !== undefined) throw new Error("--plugin-data 下未找到 gateway.json，请先启用托管 Sidecar。");
      const missing = required.filter((key) => !process.env[key]?.trim());
      if (missing.length) {
        console.log("跳过真宿主烟测：未找到托管 Gateway，独立沙盒缺少 " + missing.join("、") + "。");
        return;
      }
      if (!statSync(process.env.ANTIGRAVITY_AGENTAPI_EXE, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("ANTIGRAVITY_AGENTAPI_EXE 未指向可用的宿主可执行文件。");
      }
      tempBase = realpathSync(tmpdir());
      dataDir = sandbox = mkdtempSync(join(tempBase, "agy-real-host-"));
      child = spawn(process.execPath, [join(cwd, "dist", "gateway", "cli.js")], {
        cwd, env: { ...process.env, PLUGIN_DATA: dataDir, NODE_NO_WARNINGS: "1", AGY_GATEWAY_PORT: "0" },
        stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
      });
      stopped = new Promise((resolve) => child.once("close", resolve));
      let spawnError;
      child.on("error", (error) => { spawnError = error; });
      const handshake = await pollWithin(8_000, 25, () => {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error("独立 Gateway 提前退出。");
        if (existsSync(join(dataDir, "gateway.json"))) return readHandshake(dataDir);
      });
      if (!handshake) throw new Error("独立 Gateway 未在 8 秒内发布握手。");
      redact = createRedactor([process.env.ANTIGRAVITY_CSRF_TOKEN, handshake.token]);
      console.log("正在使用独立沙盒 Gateway。");
    }

    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(cwd, "dist", "mcp", "cli.js")],
      cwd,
      env: {
        PLUGIN_ROOT: cwd, PLUGIN_DATA: resolve(dataDir), NODE_NO_WARNINGS: "1",
        ...(process.env.ANTIGRAVITY_CSRF_TOKEN && { ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN }),
      },
    }), { timeout: 8_000 });
    const call = async (name, args, timeoutMs = 35_000) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
      const body = result.structuredContent;
      if (result.isError || !body) {
        throw Object.assign(new Error(name + "：" + (body?.error ?? "未收到结构化结果")), { code: body?.code });
      }
      return body;
    };
    await runSmokeScenario(call, {
      projectA: options["project-a"], projectB: options["project-b"],
      log: (line) => console.log(redact.text(line)), warn: (line) => console.error(redact.text(line)),
    });
  } finally {
    try {
      await client.close();
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
      if (sandbox) {
        const target = realpathSync(sandbox);
        if (relative(tempBase, target) !== basename(sandbox)) throw new Error("烟测数据目录已改变，未自动移除。");
        rmSync(target, { recursive: true });
      }
    }
  }
}

if (process.argv[1] && !relative(fileURLToPath(import.meta.url), resolve(process.argv[1]))) {
  try {
    const { values } = parseArgs({ options: {
      "plugin-dir": { type: "string" }, "plugin-data": { type: "string" },
      "project-a": { type: "string" }, "project-b": { type: "string" },
      sandbox: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) {
      console.log("用法：npm run smoke:real-host -- [--plugin-dir <目录>] [--plugin-data <目录>] [--project-a <id>] [--project-b <id>] [--sandbox]");
    } else {
      for (const key of ["plugin-dir", "plugin-data", "project-a", "project-b"]) {
        if (values[key] !== undefined && !values[key].trim()) throw new Error("--" + key + " 不能为空");
      }
      if (values.sandbox && values["plugin-data"] !== undefined) throw new Error("--sandbox 和 --plugin-data 不能同时使用。");
      await smoke(values);
    }
  } catch (error) {
    console.error("真宿主烟测失败：" + redact.details(error));
    process.exitCode = 1;
  }
}
