import { lifecycleHookEvent } from "../domain/lifecycle-contract.js";
import { readHandshake } from "../gateway/handshake.js";
import { MAX_BODY_BYTES } from "../gateway/routes/http.js";
import { requestLoopbackJson } from "../security/loopback-http.js";

export async function pushLifecycleHook(
  stdin: AsyncIterable<Buffer>, pluginDataDir: string | undefined, fallbackEvent?: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) return;
    chunks.push(chunk);
  }
  if (!bytes || !pluginDataDir) return;
  const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  const parsed = lifecycleHookEvent.safeParse(input !== null && typeof input === "object" && !Array.isArray(input)
    ? { hookEventName: fallbackEvent, ...input } : input);
  if (!parsed.success) return;

  const { host, port, token } = readHandshake(pluginDataDir);
  await requestLoopbackJson(new URL(`http://${host}:${port}/v1/hooks/lifecycle`), {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(parsed.data),
    timeoutMs: 1_500,
  });
}
