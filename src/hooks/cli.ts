#!/usr/bin/env node
import { pushLifecycleHook } from "./lifecycle-hook.js";

const fallbackEvent = process.argv[2] === "--event" ? process.argv[3] : undefined;
const requestedMs = Number(process.env.AGY_HOOK_TIMEOUT_MS);
const deadlineMs = Number.isInteger(requestedMs) && requestedMs > 0 && requestedMs < 5_000 ? requestedMs : undefined;
try {
  await pushLifecycleHook(process.stdin, process.env.PLUGIN_DATA, fallbackEvent, deadlineMs);
} catch {
  // 回推不是宿主回合的前置条件：输入、握手或网络失败时静默放行。
}
process.stdout.write("{}");
