import { renderNextStep } from "../copy/agent-copy.js";
import type { AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase, ReplyEnvelope } from "../state/database.js";
import type { Directory } from "./directory.js";
import { DomainError } from "./errors.js";
import type { LifecycleHookEvent } from "./lifecycle-contract.js";
import type { Envelope } from "./mailbox-contract.js";
import { parseEnvelopeHeader, type MailboxService } from "./mailbox.js";
import { iterateTranscriptTurns, type TranscriptTurn } from "./message-view.js";
import { DEFAULT_WAIT_REPLY_SEC, waitReplyRequest, type WaitReplyResult } from "./wait-reply-contract.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;

type Waiter = {
  anchor: ReplyEnvelope;
  resolve: (result: WaitReplyResult) => void;
};
type TargetCheck = { controller: AbortController; done: Promise<void> };
type Exchange = { anchor: ReplyEnvelope; reply?: Envelope };

function isEffective({ status }: Envelope): boolean {
  return status !== "cancelled" && status !== "replaced";
}

function isReverseDirection(anchor: Envelope, reply: Envelope): boolean {
  return reply.threadId === anchor.threadId
    && reply.messageId !== anchor.messageId && reply.hopCount > anchor.hopCount
    && reply.fromConversationId === anchor.toConversationId
    && (anchor.fromConversationId === null || reply.toConversationId === anchor.fromConversationId);
}

function dispatchTime(anchor: Envelope): number {
  return anchor.status === "dispatched" && anchor.dispatchedAt ? Date.parse(anchor.dispatchedAt) : NaN;
}

function wasDispatchedBefore(anchor: ReplyEnvelope, reply: Envelope): boolean {
  const dispatchedAt = dispatchTime(anchor);
  const createdAt = Date.parse(reply.createdAt);
  // 派发确认时的跳数水位区分同毫秒、但早于派发已落库的回信。
  // 旧数据库没有水位时，同毫秒没有可证明的先后顺序。
  return anchor.dispatchedThroughHop === null
    ? createdAt > dispatchedAt
    : createdAt >= dispatchedAt && reply.hopCount > anchor.dispatchedThroughHop;
}

function threadExchanges(envelopes: readonly ReplyEnvelope[]): Map<string, Exchange> {
  const requests = new Map<string, Exchange>();
  for (const envelope of envelopes) {
    if (!isEffective(envelope)) continue;
    const reverse = [...requests.values()].filter(({ anchor }) => isReverseDirection(anchor, envelope));
    // 反向信封不是新请求。优先归给最早仍未匹配且确已派发的请求；
    // 在旧请求消歧前，同一封回信绝不能被后来的请求认领。
    if (!reverse.length) requests.set(envelope.messageId, { anchor: envelope });
    const match = reverse.find(({ anchor, reply }) => !reply && wasDispatchedBefore(anchor, envelope));
    if (match) match.reply = envelope;
  }
  return requests;
}

function explicitReply({ threadId, messageId, fromConversationId, toConversationId, title, content, createdAt }: Envelope):
  WaitReplyResult {
  return {
    status: "replied", replyKind: "explicit", threadId, messageId, fromConversationId, toConversationId, title, content, createdAt,
  };
}

const turnKey = ({ messageId, threadId }: Pick<Envelope, "messageId" | "threadId">) => threadId + "/" + messageId;

