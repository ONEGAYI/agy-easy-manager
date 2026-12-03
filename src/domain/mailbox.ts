import { createHash, randomBytes } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { renderNextStep } from "../copy/agent-copy.js";
import type { AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase } from "../state/database.js";
import type { Directory } from "./directory.js";
import { UUID, type ConversationSummary } from "./discovery-contract.js";
import { DomainError } from "./errors.js";
import { mailboxId, type Envelope, type ManageQueueAction, type SendMessageInput, type SendMessageResult } from "./mailbox-contract.js";

const ENVELOPE_MARKER = "[agy-easy-manager envelope]";
const IDLE = "RUN_STATE_IDLE";
const RUNNING = "RUN_STATE_RUNNING";
const DEFAULT_POLL_INTERVAL_MS = 2_000;

type Target = Pick<ConversationSummary, "id" | "projectId" | "runState">;
type DispatchLock = { messageId?: string; dispatch?: Promise<void> };
export type EnvelopeHeader = Pick<Envelope, "messageId" | "threadId" | "fromConversationId" | "hopCount">;
export type EnvelopeEvent = Readonly<
  | { type: "enqueued" | "dispatched" | "failed" | "cancelled"; envelope: Readonly<Envelope> }
  | { type: "replaced"; envelope: Readonly<Envelope>; replacementMessageId: string }
>;
type EnvelopeListener = (event: EnvelopeEvent) => void | Promise<void>;

export function formatEnvelopeBody({ messageId, threadId, fromConversationId, hopCount }: EnvelopeHeader, content: string): string {
  return [
    ENVELOPE_MARKER, "messageId: " + messageId, "threadId: " + threadId,
    "fromConversationId: " + (fromConversationId ?? "none"), "hopCount: " + hopCount, "---", content,
  ].join("\n");
}

// 只解析消息正文开头的信封头；T6 先从可信的宿主 SYSTEM_MESSAGE 中提取正文。
export function parseEnvelopeHeader(body: string): EnvelopeHeader | null {
  const [marker, message, thread, sender, hop, separator, content] = body.split(/\r?\n/, 7);
  if (marker !== ENVELOPE_MARKER || separator !== "---" || content === undefined) return null;
  const messageId = mailboxId.safeParse(/^messageId: (\S+)$/.exec(message)?.[1]);
  const threadId = mailboxId.safeParse(/^threadId: (\S+)$/.exec(thread)?.[1]);
  const from = /^fromConversationId: (\S+)$/.exec(sender)?.[1];
  const hopCount = Number(/^hopCount: ([1-9]\d*)$/.exec(hop)?.[1]);
  if (!messageId.success || !threadId.success
    || !from || (from !== "none" && !UUID.test(from)) || !Number.isSafeInteger(hopCount)) return null;
  return { messageId: messageId.data, threadId: threadId.data, fromConversationId: from === "none" ? null : from, hopCount };
}

function generatedId(prefix: "env" | "thr"): string {
  return prefix + "_" + randomBytes(16).toString("base64url");
}

function systemGeneratedDir(host: AntigravityHost, id: string): string {
  return join(host.appDataDir, "brain", id, ".system_generated");
}

function missingAsUndefined(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return undefined;
}

function isTranscriptStep(line: string): boolean {
  try {
    const row = JSON.parse(line) as { step_index?: number; type?: unknown } | null;
    return row?.step_index !== undefined && Number.isSafeInteger(row.step_index) && row.step_index >= 0
      && typeof row.type === "string" && row.type.length > 0;
  } catch {
    // JSONL 可能还在追加最后一行；单条损坏记录不算有效步骤。
    return false;
  }
}

async function hasTranscript(host: AntigravityHost, id: string, signal: AbortSignal): Promise<boolean> {
  const file = await open(join(systemGeneratedDir(host, id), "logs", "transcript.jsonl")).catch(missingAsUndefined);
  if (!file) return false;
  try {
    for await (const line of file.readLines()) {
      signal.throwIfAborted();
      if (isTranscriptStep(line)) return true;
    }
    return false;
  } finally {
    await file.close();
  }
}

