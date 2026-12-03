import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { renderNextStep } from "../copy/agent-copy.js";
import type { AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase } from "../state/database.js";
import type { Directory } from "./directory.js";
import { UUID, type ConversationSummary } from "./discovery-contract.js";
import { DomainError } from "./errors.js";
import { mailboxId, type Envelope, type ManageQueueAction, type SendMessageInput, type SendMessageResult } from "./mailbox-contract.js";
import { hasInitializedTurnPrefix } from "./message-view.js";

const ENVELOPE_MARKER = "[agy-easy-manager envelope]";
const SYSTEM_MESSAGE_PREAMBLE =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
const HOST_MESSAGE_ENVELOPE_LINE =
  /^\[Message\] (?=[^\r\n]*\btimestamp=\S+)(?=[^\r\n]*\bsender=\S+)[^\r\n]* content=\[agy-easy-manager envelope\]$/;
const IDLE = "RUN_STATE_IDLE";
const RUNNING = "RUN_STATE_RUNNING";
const localDispatchOwners = new Set<string>();

type Target = Pick<ConversationSummary, "id" | "projectId" | "runState">;
type DispatchLock = { dispatch?: Promise<void> };
export type EnvelopeHeader = Pick<Envelope, "messageId" | "threadId" | "fromConversationId" | "hopCount">;
export type EnvelopeEvent = Readonly<
  | { type: "enqueued" | "dispatched" | "failed" | "delivery_unknown" | "cancelled"; envelope: Readonly<Envelope> }
  | { type: "replaced"; envelope: Readonly<Envelope>; replacementMessageId: string }
>;
type EnvelopeListener = (event: EnvelopeEvent) => void | Promise<void>;

export function formatEnvelopeBody({ messageId, threadId, fromConversationId, hopCount }: EnvelopeHeader, content: string): string {
  return [
    ENVELOPE_MARKER, "messageId: " + messageId, "threadId: " + threadId,
    "fromConversationId: " + (fromConversationId ?? "none"), "hopCount: " + hopCount, "---", content,
  ].join("\n");
}

function parseEnvelopeFields(lines: readonly string[], startIndex: number, endExclusive: number): EnvelopeHeader | null {
  if (startIndex + 6 >= endExclusive) return null;
  const message = lines[startIndex + 1];
  const thread = lines[startIndex + 2];
  const sender = lines[startIndex + 3];
  const hop = lines[startIndex + 4];
  const separator = lines[startIndex + 5];
  if (separator !== "---") return null;
  const messageId = mailboxId.safeParse(/^messageId: (\S+)$/.exec(message)?.[1]);
  const threadId = mailboxId.safeParse(/^threadId: (\S+)$/.exec(thread)?.[1]);
  const from = /^fromConversationId: (\S+)$/.exec(sender)?.[1];
  const hopCount = Number(/^hopCount: ([1-9]\d*)$/.exec(hop)?.[1]);
  if (!messageId.success || !threadId.success
    || !from || (from !== "none" && !UUID.test(from)) || !Number.isSafeInteger(hopCount)) return null;
  return { messageId: messageId.data, threadId: threadId.data, fromConversationId: from === "none" ? null : from, hopCount };
}

// 解析裸信封正文或 Antigravity 宿主 <SYSTEM_MESSAGE> / [Message] 外层包装中的信封头。
export function parseEnvelopeHeaders(body: string): EnvelopeHeader[] {
  const lines = body.split(/\r?\n/);
  if (lines[0] === ENVELOPE_MARKER) {
    const header = parseEnvelopeFields(lines, 0, lines.length);
    return header ? [header] : [];
  }
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  if (end < 2 || lines[end - 1] !== "</SYSTEM_MESSAGE>") return [];
  let start = -1;
  if (lines[0] === SYSTEM_MESSAGE_PREAMBLE && lines[1] === "" && lines[2] === "<SYSTEM_MESSAGE>") start = 3;
  else if (lines[0] === "<SYSTEM_MESSAGE>") start = 1;
  else return [];

  const innerEnd = end - 1;
  const headers: EnvelopeHeader[] = [];
  for (let i = start; i + 6 < innerEnd; i++) {
    if (!HOST_MESSAGE_ENVELOPE_LINE.test(lines[i])) continue;
    const header = parseEnvelopeFields(lines, i, innerEnd);
    if (header) headers.push(header);
  }
  return headers;
}

