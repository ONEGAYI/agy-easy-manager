import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
  metadata?: { projectId?: string };
};

type AgentApiCall = { args: string[]; projectId?: string };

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
    conversationCalls: [] as Array<{ method: string; body: unknown }>,
    agentApiCalls: [] as AgentApiCall[],
    agentApiResponse: (_call: AgentApiCall): unknown => ({ ok: true }),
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
    const { pageSize, pageToken } = body as { pageSize?: number; pageToken?: string };
    const offset = Number(pageToken ?? 0);
    if (fixture.listFailure === "repeated-page") {
      reply(response, 200, { conversations: fixture.conversations.slice(0, 1), nextPageToken: "repeated" });
      return;
    }
    const end = offset + Math.min(pageSize ?? 100, fixture.pageLimit);
    reply(response, 200, {
      conversations: fixture.conversations.slice(offset, end),
      ...(end < fixture.conversations.length && { nextPageToken: String(end) }),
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
      return fixture.agentApiResponse(call);
    },
  };

  return Object.assign(fixture, {
    host,
    realHost,
    env,
    pluginDataDir: directories.pluginDataDir,
    appDataDir: directories.appDataDir,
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
