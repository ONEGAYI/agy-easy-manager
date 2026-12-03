import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { GatewayDatabase } from "#app/state/database";
import { createFixtureDirectories } from "./fixtures/fake-antigravity-host.js";

test("Gateway 状态库建立六张表、使用 WAL，并在升级旧信封 schema 时保留计数和队首", (t) => {
  const directories = createFixtureDirectories();
  const dataDir = join(directories.pluginDataDir, "nested");
  t.after(() => directories.remove());
  const state = new GatewayDatabase(dataDir);
  assert.equal(state.countProjectAliases(), 0);
  assert.equal(state.countQueuedEnvelopes(), 0);
  state.close();

  const db = new DatabaseSync(join(dataDir, "gateway.sqlite"));
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const expectedColumns = {
      project_aliases: "alias project_id created_at updated_at",
      mailbox_threads: "thread_id subject created_at updated_at",
      envelopes: "message_id thread_id from_conversation_id to_conversation_id to_project_id title content content_hash hop_count status queue_order created_at updated_at dispatched_at dispatch_owner dispatched_through_hop replaced_by",
      target_barriers: "conversation_id active execution_num last_cleared_execution_num blocked_at seen_running",
      dry_run_tokens: "token_hash target_ids_json target_set_hash expires_at consumed_at created_at",
      audit_logs: "id action actor_conversation_id target_ids_json detail_json created_at",
    };
    for (const [table, columns] of Object.entries(expectedColumns)) {
      assert.deepEqual(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name), columns.split(" "));
    }
    assert.equal(db.prepare("PRAGMA foreign_key_list(envelopes)").get()?.table, "mailbox_threads");
    db.exec(`
      INSERT INTO project_aliases (alias, project_id, created_at, updated_at)
        VALUES ('demo', 'p1', 'now', 'now');
      INSERT INTO mailbox_threads (thread_id, created_at, updated_at)
        VALUES ('thr_1', 'now', 'now');
      INSERT INTO envelopes
        (message_id, thread_id, to_conversation_id, to_project_id, content, content_hash, status, created_at, updated_at)
        VALUES ('env_1', 'thr_1', 'c1', 'p1', 'queued', 'abc', 'queued', 'now', 'now'),
               ('env_2', 'thr_1', 'c1', 'p1', 'dispatched', 'def', 'dispatched', 'now', 'now');
      DROP INDEX envelopes_claimed_target_idx;
      DROP TABLE target_barriers;
      ALTER TABLE envelopes DROP COLUMN dispatch_owner;
      ALTER TABLE envelopes DROP COLUMN dispatched_through_hop;
      ALTER TABLE envelopes DROP COLUMN replaced_by;
    `);
  } finally {
    db.close();
  }

  const reopened = new GatewayDatabase(dataDir);
  try {
    assert.equal(reopened.countProjectAliases(), 1);
    assert.equal(reopened.countQueuedEnvelopes(), 1);
    assert.equal(reopened.getTargetBarrier("c1"), undefined);
    const claimed = reopened.claimNextQueuedEnvelope("c1", "test-owner", "2026-12-03T10:00:00.000Z");
    assert.equal(claimed?.messageId, "env_1");
    assert.equal(claimed?.status, "dispatching");
    assert.equal(reopened.countQueuedEnvelopes(), 1);
  } finally {
    reopened.close();
  }
});

test("R4-B1 SQLite 严格按代次更新屏障；无号屏障按时间清除，旧探测不改变新屏障", (t) => {
  const directories = createFixtureDirectories();
  const state = new GatewayDatabase(directories.pluginDataDir);
  t.after(() => { state.close(); directories.remove(); });
  const [earlier, current, later] = ["2026-12-03T10:00:00.000Z", "2026-12-03T10:00:01.000Z", "2026-12-03T10:00:02.000Z"];
  const target = "c1";
  assert.ok(state.setTargetBarrier(target, { executionNum: 2, blockedAt: current }));
  state.markTargetBarrierRunning(target);
  const observed = state.getTargetBarrier(target)!;
  assert.equal(observed.seenRunning, true);
  assert.equal(state.setTargetBarrier(target, { executionNum: 1, blockedAt: later }), false);
  assert.equal(state.setTargetBarrier(target, { blockedAt: later }), false);
  assert.deepEqual(state.getTargetBarrier(target), observed);

  assert.ok(state.setTargetBarrier(target, { executionNum: 3, blockedAt: earlier }));
  state.markTargetBarrierRunning(target, observed);
  state.clearTargetBarrierAfterObservedRun(target);
  assert.deepEqual(state.getTargetBarrier(target), { executionNum: 3, blockedAt: earlier, seenRunning: false });
  state.markTargetBarrierRunning(target);
  state.clearTargetBarrierAfterObservedRun(target, observed);
  state.clearTargetBarrierOnStop(target, { observedAt: later });
  assert.equal(state.getTargetBarrier(target)?.seenRunning, true);
  state.clearTargetBarrierOnStop(target, { executionNum: 3, observedAt: later });
  assert.equal(state.getTargetBarrier(target), undefined);

  state.setTargetBarrier(target, { blockedAt: current });
  state.clearTargetBarrierOnStop(target, { executionNum: 4, observedAt: earlier });
  assert.equal(state.getTargetBarrier(target)?.executionNum, null);
  state.clearTargetBarrierOnStop(target, { executionNum: 4, observedAt: current });
  assert.equal(state.getTargetBarrier(target), undefined);
  state.clearTargetBarrierOnStop(target, { executionNum: 5, observedAt: later });
  state.clearTargetBarrierOnStop(target, { executionNum: 4, observedAt: later });
  assert.equal(state.setTargetBarrier(target, { executionNum: 5, blockedAt: later }), false);
  assert.ok(state.setTargetBarrier(target, { executionNum: 6, blockedAt: later }));
});