async function hasUndelivered(host: AntigravityHost, id: string): Promise<boolean> {
  const entries = await readdir(join(systemGeneratedDir(host, id), "messages", "undelivered"),
    { withFileTypes: true }).catch(missingAsUndefined);
  return entries?.some((entry) => entry.isFile()) ?? false;
}

export type MailboxSafetyOptions = {
  now?: () => number;
  maxHopCount?: number;
  maxMessagesPerMinute?: number;
  rateWindowMs?: number;
  duplicateWindowMs?: number;
};

type MailboxOptions = MailboxSafetyOptions & {
  signal: AbortSignal;
  onError: (error: unknown) => void;
};

export class MailboxService {
  readonly #locks = new Map<string, DispatchLock>();
  readonly #listeners = new Set<EnvelopeListener>();
  #pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly host: AntigravityHost,
    private readonly directory: Pick<Directory, "resolveConversation" | "resolveProject">,
    private readonly database: GatewayDatabase,
    private readonly options: MailboxOptions,
  ) {}

  onEnvelopeEvent(listener: EnvelopeListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #emit(event: EnvelopeEvent): void {
    if (this.#listeners.size === 0) return;
    const snapshot = Object.freeze({ ...event, envelope: Object.freeze({ ...event.envelope }) });
    for (const listener of this.#listeners) {
      try {
        void listener(snapshot)?.catch(this.options.onError);
      } catch (error) {
        this.options.onError(error);
      }
    }
  }

  #now(): number {
    return (this.options.now ?? Date.now)();
  }

  async #resolve(identifier: string): Promise<Target> {
    const { id, projectId, runState } = await this.directory.resolveConversation(identifier);
    this.options.signal.throwIfAborted();
    return { id: id.toLowerCase(), projectId, runState };
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const target = await this.#resolve(input.to);
    const { id, runState } = target;
    const { signal } = this.options;
    if (runState !== RUNNING && !await hasTranscript(this.host, id, signal)) {
      throw new DomainError("UNINITIALIZED_CONVERSATION", "目标是 0 轮未初始化空会话，无法跨会话唤醒");
    }
    signal.throwIfAborted();

    if (this.#locks.has(id) || runState !== IDLE || this.database.countQueuedEnvelopes(id) > 0) {
      return this.#accept(input, target, true);
    }

    const lock: DispatchLock = {};
    this.#locks.set(id, lock);
    try {
      // 寻址期间另一请求可能已完成投递；取得本目标锁后重新确认 LS。
      const current = await this.#resolve(id);
      const hostBusy = current.runState !== IDLE || await hasUndelivered(this.host, id);
      signal.throwIfAborted();
      return await this.#accept(input, current, hostBusy, lock);
    } finally {
      this.#locks.delete(id);
    }
  }

  async drainTarget(conversationId: string): Promise<void> {
    const id = conversationId.toLowerCase();
    const { signal } = this.options;
    if (signal.aborted || !UUID.test(id) || this.#locks.has(id) || this.database.countQueuedEnvelopes(id) === 0) return;
    const lock: DispatchLock = {};
    this.#locks.set(id, lock);
    try {
      const target = await this.#resolve(id);
      if (target.runState !== IDLE || await hasUndelivered(this.host, id) || !await hasTranscript(this.host, id, signal)) return;
      signal.throwIfAborted();
      // 先等宿主给出空闲信号，再选队首；检查期间仍可撤回或替换待发信封。
      const next = this.database.getNextQueuedEnvelope(id);
      if (next) await this.#dispatch(lock, next);
    } finally {
      this.#locks.delete(id);
    }
  }

  startPolling(intervalMs = DEFAULT_POLL_INTERVAL_MS): void {
    const report = (error: unknown) => {
      if (this.options.signal.aborted || (error instanceof DomainError
        && (error.code === "DISPATCH_FAILED" || error.code === "NOT_FOUND"))) return;
      this.options.onError(error);
    };
    this.#pollTimer ??= setInterval(() => {
      void this.#poll(report).catch(report);
    }, intervalMs).unref();
  }

  async #poll(onError: (error: unknown) => void): Promise<void> {
    if (this.options.signal.aborted) return;
    await Promise.all(this.database.listTargetsWithQueuedEnvelopes().map((id) => this.drainTarget(id).catch(onError)));
  }

  stopPolling(): void {
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
  }

  async manageQueue(action: ManageQueueAction) {
    const { signal } = this.options;
    signal.throwIfAborted();
    switch (action.mode) {
      case "queue": {
        const conversationId = action.conversation === undefined ? undefined : (await this.#resolve(action.conversation)).id;
        return { envelopes: this.database.listQueuedEnvelopes({ conversationId }) };
      }
      case "threads": {
        const { project, conversation, pageSize, pageToken } = action;
        const projectId = project === undefined ? undefined : await this.directory.resolveProject(project);
        const conversationId = conversation === undefined ? undefined : (await this.#resolve(conversation)).id;
        signal.throwIfAborted();
        return {
          ...this.database.listThreads({ projectId, conversationId, pageSize, pageToken }),
          nextStep: renderNextStep("manage_queue_threads"),
        };
      }
      case "thread_detail": {
        const thread = this.database.getThread(action.threadId);
        if (!thread) throw new DomainError("NOT_FOUND", "未找到 Mailbox Thread");
        return { thread, envelopes: this.database.listThreadEnvelopes(action.threadId) };
      }
      case "cancel": {
        const { envelopeId } = action;
        if ([...this.#locks.values()].some(({ messageId }) => messageId === envelopeId)) {
          throw new DomainError("ENVELOPE_NOT_CANCELLABLE", "信封正在派发，无法撤回", undefined, { status: "queued" });
        }
        const envelope = this.database.cancelQueuedEnvelope(envelopeId, new Date(this.#now()).toISOString());
        this.#emit({ type: "cancelled", envelope });
        return { envelope };
      }
    }
  }

  async #accept(input: SendMessageInput, target: Target, hostBusy: boolean, lock?: DispatchLock): Promise<SendMessageResult> {
    const { id, projectId, runState } = target;
    const { ifBusy = "queue", fromConversationId, title, content } = input;
    const { maxHopCount = 5, maxMessagesPerMinute = 6, rateWindowMs = 60_000, duplicateWindowMs = 30_000 } = this.options;
    const now = this.#now();
    const createdAt = new Date(now).toISOString();
    const contentHash = createHash("sha256").update(content, "utf8").digest("hex");

    const { envelope, position, busy, replaced, replacedEnvelopes } = this.database.withWriteLock(() => {
      const queuedCount = this.database.countQueuedEnvelopes(id);
      const busy = hostBusy || queuedCount > 0;
      if (busy && ifBusy === "reject") {
        throw new DomainError("TARGET_BUSY", "目标 Conversation 正忙或已有待发信封", undefined, {
          targetRunState: runState, queuedCount,
        });
      }
      const threadId = input.threadId ?? generatedId("thr");
      if (input.threadId !== undefined && !this.database.getThread(threadId)) {
        throw new DomainError("NOT_FOUND", "未找到 Mailbox Thread");
      }
      const hopCount = this.database.getThreadMaxHopCount(threadId) + 1;
      if (hopCount > maxHopCount) throw new DomainError("HOP_LIMIT_EXCEEDED", "已达到 Mailbox Thread 跳数上限");
      if (this.database.hasRecentDuplicateEnvelope({
        toConversationId: id, contentHash, sinceIso: new Date(now - duplicateWindowMs).toISOString(),
      })) {
        throw new DomainError("DUPLICATE_MESSAGE", "短时间内已向目标发送相同内容");
      }
      if (input.threadId === undefined) this.database.createThread({ threadId, subject: title, createdAt });
      const newEnvelope = {
        messageId: generatedId("env"), threadId, fromConversationId, toConversationId: id, toProjectId: projectId,
        title, content, contentHash, hopCount, createdAt,
      };
      const inserted = busy && ifBusy === "replace_pending"
        ? this.database.replacePendingEnvelope({
          threadId, toConversationId: id, newEnvelope, inFlightMessageId: this.#locks.get(id)?.messageId,
        })
        : { ...this.database.insertEnvelope(newEnvelope), replaced: false, replacedEnvelopes: [] };
      // 按替换后的有效信封计数；超限则连同线程、新信封和替换状态一并回滚。
      if (this.database.countRecentEnvelopesToTarget(id, new Date(now - rateWindowMs).toISOString()) > maxMessagesPerMinute) {
        throw new DomainError("RATE_LIMITED", "已达到目标 Conversation 的发信频率上限");
      }
      return { ...inserted, busy };
    });

    const { messageId, threadId, hopCount } = envelope;
    const result = {
      messageId, threadId, targetConversationId: id, targetProjectId: projectId, targetRunState: runState, hopCount,
    };
    // 发布在事务提交后；立即派发先占住信封，避免监听方撤回或替换在途信封。
    if (!busy) lock!.messageId = messageId;
    for (const prior of replacedEnvelopes) {
      this.#emit({ type: "replaced", envelope: prior, replacementMessageId: messageId });
    }
    this.#emit({ type: "enqueued", envelope });
    if (!busy) {
      await this.#dispatch(lock!, envelope);
      return {
        ...result, queuedCount: this.database.countQueuedEnvelopes(id), deliveryStatus: "dispatched",
        nextStep: renderNextStep("send_message_dispatched", { threadId }),
      };
    }
    return {
      ...result, queuedCount: position, position, deliveryStatus: replaced ? "replaced" : "queued",
      nextStep: replaced ? renderNextStep("send_message_replaced", { threadId })
        : renderNextStep("send_message_queued", { position, threadId }),
    };
  }

  #dispatch(lock: DispatchLock, envelope: Envelope): Promise<void> {
    lock.messageId = envelope.messageId;
    return lock.dispatch = this.#deliver(envelope);
  }

  async #deliver({ messageId, threadId, fromConversationId, toConversationId, toProjectId, title, content, hopCount }: Envelope) {
    const { signal, onError } = this.options;
    signal.throwIfAborted();
    // 即使宿主没有及时响应取消，停机也须完成。未收到确认的在途信封记为失败，不重派。
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const delivery = Promise.resolve().then(() => this.host.runAgentApi([
        "send-message", ...(title ? ["--title", title] : []), toConversationId,
        formatEnvelopeBody({ messageId, threadId, fromConversationId, hopCount }, content),
      ], { projectId: toProjectId, signal }));
      await Promise.race([delivery, stopped.promise]);
    } catch (error) {
      const failed = this.database.markEnvelopeFailed(messageId, new Date(this.#now()).toISOString());
      if (failed) this.#emit({ type: "failed", envelope: failed });
      if (!signal.aborted) onError(error);
      throw new DomainError("DISPATCH_FAILED", "宿主未确认派发信封", undefined, { messageId, threadId });
    } finally {
      signal.removeEventListener("abort", abort);
    }
    const dispatched = this.database.markEnvelopeDispatched(messageId, new Date(this.#now()).toISOString());
    if (!dispatched) throw new Error("The in-flight envelope is no longer queued");
    this.#emit({ type: "dispatched", envelope: dispatched });
  }

  async settleDispatches(): Promise<void> {
    await Promise.allSettled([...this.#locks.values()].map(({ dispatch }) => dispatch));
  }
}
