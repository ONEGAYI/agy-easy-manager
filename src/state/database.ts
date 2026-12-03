import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { projectAliasInput, projectAliasRecord, projectIdInput, type ProjectAliasRecord } from "../domain/discovery-contract.js";
import { DomainError } from "../domain/errors.js";

export type { ProjectAliasRecord } from "../domain/discovery-contract.js";

const DEFAULT_BUSY_TIMEOUT = "PRAGMA busy_timeout = 2000";
const ALIAS_FIELDS = "alias, project_id AS projectId, created_at AS createdAt, updated_at AS updatedAt";

type DryRunTokenLookup = { tokenHash: string; now: string };
type AuditLogInput = { action: string; actorConversationId?: string; targetIds: readonly string[]; detail: Record<string, unknown> };
type AuditLog = Omit<AuditLogInput, "actorConversationId"> & { id: number; actorConversationId: string | null; createdAt: string };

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
    dispatched_at TEXT
  );
  CREATE INDEX IF NOT EXISTS envelopes_status_idx ON envelopes(status);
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
      this.withWriteLock(() => this.#db.exec(SCHEMA));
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

  countQueuedEnvelopes(): number {
    return Number(this.#db.prepare("SELECT count(*) AS count FROM envelopes WHERE status = 'queued'").get()?.count);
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

  consumeDryRunToken({ tokenHash, targetSetHash, now }: DryRunTokenLookup & { targetSetHash: string }): void {
    this.withWriteLock(() => {
      const row = this.#activeDryRunToken({ tokenHash, now });
      if (row.target_set_hash !== targetSetHash) {
        throw new DomainError("DRY_RUN_TARGET_MISMATCH", "确认目标与预演目标集合不一致");
      }
      const { changes } = this.#db.prepare(
        "UPDATE dry_run_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL",
      ).run(now, tokenHash);
      if (Number(changes) !== 1) throw consumedDryRunToken();
    });
  }

  appendAuditLog({ action, actorConversationId, targetIds, detail }: AuditLogInput): void {
    this.#db.prepare(
      "INSERT INTO audit_logs (action, actor_conversation_id, target_ids_json, detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(action, actorConversationId ?? null, JSON.stringify(targetIds), JSON.stringify(detail), new Date().toISOString());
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

  // 协调同一 PLUGIN_DATA 下实例的同步握手文件操作，不跨 await 持锁。
  withWriteLock(operation: () => void): void {
    this.#db.exec("BEGIN IMMEDIATE");
    this.#finishWriteLock(operation);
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
    // 只重试取锁，不重放已经开始的握手文件操作。
    this.#finishWriteLock(operation);
  }

  #finishWriteLock(operation: () => void): void {
    try {
      operation();
      this.#db.exec("COMMIT");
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