export function parseEnvelopeHeader(body: string): EnvelopeHeader | null {
  const headers = parseEnvelopeHeaders(body);
  return headers.length === 1 ? headers[0] : null;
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

function isDispatchOwnerAlive(ownerId: string): boolean {
  // 兼容此前已落库的 "<pid>:<instance>"。
  const pid = Number(/^(?:pid:)?(\d+):/.exec(ownerId)?.[1]);
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  if (pid === process.pid) return localDispatchOwners.has(ownerId);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 权限不足不等于进程已退出；不能抢走其他 Gateway 仍在使用的队首。
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function hasUndelivered(host: AntigravityHost, id: string): Promise<boolean> {
  const entries = await readdir(join(systemGeneratedDir(host, id), "messages", "undelivered"),
    { withFileTypes: true }).catch(missingAsUndefined);
  return entries?.some((entry) => entry.isFile()) ?? false;
}

export type MailboxSafetyOptions = {
  now?: () => number;
  isOwnerAlive?: (ownerId: string) => boolean;
  maxHopCount?: number;
  maxMessagesPerMinute?: number;
  rateWindowMs?: number;
  duplicateWindowMs?: number;
};

type MailboxOptions = MailboxSafetyOptions & {
  signal: AbortSignal;
  onError: (error: unknown) => void;
  redactText: (text: string) => string;
};

export class MailboxService {
  readonly #ownerId = "pid:" + process.pid + ":" + randomUUID();
  readonly #locks = new Map<string, DispatchLock>();
  readonly #listeners = new Set<EnvelopeListener>();

  constructor(
    private readonly host: AntigravityHost,
    private readonly directory: Pick<Directory, "resolveConversation" | "resolveProject" | "getConversationRouting">,
    private readonly database: GatewayDatabase,
    private readonly options: MailboxOptions,
  ) {
    if (!options.signal.aborted) {
      localDispatchOwners.add(this.#ownerId);
      options.signal.addEventListener("abort", () => localDispatchOwners.delete(this.#ownerId), { once: true });
    }
  }

  readonly #isOwnerAlive = (id: string) => id === this.#ownerId
    ? !this.options.signal.aborted : (this.options.isOwnerAlive ?? isDispatchOwnerAlive)(id);

  recoverInterruptedDispatches(conversationId?: string): void {
    this.database.recoverInterruptedDispatches(this.#isOwnerAlive, this.#nowIso(), conversationId);
  }

  async checkTargetAvailability(id: string, signal = this.options.signal) {
    const barrier = this.database.getTargetBarrier(id);
    const target = await this.directory.getConversationRouting(id, signal);
    signal.throwIfAborted();
    if (!target) return;
    // 只给探测发起时的代次记证据；空闲探测必须晚于已落库的运行观察。
    if (barrier) {
      if (target.runState === RUNNING && !barrier.seenRunning) this.database.markTargetBarrierRunning(id, barrier);
      if (target.runState === IDLE && barrier.seenRunning) this.database.clearTargetBarrierAfterObservedRun(id, barrier);
    }
    return { ...target, idle: this.#isTargetIdle(id, target.runState) };
  }

  #isTargetIdle(id: string, runState: Target["runState"]): boolean {
    return runState === IDLE && !this.database.getTargetBarrier(id);
  }

  async #canDrainTarget(id: string, signal: AbortSignal): Promise<boolean> {
    const target = await this.checkTargetAvailability(id, signal);
    signal.throwIfAborted();
    if (!target) {
      for (const envelope of this.database.failQueuedEnvelopesForTarget(id, this.#nowIso())) this.#emit({ type: "failed", envelope });
      return false;
    }
    return target.idle && !await hasUndelivered(this.host, id);
  }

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

  #nowIso(): string {
    return new Date(this.#now()).toISOString();
  }

  async #resolve(identifier: string, signal = this.options.signal): Promise<Target> {
    const { id, projectId, runState } = await this.directory.resolveConversation(identifier, signal);
    signal.throwIfAborted();
    return { id: id.toLowerCase(), projectId, runState };
  }

  async sendMessage(input: SendMessageInput, signal = this.options.signal): Promise<SendMessageResult> {
    let target = await this.#resolve(input.to, signal);
    const { id } = target;
    if (target.runState !== RUNNING && !await hasInitializedTurnPrefix(this.host.appDataDir, id, { signal })) {
      // 扫描期间宿主可能已开始首轮，转录还没写入起轮步骤。
      const current = await this.checkTargetAvailability(id, signal);
      if (!current) throw new DomainError("NOT_FOUND", "未找到 Conversation");
      if (current.runState !== RUNNING) {
        throw new DomainError("UNINITIALIZED_CONVERSATION", "目标是 0 轮未初始化空会话，无法跨会话唤醒");
      }
      target = { ...current, id };
    }
    signal.throwIfAborted();

    if (this.#locks.has(id) || target.runState !== IDLE || this.database.countQueuedEnvelopes(id) > 0) {
      return this.#accept(input, target, true);
    }

    const lock: DispatchLock = {};
    this.#locks.set(id, lock);
    try {
      // 寻址期间另一请求可能已完成投递；取得本目标锁后重新确认 LS。
      const current = await this.checkTargetAvailability(id, signal);
      if (!current) throw new DomainError("NOT_FOUND", "未找到 Conversation");
      const hostBusy = !current.idle || await hasUndelivered(this.host, id);
      signal.throwIfAborted();
      return await this.#accept(input, { ...current, id }, hostBusy, lock);
    } finally {
      this.#locks.delete(id);
    }
  }

  async drainTarget(conversationId: string): Promise<void> {
    const id = conversationId.toLowerCase();
    const { signal } = this.options;
    if (signal.aborted || !UUID.test(id) || this.#locks.has(id)) return;
    const head = this.database.getNextQueuedEnvelope(id);
    if (!head) {
      this.recoverInterruptedDispatches(id);
      return;
    }
    const lock: DispatchLock = {};
    this.#locks.set(id, lock);
    try {
      if (!await this.#canDrainTarget(id, signal) || !await hasInitializedTurnPrefix(this.host.appDataDir, id, { signal })) return;
      // 起轮扫描可能耗时；扫描前的空闲和无积压只用于跳过不必要的读取。
      if (!await this.#canDrainTarget(id, signal)) return;
      signal.throwIfAborted();
      // 认领事务复核队首与屏障，不沿用已失效的空闲信号。
      const next = this.database.claimNextQueuedEnvelope(id, this.#ownerId, this.#nowIso(), head.messageId, this.#isOwnerAlive);
      if (next) await this.#dispatch(lock, next);
    } finally {
      this.#locks.delete(id);
    }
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
        const envelope = this.database.cancelQueuedEnvelope(envelopeId, this.#nowIso());
        this.#emit({ type: "cancelled", envelope });
        return { envelope };
      }
    }
  }

  async #accept(input: SendMessageInput, target: Target, hostBusy: boolean, lock?: DispatchLock): Promise<SendMessageResult> {
    const { id, projectId, runState } = target;
    const { ifBusy = "queue", fromConversationId } = input;
    const { redactText, maxHopCount = 5, maxMessagesPerMinute = 6, rateWindowMs = 60_000, duplicateWindowMs = 30_000 } = this.options;
    const title = input.title === undefined ? undefined : redactText(input.title);
    const content = redactText(input.content);
    const now = this.#now();
    const createdAt = new Date(now).toISOString();
    const contentHash = createHash("sha256").update(input.content, "utf8").digest("hex");

    const { envelope, position, claimed, replaced, replacedEnvelopes } = this.database.withWriteLock(() => {
      const queuedCount = this.database.countQueuedEnvelopes(id);
      const busy = hostBusy || !this.#isTargetIdle(id, runState) || queuedCount > 0;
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
        ? this.database.replacePendingEnvelope({ threadId, toConversationId: id, newEnvelope })
        : { ...this.database.insertEnvelope(newEnvelope), replaced: false, replacedEnvelopes: [] };
      // 按替换后的有效信封计数；超限则连同线程、新信封和替换状态一并回滚。
      if (this.database.countRecentEnvelopesToTarget(id, new Date(now - rateWindowMs).toISOString()) > maxMessagesPerMinute) {
        throw new DomainError("RATE_LIMITED", "已达到目标 Conversation 的发信频率上限");
      }
      // 空闲快路径也要在提交入队时认领；提交后任何实例看到的都是不可撤回的队首。
      const claimed = busy ? undefined
        : this.database.claimNextQueuedEnvelope(id, this.#ownerId, this.#nowIso(), inserted.envelope.messageId);
      if (!busy && !claimed) throw new Error("Could not claim the newly queued envelope");
      return { ...inserted, claimed };
    });

    const { messageId, threadId, hopCount } = envelope;
    const result = {
      messageId, threadId, targetConversationId: id, targetProjectId: projectId, targetRunState: runState, hopCount,
    };
    // 只在事务提交后发布事件。
    for (const prior of replacedEnvelopes) {
      this.#emit({ type: "replaced", envelope: prior, replacementMessageId: messageId });
    }
    this.#emit({ type: "enqueued", envelope });
    if (claimed) {
      await this.#dispatch(lock!, claimed);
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
    return lock.dispatch = this.#deliver(envelope);
  }

  async #deliver({ messageId, threadId, fromConversationId, toConversationId, toProjectId, title, content, hopCount }: Envelope) {
    const { signal, onError } = this.options;
    // 即使宿主没有及时响应取消，停机也须完成。在途投递结果不明时绝不重派。
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const delivery = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.host.runAgentApi([
          "send-message", ...(title ? ["--title", title] : []), toConversationId,
          formatEnvelopeBody({ messageId, threadId, fromConversationId, hopCount }, content),
        ], { projectId: toProjectId, signal });
      });
      await Promise.race([delivery, stopped.promise]);
    } catch (error) {
      const type = signal.aborted ? "delivery_unknown" : "failed";
      const unsettled = signal.aborted
        ? this.database.markClaimedEnvelopeDeliveryUnknown(messageId, this.#nowIso())
        : this.database.markClaimedEnvelopeFailed(messageId, this.#nowIso());
      if (unsettled) this.#emit({ type, envelope: unsettled });
      if (type === "failed") onError(error);
      throw new DomainError("DISPATCH_FAILED", "宿主未确认派发信封", undefined, { messageId, threadId });
    } finally {
      signal.removeEventListener("abort", abort);
    }
    const dispatched = this.database.markClaimedEnvelopeDispatched(messageId, this.#nowIso());
    if (!dispatched) throw new DomainError("DISPATCH_FAILED", "宿主未确认派发信封", undefined, { messageId, threadId });
    this.#emit({ type: "dispatched", envelope: dispatched });
  }

  async settleDispatches(): Promise<void> {
    await Promise.allSettled([...this.#locks.values()].map(({ dispatch }) => dispatch));
  }
}
