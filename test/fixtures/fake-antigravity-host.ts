import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { RealAntigravityHost, type AntigravityHost } from "#app/host/antigravity-host";

export const FAKE_CSRF_TOKEN = "9c27df22-cdc9-472d-b046-06b0045cd479";

export function assertNoCsrf(text: string) {
  assert.ok(!text.includes(FAKE_CSRF_TOKEN), "Antigravity CSRF token escaped its boundary");
}

export function createFixtureDirectories() {
  const dist = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const root = mkdtempSync(join(dist, "t1-fixture-"));
  const pluginDataDir = join(root, "plugin-data");
  const appDataDir = join(root, "antigravity-app-data");
  mkdirSync(join(appDataDir, "brain"), { recursive: true });
  return {
    pluginDataDir,
    appDataDir,
    remove() {
      const target = realpathSync(root);
      const belowDist = relative(dist, target);
      assert.ok(!isAbsolute(belowDist) && /^t1-fixture-[^/\\]+$/.test(belowDist));
      rmSync(target, { recursive: true });
    },
  };
}

type FakeConversation = {
  id: string;
  projectId?: string;
  metadata?: {
    projectId?: string;
    createTime?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    conversationGroupId?: string;
  };
  state?: {
    summary?: string;
    runState?: "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING";
    updateTime?: string;
  };
};

type FakeWorkspace = { workspaceUris?: string[]; workspaces?: { workspaceFolderAbsoluteUri: string }[] };
type AgentApiCall = { args: string[]; projectId?: string };
type Delivery = { recipientId: string; content: string; title?: string; projectId?: string };
const projectOf = (conversation: FakeConversation) => conversation.metadata?.projectId || conversation.projectId;
const models = ["flash_lite", "flash", "pro", "gemini-3.5-flash-lite", "gemini-4-hydrogen-tiered-high"];

