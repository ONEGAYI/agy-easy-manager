import { renderNextStep } from "../copy/agent-copy.js";
import type { AntigravityHost } from "../host/antigravity-host.js";
import type { GatewayDatabase } from "../state/database.js";
import type { Directory } from "./directory.js";
import { DomainError } from "./errors.js";
import type { LifecycleHookEvent } from "./lifecycle-contract.js";
import type { Envelope } from "./mailbox-contract.js";
import { parseEnvelopeHeader, type EnvelopeEvent, type MailboxService } from "./mailbox.js";
import { readTranscriptTurns, type TranscriptTurn } from "./message-view.js";
import { DEFAULT_WAIT_REPLY_SEC, waitReplyInput, type WaitReplyResult } from "./wait-reply-contract.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;

type Waiter = {
  anchor: Readonly<Envelope>;
  signal: AbortSignal;
  resolve: (result: WaitReplyResult) => void;
};
type CheckSource = "stop" | "poll";

function isEffective({ status }: Envelope): boolean {
  return status !== "cancelled" && status !== "replaced";
}

function isReplyTo(anchor: Readonly<Envelope>, reply: Readonly<Envelope>): boolean {
  // hopCount 在入库事务内递增；同毫秒的回信也有确定顺序，但跳数不能代替方向校验。
  return isEffective(anchor) && isEffective(reply) && reply.threadId === anchor.threadId
    && reply.messageId !== anchor.messageId && reply.hopCount > anchor.hopCount
    && reply.fromConversationId === anchor.toConversationId
    && (anchor.fromConversationId === null || reply.toConversationId === anchor.fromConversationId);
}

