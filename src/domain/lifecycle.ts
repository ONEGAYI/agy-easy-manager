import { createHash, randomBytes } from "node:crypto";
import type { z } from "zod";
import { renderNextStep } from "../copy/agent-copy.js";
import { ConversationServiceHttpError, type AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase } from "../state/database.js";
import type { Directory } from "./directory.js";
import { hostConversationReply, OUTSIDE_PROJECT, type ConversationSummary } from "./discovery-contract.js";
import { DomainError } from "./errors.js";
import {
  createConversationInput, DELETE_DRY_RUN_TTL_SECONDS, deleteConversationInput, updateConversationInput,
  type DeleteConversationResult, type DryRunTarget,
} from "./lifecycle-contract.js";
import { readCompactTranscriptLines } from "./message-view.js";

type LifecycleOptions = { signal?: AbortSignal; now?: () => number; onAuditError?: (intentAuditId: number, error: unknown) => void };
type LifecycleState = Pick<GatewayDatabase,
  "createDryRunToken" | "assertDryRunTokenUsable" | "consumeDryRunToken" | "appendAuditLog" | "withWriteLockRetry">;
const AUDIT_WRITE_RETRY = { timeoutMs: 3_000, retryDelayMs: 25 };

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const timestamp = (time: number) => new Date(time).toISOString();

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new DomainError("INVALID_ARGUMENT", "参数无效");
  return parsed.data;
}

function isTurn(line: string): boolean {
  try {
    const type = (JSON.parse(line) as { type?: unknown } | null)?.type;
    return type === "USER_INPUT" || type === "SYSTEM_MESSAGE";
  } catch {
    return false;
  }
}

async function countTurns(appDataDir: string, id: string, signal?: AbortSignal): Promise<number> {
  let turnCount = 0;
  for await (const line of readCompactTranscriptLines(appDataDir, id, signal)) if (isTurn(line)) turnCount++;
  return turnCount;
}

function deleteFailure(error: unknown): string {
  if (!(error instanceof ConversationServiceHttpError)) return "删除 Conversation 失败";
  if (error.status === 404) return "未找到 Conversation";
  return `删除 Conversation 失败（HTTP ${error.status}）`;
}

export class ConversationLifecycle {
  readonly #pendingAudits = new Set<Promise<void>>();

  constructor(
    private readonly host: AntigravityHost,
    private readonly directory: Directory,
    private readonly database: LifecycleState,
    private readonly options: LifecycleOptions = {},
  ) {}

  async createConversation(input: unknown): Promise<ConversationSummary> {
    const { prompt, project, model = "flash", title, tags } = parseInput(createConversationInput, input);
    const projectId = project === undefined ? OUTSIDE_PROJECT : await this.directory.resolveProject(project);
    const body = {
      ...(projectId !== OUTSIDE_PROJECT && { projectId }),
      model, title, tags, prompt: [{ text: prompt }],
    };
    const { signal } = this.options;
    signal?.throwIfAborted();
    let reply: unknown;
    try {
      reply = await this.host.callConversationService("CreateConversation", body, signal);
    } catch (error) {
      if (error instanceof ConversationServiceHttpError) {
        if (error.status === 400) {
          throw new DomainError("INVALID_ARGUMENT", error.code === "invalid_argument" ? error.message : "参数无效");
        }
        if (error.status === 404) throw new DomainError("NOT_FOUND", "未找到 Project");
      }
      throw error;
    }
    return this.directory.summarizeConversation(hostConversationReply.parse(reply));
  }

  async updateConversation(input: unknown): Promise<ConversationSummary> {
    const { conversation, ...annotations } = parseInput(updateConversationInput, input);
    const { id } = await this.directory.resolveConversation(conversation);
    const { signal } = this.options;
    signal?.throwIfAborted();
    let reply: unknown;
    try {
      reply = await this.host.callConversationService("UpdateConversation", { conversationId: id, annotations }, signal);
    } catch (error) {
      if (error instanceof ConversationServiceHttpError && error.status === 404) {
        throw new DomainError("NOT_FOUND", "未找到 Conversation");
      }
      throw error;
    }
    const updated = hostConversationReply.parse(reply);
    if (updated.id.toLowerCase() !== id.toLowerCase()) throw new Error("UpdateConversation returned a different ID");
    return this.directory.summarizeConversation(updated);
  }

