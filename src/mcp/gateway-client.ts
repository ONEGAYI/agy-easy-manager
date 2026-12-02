import { setTimeout as delay } from "node:timers/promises";
import { readHandshake, type GatewayHandshake } from "../gateway/handshake.js";
import { gatewayStatusSchema, type GatewayStatus } from "../gateway/status.js";
import { LoopbackTransportError, requestLoopbackJson } from "../security/loopback-http.js";
import { createRedactor } from "../security/redaction.js";

class RetryHandshake extends Error {}

function sameConnection(a: GatewayHandshake, b: GatewayHandshake): boolean {
  return a.host === b.host && a.port === b.port && a.token === b.token;
}

async function requestStatus(connection: GatewayHandshake): Promise<GatewayStatus> {
  let response: Awaited<ReturnType<typeof requestLoopbackJson>>;
  try {
    response = await requestLoopbackJson(new URL(`http://${connection.host}:${connection.port}/v1/status`), {
      headers: { Authorization: `Bearer ${connection.token}` },
      // 留出 LS 健康探测与有限分页的总时间。
      timeoutMs: 30_000,
    });
  } catch (error) {
    if (error instanceof LoopbackTransportError) throw new RetryHandshake("Gateway connection failed");
    throw new Error("Invalid Gateway status response");
  }
  if (!response.ok) {
    if (response.status === 401) throw new RetryHandshake("Gateway token rejected");
    throw new Error(`Gateway status HTTP ${response.status}`);
  }

  const result = gatewayStatusSchema.safeParse(response.body);
  if (!result.success) throw new Error("Invalid Gateway status response");
  return result.data;
}

type GatewayClientOptions = { handshakeWaitMs?: number; handshakePollMs?: number };

export class GatewayClient {
  readonly #redact = createRedactor();
  readonly #handshakeWaitMs: number;
  readonly #handshakePollMs: number;
  #connection?: GatewayHandshake;

  constructor(
    private readonly pluginDataDir: string,
    { handshakeWaitMs = 600, handshakePollMs = 50 }: GatewayClientOptions = {},
  ) {
    this.#handshakeWaitMs = handshakeWaitMs;
    this.#handshakePollMs = handshakePollMs;
  }

  async #waitForHandshake(previous?: GatewayHandshake): Promise<GatewayHandshake | undefined> {
    const deadline = performance.now() + this.#handshakeWaitMs;
    while (true) {
      try {
        const latest = readHandshake(this.pluginDataDir);
        if (!previous || !sameConnection(previous, latest)) return latest;
      } catch {
        // 握手可能尚未发布或无效，不透出文件原文。
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return undefined;
      await delay(Math.min(remaining, this.#handshakePollMs));
    }
  }

  async getStatus(): Promise<GatewayStatus> {
    try {
      const used = this.#connection ?? await this.#waitForHandshake();
      if (!used) throw new Error("Gateway handshake unavailable or invalid");
      this.#connection ??= used;
      try {
        return await requestStatus(used);
      } catch (error) {
        if (!(error instanceof RetryHandshake)) throw error;
        const latest = await this.#waitForHandshake(used);
        if (!latest) throw error;
        this.#connection = latest;
        return await requestStatus(latest);
      }
    } catch (error) {
      throw this.#redact.error(error, "Gateway status unavailable");
    }
  }
}
