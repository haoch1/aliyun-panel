import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, resourceKey, defaultRule } from "../server/store.mjs";

const target = (id, options = {}) => ({
  accountId: "a",
  region: "cn-hongkong",
  id,
  ...options,
});

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-traffic-hold-store-"));
  let store;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    store?.close();
    store = new Store(dir);
    return store;
  };
}

test("legacy JSON rule rows migrate to the exact Beijing hold month and survive restart", (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-01T00:00:00Z"),
  });
  const open = database(t);
  let store = open();
  const legacy = (id, fields = {}) => {
    const instance = target(id);
    store.put("rule", resourceKey(instance), {
      ...defaultRule(instance),
      hold: "traffic",
      ...fields,
    });
  };
  legacy("from-audit");
  legacy("from-job");
  legacy("already-stopped");
  legacy("relatched");
  legacy("released-and-relatched");
  legacy("from-lastCheck", { lastCheck: "2026-10-03T00:00:00Z" });
  legacy("unknown", { lastAction: "2026-10-03T00:00:00Z" });
  legacy("invalid", { holdMonth: "2026-13" });
  legacy("persisted", { holdMonth: "2026-09" });
  legacy("manual", { hold: "manual" });
  const audit = (id, at, instance, action, context = {}) => {
    store.db
      .prepare("INSERT INTO audit VALUES(?,?,?,?,?,?,?)")
      .run(id, at, instance.accountId, action, instance.id, "success", "");
    store.put("log-detail", id, {
      context: { region: instance.region, ...context },
    });
  };
  audit("a1", "2026-10-31T15:59:59.999Z", target("from-audit"), "traffic-stop");
  audit(
    "a2",
    "2026-09-01T00:00:00Z",
    target("from-audit", { accountId: "another" }),
    "traffic-stop",
  );
  audit(
    "a3",
    "2026-09-01T00:00:00Z",
    target("from-audit", { region: "cn-hangzhou" }),
    "traffic-stop",
  );
  store.put("job", "j1", {
    ...target("from-job"),
    instanceId: "from-job",
    action: "stop",
    source: "traffic",
    status: "success",
    at: Date.parse("2026-10-31T16:00:00Z"),
  });
  audit(
    "a4",
    "2026-10-31T16:00:00Z",
    target("already-stopped"),
    "monitor-cycle",
    {
      resources: [{ ...target("already-stopped"), hold: "traffic" }],
    },
  );
  audit(
    "a5",
    "2026-11-18T00:00:00Z",
    target("already-stopped"),
    "monitor-cycle",
    {
      resources: [{ ...target("already-stopped"), hold: "traffic" }],
    },
  );
  audit("a6", "2026-09-30T23:00:00Z", target("relatched"), "traffic-stop");
  audit("a7", "2026-10-10T00:00:00Z", target("relatched"), "manual-start");
  audit("a8", "2026-11-11T00:00:00Z", target("relatched"), "traffic-stop");
  audit("a9", "2026-10-11T00:00:00Z", target("persisted"), "traffic-stop");
  audit(
    "a10",
    "2026-09-25T00:00:00Z",
    target("released-and-relatched"),
    "traffic-stop",
  );
  audit(
    "a11",
    "2026-10-10T00:00:00Z",
    target("released-and-relatched", { accountId: "" }),
    "traffic-recovery",
    { released: true, instanceId: "released-and-relatched" },
  );
  audit(
    "a12",
    "2026-11-15T00:00:00Z",
    target("released-and-relatched"),
    "monitor-cycle",
    { resources: [{ ...target("released-and-relatched"), hold: "traffic" }] },
  );

  store = open();
  const months = () =>
    Object.fromEntries(store.list("rule").map((r) => [r.id, r.holdMonth]));
  const expected = {
    "from-audit": "2026-10",
    "from-job": "2026-11",
    "already-stopped": "2026-11",
    relatched: "2026-11",
    "released-and-relatched": "2026-11",
    "from-lastCheck": "2026-10",
    unknown: "2026-12",
    invalid: "2026-12",
    persisted: "2026-09",
    manual: undefined,
  };
  assert.deepEqual(months(), expected);
  assert.equal(store.rule(target("manual")).hold, "manual");
  t.mock.timers.setTime(Date.parse("2027-01-01T00:00:00Z"));
  store = open();
  assert.deepEqual(months(), expected);
});

test("traffic hold month is stamped once, survives rule updates, and is cleared with the hold", (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-10-31T15:59:59.999Z"),
  });
  const open = database(t);
  let store = open();
  const i = target("i");
  assert.equal(store.saveRule(i, { hold: "traffic" }).holdMonth, "2026-10");
  t.mock.timers.setTime(Date.parse("2026-10-31T16:00:00Z"));
  assert.equal(
    store.progress(i, { hold: "traffic", reason: "latched" }).holdMonth,
    "2026-10",
  );
  assert.equal(store.saveRule(i, { keepAlive: false }).holdMonth, "2026-10");
  store = open();
  assert.equal(store.rule(i).holdMonth, "2026-10");
  assert.equal(store.progress(i, { hold: undefined }).holdMonth, undefined);
  assert.equal(store.progress(i, { hold: "traffic" }).holdMonth, "2026-11");
  assert.equal(store.saveRule(i, { hold: "manual" }).holdMonth, undefined);
  assert.equal(store.rule(i).hold, "manual");
});

test("explicit rule updates cancel an active stale traffic-recovery intent and preserve the hold", (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-11-01T00:00:00Z"),
  });
  const open = database(t);
  let store = open();
  const i = target("i");
  store.saveRule(i, { hold: "traffic", holdMonth: "2026-10" });
  assert.equal(
    store.saveRule(i, { keepAlive: false }).trafficRecoveryCancelled,
    undefined,
  );
  store.put("job", "r1", {
    ...i,
    id: "r1",
    instanceId: i.id,
    source: "traffic-recovery",
    status: "queued",
  });
  const before = store.rule(i);
  const after = store.saveRule(i, { paused: true });
  assert.equal(after.trafficRecoveryCancelled, true);
  assert.equal(after.hold, "traffic");
  assert.equal(after.holdMonth, "2026-10");
  assert.notEqual(after.revision, before.revision);
  assert.equal(store.get("job", "r1").status, "failed");
  store = open();
  assert.equal(store.rule(i).trafficRecoveryCancelled, true);
  assert.equal(
    store.progress(i, { holdMonth: "2026-11" }).trafficRecoveryCancelled,
    undefined,
  );
  assert.equal(
    store.saveRule(i, { hold: "manual" }).trafficRecoveryCancelled,
    undefined,
  );
});

test("rule progress, jobs and audit events share a rollback boundary", (t) => {
  const store = database(t)();
  const i = target("i");
  store.saveRule(i, { hold: "traffic", holdMonth: "2026-10" });
  const events = [];
  store.onEvent.add((type) => events.push(type));
  assert.throws(
    () =>
      store.transaction(() => {
        store.progress(i, { hold: undefined });
        store.put("job", "r1", { status: "queued" });
        store.audit({ action: "traffic-recovery" });
        throw new Error("rollback");
      }),
    /rollback/,
  );
  assert.equal(store.rule(i).holdMonth, "2026-10");
  assert.equal(store.get("job", "r1"), null);
  assert.equal(store.logs().length, 0);
  assert.deepEqual(events, []);
});
