import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, ToolSchema, type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HELP_INDEX, HELP_MANUALS, renderNextStep, TOOL_DESCRIPTIONS, type ToolName } from "../copy/agent-copy.js";
import { createRedactor } from "../security/redaction.js";
import { PACKAGE_NAME, VERSION } from "../version.js";
import type { GatewayClient } from "./gateway-client.js";

const inputs = {
  help: z.strictObject({ tool: z.string().optional() }),
  gateway_status: z.strictObject({}),
};
type ExposedTool = keyof typeof inputs;

// Protocol 先解析注册 schema；保留 arguments 原值，由 SDK 的 tools/call 包装层映射 InvalidParams。
const callToolEnvelope = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({ arguments: z.unknown().optional() }),
});

const tools = (Object.keys(inputs) as ExposedTool[]).map((name) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(inputs[name]);
  return ToolSchema.parse({ name, description: TOOL_DESCRIPTIONS[name], inputSchema });
});

function hasManual(name: string): name is ToolName {
  return Object.hasOwn(HELP_MANUALS, name);
}

export function createMcpServer(client: GatewayClient): Server {
  const redact = createRedactor();
  const server = new Server({ name: PACKAGE_NAME, version: VERSION }, { capabilities: { tools: {} } });
  server.onerror = (error) => console.error(redact.details(error));
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));

  function jsonResult(payload: object, isError?: true): CallToolResult {
    const text = redact.json(payload);
    return {
      content: [{ type: "text", text }],
      structuredContent: JSON.parse(text) as Record<string, unknown>,
      ...(isError && { isError }),
    };
  }

  function invalidArgument(toolName: ExposedTool): CallToolResult {
    return jsonResult({
      error: "参数无效",
      code: "INVALID_ARGUMENT",
      nextStep: renderNextStep("invalid_argument", { toolName }),
    }, true);
  }

  // SDK 校验 MCP 信封；各工具自己校验参数，保留固定的错误结构和 nextStep。
  server.setRequestHandler(callToolEnvelope, async ({ params }): Promise<CallToolResult> => {
    const args = params.arguments ?? {};
    switch (params.name) {
      case "help": {
        const parsed = inputs.help.safeParse(args);
        if (!parsed.success) return invalidArgument("help");
        const { tool } = parsed.data;
        if (tool !== undefined && !hasManual(tool)) return invalidArgument("help");
        const text = tool === undefined ? HELP_INDEX : HELP_MANUALS[tool];
        return { content: [{ type: "text", text: redact.text(text) }] };
      }
      case "gateway_status": {
        if (!inputs.gateway_status.safeParse(args).success) return invalidArgument("gateway_status");
        try {
          return jsonResult(await client.getStatus());
        } catch {
          return jsonResult({ error: "GATEWAY_UNAVAILABLE", code: "GATEWAY_UNAVAILABLE" }, true);
        }
      }
      default:
        throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    }
  });
  return server;
}