  async deleteConversation(input: unknown): Promise<DeleteConversationResult> {
    const { conversations, confirmToken } = parseInput(deleteConversationInput, input);
    const tokenHash = confirmToken === undefined ? undefined : sha256(confirmToken);
    const { signal, now = Date.now } = this.options;
    const targets = new Map<string, ConversationSummary>();
    try {
      for (const identifier of conversations) {
        const item = await this.directory.resolveConversation(identifier);
        const id = item.id.toLowerCase();
        if (!targets.has(id)) targets.set(id, item);
      }
    } catch (error) {
      // 已确认的会话可能已从 LS 消失；此时仍把重放报告为令牌已消费。
      if (tokenHash !== undefined && error instanceof DomainError && error.code === "NOT_FOUND") {
        this.database.assertDryRunTokenUsable({ tokenHash, now: timestamp(now()) });
      }
      throw error;
    }
    signal?.throwIfAborted();
    const targetSetHash = sha256(JSON.stringify([...targets.keys()].sort()));
    const summaries = [...targets.values()];
    const targetIds = summaries.map(({ id }) => id);

    if (tokenHash === undefined) {
      const preview = await this.#preview(summaries);
      signal?.throwIfAborted();
      const issuedAt = now();
      const ttlSeconds = DELETE_DRY_RUN_TTL_SECONDS;
      const token = randomBytes(32).toString("hex");
      this.database.createDryRunToken({
        tokenHash: sha256(token), targetIds, targetSetHash,
        now: timestamp(issuedAt), expiresAt: timestamp(issuedAt + ttlSeconds * 1_000),
      });
      return {
        dryRun: true, ttlSeconds, confirmToken: token, targets: preview,
        nextStep: renderNextStep("delete_conversation_dry_run", { ttlSeconds }),
      };
    }

    const intentAuditId = this.database.consumeDryRunToken({ tokenHash, targetSetHash, targetIds, now });
    const deletedIds: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    const outcomes: Array<{ id: string; status: "deleted" | "failed" | "unknown"; error?: string }> = [];
    for (const id of targetIds) {
      const attempted = !signal?.aborted;
      try {
        signal?.throwIfAborted();
        await this.host.callConversationService("DeleteConversation", { conversationId: id }, signal);
        deletedIds.push(id);
        outcomes.push({ id, status: "deleted" });
      } catch (error) {
        const result = { id, error: deleteFailure(error) };
        failed.push(result);
        outcomes.push({ ...result, status: !attempted || error instanceof ConversationServiceHttpError ? "failed" : "unknown" });
      }
    }
    const detail = { deletedIds, ...(failed.length > 0 && { failed }) };
    // 停机不取消终态审计；只重试获取写锁，不重放已经发生的宿主删除。
    const audit = this.database.withWriteLockRetry(() => {
      this.database.appendAuditLog({
        action: "delete_conversation", targetIds, detail: { phase: "result", intentAuditId, ...detail, outcomes },
      });
    }, AUDIT_WRITE_RETRY);
    this.#pendingAudits.add(audit);
    try {
      await audit;
    } catch (error) {
      this.options.onAuditError?.(intentAuditId, error);
      return { dryRun: false, ...detail, auditPendingId: intentAuditId };
    } finally {
      this.#pendingAudits.delete(audit);
    }
    return { dryRun: false, ...detail };
  }

  async settlePendingAudits(): Promise<void> {
    await Promise.allSettled(this.#pendingAudits);
  }

  async #preview(summaries: readonly ConversationSummary[]): Promise<DryRunTarget[]> {
    const targets: DryRunTarget[] = [];
    for (const { id, title, summary, projectId, workspacePaths, runState, updateTime, pinned, starred } of summaries) {
      const risks: DryRunTarget["risks"] = [];
      if (runState === "RUN_STATE_RUNNING") risks.push("running");
      if (pinned) risks.push("pinned");
      if (starred) risks.push("starred");
      const turnCount = await countTurns(this.host.appDataDir, id, this.options.signal);
      targets.push({ id, title, summary, projectId, workspacePaths, runState, updateTime, turnCount, risks });
    }
    return targets;
  }
}
