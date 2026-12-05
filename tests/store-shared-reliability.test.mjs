import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, defaultRule } from "../server/store.mjs";
import {
  clockDue,
  clockDueDate,
  nextSchedule,
  schedule,
} from "../shared/policy.mjs";

function temporaryStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-store-test-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test("audit observers see committed rows and complete details; failed writes and updates publish nothing", (t) => {
  const store = temporaryStore(t);
  const seen = [];
  store.onEvent.add((type) => seen.push([type, store.logs()[0]?.context.step]));
  const id = store.audit({
    action: "start",
    status: "submitted",
    context: { step: 1 },
  });
  assert.deepEqual(seen.splice(0), [
    ["audit", 1],
    ["log-detail", 1],
  ]);
  store.db.exec(`CREATE TRIGGER fail_detail BEFORE INSERT ON entities
    WHEN NEW.kind='log-detail' BEGIN SELECT RAISE(ABORT, 'detail failed'); END`);
  assert.throws(() => store.audit({ action: "stop" }), /detail failed/);
  assert.throws(
    () => store.updateAudit(id, { status: "success", context: { step: 2 } }),
    /detail failed/,
  );
  assert.deepEqual(seen, []);
  assert.equal(store.logs().length, 1);
  assert.equal(store.logDetail(id).status, "submitted");
  store.db.exec("DROP TRIGGER fail_detail");
  assert.equal(
    store.updateAudit(id, { status: "success", context: { step: 2 } }),
    1,
  );
  assert.deepEqual(seen, [
    ["audit", 2],
    ["log-detail", 2],
  ]);
});

test("clock rollback cannot orphan a just-written detail; pruning walks the chronological index", (t) => {
  const store = temporaryStore(t);
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  store.logLimit = () => 2;
  const oldest = store.audit({ action: "first" });
  const newest = store.audit({ action: "second" });
  t.mock.timers.setTime(50000);
  const behind = store.audit({ action: "late" });
  assert.deepEqual(
    store.logs().map((row) => row.id),
    [newest, oldest],
  );
  assert.equal(store.get("log-detail", behind), null);
  const plan = store.db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT rowid FROM audit ORDER BY at,rowid LIMIT ?",
    )
    .all(1);
  assert.ok(plan.some((row) => row.detail.includes("audit_chronological")));
  assert.ok(plan.every((row) => !row.detail.includes("TEMP B-TREE")));
});

