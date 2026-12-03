#!/usr/bin/env node
import { pushLifecycleHook } from "./lifecycle-hook.js";

const fallbackEvent = process.argv[2] === "--event" ? process.argv[3] : undefined;
try {
  await pushLifecycleHook(process.stdin, process.env.PLUGIN_DATA, fallbackEvent);
} catch {
  // 回推不是宿主回合的前置条件：输入、握手或网络失败时静默放行。
}
process.stdout.write("{}");