test("R5-B1 无号屏障只接受超过已完成水位的带号 Stop，或足够新的无号 Stop", (t) => {
  const directories = createFixtureDirectories();
  const state = new GatewayDatabase(directories.pluginDataDir);
  t.after(() => { state.close(); directories.remove(); });
  const target = "c1";
  const completedAt = "2026-12-03T10:00:00.000Z";
  const blockedAt = "2026-12-03T10:00:01.000Z";
  const observedAt = "2026-12-03T10:00:02.000Z";
  assert.ok(state.setTargetBarrier(target, { executionNum: 3, blockedAt: completedAt }));
  state.clearTargetBarrierOnStop(target, { executionNum: 3, observedAt: completedAt });
  assert.equal(state.getTargetBarrier(target), undefined);

  assert.ok(state.setTargetBarrier(target, { blockedAt }));
  for (const executionNum of [3, 2]) {
    state.clearTargetBarrierOnStop(target, { executionNum, observedAt });
    assert.deepEqual(state.getTargetBarrier(target), { executionNum: null, blockedAt, seenRunning: false });
  }
  state.clearTargetBarrierOnStop(target, { executionNum: 4, observedAt });
  assert.equal(state.getTargetBarrier(target), undefined);

  assert.ok(state.setTargetBarrier(target, { blockedAt }));
  state.clearTargetBarrierOnStop(target, { observedAt });
  assert.equal(state.getTargetBarrier(target), undefined);
});

test("R4-B1 旧屏障表幂等迁移，保留生效屏障和重启后的已完成代次", (t) => {
  const { pluginDataDir, remove } = createFixtureDirectories();
  t.after(remove);
  mkdirSync(pluginDataDir);
  const blockedAt = "2026-12-03T10:00:00.000Z";
  const legacy = new DatabaseSync(join(pluginDataDir, "gateway.sqlite"));
  try {
    legacy.exec(`CREATE TABLE target_barriers (
      conversation_id TEXT PRIMARY KEY NOT NULL, execution_num INTEGER, blocked_at TEXT NOT NULL,
      seen_running INTEGER NOT NULL DEFAULT 0
    )`);
    legacy.prepare("INSERT INTO target_barriers VALUES ('c1', 3, ?, 1)").run(blockedAt);
  } finally {
    legacy.close();
  }
  const migrated = new GatewayDatabase(pluginDataDir);
  try {
    assert.deepEqual(migrated.getTargetBarrier("c1"), { executionNum: 3, blockedAt, seenRunning: true });
    migrated.clearTargetBarrierAfterObservedRun("c1");
  } finally {
    migrated.close();
  }
  const reopened = new GatewayDatabase(pluginDataDir);
  try {
    assert.equal(reopened.getTargetBarrier("c1"), undefined);
    assert.equal(reopened.setTargetBarrier("c1", { executionNum: 3, blockedAt }), false);
    assert.equal(reopened.setTargetBarrier("c1", { executionNum: 2, blockedAt }), false);
    assert.ok(reopened.setTargetBarrier("c1", { executionNum: 4, blockedAt }));
    reopened.clearTargetBarrierOnStop("c2", { executionNum: 7, observedAt: blockedAt });
    assert.equal(reopened.setTargetBarrier("c2", { executionNum: 7, blockedAt }), false, "无生效屏障时也要记住完成代次");
  } finally {
    reopened.close();
  }
});

test("SQLite 自动回滚时保留原始约束错误，连接仍能开启事务", (t) => {
  const { pluginDataDir, remove } = createFixtureDirectories();
  // 记录实际连接，让真实 SQLite 在事务内执行 ON CONFLICT ROLLBACK。
  let connection!: DatabaseSync;
  const exec = DatabaseSync.prototype.exec;
  const capture = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    connection = this;
    return exec.call(this, sql);
  });
  const state = new GatewayDatabase(pluginDataDir);
  capture.mock.restore();
  t.after(() => { state.close(); remove(); });

  const insert = "INSERT OR ROLLBACK INTO project_aliases VALUES ('dup', 'p1', 'now', 'now')";
  state.withWriteLock(() => connection.exec(insert));
  assert.throws(() => state.withWriteLock(() => connection.exec(insert)), {
    code: "ERR_SQLITE_ERROR",
    message: /UNIQUE constraint failed: project_aliases\.alias/,
  });
  assert.equal(connection.isTransaction, false);
  state.withWriteLock(() => connection.exec("INSERT INTO project_aliases VALUES ('ok', 'p2', 'now', 'now')"));
  assert.equal(state.countProjectAliases(), 2);
});
