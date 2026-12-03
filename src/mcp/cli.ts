#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRedactor } from "../security/redaction.js";
import { GatewayClient } from "./gateway-client.js";
import { createMcpServer } from "./server.js";

let client: GatewayClient | undefined;
try {
  const pluginDataDir = process.env.PLUGIN_DATA;
  if (!pluginDataDir) throw new Error("PLUGIN_DATA is required");
  client = new GatewayClient(pluginDataDir);
  const server = createMcpServer(client);
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error((client?.redactor() ?? createRedactor()).details(error));
  process.exitCode = 1;
}
