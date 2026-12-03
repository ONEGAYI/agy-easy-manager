#!/usr/bin/env node
import { RealAntigravityHost } from "../host/antigravity-host.js";
import { createRedactor } from "../security/redaction.js";
import { startGateway } from "./server.js";

const redact = createRedactor();

function reportFailure(error: unknown): void {
  console.error(redact.details(error));
  process.exitCode = 1;
}

function parseGatewayPort(value: string | undefined): number {
  if (value === undefined || value === "" || value === "0") return 0;
  if (/^[1-9][0-9]{0,4}$/.exec(value)?.[0] === value && Number(value) <= 65_535) return Number(value);
  throw new Error("AGY_GATEWAY_PORT must be 0 or a decimal port from 1 to 65535 without leading zeros");
}

async function main() {
  const pluginDataDir = process.env.PLUGIN_DATA;
  if (!pluginDataDir) throw new Error("PLUGIN_DATA is required");
  const port = parseGatewayPort(process.env.AGY_GATEWAY_PORT);
  const starting = startGateway({ pluginDataDir, port, host: new RealAntigravityHost() });
  const stop = () => {
    void starting.then(
      (gateway) => gateway.close(),
      () => undefined, // 启动失败由 main 报告。
    ).catch(reportFailure);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await starting;
}

await main().catch(reportFailure);
