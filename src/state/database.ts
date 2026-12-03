import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { projectAliasInput, projectAliasRecord, projectIdInput, type ProjectAliasRecord } from "../domain/discovery-contract.js";
import { DomainError } from "../domain/errors.js";
import { envelopeRecord, mailboxThread, type Envelope, type EnvelopeStatus, type MailboxThread } from "../domain/mailbox-contract.js";

export type { ProjectAliasRecord } from "../domain/discovery-contract.js";

const DEFAULT_BUSY_TIMEOUT = "PRAGMA busy_timeout = 2000";
const ALIAS_FIELDS = "alias, project_id AS projectId, created_at AS createdAt, updated_at AS updatedAt";
const THREAD_FIELDS = "thread_id AS threadId, subject, created_at AS createdAt, updated_at AS updatedAt";
const ENVELOPE_FIELDS = `message_id AS messageId, thread_id AS threadId, from_conversation_id AS fromConversationId,
  to_conversation_id AS toConversationId, to_project_id AS toProjectId, title, content, content_hash AS contentHash,
  hop_count AS hopCount, status, queue_order AS queueOrder, created_at AS createdAt, updated_at AS updatedAt,
  dispatched_at AS dispatchedAt`;

type NewEnvelope = Pick<Envelope,
  "messageId" | "threadId" | "toConversationId" | "toProjectId" | "content" | "contentHash" | "hopCount" | "createdAt"
> & { fromConversationId?: string; title?: string };
export type ReplyEnvelope = Envelope & { dispatchedThroughHop: number | null; replacedBy: string | null };

type DryRunTokenLookup = { tokenHash: string; now: string };
type AuditLogInput = { action: string; actorConversationId?: string; targetIds: readonly string[]; detail: Record<string, unknown> };
type AuditLog = Omit<AuditLogInput, "actorConversationId"> & { id: number; actorConversationId: string | null; createdAt: string };
type TargetBarrier = { executionNum: number | null; blockedAt: string; seenRunning: boolean };

function consumedDryRunToken(): DomainError {
  return new DomainError("DRY_RUN_TOKEN_CONSUMED", "确认令牌已使用");
}

function validatedAlias(alias: string): string {
  const result = projectAliasInput.safeParse(alias);
  if (!result.success) throw new DomainError("INVALID_ARGUMENT", "无效的 Project Alias");
  return result.data;
}

function isWriteLockBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primaryCode = error.errcode & 0xff; // 扩展错误码的低字节是主错误码。
  return primaryCode === 5 || primaryCode === 6; // SQLITE_BUSY / SQLITE_LOCKED
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_aliases (
    alias TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mailbox_threads (
    thread_id TEXT PRIMARY KEY NOT NULL,
    subject TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS envelopes (
    message_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES mailbox_threads(thread_id),
    from_conversation_id TEXT,
    to_conversation_id TEXT NOT NULL,
    to_project_id TEXT NOT NULL,
    title TEXT,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    hop_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    queue_order INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    dispatched_at TEXT,
    dispatch_owner TEXT,
    dispatched_through_hop INTEGER,
    replaced_by TEXT
  );
  CREATE INDEX IF NOT EXISTS envelopes_status_idx ON envelopes(status);
  CREATE INDEX IF NOT EXISTS envelopes_target_order_idx ON envelopes(to_conversation_id, queue_order);
  CREATE INDEX IF NOT EXISTS envelopes_thread_hop_idx ON envelopes(thread_id, hop_count);
  CREATE INDEX IF NOT EXISTS envelopes_target_recent_idx ON envelopes(to_conversation_id, created_at)
    WHERE status NOT IN ('cancelled', 'replaced');
  CREATE TABLE IF NOT EXISTS target_barriers (
    conversation_id TEXT PRIMARY KEY NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    execution_num INTEGER,
    last_cleared_execution_num INTEGER,
    blocked_at TEXT NOT NULL,
    seen_running INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS dry_run_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL,
    target_ids_json TEXT NOT NULL,
    target_set_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    actor_conversation_id TEXT,
    target_ids_json TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

export class GatewayDatabase {
  readonly #db: DatabaseSync;

  constructor(pluginDataDir: string) {
    mkdirSync(pluginDataDir, { recursive: true });
    this.#db = new DatabaseSync(join(pluginDataDir, "gateway.sqlite"));
    try {
      this.#db.exec(`${DEFAULT_BUSY_TIMEOUT}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`);
      this.withWriteLock(() => {
        this.#db.exec(SCHEMA);
        const columns = new Set(this.#db.prepare("PRAGMA table_info(envelopes)").all().map(({ name }) => name));
        for (const [name, type] of [["dispatch_owner", "TEXT"], ["dispatched_through_hop", "INTEGER"], ["replaced_by", "TEXT"]]) {
          if (!columns.has(name)) this.#db.exec(`ALTER TABLE envelopes ADD COLUMN ${name} ${type}`);
        }
        const barrierColumns = new Set(this.#db.prepare("PRAGMA table_info(target_barriers)").all().map(({ name }) => name));
        if (!barrierColumns.has("active")) this.#db.exec("ALTER TABLE target_barriers ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
        if (!barrierColumns.has("last_cleared_execution_num")) {
          this.#db.exec("ALTER TABLE target_barriers ADD COLUMN last_cleared_execution_num INTEGER");
        }
        this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS envelopes_claimed_target_idx
          ON envelopes(to_conversation_id) WHERE status = 'dispatching'`);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  countProjectAliases(): number {
    return Number(this.#db.prepare("SELECT count(*) AS count FROM project_aliases").get()?.count);
  }

  listProjectAliases(): ProjectAliasRecord[] {
    return this.#db.prepare("SELECT " + ALIAS_FIELDS + " FROM project_aliases ORDER BY alias")
      .all().map((row) => projectAliasRecord.parse(row));
  }

  setProjectAlias(alias: string, projectId: string): ProjectAliasRecord {
    const key = validatedAlias(alias);
    const id = projectIdInput.safeParse(projectId);
    if (!id.success) throw new DomainError("INVALID_ARGUMENT", "无效的 projectId");
    const now = new Date().toISOString();
    const row = this.#db.prepare(
      "INSERT INTO project_aliases (alias, project_id, created_at, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT (alias) DO UPDATE SET project_id = excluded.project_id, updated_at = excluded.updated_at "
      + "RETURNING " + ALIAS_FIELDS,
    ).get(key, id.data, now, now);
    return projectAliasRecord.parse(row);
  }

  removeProjectAlias(alias: string): boolean {
    return Number(this.#db.prepare("DELETE FROM project_aliases WHERE alias = ?").run(validatedAlias(alias)).changes) > 0;
  }

  createThread({ threadId, subject, createdAt }: { threadId: string; subject?: string; createdAt: string }): MailboxThread {
    return mailboxThread.parse(this.#db.prepare(
      `INSERT INTO mailbox_threads (thread_id, subject, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING ${THREAD_FIELDS}`,
    ).get(threadId, subject ?? null, createdAt, createdAt));
  }

  createDryRunToken({ tokenHash, targetIds, targetSetHash, expiresAt, now = new Date().toISOString() }: {
    tokenHash: string; targetIds: readonly string[]; targetSetHash: string; expiresAt: string; now?: string;
  }): void {
    this.withWriteLock(() => {
      this.#db.prepare("DELETE FROM dry_run_tokens WHERE expires_at <= ?").run(now);
      this.#db.prepare(
        "INSERT INTO dry_run_tokens (token_hash, target_ids_json, target_set_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(tokenHash, JSON.stringify(targetIds), targetSetHash, expiresAt, now);
    });
  }

  #activeDryRunToken({ tokenHash, now }: DryRunTokenLookup) {
    const row = this.#db.prepare(
      "SELECT target_set_hash, expires_at, consumed_at FROM dry_run_tokens WHERE token_hash = ?",
    ).get(tokenHash);
    if (!row) throw new DomainError("DRY_RUN_TOKEN_NOT_FOUND", "未找到确认令牌");
    if (String(row.expires_at) <= now) throw new DomainError("DRY_RUN_TOKEN_EXPIRED", "确认令牌已过期");
    if (row.consumed_at !== null) throw consumedDryRunToken();
    return row;
  }

  assertDryRunTokenUsable(input: DryRunTokenLookup): void {
    this.#activeDryRunToken(input);
  }

  consumeDryRunToken({ tokenHash, targetSetHash, targetIds, now }: {
    tokenHash: string; targetSetHash: string; targetIds: readonly string[]; now: () => number;
  }): number {
    return this.withWriteLock(() => {
      const consumedAt = new Date(now()).toISOString();
      const row = this.#activeDryRunToken({ tokenHash, now: consumedAt });
      if (row.target_set_hash !== targetSetHash) {
        throw new DomainError("DRY_RUN_TARGET_MISMATCH", "确认目标与预演目标集合不一致");
      }
      const { changes } = this.#db.prepare(
        "UPDATE dry_run_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL",
      ).run(consumedAt, tokenHash);
      if (Number(changes) !== 1) throw consumedDryRunToken();
      return this.appendAuditLog({
        action: "delete_conversation", targetIds, detail: { phase: "intent", status: "in_progress" },
      }, consumedAt);
    });
  }

  appendAuditLog({ action, actorConversationId, targetIds, detail }: AuditLogInput, createdAt = new Date().toISOString()): number {
    const { lastInsertRowid } = this.#db.prepare(
      "INSERT INTO audit_logs (action, actor_conversation_id, target_ids_json, detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(action, actorConversationId ?? null, JSON.stringify(targetIds), JSON.stringify(detail), createdAt);
    return Number(lastInsertRowid);
  }

  listAuditLogs({ action, limit = 100 }: { action?: string; limit?: number } = {}): AuditLog[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Audit log limit must be a non-negative integer");
    const rows = this.#db.prepare(
      "SELECT id, action, actor_conversation_id, target_ids_json, detail_json, created_at FROM audit_logs"
      + (action === undefined ? "" : " WHERE action = ?") + " ORDER BY id DESC LIMIT ?",
    ).all(...(action === undefined ? [limit] : [action, limit]));
    return rows.map((row) => ({
      id: Number(row.id), action: String(row.action), createdAt: String(row.created_at),
      actorConversationId: row.actor_conversation_id === null ? null : String(row.actor_conversation_id),
      targetIds: JSON.parse(String(row.target_ids_json)) as string[],
      detail: JSON.parse(String(row.detail_json)) as Record<string, unknown>,
    }));
  }

  getThread(threadId: string): MailboxThread | undefined {
    const row = this.#db.prepare(`SELECT ${THREAD_FIELDS} FROM mailbox_threads WHERE thread_id = ?`).get(threadId);
    return row && mailboxThread.parse(row);
  }

  listThreads({ projectId, conversationId, pageSize = 20, pageToken }: {
    projectId?: string; conversationId?: string; pageSize?: number; pageToken?: string;
  } = {}): { threads: MailboxThread[]; nextPageToken?: string } {
    const filters: string[] = [];
    const params: string[] = [];
    if (projectId !== undefined || conversationId !== undefined) {
      const related = ["e.thread_id = mailbox_threads.thread_id"];
      if (projectId !== undefined) {
        related.push("e.to_project_id = ?");
        params.push(projectId);
      }
      if (conversationId !== undefined) {
        related.push("(e.to_conversation_id = ? OR e.from_conversation_id = ?)");
        params.push(conversationId, conversationId);
      }
      filters.push(`EXISTS (SELECT 1 FROM envelopes e WHERE ${related.join(" AND ")})`);
    }
    if (pageToken !== undefined) {
      const [createdAt, threadId] = pageToken.slice(3).split("/");
      filters.push("(created_at, thread_id) < (?, ?)");
      params.push(createdAt, threadId);
    }
    // 按不可变创建时间和 ID 翻页；状态流转不会移动分页锚点。
    const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
    const rows = this.#db.prepare(`
      SELECT ${THREAD_FIELDS} FROM mailbox_threads ${where} ORDER BY created_at DESC, thread_id DESC LIMIT ?
    `).all(...params, pageSize + 1);
    const threads = rows.slice(0, pageSize).map((row) => mailboxThread.parse(row));
    const last = threads.at(-1);
    return { threads, ...(last && rows.length > pageSize && { nextPageToken: `t1.${last.createdAt}/${last.threadId}` }) };
  }

  listThreadEnvelopes(threadId: string): Envelope[] {
    return this.#db.prepare(`
      SELECT ${ENVELOPE_FIELDS} FROM envelopes WHERE thread_id = ? ORDER BY hop_count, created_at, message_id
    `).all(threadId).map((row) => envelopeRecord.parse(row));
  }

  listThreadEnvelopesForReply(threadId: string): ReplyEnvelope[] {
    return this.#db.prepare(`
      SELECT ${ENVELOPE_FIELDS}, dispatched_through_hop, replaced_by
      FROM envelopes WHERE thread_id = ? ORDER BY hop_count, created_at, message_id
    `).all(threadId).map((row) => ({
      ...envelopeRecord.parse(row),
      dispatchedThroughHop: row.dispatched_through_hop === null ? null : Number(row.dispatched_through_hop),
      replacedBy: row.replaced_by === null ? null : String(row.replaced_by),
    }));
  }

  listQueuedEnvelopes({ conversationId }: { conversationId?: string } = {}): Envelope[] {
    const filter = conversationId === undefined ? "" : "AND to_conversation_id = ?";
    return this.#db.prepare(`
      SELECT ${ENVELOPE_FIELDS} FROM envelopes WHERE status IN ('queued', 'dispatching') ${filter}
      ORDER BY queue_order, created_at, message_id
    `).all(...(conversationId === undefined ? [] : [conversationId])).map((row) => envelopeRecord.parse(row));
  }

  getNextQueuedEnvelope(conversationId: string): Envelope | undefined {
    const row = this.#db.prepare(`
      SELECT ${ENVELOPE_FIELDS} FROM envelopes WHERE status = 'queued' AND to_conversation_id = ?
      ORDER BY queue_order, created_at, message_id LIMIT 1
    `).get(conversationId);
    return row && envelopeRecord.parse(row);
  }

  setTargetBarrier(conversationId: string, { executionNum, blockedAt }: { executionNum?: number; blockedAt: string }): boolean {
    return this.#write(() => this.#db.prepare(`
      INSERT INTO target_barriers (conversation_id, execution_num, blocked_at) VALUES (?, ?, ?)
      ON CONFLICT (conversation_id) DO UPDATE
        SET active = 1, execution_num = excluded.execution_num, blocked_at = excluded.blocked_at, seen_running = 0
      WHERE (excluded.execution_num IS NULL OR target_barriers.last_cleared_execution_num IS NULL
             OR excluded.execution_num > target_barriers.last_cleared_execution_num)
        AND (target_barriers.active = 0 OR target_barriers.execution_num IS NULL
             OR excluded.execution_num >= target_barriers.execution_num)
    `).run(conversationId, executionNum ?? null, blockedAt).changes > 0);
  }

  getTargetBarrier(conversationId: string): TargetBarrier | undefined {
    const row = this.#db.prepare(`
      SELECT execution_num, blocked_at, seen_running FROM target_barriers WHERE conversation_id = ? AND active = 1
    `).get(conversationId);
    return row && {
      executionNum: row.execution_num === null ? null : Number(row.execution_num),
      blockedAt: String(row.blocked_at), seenRunning: row.seen_running === 1,
    };
  }

  markTargetBarrierRunning(conversationId: string, observed = this.getTargetBarrier(conversationId)): void {
    if (!observed) return;
    this.#write(() => this.#db.prepare(`
      UPDATE target_barriers SET seen_running = 1
      WHERE conversation_id = ? AND active = 1 AND execution_num IS ? AND blocked_at = ?
    `).run(conversationId, observed.executionNum, observed.blockedAt));
  }

  clearTargetBarrierOnStop(conversationId: string, { executionNum, observedAt }: { executionNum?: number; observedAt: string }): void {
    this.#write(() => {
      if (executionNum === undefined) {
        this.#db.prepare(`
          UPDATE target_barriers SET active = 0, seen_running = 0
          WHERE conversation_id = ? AND active = 1 AND execution_num IS NULL AND blocked_at <= ?
        `).run(conversationId, observedAt);
        return;
      }
      // 即使尚未收到非空闲 Stop，也要记录已完成代次，拒绝随后到达的旧事件。
      this.#db.prepare(`
        INSERT INTO target_barriers (conversation_id, active, last_cleared_execution_num, blocked_at) VALUES (?, 0, ?, ?)
        ON CONFLICT (conversation_id) DO UPDATE
          SET active = 0, seen_running = 0, last_cleared_execution_num = max(
            coalesce(target_barriers.last_cleared_execution_num, excluded.last_cleared_execution_num),
            excluded.last_cleared_execution_num
          )
        WHERE target_barriers.active = 0 OR CASE WHEN target_barriers.execution_num IS NULL
          THEN target_barriers.blocked_at <= excluded.blocked_at
            AND (target_barriers.last_cleared_execution_num IS NULL
              OR excluded.last_cleared_execution_num > target_barriers.last_cleared_execution_num)
          ELSE target_barriers.execution_num <= excluded.last_cleared_execution_num END
      `).run(conversationId, executionNum, observedAt);
    });
  }

  clearTargetBarrierAfterObservedRun(conversationId: string, observed = this.getTargetBarrier(conversationId)): void {
    if (!observed) return;
    this.#write(() => this.#db.prepare(`
      UPDATE target_barriers SET active = 0, seen_running = 0, last_cleared_execution_num = max(
        coalesce(last_cleared_execution_num, execution_num), coalesce(execution_num, last_cleared_execution_num)
      )
      WHERE conversation_id = ? AND active = 1 AND execution_num IS ? AND blocked_at = ? AND seen_running = 1
    `).run(conversationId, observed.executionNum, observed.blockedAt));
  }

  listTargetsWithQueuedEnvelopes(): string[] {
    return this.#db.prepare("SELECT DISTINCT to_conversation_id FROM envelopes WHERE status IN ('queued', 'dispatching')")
      .all().map(({ to_conversation_id }) => String(to_conversation_id));
  }

  countQueuedEnvelopes(conversationId?: string): number {
    // 未完成队列包含队首在途件，保持可见队长、排队位置与 busy 判定一致。
    const sql = "SELECT count(*) AS count FROM envelopes WHERE status IN ('queued', 'dispatching')";
    return Number(conversationId === undefined ? this.#db.prepare(sql).get()?.count
      : this.#db.prepare(sql + " AND to_conversation_id = ?").get(conversationId)?.count);
  }

  insertEnvelope(input: NewEnvelope): { envelope: Envelope; position: number } {
    return this.#write(() => {
      const { messageId, threadId, fromConversationId, toConversationId, toProjectId, title, content, contentHash, hopCount, createdAt } = input;
      const envelope = envelopeRecord.parse(this.#db.prepare(`
        INSERT INTO envelopes (
          message_id, thread_id, from_conversation_id, to_conversation_id, to_project_id, title, content, content_hash,
          hop_count, status, queue_order, created_at, updated_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', coalesce(max(queue_order), 0) + 1, ?, ?
          FROM envelopes WHERE to_conversation_id = ?
        RETURNING ${ENVELOPE_FIELDS}
      `).get(messageId, threadId, fromConversationId ?? null, toConversationId, toProjectId, title ?? null, content,
        contentHash, hopCount, createdAt, createdAt, toConversationId));
      this.#touchThread(threadId, createdAt);
      return { envelope, position: this.countQueuedEnvelopes(toConversationId) };
    });
  }

  replacePendingEnvelope({ threadId, toConversationId, newEnvelope }: {
    threadId: string;
    toConversationId: string;
    newEnvelope: Omit<NewEnvelope, "threadId" | "toConversationId">;
  }) {
    return this.#write(() => {
      const replacedEnvelopes = this.#db.prepare(`
        UPDATE envelopes SET status = 'replaced', updated_at = ?, replaced_by = ?
        WHERE thread_id = ? AND to_conversation_id = ? AND status = 'queued'
        RETURNING ${ENVELOPE_FIELDS}
      `).all(newEnvelope.createdAt, newEnvelope.messageId, threadId, toConversationId)
        .map((row) => envelopeRecord.parse(row));
      const inserted = this.insertEnvelope({ ...newEnvelope, threadId, toConversationId });
      return { ...inserted, replaced: replacedEnvelopes.length > 0, replacedEnvelopes };
    });
  }

  claimNextQueuedEnvelope(
    conversationId: string, ownerId: string, claimedAt: string, expectedMessageId?: string, isOwnerAlive?: (id: string) => boolean,
  ): Envelope | undefined {
    return this.#write(() => {
      if (isOwnerAlive) this.recoverInterruptedDispatches((id) => id === ownerId || isOwnerAlive(id), claimedAt, conversationId);
      const row = this.#db.prepare(`
        UPDATE envelopes SET status = 'dispatching', dispatch_owner = ?, updated_at = ?
        WHERE message_id = (
          SELECT message_id FROM envelopes WHERE to_conversation_id = ? AND status = 'queued'
          ORDER BY queue_order, created_at, message_id LIMIT 1
        ) AND (? IS NULL OR message_id = ?) AND NOT EXISTS (
          SELECT 1 FROM envelopes WHERE to_conversation_id = ? AND status = 'dispatching'
        ) AND NOT EXISTS (
           SELECT 1 FROM target_barriers WHERE conversation_id = ? AND active = 1
        )
        RETURNING ${ENVELOPE_FIELDS}
      `).get(ownerId, claimedAt, conversationId, expectedMessageId ?? null, expectedMessageId ?? null, conversationId, conversationId);
      return row && this.#touchEnvelopes([row], claimedAt)[0];
    });
  }

  markClaimedEnvelopeDispatched(messageId: string, dispatchedAt: string): Envelope | undefined {
    return this.#finishClaim(messageId, "dispatched", dispatchedAt);
  }

  markClaimedEnvelopeFailed(messageId: string, failedAt = new Date().toISOString()): Envelope | undefined {
    return this.#finishClaim(messageId, "failed", failedAt);
  }

  markClaimedEnvelopeDeliveryUnknown(messageId: string, stoppedAt: string): Envelope | undefined {
    return this.#finishClaim(messageId, "delivery_unknown", stoppedAt);
  }

  recoverInterruptedDispatches(isOwnerAlive: (ownerId: string) => boolean, recoveredAt: string, conversationId?: string): void {
    const filter = conversationId === undefined ? "" : " AND to_conversation_id = ?";
    const params = conversationId === undefined ? [] : [conversationId];
    this.#write(() => {
      const owners = this.#db.prepare("SELECT DISTINCT dispatch_owner FROM envelopes WHERE status = 'dispatching'" + filter).all(...params);
      if (!owners.length) return;
      const recover = this.#db.prepare(`
        UPDATE envelopes SET status = 'delivery_unknown', dispatch_owner = NULL, updated_at = ?
        WHERE status = 'dispatching' AND dispatch_owner IS ?${filter}
        RETURNING thread_id
      `);
      for (const { dispatch_owner: ownerId } of owners) {
        if (typeof ownerId === "string" && isOwnerAlive(ownerId)) continue;
        for (const { thread_id } of recover.all(recoveredAt, ownerId, ...params)) this.#touchThread(String(thread_id), recoveredAt);
      }
    });
  }

  failQueuedEnvelopesForTarget(conversationId: string, failedAt: string): Envelope[] {
    return this.#write(() => this.#touchEnvelopes(this.#db.prepare(`
      UPDATE envelopes SET status = 'failed', updated_at = ?
      WHERE to_conversation_id = ? AND status = 'queued'
      RETURNING ${ENVELOPE_FIELDS}
    `).all(failedAt, conversationId), failedAt));
  }

  cancelQueuedEnvelope(messageId: string, cancelledAt = new Date().toISOString()): Envelope {
    return this.#write(() => {
      const cancelled = this.#db.prepare(`
        UPDATE envelopes SET status = 'cancelled', updated_at = ?
        WHERE message_id = ? AND status = 'queued' RETURNING ${ENVELOPE_FIELDS}
      `).get(cancelledAt, messageId);
      if (cancelled) return this.#touchEnvelopes([cancelled], cancelledAt)[0];
      const row = this.#db.prepare("SELECT status FROM envelopes WHERE message_id = ?").get(messageId);
      if (!row) throw new DomainError("NOT_FOUND", "未找到 Envelope");
      throw new DomainError("ENVELOPE_NOT_CANCELLABLE", "只能撤回尚未派发的排队信封", undefined, { status: String(row.status) });
    });
  }

  getThreadMaxHopCount(threadId: string): number {
    return Number(this.#db.prepare("SELECT coalesce(max(hop_count), 0) AS n FROM envelopes WHERE thread_id = ?").get(threadId)?.n);
  }

  countRecentEnvelopesToTarget(toConversationId: string, sinceIso: string): number {
    return Number(this.#db.prepare(`
      SELECT count(*) AS n FROM envelopes
      WHERE to_conversation_id = ? AND status NOT IN ('cancelled', 'replaced') AND created_at >= ?
    `).get(toConversationId, sinceIso)?.n);
  }

  hasRecentDuplicateEnvelope({ toConversationId, contentHash, sinceIso }: {
    toConversationId: string; contentHash: string; sinceIso: string;
  }): boolean {
    return this.#db.prepare(`
      SELECT 1 FROM envelopes
      WHERE to_conversation_id = ? AND status NOT IN ('cancelled', 'replaced') AND created_at >= ? AND content_hash = ?
      LIMIT 1
    `).get(toConversationId, sinceIso, contentHash) !== undefined;
  }

  #touchThread(threadId: string, time: string): void {
    this.#db.prepare("UPDATE mailbox_threads SET updated_at = max(updated_at, ?) WHERE thread_id = ?").run(time, threadId);
  }

  #finishClaim(messageId: string, status: Extract<EnvelopeStatus, "dispatched" | "failed" | "delivery_unknown">, time: string) {
    return this.#write(() => {
      const row = this.#db.prepare(`
        UPDATE envelopes SET status = ?, updated_at = ?, dispatched_at = ?, dispatch_owner = NULL,
          dispatched_through_hop = CASE WHEN ? = 'dispatched' THEN (
            SELECT max(prior.hop_count) FROM envelopes AS prior WHERE prior.thread_id = envelopes.thread_id
          ) END
        WHERE message_id = ? AND status = 'dispatching' RETURNING ${ENVELOPE_FIELDS}
      `).get(status, time, status === "dispatched" ? time : null, status, messageId);
      return row && this.#touchEnvelopes([row], time)[0];
    });
  }

  #touchEnvelopes(rows: unknown[], time: string): Envelope[] {
    const envelopes = rows.map((row) => envelopeRecord.parse(row));
    for (const threadId of new Set(envelopes.map((envelope) => envelope.threadId))) this.#touchThread(threadId, time);
    return envelopes;
  }

  #write<T>(operation: () => T): T {
    return this.#db.isTransaction ? operation() : this.withWriteLock(operation);
  }

  // 同步事务；不跨 await 持锁。
  withWriteLock<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    return this.#finishWriteLock(operation);
  }

  async withWriteLockRetry(operation: () => void, { timeoutMs, retryDelayMs }: { timeoutMs: number; retryDelayMs: number }): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (true) {
      try {
        // 争锁时让出事件循环；执行操作前恢复连接原有的 SQLite busy_timeout。
        this.#db.exec("PRAGMA busy_timeout = 0");
        try {
          this.#db.exec("BEGIN IMMEDIATE");
        } finally {
          this.#db.exec(DEFAULT_BUSY_TIMEOUT);
        }
        break;
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!isWriteLockBusy(error) || remaining <= 0) throw error;
        await delay(Math.min(remaining, retryDelayMs));
      }
    }
    // 只重试取锁，不重放已经开始的事务操作。
    this.#finishWriteLock(operation);
  }

  #finishWriteLock<T>(operation: () => T): T {
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      } catch {
        // 回滚失败不能盖住触发回滚的原始错误。
      }
      throw error;
    }
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}
