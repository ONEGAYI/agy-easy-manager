import { addAbortSignal, type Readable } from "node:stream";
import { lifecycleHookEvent } from "../domain/lifecycle-contract.js";
import { readHandshakeAsync } from "../gateway/handshake.js";
import { MAX_BODY_BYTES } from "../gateway/routes/http.js";
import { requestLoopbackJson } from "../security/loopback-http.js";
import { createRedactor } from "../security/redaction.js";

const DEFAULT_DEADLINE_MS = 3_000;

export async function pushLifecycleHook(
  stdin: Readable, pluginDataDir: string | undefined, fallbackEvent?: string, deadlineMs = DEFAULT_DEADLINE_MS,
): Promise<void> {
  const deadline = performance.now() + deadlineMs;
  const signal = AbortSignal.timeout(deadlineMs);
  let token: string | undefined;
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    // 对端不关闭管道时，超时必须销毁流，不能只让 Promise 返回。
    for await (const chunk of addAbortSignal(signal, stdin) as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) return;
      chunks.push(chunk);
    }
    if (!bytes || !pluginDataDir) return;
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    const parsed = lifecycleHookEvent.safeParse(input !== null && typeof input === "object" && !Array.isArray(input)
      ? { hookEventName: fallbackEvent, ...input } : input);
    if (!parsed.success) return;

    const handshake = await readHandshakeAsync(pluginDataDir, signal);
    token = handshake.token;
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal.aborted) return;
    await requestLoopbackJson(new URL(`http://${handshake.host}:${handshake.port}/v1/hooks/lifecycle`), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(parsed.data),
      timeoutMs: Math.min(1_500, Math.ceil(remaining)),
      signal,
    });
  } catch (error) {
    if (!signal.aborted) throw createRedactor([process.env.ANTIGRAVITY_CSRF_TOKEN, token]).error(error, "Hook callback failed");
  }
}