export class WaitReplyCoordinator {
  readonly #waiters = new Set<Waiter>();
  readonly #pollingTargets = new Set<string>();
  readonly #nonIdleTargets = new Set<string>();
  readonly #checks = new Map<string, TargetCheck>();
  #pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly host: Pick<AntigravityHost, "appDataDir">,
    private readonly directory: Pick<Directory, "getConversationRouting" | "setProjectWorkspaces">,
    private readonly database: Pick<GatewayDatabase, "getThread" | "listThreadEnvelopesForReply" | "listTargetsWithQueuedEnvelopes">,
    private readonly mailbox: Pick<MailboxService, "drainTarget" | "onEnvelopeEvent">,
    private readonly options: { signal: AbortSignal; onError: (error: unknown) => void },
  ) {
    const unsubscribe = mailbox.onEnvelopeEvent(({ envelope, type }) => {
      if (type === "dispatched") this.#checks.get(envelope.toConversationId)?.controller.abort();
      this.#reconcileThread(envelope.threadId);
      if (type === "dispatched") void this.#checkTarget(envelope.toConversationId);
    });
    options.signal.addEventListener("abort", () => {
      clearInterval(this.#pollTimer);
      unsubscribe();
    }, { once: true });
  }

  get activeWaiterCount(): number {
    return this.#waiters.size;
  }

  async waitReply(input: unknown, signal = this.options.signal): Promise<WaitReplyResult> {
    signal.throwIfAborted();
    const parsed = waitReplyRequest.safeParse(input);
    if (!parsed.success) throw new DomainError("INVALID_ARGUMENT", "参数无效");
    const { threadId, timeoutSec = DEFAULT_WAIT_REPLY_SEC } = parsed.data;
    if (!this.database.getThread(threadId)) throw new DomainError("NOT_FOUND", "未找到 Mailbox Thread");
    const latest = [...threadExchanges(this.database.listThreadEnvelopesForReply(threadId)).values()].at(-1);
    if (!latest) throw new DomainError("NOT_FOUND", "Mailbox Thread 没有可等待的信封");
    const { anchor, reply } = latest;
    if (reply) return explicitReply(reply);

    // 查库和登记之间没有 await，不会漏掉刚提交的显式信封。
    const result = Promise.withResolvers<WaitReplyResult>();
    const started = performance.now();
    const settle = (finish: () => void) => {
      if (!this.#waiters.delete(waiter)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (!this.#hasDispatchedWaiter(waiter.anchor.toConversationId)) {
        this.#checks.get(waiter.anchor.toConversationId)?.controller.abort();
      }
      finish();
    };
    const waiter: Waiter = { anchor, resolve: (value) => settle(() => result.resolve(value)) };
    const abort = () => settle(() => result.reject(signal.reason));
    const timer = setTimeout(() => waiter.resolve({
      status: "timed_out", threadId, nextStep: renderNextStep("wait_reply_timed_out"),
      waitedSec: Math.max(Math.ceil(timeoutSec), Math.floor((performance.now() - started) / 1_000)),
    }), timeoutSec * 1_000);
    this.#waiters.add(waiter);
    signal.addEventListener("abort", abort, { once: true });
    void this.#checkTarget(anchor.toConversationId);
    return result.promise;
  }

  async handleLifecycleHook(event: LifecycleHookEvent): Promise<void> {
    const { conversationId, hookEventName, fullyIdle } = event;
    if (hookEventName === "Stop") {
      if (fullyIdle === false) {
        this.#nonIdleTargets.add(conversationId);
        this.#checks.get(conversationId)?.controller.abort();
      } else if (fullyIdle === true) {
        this.#nonIdleTargets.delete(conversationId);
      }
    }
    await Promise.all([
      this.#refreshWorkspaces(event),
      hookEventName === "Stop" && !this.#nonIdleTargets.has(conversationId) ? this.#checkAndDrain(conversationId) : undefined,
    ]);
  }

  startPolling(intervalMs = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.options.signal.aborted) return;
    this.#pollTimer ??= setInterval(() => {
      void this.#poll().catch((error: unknown) => this.#report(error));
    }, intervalMs).unref();
  }

  async #refreshWorkspaces({ conversationId, workspacePaths }: LifecycleHookEvent): Promise<void> {
    if (!workspacePaths?.length) return;
    try {
      const routing = await this.directory.getConversationRouting(conversationId);
      if (routing) this.directory.setProjectWorkspaces(routing.projectId, workspacePaths);
    } catch (error) {
      this.#report(error);
    }
  }

  #reconcileThread(threadId: string): void {
    const waiters = [...this.#waiters].filter(({ anchor }) => anchor.threadId === threadId);
    if (!waiters.length) return;
    const envelopes = this.database.listThreadEnvelopesForReply(threadId);
    const records = new Map(envelopes.map((envelope) => [envelope.messageId, envelope]));
    const exchanges = threadExchanges(envelopes);
    for (const waiter of waiters) {
      let anchor = records.get(waiter.anchor.messageId);
      while (anchor?.replacedBy) anchor = records.get(anchor.replacedBy);
      if (!anchor) continue;
      if (anchor.status === "dispatched" && waiter.anchor.status !== "dispatched") {
        this.#checks.get(anchor.toConversationId)?.controller.abort();
      }
      waiter.anchor = anchor;
      const reply = exchanges.get(anchor.messageId)?.reply;
      if (reply) waiter.resolve(explicitReply(reply));
    }
  }

  #hasDispatchedWaiter(id: string): boolean {
    for (const { anchor } of this.#waiters) if (anchor.toConversationId === id && Number.isFinite(dispatchTime(anchor))) return true;
    return false;
  }

  async #checkTarget(conversationId: string): Promise<void> {
    if (this.options.signal.aborted || this.#nonIdleTargets.has(conversationId) || !this.#hasDispatchedWaiter(conversationId)) return;
    const pending = this.#checks.get(conversationId);
    if (pending) {
      await pending.done;
      if (pending.controller.signal.aborted) await this.#checkTarget(conversationId);
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.options.signal]);
    const done = this.#inspectTarget(conversationId, signal).finally(() => this.#checks.delete(conversationId));
    this.#checks.set(conversationId, { controller, done });
    await done;
  }

  async #inspectTarget(conversationId: string, signal: AbortSignal): Promise<void> {
    try {
      if ((await this.directory.getConversationRouting(conversationId, signal))?.runState !== "RUN_STATE_IDLE") return;
      signal.throwIfAborted();
      const matched = new Map<string, TranscriptTurn | null>();
      for await (const turn of iterateTranscriptTurns(this.host.appDataDir, conversationId, signal)) {
        if (turn.inputKind !== "system") continue;
        const header = parseEnvelopeHeader(turn.input);
        if (header) {
          const key = turnKey(header);
          matched.set(key, matched.has(key) ? null : turn);
        }
      }
      const uniqueReply = ({ anchor }: Waiter) => anchor.toConversationId === conversationId
        && Number.isFinite(dispatchTime(anchor)) ? matched.get(turnKey(anchor)) : undefined;
      if (![...this.#waiters].some((waiter) => uniqueReply(waiter)?.finalReply?.trim())) return;
      // 转录读取期间宿主可能已开始新的运行；交付前再确认，且期间的非空闲事件会中止本次核对。
      if ((await this.directory.getConversationRouting(conversationId, signal))?.runState !== "RUN_STATE_IDLE") return;
      signal.throwIfAborted();
      for (const waiter of this.#waiters) {
        const { anchor } = waiter;
        const turn = uniqueReply(waiter);
        if (!turn || !turn.finalReply?.trim()) continue;
        waiter.resolve({
          status: "replied", replyKind: "turn_completed", threadId: anchor.threadId, messageId: anchor.messageId, conversationId,
          turnIndex: turn.turnIndex, stepRange: turn.stepRange, model: turn.model, finalReply: turn.finalReply, hasError: turn.hasError,
        });
      }
    } catch (error) {
      if (!signal.aborted) this.#report(error);
    }
  }

  async #checkAndDrain(conversationId: string): Promise<void> {
    await this.#checkTarget(conversationId);
    try {
      await this.mailbox.drainTarget(conversationId, () => !this.#nonIdleTargets.has(conversationId));
    } catch (error) {
      // 派发失败已由 MailboxService 记录；会话也可能在排队期间被删除。
      if (error instanceof DomainError && (error.code === "DISPATCH_FAILED" || error.code === "NOT_FOUND")) return;
      this.#report(error);
    }
  }

  async #poll(): Promise<void> {
    if (this.options.signal.aborted) return;
    for (const threadId of new Set([...this.#waiters].map(({ anchor }) => anchor.threadId))) this.#reconcileThread(threadId);
    const targets = new Set(this.database.listTargetsWithQueuedEnvelopes());
    for (const { anchor } of this.#waiters) {
      if (anchor.status === "dispatched") targets.add(anchor.toConversationId);
    }
    await Promise.all([...targets].map(async (id) => {
      if (this.#pollingTargets.has(id)) return;
      this.#pollingTargets.add(id);
      try {
        await this.#checkAndDrain(id);
      } finally {
        this.#pollingTargets.delete(id);
      }
    }));
  }

  #report(error: unknown): void {
    if (!this.options.signal.aborted) this.options.onError(error);
  }
}