test("retention settings roll back when the resulting purge fails", (t) => {
  const store = temporaryStore(t);
  store.db
    .exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 2001)
    INSERT INTO audit(id,at,action,status) SELECT CAST(i AS TEXT),'2026-01-01','check','success' FROM n;
    CREATE TRIGGER fail_prune BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'purge failed'); END`);
  const events = [];
  store.onEvent.add((event) => events.push(event));
  assert.throws(
    () => store.saveSettings({ ...store.settings(), logRetentionLimit: 2000 }),
    /purge failed/,
  );
  assert.equal(store.logLimit(), 5000);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM audit").get().n,
    2001,
  );
  assert.deepEqual(events, []);
});

test("retention reuses the configured limit, notices changed ciphertext, and falls back safely for invalid legacy settings", (t) => {
  const store = temporaryStore(t);
  const settings = store.settings();
  store.config(
    "settings",
    store.encrypt({ ...settings, logRetentionLimit: 2000 }),
  );
  const decrypt = t.mock.method(store, "decrypt");
  assert.equal(store.logLimit(), 2000);
  assert.equal(store.logLimit(), 2000);
  assert.equal(decrypt.mock.callCount(), 1);
  store.config(
    "settings",
    store.encrypt({ ...settings, logRetentionLimit: -1 }),
  );
  assert.equal(store.logLimit(), 5000);
  assert.equal(decrypt.mock.callCount(), 2);
  assert.equal(store.settings().logRetentionLimit, 5000);
});

test("nested account rollback restores caches and hides complete overlapping credentials", (t) => {
  const store = temporaryStore(t);
  const oldSecret = "fixture-credential-long";
  store.saveAccount(
    { name: "old" },
    { accessKeyId: "fixture-credential", accessKeySecret: oldSecret },
    "a",
  );
  const events = [];
  store.onEvent.add((type) => events.push(type));
  const prepare = t.mock.method(store.db, "prepare");
  const safe = store.redact({ detail: oldSecret, accessKeyId: "unsaved" });
  assert.deepEqual(safe, { detail: "[已隐藏]", accessKeyId: "[已隐藏]" });
  assert.ok(
    !prepare.mock.calls.some(({ arguments: [sql] }) =>
      sql.includes("FROM accounts WHERE id"),
    ),
  );
  assert.throws(
    () =>
      store.transaction(() => {
        store.deleteAccount("a");
        store.saveAccount(
          { name: "temporary" },
          { accessKeySecret: "other-secret" },
          "b",
        );
        assert.equal(store.accounts()[0].id, "b");
        assert.equal(store.redact("other-secret"), "[已隐藏]");
        throw Error("undo batch");
      }),
    /undo batch/,
  );
  assert.deepEqual(events, []);
  assert.equal(store.accounts()[0].id, "a");
  assert.equal(store.redact(oldSecret), "[已隐藏]");
  assert.equal(store.redact("other-secret"), "other-secret");
  store.db.exec(
    "CREATE TRIGGER rollback_write BEFORE INSERT ON entities BEGIN SELECT RAISE(ROLLBACK,'rolled back by SQLite'); END",
  );
  assert.throws(
    () =>
      store.transaction(() => {
        store.deleteAccount("a");
        assert.deepEqual(store.accounts(), []);
        store.put("test", "id", {});
      }),
    /rolled back by SQLite/,
  );
  assert.equal(store.accounts()[0].id, "a");
  assert.deepEqual(events, []);
});

test("password changes and session revocation commit together; expired or removed sessions cannot renew", (t) => {
  const store = temporaryStore(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  store.setPassword("before");
  const { token, expires } = store.createSession(1);
  store.db.exec(
    "CREATE TRIGGER fail_revoke BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'revocation failed'); END",
  );
  assert.throws(() => store.setPassword("after"), /revocation failed/);
  assert.ok(store.verifyPassword("before"));
  assert.ok(store.session(token));
  assert.deepEqual(store.renewSession(token, 1), { expires });
  t.mock.timers.setTime(expires);
  assert.equal(store.renewSession(token, 1), null);
  store.db.exec("DROP TRIGGER fail_revoke");
  store.setPassword("after");
  assert.ok(store.verifyPassword("after"));
  assert.equal(store.renewSession(token, 1), null);
});

test("metric range reads reuse the indexed statement and cached writes preserve order and bounds", (t) => {
  const store = temporaryStore(t);
  const prepare = t.mock.method(store.db, "prepare");
  const target = { accountId: "a", region: "r", id: "i" };
  store.saveMetric(target, "out", 3, 5);
  store.saveMetric(target, "out", 2, 4);
  store.saveMetric(target, "out", 2, 8);
  store.saveMetric(target, "out", 1, 99);
  store.saveMetric({ ...target, id: "other" }, "out", 2, 99);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      store.metrics(target, "out", 1, 3).map(({ value }) => value),
      [8, 5],
    );
  const sql = prepare.mock.calls.map(({ arguments: [text] }) => text);
  assert.equal(sql.length, 2);
  const plan = store.db
    .prepare("EXPLAIN QUERY PLAN " + sql[1])
    .all("a", "r", "i", "out", 1, 3);
  assert.ok(plan.some((row) => row.detail.includes("metric_range")));
  assert.ok(plan.every((row) => !row.detail.includes("TEMP B-TREE")));
});

test("active work polling uses partial indexes and preserves FIFO limits as entries complete", (t) => {
  const store = temporaryStore(t);
  for (const [id, status] of [
    "success",
    "submitted",
    "attention",
    "failed",
    "queued",
  ].entries())
    store.put("job", String(id), { id, status });
  for (const [id, nextAt] of [100, 1, 10, 9, 8, 1].entries())
    store.put("outbox", String(id), {
      id,
      nextAt,
      status: id === 1 ? "sent" : "queued",
    });
  const prepare = t.mock.method(store.db, "prepare");
  assert.deepEqual(
    store.activeJobs().map((v) => v.id),
    [1, 2, 4],
  );
  assert.deepEqual(
    store.dueNotifications(10).map((v) => v.id),
    [2, 3, 4],
  );
  const sql = prepare.mock.calls.map(({ arguments: [text] }) => text);
  for (const [query, index, values] of [
    [sql[0], "active_jobs", []],
    [sql[1], "queued_notifications", [10]],
  ]) {
    const plan = store.db.prepare("EXPLAIN QUERY PLAN " + query).all(...values);
    assert.ok(plan.some((row) => row.detail.includes(index)));
    assert.ok(plan.every((row) => !row.detail.includes("TEMP B-TREE")));
  }
  store.put("job", "1", { id: 1, status: "success" });
  store.put("outbox", "2", { id: 2, status: "sent", nextAt: 100 });
  assert.deepEqual(
    store.activeJobs().map((v) => v.id),
    [2, 4],
  );
  assert.deepEqual(
    store.dueNotifications(10).map((v) => v.id),
    [3, 4, 5],
  );
});

test("daily pruning removes expired binding rows, samples and associated state together", (t) => {
  const store = temporaryStore(t);
  const insert = store.db.prepare(
    "INSERT INTO traffic_bindings VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  insert.run("expired", "a", "o", "r", "i", "src", 0, 1, 1, 0);
  insert.run("active", "a", "o", "r", "i", "src", 10, null, 10, 0);
  for (const id of ["expired", "active"]) {
    store.db
      .prepare("INSERT INTO traffic_samples VALUES(?,?,?,?,?)")
      .run(id, Date.now(), 60, 1, 1);
    store.put("traffic-binding-unavailable", id, { bindingId: id });
    store.put("traffic-binding-error", id, { bindingId: id });
    for (const part of ["head", "hours", "tail"])
      store.put("traffic-binding-sync", JSON.stringify([id, part]), {
        bindingId: id,
      });
  }
  store.put("log-detail", "old-orphan", {});
  store.prune();
  assert.equal(store.get("log-detail", "old-orphan"), null);
  assert.equal(
    store.db.prepare("SELECT binding_id FROM traffic_samples").get().binding_id,
    "active",
  );
  for (const kind of [
    "traffic-binding-sync",
    "traffic-binding-error",
    "traffic-binding-unavailable",
  ])
    assert.deepEqual(
      store.list(kind).map((v) => v.bindingId),
      Array(kind.endsWith("sync") ? 3 : 1).fill("active"),
    );
});

test("shutdown is idempotent and visits other cleanup hooks even if one throws", (t) => {
  const store = temporaryStore(t);
  let closes = 0;
  store.onClose.add(() => {
    assert.equal(store.closed, true);
    store.close();
    throw Error("hook");
  });
  store.onClose.add(() => closes++);
  store.onEvent.add(() => {});
  assert.throws(() => store.close(), AggregateError);
  store.close();
  assert.equal(closes, 1);
  assert.equal(store.db.isOpen, false);
  assert.equal(store.onClose.size, 0);
  assert.equal(store.onEvent.size, 0);
});

test("start-only schedules keep their occurrence date across midnight, month and year boundaries", () => {
  const rule = {
    ...defaultRule({}),
    timezone: "UTC",
    start: "23:58",
    scheduleEnabled: true,
    scheduleStopEnabled: false,
  };
  const now = new Date("2027-01-01T00:03:00Z");
  assert.equal(clockDueDate(now, "UTC", rule.start), "2026-12-31");
  assert.equal(
    clockDue(new Date("2027-01-01T00:08:00Z"), "UTC", rule.start),
    false,
  );
  const { key, startPending } = schedule(rule, now);
  assert.equal(key, "2026-12-31:23:58");
  assert.ok(startPending);
  assert.equal(
    schedule({ ...rule, lastSchedule: key }, now).startPending,
    false,
  );
  assert.equal(
    schedule({ ...rule, lastSchedule: key }, new Date("2027-01-01T23:59:00Z"))
      .startPending,
    true,
  );
});

test("the next start handles skipped and repeated DST minutes and cached answers are isolated and expire", (t) => {
  const rule = {
    ...defaultRule({}),
    timezone: "America/New_York",
    start: "02:30",
    scheduleEnabled: true,
    scheduleStopEnabled: false,
  };
  const before = new Date("2026-03-08T06:55:00Z");
  const scans = t.mock.getter(Intl.DateTimeFormat.prototype, "format");
  const gap = nextSchedule(rule, before);
  assert.equal(gap.nextAt, "2026-03-08T07:00:00.000Z");
  const firstScan = scans.mock.callCount();
  assert.ok(firstScan > 0);
  gap.nextAt = "changed";
  assert.equal(
    nextSchedule(rule, new Date(+before + 60000)).nextAt,
    "2026-03-08T07:00:00.000Z",
  );
  assert.equal(scans.mock.callCount(), firstScan);
  assert.equal(
    nextSchedule(rule, new Date("2026-03-08T07:00:01Z")).nextAt,
    "2026-03-09T06:30:00.000Z",
  );
  const fold = { ...rule, start: "01:30", lastSchedule: "2026-11-01:01:30" };
  assert.equal(
    nextSchedule(fold, new Date("2026-11-01T05:45:00Z")).nextAt,
    "2026-11-02T06:30:00.000Z",
  );
  assert.equal(
    clockDueDate(new Date("2026-11-01T06:04:00Z"), fold.timezone, "01:58"),
    "2026-11-01",
  );
  assert.equal(
    clockDueDate(new Date("2026-11-01T06:04:00Z"), fold.timezone, "00:58"),
    undefined,
  );
});
