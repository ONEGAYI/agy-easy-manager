import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, ToolSchema, type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  HELP_INDEX, HELP_MANUALS, PARAM_DESCRIPTIONS, renderNextStep, TOOL_DESCRIPTIONS, type ToolName,
} from "../copy/agent-copy.js";
import { conversationFilters, projectAliasInput, projectFilters, projectIdInput } from "../domain/discovery-contract.js";
import { DomainError } from "../domain/errors.js";
import { createConversationInput, deleteConversationInput, updateConversationInput } from "../domain/lifecycle-contract.js";
import { manageQueueAction, manageQueueInput, sendMessageInput } from "../domain/mailbox-contract.js";
import { messageViewInput } from "../domain/message-view.js";
import { createTextMatcher } from "../domain/search.js";
import { waitReplyInput } from "../domain/wait-reply-contract.js";
import { createRedactor } from "../security/redaction.js";
import { PACKAGE_NAME, VERSION } from "../version.js";
import type { GatewayClient } from "./gateway-client.js";

const projectSearch = projectFilters.extend({
  query: projectFilters.shape.query.describe(PARAM_DESCRIPTIONS.query),
  matchMode: projectFilters.shape.matchMode.describe(PARAM_DESCRIPTIONS.matchMode),
});

const inputs = {
  help: z.strictObject({ tool: z.string().optional() }),
  gateway_status: z.strictObject({}),
  list_projects: projectSearch,
  list_conversations: conversationFilters.extend({
    ...projectSearch.shape,
    project: conversationFilters.shape.project.describe(PARAM_DESCRIPTIONS.project),
  }),
  read_conversation_messages: messageViewInput.safeExtend({
    conversation: messageViewInput.shape.conversation.describe(PARAM_DESCRIPTIONS.conversation),
    mode: messageViewInput.shape.mode.describe(PARAM_DESCRIPTIONS["read_conversation_messages.mode"]),
    query: messageViewInput.shape.query.describe(PARAM_DESCRIPTIONS.query),
    matchMode: messageViewInput.shape.matchMode.describe(PARAM_DESCRIPTIONS.matchMode),
  }),
  create_conversation: createConversationInput.extend({
    project: createConversationInput.shape.project.describe(PARAM_DESCRIPTIONS.project),
    model: createConversationInput.shape.model.describe(PARAM_DESCRIPTIONS.model),
  }),
  update_conversation: updateConversationInput.safeExtend({
    conversation: updateConversationInput.shape.conversation.describe(PARAM_DESCRIPTIONS.conversation),
  }),
  delete_conversation: deleteConversationInput.extend({
    confirmToken: deleteConversationInput.shape.confirmToken.describe(PARAM_DESCRIPTIONS.confirmToken),
  }),
  manage_project_alias: z.strictObject({
    action: z.enum(["list", "set", "remove"]),
    alias: projectAliasInput.optional(),
    projectId: projectIdInput.optional(),
  }),
  send_message: sendMessageInput.extend({
    ifBusy: sendMessageInput.shape.ifBusy.describe(PARAM_DESCRIPTIONS.ifBusy),
    fromConversationId: sendMessageInput.shape.fromConversationId.describe(PARAM_DESCRIPTIONS.fromConversationId),
  }),
  wait_reply: waitReplyInput,
  manage_queue: manageQueueInput.extend({
    mode: manageQueueInput.shape.mode.describe(PARAM_DESCRIPTIONS["manage_queue.mode"]),
    conversation: manageQueueInput.shape.conversation.describe(PARAM_DESCRIPTIONS.conversation),
    project: manageQueueInput.shape.project.describe(PARAM_DESCRIPTIONS.project),
  }),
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

  function invalidArgument(toolName: ExposedTool, message = "参数无效"): CallToolResult {
    return jsonResult({
      error: message,
      code: "INVALID_ARGUMENT",
      nextStep: renderNextStep("invalid_argument", { toolName }),
    }, true);
  }

  async function fromGateway(toolName: ExposedTool, operation: () => Promise<object>): Promise<CallToolResult> {
    try {
      return jsonResult(await operation());
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.code === "INVALID_ARGUMENT") {
          return invalidArgument(toolName, toolName === "create_conversation" ? error.message : undefined);
        }
        return jsonResult({
          error: error.message, code: error.code, ...(error.candidates && { candidates: error.candidates }), ...error.details,
        }, true);
      }
      return jsonResult({ error: "GATEWAY_UNAVAILABLE", code: "GATEWAY_UNAVAILABLE" }, true);
    }
  }

  function validateRegex({ query, matchMode }: { query?: string; matchMode?: string }) {
    // 在长正则碰到 HTTP 请求行上限之前，按同一契约给出参数错误。
    if (query !== undefined && matchMode === "regex") createTextMatcher(query, matchMode);
  }

  // SDK 校验 MCP 信封；各工具自己校验参数，保留固定的错误结构和 nextStep。
  server.setRequestHandler(callToolEnvelope, async ({ params }, { signal }): Promise<CallToolResult> => {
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
        return fromGateway("gateway_status", () => client.getStatus());
      }
      case "list_projects": {
        const parsed = inputs.list_projects.safeParse(args);
        if (!parsed.success) return invalidArgument("list_projects");
        return fromGateway("list_projects", async () => {
          validateRegex(parsed.data);
          return { ...await client.listProjects(parsed.data), nextStep: renderNextStep("list_projects") };
        });
      }
      case "list_conversations": {
        const parsed = inputs.list_conversations.safeParse(args);
        if (!parsed.success) return invalidArgument("list_conversations");
        return fromGateway("list_conversations", async () => {
          validateRegex(parsed.data);
          const { conversations, nextPageToken } = await client.listConversations(parsed.data);
          return {
            conversations,
            ...(nextPageToken && { nextPageToken }),
            nextStep: nextPageToken ? renderNextStep("list_conversations_next_page", { nextPageToken })
              : renderNextStep("list_conversations_last_page"),
          };
        });
      }
      case "read_conversation_messages": {
        const parsed = inputs.read_conversation_messages.safeParse(args);
        if (!parsed.success) return invalidArgument("read_conversation_messages");
        return fromGateway("read_conversation_messages", () => client.readConversationMessages(parsed.data));
      }
      case "manage_project_alias": {
        const parsed = inputs.manage_project_alias.safeParse(args);
        if (!parsed.success) return invalidArgument("manage_project_alias");
        const { action, alias, projectId } = parsed.data;
        if (action === "list" && alias === undefined && projectId === undefined) {
          return fromGateway("manage_project_alias", () => client.manageProjectAlias({ action }));
        }
        if (action === "set" && alias !== undefined && projectId !== undefined) {
          return fromGateway("manage_project_alias", () => client.manageProjectAlias({ action, alias, projectId }));
        }
        if (action === "remove" && alias !== undefined && projectId === undefined) {
          return fromGateway("manage_project_alias", () => client.manageProjectAlias({ action, alias }));
        }
        return invalidArgument("manage_project_alias");
      }
      case "create_conversation": {
        const parsed = inputs.create_conversation.safeParse(args);
        if (!parsed.success) return invalidArgument("create_conversation");
        return fromGateway("create_conversation", () => client.createConversation(parsed.data));
      }
      case "update_conversation": {
        const parsed = inputs.update_conversation.safeParse(args);
        if (!parsed.success) return invalidArgument("update_conversation");
        return fromGateway("update_conversation", () => client.updateConversation(parsed.data));
      }
      case "delete_conversation": {
        const parsed = inputs.delete_conversation.safeParse(args);
        if (!parsed.success) return invalidArgument("delete_conversation");
        return fromGateway("delete_conversation", () => client.deleteConversation(parsed.data));
      }
      case "send_message": {
        const parsed = inputs.send_message.safeParse(args);
        if (!parsed.success) return invalidArgument("send_message");
        return fromGateway("send_message", () => client.sendMessage(parsed.data));
      }
      case "wait_reply": {
        const parsed = inputs.wait_reply.safeParse(args);
        if (!parsed.success) return invalidArgument("wait_reply");
        return fromGateway("wait_reply", () => client.waitReply(parsed.data, signal));
      }
      case "manage_queue": {
        const parsed = manageQueueAction.safeParse(args);
        if (!parsed.success) return invalidArgument("manage_queue");
        return fromGateway("manage_queue", () => client.manageQueue(parsed.data));
      }
      default:
        throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    }
  });
  return server;
}
