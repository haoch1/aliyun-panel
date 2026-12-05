import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";
import { Store } from "../server/store.mjs";
import { Jobs } from "../server/jobs.mjs";
import { Engine } from "../server/engine.mjs";
import { ResourceService } from "../server/service.mjs";
import { Notifications } from "../server/notify.mjs";

const target = {
  accountId: "account-test",
  region: "cn-hongkong",
  id: "i-web",
};
const lastMonth = "2026-10",
  rollover = Date.parse("2026-11-01T00:01:00+08:00");
const GiB = 1024 ** 3;
const jobsFor = (r) =>
  r.store.list("job").filter((j) => j.instanceId === target.id);
const writes = (r) =>
  r.calls.filter((c) => c.action === "StartInstance").length;
function clock(t, at = rollover) {
  t.mock.timers.enable({ apis: ["Date"], now: at });
}
async function runtime(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-rollover-test-"));
  const r = fixture(dir);
  r.reopenedStores = [];
  t.after(() => {
    for (const store of r.reopenedStores) store.close();
    r.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  r.state.set(target.id, "Stopped");
  r.store.saveRule(target, {
    thresholdEnabled: true,
    hold: "traffic",
    holdMonth: lastMonth,
    ...options,
  });
  await r.service.refresh();
  // Keep these control tests independent of asynchronous chart collection.
  r.service.captureTraffic = async () => {};
  r.dir = dir;
  return r;
}
async function cycle(r) {
  await r.engine.cycle(true);
}
async function run(r, job = jobsFor(r).find((j) => j.status === "queued")) {
  assert.ok(job);
  await r.jobs.run(r.store.get("job", job.id));
}

for (const keepAlive of [true, false]) {
  test(`北京时间跨月恢复独立于保活（${keepAlive}）`, async (t) => {
    clock(t);
    const r = await runtime(t, { keepAlive });
    await cycle(r);
    const pending = jobsFor(r)[0];
    assert.equal(pending.source, "traffic-recovery");
    assert.equal(r.store.rule(target).hold, "traffic");
    await run(r, pending);
    assert.equal(r.state.get(target.id), "Running");
    assert.equal(writes(r), 1);
    assert.equal(r.store.rule(target).hold, undefined);
    assert.equal(r.store.rule(target).holdMonth, undefined);
    assert.ok(
      r.store
        .logs()
        .some(
          (log) =>
            log.action === "traffic-recovery" &&
            log.context.holdMonth === lastMonth &&
            log.context.recoveryMonth === "2026-11",
        ),
    );
    await cycle(r);
    assert.equal(jobsFor(r).length, 1);
    if (!keepAlive) {
      r.state.set(target.id, "Stopped");
      await cycle(r);
      assert.equal(jobsFor(r).length, 1);
      assert.equal(writes(r), 1);
    }
  });
}

test("定时停机窗口跨月只解锁，下一次开机窗口由定时启动", async (t) => {
  clock(t);
  const r = await runtime(t, {
    keepAlive: true,
    scheduleEnabled: true,
    start: "08:00",
    stop: "23:00",
  });
  await cycle(r);
  assert.equal(r.store.rule(target).hold, undefined);
  assert.equal(jobsFor(r).length, 0);
  await cycle(r);
  assert.equal(writes(r), 0);
  assert.ok(r.store.logs().some((log) => /等待定时开机窗口/.test(log.detail)));
  t.mock.timers.setTime(Date.parse("2026-11-01T08:00:00+08:00"));
  await cycle(r);
  assert.equal(jobsFor(r)[0].source, "schedule");
  await run(r);
  assert.equal(writes(r), 1);
});

test("定时运行窗口跨月恢复，不依赖保活或既有定时执行标记", async (t) => {
  clock(t);
  const r = await runtime(t, {
    keepAlive: false,
    scheduleEnabled: true,
    start: "22:00",
    stop: "06:00",
    lastSchedule: "2026-10-31:22:00",
  });
  await cycle(r);
  await run(r);
  assert.equal(writes(r), 1);
  assert.equal(r.store.rule(target).hold, undefined);
  assert.equal(r.store.rule(target).lastSchedule, "2026-10-31:22:00");
});

test("当月用量下降、缺失和跨月无有效用量均保持熔断", async (t) => {
  clock(t, rollover - 120000);
  const r = await runtime(t, { autoRecover: true, keepAlive: true });
  await cycle(r);
  assert.equal(r.store.rule(target).holdMonth, lastMonth);
  r.gateway.usage = async () => {
    throw Error("CDT unavailable");
  };
  await cycle(r);
  t.mock.timers.setTime(rollover);
  await cycle(r);
  assert.equal(r.store.rule(target).hold, "traffic");
  assert.equal(jobsFor(r).length, 0);
});

test("人工锁定、暂停、已运行的实例跨月各自保持正确状态", async (t) => {
  clock(t);
  const r = await runtime(t, { hold: "manual", keepAlive: true });
  await cycle(r);
  assert.equal(r.store.rule(target).hold, "manual");
  r.store.saveRule(target, {
    hold: "traffic",
    holdMonth: lastMonth,
    paused: true,
  });
  await cycle(r);
  assert.equal(r.store.rule(target).hold, "traffic");
  r.store.saveRule(target, { paused: false });
  r.state.set(target.id, "Running");
  await cycle(r);
  assert.equal(r.store.rule(target).hold, undefined);
  assert.equal(jobsFor(r).length, 0);
  assert.equal(writes(r), 0);
});

test("旧月流量不是当前账月有效证据；新账月超限重新锁定本月", async (t) => {
  clock(t);
  const r = await runtime(t);
  let used = 200 * GiB,
    at = rollover - 120000;
  r.gateway.usage = async (_a, _reg, ids) =>
    ids.map((instanceId) => ({
      instanceId,
      trafficUsed: used,
      trafficPackageTotal: 200 * GiB,
      at,
    }));
  await cycle(r);
  assert.equal(jobsFor(r).length, 0);
  assert.equal(r.store.rule(target).holdMonth, lastMonth);
  at = rollover;
  used = 1;
  await cycle(r);
  await run(r);
  assert.equal(writes(r), 1);
  // A late prior-month high snapshot after successful recovery cannot relatch.
  at = rollover - 120000;
  used = 200 * GiB;
  await cycle(r);
  assert.equal(r.store.rule(target).hold, undefined);
  assert.equal(jobsFor(r).length, 1);
  r.store.saveRule(target, { hold: "traffic", holdMonth: lastMonth });
  r.state.set(target.id, "Stopped");
  at = rollover;
  await cycle(r);
  assert.equal(r.store.rule(target).holdMonth, "2026-11");
  used = 0;
  await cycle(r);
  assert.equal(r.store.rule(target).hold, "traffic");
  assert.equal(jobsFor(r).length, 1);
});

test("恢复开机任务跨进程并发只能提交一次；明确拒绝的临时失败持久化重试", async (t) => {
  clock(t);
  const r = await runtime(t);
  const control = r.gateway.control.bind(r.gateway);
  let attempts = 0;
  r.gateway.control = async (...args) => {
    if (++attempts === 1)
      throw Object.assign(Error("rate limited"), { code: "Throttling" });
    return control(...args);
  };
  await Promise.all([cycle(r), cycle(r)]);
  const job = jobsFor(r)[0];
  await run(r, job);
  const waiting = r.store.get("job", job.id);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.recoveryAttempts, 1);
  assert.equal(waiting.nextPollAt, rollover + 60000);
  await r.jobs.tick();
  await cycle(r);
  assert.equal(attempts, 1);
  const reopened = new Store(r.dir);
  r.reopenedStores.push(reopened);
  const service = new ResourceService(reopened, r.gateway);
  service.captureTraffic = async () => {};
  const notify = new Notifications(reopened, { send: async () => {} });
  const jobs = new Jobs(reopened, r.gateway, service, notify);
  const engine = new Engine(reopened, r.gateway, service, jobs, notify);
  t.mock.timers.setTime(waiting.nextPollAt);
  await Promise.all([cycle(r), engine.cycle(true)]);
  await Promise.all([
    r.jobs.run(r.store.get("job", job.id)),
    jobs.run(reopened.get("job", job.id)),
  ]);
  assert.equal(attempts, 2);
  assert.equal(writes(r), 1);
  assert.equal(reopened.rule(target).hold, undefined);
  assert.equal(jobsFor(r).length, 1);
});

test("提交超时后仅核对已启动状态，不重复发送 ECS 写请求", async (t) => {
  clock(t);
  const r = await runtime(t);
  let attempts = 0;
  r.gateway.control = async () => {
    attempts++;
    r.state.set(target.id, "Running");
    throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
  };
  await cycle(r);
  await run(r);
  assert.equal(jobsFor(r)[0].status, "submitted");
  await run(r, jobsFor(r)[0]);
  assert.equal(jobsFor(r)[0].status, "success");
  assert.equal(r.store.rule(target).hold, undefined);
  assert.equal(attempts, 1);
});

test("明确未提交的失败达到上限后停止自动重试，保留持久化恢复意图", async (t) => {
  clock(t);
  const r = await runtime(t);
  let attempts = 0;
  r.gateway.control = async () => {
    attempts++;
    throw Object.assign(Error("connection refused"), { code: "ECONNREFUSED" });
  };
  await cycle(r);
  for (let i = 0; i < 5; i++) {
    await run(r);
    if (jobsFor(r)[0].nextPollAt)
      t.mock.timers.setTime(jobsFor(r)[0].nextPollAt);
  }
  assert.equal(attempts, 5);
  assert.equal(jobsFor(r)[0].status, "attention");
  assert.equal(r.store.rule(target).hold, "traffic");
  await cycle(r);
  await r.jobs.tick();
  assert.equal(attempts, 5);
  assert.equal(jobsFor(r).length, 1);
});

test("等待恢复期间手动停机、暂停、规则编辑均不能启动", async (t) => {
  clock(t);
  const r = await runtime(t);
  await cycle(r);
  const first = jobsFor(r)[0];
  r.store.saveRule(target, { keepAlive: true });
  assert.equal(r.store.get("job", first.id).status, "failed");
  await run(r, first);
  await cycle(r);
  assert.equal(r.store.rule(target).trafficRecoveryCancelled, true);
  assert.equal(writes(r), 0);
  // An explicit new hold represents a later distinct protection cycle.
  r.store.saveRule(target, { hold: undefined });
  r.store.saveRule(target, { hold: "traffic", holdMonth: lastMonth });
  await cycle(r);
  r.store.saveRule(target, { paused: true });
  assert.ok(jobsFor(r).every((j) => j.status === "failed"));
  assert.equal(writes(r), 0);
  assert.equal(r.store.rule(target).hold, "traffic");
  r.store.saveRule(target, { hold: undefined, paused: false });
  r.store.saveRule(target, { hold: "traffic", holdMonth: lastMonth });
  await cycle(r);
  const manual = await r.jobs.manual(target, "stop");
  await run(r, manual);
  await cycle(r);
  assert.equal(r.store.rule(target).hold, "manual");
  assert.equal(writes(r), 0);
});

test("已提交跨月恢复时手动停机排在云端启动之后，完成回调不会覆盖人工锁定", async (t) => {
  clock(t);
  const r = await runtime(t);
  const entered = Promise.withResolvers(),
    cloud = Promise.withResolvers();
  const control = r.gateway.control.bind(r.gateway);
  r.gateway.control = async (...args) => {
    if (args[1] === "start") {
      entered.resolve();
      await cloud.promise;
    }
    return control(...args);
  };
  await cycle(r);
  const starting = run(r);
  await entered.promise;
  const manual = await r.jobs.manual(target, "stop");
  assert.equal(r.store.rule(target).hold, "manual");
  await run(r, manual);
  assert.equal(r.store.get("job", manual.id).status, "queued");
  cloud.resolve();
  await starting;
  assert.equal(r.store.rule(target).hold, "manual");
  await run(r, manual);
  assert.equal(r.state.get(target.id), "Stopped");
  assert.equal(r.store.rule(target).hold, "manual");
  assert.equal(writes(r), 1);
});

test("跨月启动结果未知时人工停机不会丢失或无限等待", async (t) => {
  clock(t);
  const r = await runtime(t);
  let attempts = 0;
  r.gateway.control = async () => {
    attempts++;
    throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
  };
  await cycle(r);
  await run(r);
  const recovery = jobsFor(r)[0];
  const manual = await r.jobs.manual(target, "stop");
  assert.equal(r.store.rule(target).hold, "manual");
  t.mock.timers.setTime(rollover + 601000);
  await run(r, recovery);
  assert.equal(r.store.get("job", recovery.id).status, "attention");
  await run(r, manual);
  assert.equal(r.store.get("job", recovery.id).status, "failed");
  assert.equal(r.store.get("job", manual.id).status, "success");
  assert.equal(r.store.rule(target).hold, "manual");
  assert.equal(attempts, 1);
});

test("跨月恢复成功仅按恢复通知偏好发送一次，不重复发送保活通知", async (t) => {
  clock(t);
  const r = await runtime(t, { keepAlive: true });
  const settings = r.store.settings();
  Object.assign(settings.notifications, {
    telegramToken: "fixture-telegram-token",
    telegramChatId: "12345",
    events: ["traffic-recovery", "keepalive"],
  });
  r.store.saveSettings(settings);
  await cycle(r);
  await run(r);
  await cycle(r);
  assert.deepEqual(
    r.store.list("outbox").map((x) => x.type),
    ["traffic-recovery"],
  );
  assert.equal(r.store.list("outbox")[0].title, "流量保护恢复开机");
});
