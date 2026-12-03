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
type ConfirmedDeleteResult = Extract<DeleteConversationResult, { dryRun: false }>;
type DeleteOutcome = { id: string; status: "deleted" } | { id: string; status: "failed" | "unknown"; error: string };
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
  readonly #pendingDeletes = new Set<Promise<ConfirmedDeleteResult>>();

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

  async deleteConversation(input: unknown, signal = this.options.signal): Promise<DeleteConversationResult> {
    const { conversations, confirmToken } = parseInput(deleteConversationInput, input);
    const tokenHash = confirmToken === undefined ? undefined : sha256(confirmToken);
    const { now = Date.now } = this.options;
    const targets = new Map<string, ConversationSummary>();
    try {
      for (const identifier of conversations) {
        const item = await this.directory.resolveConversation(identifier, signal);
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
      const preview = await this.#preview(summaries, signal);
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
    // 先登记整次结算，再发出第一个宿主调用。
    const pending = Promise.resolve().then(() => this.#settleDelete(intentAuditId, targetIds, signal));
    this.#pendingDeletes.add(pending);
    try {
      return await pending;
    } finally {
      this.#pendingDeletes.delete(pending);
    }
  }

  async #settleDelete(intentAuditId: number, targetIds: string[], signal?: AbortSignal): Promise<ConfirmedDeleteResult> {
    const outcomes: DeleteOutcome[] = [];
    const unknown = (id: string): DeleteOutcome => ({ id, status: "unknown", error: deleteFailure(undefined) });
    const stopped = Promise.withResolvers<false>();
    const abort = () => stopped.resolve(false);
    signal?.addEventListener("abort", abort, { once: true });
    let result: ConfirmedDeleteResult;
    try {
      for (const id of targetIds) {
        if (signal?.aborted) break;
        try {
          const deletion = this.host.callConversationService("DeleteConversation", { conversationId: id }, signal);
          // 宿主不响应取消时，也必须有界地结算，迟到的响应不会触发重放或改变审计。
          const confirmed = await Promise.race([deletion.then(() => true), stopped.promise]);
          outcomes.push(confirmed ? { id, status: "deleted" } : unknown(id));
        } catch (error) {
          outcomes.push({ id, status: error instanceof ConversationServiceHttpError ? "failed" : "unknown", error: deleteFailure(error) });
        }
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      for (const id of targetIds.slice(outcomes.length)) outcomes.push(unknown(id));
      const deletedIds = outcomes.flatMap(({ id, status }) => status === "deleted" ? [id] : []);
      const failed = outcomes.flatMap((outcome) => outcome.status === "deleted" ? [] : [{ id: outcome.id, error: outcome.error }]);
      const detail = { deletedIds, ...(failed.length > 0 && { failed }) };
      result = { dryRun: false, ...detail };
      // 终态审计不受取消影响，只重试获取写锁。
      try {
        await this.database.withWriteLockRetry(() => {
          this.database.appendAuditLog({
            action: "delete_conversation", targetIds, detail: { phase: "result", intentAuditId, ...detail, outcomes },
          });
        }, AUDIT_WRITE_RETRY);
      } catch (error) {
        this.options.onAuditError?.(intentAuditId, error);
        result.auditPendingId = intentAuditId;
      }
    }
    return result;
  }

  async settlePendingDeletes(): Promise<void> {
    await Promise.allSettled(this.#pendingDeletes);
  }

  async #preview(summaries: readonly ConversationSummary[], signal?: AbortSignal): Promise<DryRunTarget[]> {
    const targets: DryRunTarget[] = [];
    for (const { id, title, summary, projectId, workspacePaths, runState, updateTime, pinned, starred } of summaries) {
      const risks: DryRunTarget["risks"] = [];
      if (runState === "RUN_STATE_RUNNING") risks.push("running");
      if (pinned) risks.push("pinned");
      if (starred) risks.push("starred");
      const turnCount = await countTurns(this.host.appDataDir, id, signal);
      targets.push({ id, title, summary, projectId, workspacePaths, runState, updateTime, turnCount, risks });
    }
    return targets;
  }
}