function reply(response: ServerResponse, status: number, payload: object) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function createFakeAntigravityHost() {
  const directories = createFixtureDirectories();
  const fixture = {
    online: true,
    listFailure: undefined as "http" | "malformed" | "repeated-page" | "pending" | undefined,
    closedPendingCalls: 0,
    pageLimit: 100,
    conversations: [] as FakeConversation[],
    workspaces: new Map<string, FakeWorkspace>(),
    wrapGetConversation: false,
    deleteFailureIds: new Set<string>(),
    conversationCalls: [] as Array<{ method: string; body: unknown }>,
    agentApiCalls: [] as AgentApiCall[],
    agentApiResponse: undefined as ((call: AgentApiCall) => unknown) | undefined,
    deliveries: [] as Delivery[],
    wakeOnDelivery: false,
    beforeDelivery: undefined as ((delivery: Delivery, signal?: AbortSignal) => void | Promise<void>) | undefined,
  };

  async function serve(request: IncomingMessage, response: ServerResponse) {
    if (!fixture.online) {
      reply(response, 503, { error: FAKE_CSRF_TOKEN });
      return;
    }
    if (request.method === "GET" && request.url === "/healthz") {
      reply(response, 200, { status: "ok", instanceId: "fake-ls" });
      return;
    }
    const rpc = /^\/product\.v1\.ConversationService\/(\w+)$/.exec(request.url ?? "");
    if (request.method !== "POST" || !rpc) {
      reply(response, 404, { error: "Unknown fake LS path" });
      return;
    }
    if (request.headers["content-type"] !== "application/json"
      || request.headers["connect-protocol-version"] !== "1"
      || request.headers["x-antigravity-csrf-token"] !== FAKE_CSRF_TOKEN) {
      reply(response, 403, { error: "Expected Connect headers" });
      return;
    }
    const method = rpc[1];
    const body = await readBody(request);
    fixture.conversationCalls.push({ method, body });
    if (method === "GetConversation") {
      const { conversationId } = body as { conversationId: string };
      const conversation = fixture.conversations.find(({ id }) => id.toLowerCase() === conversationId.toLowerCase());
      if (!conversation) reply(response, 404, { error: "Conversation not found" });
      else reply(response, 200, fixture.wrapGetConversation ? { conversation } : conversation);
      return;
    }
    if (method === "CreateConversation") {
      const { projectId, model = "flash", title, tags, prompt } = body as {
        projectId?: string; model?: string; title?: string; tags?: string[]; prompt?: { text: string }[];
      };
      if (!models.includes(model)) {
        reply(response, 400, {
          code: "invalid_argument", message: `Invalid model: ${model}. Available models: ${models.join(", ")} (${FAKE_CSRF_TOKEN})`,
          details: ["private diagnostic"],
        });
        return;
      }
      if (projectId !== undefined && !fixture.workspaces.has(projectId)
        && !fixture.conversations.some((conversation) => projectOf(conversation) === projectId)) {
        reply(response, 404, { code: "not_found", message: "Project not found" });
        return;
      }
      const conversation: FakeConversation = {
        id: randomUUID(),
        metadata: { projectId: projectId ?? "outside-of-project", tags },
        annotations: { title },
        state: { runState: prompt?.length ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" },
      };
      fixture.conversations.push(conversation);
      reply(response, 200, { conversation });
      return;
    }
    if (method === "UpdateConversation") {
      const { conversationId, annotations } = body as {
        conversationId: string; annotations: NonNullable<FakeConversation["annotations"]>;
      };
      const conversation = fixture.conversations.find(({ id }) => id.toLowerCase() === conversationId.toLowerCase());
      if (!conversation) {
        reply(response, 404, { code: "not_found", message: "Conversation not found" });
        return;
      }
      conversation.annotations = { ...conversation.annotations, ...annotations };
      if (annotations.conversationGroupId === "") delete conversation.annotations.conversationGroupId;
      reply(response, 200, { conversation });
      return;
    }
    if (method === "DeleteConversation") {
      const { conversationId } = body as { conversationId: string };
      const index = fixture.conversations.findIndex(({ id }) => id.toLowerCase() === conversationId.toLowerCase());
      if (index < 0) reply(response, 404, { code: "not_found", message: "Conversation not found" });
      else if (fixture.deleteFailureIds.has(conversationId)) reply(response, 503, { error: FAKE_CSRF_TOKEN });
      else {
        fixture.conversations.splice(index, 1);
        reply(response, 200, {});
      }
      return;
    }
    if (method !== "ListConversations") {
      reply(response, 404, { error: "Unknown fake ConversationService method" });
      return;
    }
    if (fixture.listFailure === "http") {
      reply(response, 500, { error: FAKE_CSRF_TOKEN });
      return;
    }
    if (fixture.listFailure === "malformed") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(FAKE_CSRF_TOKEN);
      return;
    }
    if (fixture.listFailure === "pending") {
      response.once("close", () => fixture.closedPendingCalls++);
      response.writeHead(200, { "Content-Type": "application/json" }).flushHeaders();
      return;
    }
    const { pageSize, pageToken, projectId, tags, includeArchived } = body as {
      pageSize?: number;
      pageToken?: string;
      projectId?: string;
      tags?: string[];
      includeArchived?: boolean;
    };
    const conversations = fixture.conversations.filter((item) =>
      (includeArchived || !item.annotations?.archived)
      && (projectId === undefined || projectOf(item) === projectId)
      && (!tags || tags.every((tag) => item.metadata?.tags?.includes(tag))));
    const offset = Number(pageToken ?? 0);
    if (fixture.listFailure === "repeated-page") {
      reply(response, 200, { conversations: fixture.conversations.slice(0, 1), nextPageToken: "repeated" });
      return;
    }
    const end = offset + Math.min(pageSize ?? 100, fixture.pageLimit);
    reply(response, 200, {
      conversations: conversations.slice(offset, end),
      ...(end < conversations.length && { nextPageToken: String(end) }),
    });
  }

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => reply(response, 500, { error: "Invalid fake LS request" }));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    directories.remove();
    throw error;
  }
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = {
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`,
    ANTIGRAVITY_CSRF_TOKEN: FAKE_CSRF_TOKEN,
    ANTIGRAVITY_APP_DATA_DIR: directories.appDataDir,
    PLUGIN_DATA: directories.pluginDataDir,
  };
  const realHost = new RealAntigravityHost(env);
  const host: AntigravityHost = {
    appDataDir: realHost.appDataDir,
    checkHealth: (signal) => realHost.checkHealth(signal),
    callConversationService: (method, body, signal) => realHost.callConversationService(method, body, signal),
    async runAgentApi(args, options) {
      const call = { args: [...args], projectId: options?.projectId };
      fixture.agentApiCalls.push(call);
      if (fixture.agentApiResponse) return fixture.agentApiResponse(call);
      if (args[0] === "send-message") {
        const titled = args[1] === "--title";
        const [recipientId, content, ...rest] = args.slice(titled ? 3 : 1);
        assert.ok(recipientId && content && rest.length === 0, "invalid fake send-message arguments");
        const conversation = fixture.conversations.find(({ id }) => id.toLowerCase() === recipientId.toLowerCase());
        assert.ok(conversation, "unknown recipient");
        const projectId = projectOf(conversation) || "outside-of-project";
        assert.equal(call.projectId ?? "outside-of-project", projectId, "send-message must use the target Project");
        const delivery = { recipientId, content, title: titled ? args[2] : undefined, projectId: call.projectId };
        await fixture.beforeDelivery?.(delivery, options?.signal);
        fixture.deliveries.push(delivery);
        if (fixture.wakeOnDelivery) conversation.state = { ...conversation.state, runState: "RUN_STATE_RUNNING" };
        return { ok: true };
      }
      if (args[0] !== "get-conversation-metadata") return { ok: true };
      const conversation = fixture.conversations.find(({ id }) => id === args[1]);
      if (!conversation) throw new Error("Conversation not found");
      const projectId = projectOf(conversation);
      return {
        response: { conversationMetadata: {
          metadata: { projectId, ...fixture.workspaces.get(projectId ?? "") },
        } },
      };
    },
  };

  function writeArtifact(conversationId: string, folder: string[], name: string, content: string) {
    assert.ok(fixture.conversations.some(({ id }) => id === conversationId));
    const dir = join(directories.appDataDir, "brain", conversationId, ".system_generated", ...folder);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, content, "utf8");
    return path;
  }

  return Object.assign(fixture, {
    host,
    realHost,
    env,
    pluginDataDir: directories.pluginDataDir,
    appDataDir: directories.appDataDir,
    writeTranscript(conversationId: string, content = '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"开始"}\n') {
      return writeArtifact(conversationId, ["logs"], "transcript.jsonl", content);
    },
    writeUndelivered(conversationId: string) {
      return writeArtifact(conversationId, ["messages", "undelivered"], "pending.json", "{}");
    },
    async close() {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      } finally {
        directories.remove();
      }
    },
  });
}