function latestExchange(envelopes: readonly Envelope[]) {
  let anchor: Envelope | undefined;
  let reply: Envelope | undefined;
  for (const envelope of envelopes) {
    if (!isEffective(envelope)) continue;
    // 同线程先到的反向信封是回执，不拿它覆盖请求锚点。下一条请求开启新的等待。
    if (anchor && isReplyTo(anchor, envelope)) reply ??= envelope;
    else {
      anchor = envelope;
      reply = undefined;
    }
  }
  return { anchor, reply };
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
  #pollTimer?: NodeJS.Timeout;

  constructor(
    private readonly host: Pick<AntigravityHost, "appDataDir">,
    private readonly directory: Pick<Directory, "getConversationRouting" | "setProjectWorkspaces">,
    private readonly database: Pick<GatewayDatabase, "getThread" | "listThreadEnvelopes" | "listTargetsWithQueuedEnvelopes">,
    private readonly mailbox: Pick<MailboxService, "drainTarget" | "onEnvelopeEvent">,
    private readonly options: { signal: AbortSignal; onError: (error: unknown) => void },
  ) {
    const unsubscribe = mailbox.onEnvelopeEvent((event) => this.#onEnvelopeEvent(event));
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
    const parsed = waitReplyInput.safeParse(input);
    if (!parsed.success) throw new DomainError("INVALID_ARGUMENT", "参数无效");
    const { threadId, timeoutSec = DEFAULT_WAIT_REPLY_SEC } = parsed.data;
    if (!this.database.getThread(threadId)) throw new DomainError("NOT_FOUND", "未找到 Mailbox Thread");
    const { anchor, reply } = latestExchange(this.database.listThreadEnvelopes(threadId));
    if (!anchor) throw new DomainError("NOT_FOUND", "Mailbox Thread 没有可等待的信封");
    if (reply) return explicitReply(reply);

    // 查库和登记之间没有 await，不会漏掉刚提交的显式信封。
    const result = Promise.withResolvers<WaitReplyResult>();
    const lifetime = new AbortController();
    const started = performance.now();
    const settle = (finish: () => void) => {
      if (!this.#waiters.delete(waiter)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      lifetime.abort();
      finish();
    };
    const waiter: Waiter = { anchor, signal: lifetime.signal, resolve: (value) => settle(() => result.resolve(value)) };
    const abort = () => settle(() => result.reject(signal.reason));
    const timer = setTimeout(() => waiter.resolve({
      status: "timed_out", threadId, nextStep: renderNextStep("wait_reply_timed_out"),
      waitedSec: Math.max(timeoutSec, Math.floor((performance.now() - started) / 1_000)),
    }), timeoutSec * 1_000);
    this.#waiters.add(waiter);
    signal.addEventListener("abort", abort, { once: true });
    void this.#checkTarget(anchor.toConversationId, "poll", [waiter]);
    return result.promise;
  }

  async handleLifecycleHook(event: LifecycleHookEvent): Promise<void> {
    const { conversationId, hookEventName, fullyIdle } = event;
    await Promise.all([
      this.#refreshWorkspaces(event),
      hookEventName === "Stop" && fullyIdle !== false ? this.#checkAndDrain(conversationId, "stop") : undefined,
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

  #onEnvelopeEvent(event: EnvelopeEvent): void {
    const { envelope } = event;
    const dispatched: Waiter[] = [];
    let replacement: Envelope | undefined;
    for (const waiter of this.#waiters) {
      if (waiter.anchor.threadId !== envelope.threadId) continue;
      if (waiter.anchor.messageId === envelope.messageId) {
        if (event.type === "replaced") {
          // 替换和插入在同一事务内完成，这里只跟随被指定的替换信封。
          replacement ??= this.database.listThreadEnvelopes(envelope.threadId)
            .find(({ messageId }) => messageId === event.replacementMessageId);
        }
        waiter.anchor = replacement ?? envelope;
        if (event.type === "dispatched") dispatched.push(waiter);
      } else if (event.type === "enqueued" && isReplyTo(waiter.anchor, envelope)) {
        waiter.resolve(explicitReply(envelope));
      }
    }
    // Stop 可能早于 agentapi 的派发确认；确认后重新探测空闲，不沿用旧 Stop。
    if (dispatched.length) void this.#checkTarget(envelope.toConversationId, "poll", dispatched);
  }

  async #checkTarget(conversationId: string, source: CheckSource, waiters: Iterable<Waiter> = this.#waiters): Promise<void> {
    // 在任何异步读取前固定状态；同一次 Stop 不能核对由它放行的排队信封。
    const dispatched = [...waiters].flatMap((waiter) => waiter.anchor.status === "dispatched"
      && waiter.anchor.toConversationId === conversationId ? [{ waiter, anchor: waiter.anchor }] : []);
    if (!dispatched.length) return;

    // 一次读盘服务该目标的所有匹配等待；最后一位调用方离开即可中断读取。
    const pending = new AbortController();
    const { signal } = pending;
    const abortIfUnused = () => {
      if (dispatched.every(({ waiter }) => waiter.signal.aborted)) pending.abort();
    };
    for (const { waiter } of dispatched) waiter.signal.addEventListener("abort", abortIfUnused);
    try {
      if (source === "poll" && (await this.directory.getConversationRouting(conversationId, signal))?.runState !== "RUN_STATE_IDLE") return;
      signal.throwIfAborted();
      const turns = await readTranscriptTurns(this.host.appDataDir, conversationId, signal);
      const matched = new Map<string, TranscriptTurn>();
      for (const turn of turns) {
        if (turn.inputKind !== "system") continue;
        const header = parseEnvelopeHeader(turn.input);
        if (header) matched.set(turnKey(header), turn);
      }
      for (const { waiter, anchor } of dispatched) {
        const turn = matched.get(turnKey(anchor));
        if (waiter.signal.aborted || waiter.anchor !== anchor || !turn?.finalReply?.trim()) continue;
        waiter.resolve({
          status: "replied", replyKind: "turn_completed", threadId: anchor.threadId, messageId: anchor.messageId, conversationId,
          turnIndex: turn.turnIndex, stepRange: turn.stepRange, model: turn.model, finalReply: turn.finalReply, hasError: turn.hasError,
        });
      }
    } catch (error) {
      if (!signal.aborted) this.#report(error);
    } finally {
      for (const { waiter } of dispatched) waiter.signal.removeEventListener("abort", abortIfUnused);
    }
  }

  async #checkAndDrain(conversationId: string, source: CheckSource): Promise<void> {
    await this.#checkTarget(conversationId, source);
    try {
      await this.mailbox.drainTarget(conversationId);
    } catch (error) {
      // 派发失败已由 MailboxService 记录；会话也可能在排队期间被删除。
      if (error instanceof DomainError && (error.code === "DISPATCH_FAILED" || error.code === "NOT_FOUND")) return;
      this.#report(error);
    }
  }

  async #poll(): Promise<void> {
    if (this.options.signal.aborted) return;
    const targets = new Set(this.database.listTargetsWithQueuedEnvelopes());
    for (const { anchor } of this.#waiters) {
      if (anchor.status === "dispatched") targets.add(anchor.toConversationId);
    }
    await Promise.all([...targets].map(async (id) => {
      if (this.#pollingTargets.has(id)) return;
      this.#pollingTargets.add(id);
      try {
        await this.#checkAndDrain(id, "poll");
      } finally {
        this.#pollingTargets.delete(id);
      }
    }));
  }

  #report(error: unknown): void {
    if (!this.options.signal.aborted) this.options.onError(error);
  }
}
