import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setImmediate as immediate } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { errorText } from "../server/aliyun.mjs";
import { mapLimit } from "../server/service.mjs";
import { telegramRequest } from "../server/notify.mjs";

const target = {
  accountId: "account-test",
  region: "cn-hongkong",
  id: "i-web",
};
const scope = { accountId: target.accountId, region: target.region };

function runtime(t) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-engine-test-"));
  const r = fixture(dir);
  t.after(() => {
    r.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return r;
}

function telegram(r, events) {
  const settings = r.store.settings();
  Object.assign(settings.notifications, {
    telegramToken: "fixture-first-token",
    telegramChatId: "12345",
    events,
  });
  r.store.saveSettings(settings);
}

test("后台错误遇到存储故障仍能结束并释放占用的采集名额", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const log = t.mock.method(console, "error", () => {});
  r.store.db
    .exec(`CREATE TEMP TRIGGER reject_diagnostic BEFORE INSERT ON entities
    WHEN NEW.kind IN ('traffic-read-error','health')
    BEGIN SELECT RAISE(ABORT,'fixture write error'); END`);
  r.service.traffic = async () => {
    throw new Error("cloud unavailable");
  };
  r.service.readTraffic(target, "month");
  await Promise.all(r.service.trafficReads.values());
  assert.equal(r.service.trafficReads.size, 0);
  r.engine.lease = () => {
    throw new Error("store unavailable");
  };
  r.engine.start();
  await immediate();
  r.engine.stop();
  assert.ok(
    log.mock.calls.some((call) => call.arguments[0].includes("健康状态")),
  );
  assert.ok(
    log.mock.calls.some((call) => call.arguments[0].includes("流量查询")),
  );
});

test("迟到的流量页面读取不能清除较新的错误，也不能覆盖新绑定的冷却", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const id = JSON.stringify([target.accountId, target.region, target.id]);
  const stale = { source: "ecs:" + target.id, at: 1, retryAt: 1, error: "old" };
  const current = { source: "eip:new", at: 2, retryAt: 2, error: "new" };
  for (const outcome of ["resolve", "reject"]) {
    const gate = Promise.withResolvers();
    const before = r.service.instance(target);
    const item = t.mock.method(r.service, "instance", () => before);
    r.store.put("traffic-read-error", id, stale);
    r.service.traffic = () => gate.promise;
    r.service.readTraffic(target, "month");
    await immediate();
    r.store.put("traffic-read-error", id, current);
    item.mock.mockImplementation(() => ({
      ...before,
      publicNetwork: "eip",
      eipAllocationId: "new",
    }));
    gate[outcome](new Error("late result"));
    await Promise.all(r.service.trafficReads.values());
    assert.deepEqual(r.store.get("traffic-read-error", id), current);
    item.mock.restore();
  }
});

test("手动预检结束时已有任务，拒绝的停机不会修改 hold；过期实例也不会暂停保护", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const { promise, resolve } = Promise.withResolvers();
  const item = r.service.instance(target);
  r.service.refreshTarget = () => promise;
  const losing = r.jobs.manual(target, "stop");
  const winner = r.jobs.enqueue(target, "start", "manual");
  const rule = r.store.rule(target);
  resolve(item);
  await assert.rejects(losing, { status: 409 });
  assert.deepEqual(r.store.rule(target), rule);
  assert.deepEqual(
    r.store.list("job").map((x) => x.id),
    [winner.id],
  );
  r.store.remove("job", winner.id);
  r.service.refreshTarget = async () => ({ ...item, expires: "2020-01-01" });
  await assert.rejects(
    r.jobs.manual(target, "start", { override: true }),
    /已到期/,
  );
  assert.deepEqual(r.store.rule(target), rule);
});

test("云端提交之后账号移除，迟到响应不能重建任务或恢复规则", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const entered = Promise.withResolvers(),
    cloud = Promise.withResolvers();
  r.gateway.control = () => {
    entered.resolve();
    return cloud.promise;
  };
  const job = r.jobs.enqueue(target, "stop", "manual");
  const running = r.jobs.run(r.store.get("job", job.id));
  await entered.promise;
  r.store.deleteAccount(target.accountId);
  cloud.resolve({ requestId: "old" });
  await running;
  assert.equal(r.store.get("job", job.id), null);
  assert.equal(r.store.list("rule").length, 0);
});

test("重叠的 tick 合计最多调度三个任务，失败后不重新创建已删除任务", async (t) => {
  const r = runtime(t);
  const wait = Promise.withResolvers(),
    ids = [];
  r.jobs.run = (j) => {
    ids.push(j.id);
    return wait.promise;
  };
  for (let n = 0; n < 5; n++)
    r.store.put("job", String(n), {
      id: String(n),
      status: "submitted",
      at: Date.now(),
    });
  await Promise.all([r.jobs.tick(), r.jobs.tick(), r.jobs.tick()]);
  assert.deepEqual(ids, ["0", "1", "2"]);
  r.store.remove("job", "0");
  wait.reject(Error("temporary"));
  await immediate();
  assert.equal(r.store.get("job", "0"), null);
  assert.ok(r.store.get("job", "1").nextPollAt > Date.now());
  assert.equal(r.jobs.running.size, 0);
});

test("多个发现等待者按范围合并，切换凭证后重新发现", async (t) => {
  const r = runtime(t),
    wait = Promise.withResolvers();
  const discover = r.service.discover.bind(r.service),
    filters = [];
  r.service.discover = async (filter) => {
    filters.push(filter);
    if (filters.length === 1) await wait.promise;
    return discover(filter);
  };
  const full = r.service.refresh();
  const subset = r.service.refresh(scope);
  const same = r.service.refresh({ ...scope });
  wait.resolve();
  await Promise.all([full, subset, same]);
  assert.deepEqual(filters, [{}, scope]);
  const delayed = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const instances = r.gateway.instances.bind(r.gateway);
  let loads = 0;
  r.gateway.instances = async (...args) => {
    const rows = await instances(...args);
    if (++loads === 1) {
      entered.resolve();
      await delayed.promise;
      return rows.map((x) => ({ ...x, name: "旧凭证" }));
    }
    return rows;
  };
  const old = r.service.refresh(scope);
  await entered.promise;
  r.gateway.invalidate();
  const current = r.service.refresh(scope);
  delayed.resolve();
  await Promise.all([old, current]);
  assert.equal(loads, 2);
  assert.equal(r.service.instance(target).name, "香港 Web");
  assert.equal(r.service.refreshing, null);
});

test("迟到的批量状态不能回滚同一发现版本内较新的单实例状态，其他实例照常更新", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const wait = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const statuses = r.gateway.statuses.bind(r.gateway);
  r.gateway.statuses = async (...args) => {
    const rows = await statuses(...args);
    entered.resolve();
    await wait.promise;
    return rows;
  };
  r.state.set("i-data", "Running");
  const cycle = r.service.statusCycle(scope);
  await entered.promise;
  r.state.set("i-web", "Stopped");
  assert.equal((await r.service.refreshTarget(target)).status, "Stopped");
  wait.resolve();
  await cycle;
  assert.equal(r.service.instance(target).status, "Stopped");
  assert.equal(
    r.service.instance({ ...target, id: "i-data" }).status,
    "Running",
  );
  assert.equal(r.service.statusReads.size, 0);
});

test("ECS 两方向的流量样本和游标原子更新，统计历史只读取一次", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  const original = r.store.saveMetric.bind(r.store);
  let saved = 0,
    reads = 0;
  r.store.saveMetric = (...args) => {
    if (++saved === 2) throw Error("fixture metric error");
    return original(...args);
  };
  const metrics = r.store.metrics.bind(r.store);
  r.store.metrics = (...args) => {
    reads++;
    return metrics(...args);
  };
  const report = await r.service.traffic(target, 7);
  assert.equal(saved, 2);
  assert.equal(reads, 2);
  assert.deepEqual(report.items, []);
  assert.match(report.errors.join(), /fixture metric error/);
  assert.equal(r.store.list("metric").length, 0);
  assert.equal(r.store.list("traffic-sync")[0].end, undefined);
});

test("旧 CDT 请求不能覆盖新用量；仅更新状态的请求仍保留正在采集的 CDT", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  for (const newerUsage of [false, true]) {
    const delayed = Promise.withResolvers(),
      entered = Promise.withResolvers();
    let calls = 0;
    r.gateway.usage = async (_account, _region, ids) => {
      const used = ++calls;
      if (used === 1) {
        entered.resolve();
        await delayed.promise;
      }
      return ids.map((instanceId) => ({
        instanceId,
        trafficUsed: used,
        trafficPackageTotal: 100,
        at: Date.now(),
      }));
    };
    const old = r.service.statusCycle(scope);
    await entered.promise;
    await r.service.refreshTarget(target, { usage: newerUsage });
    delayed.resolve();
    await old;
    assert.equal(r.service.instance(target).usage.used, newerUsage ? 2 : 1);
  }
});

test("并行任务失败后等待已开始的工作，下一批流量采集仍覆盖新的地域", async (t) => {
  const delayed = Promise.withResolvers(),
    entries = [];
  let finished = false;
  const failed = mapLimit([1, 2, 3], 2, async (n) => {
    entries.push(n);
    if (n === 1) throw Error("worker");
    await delayed.promise;
  }).finally(() => {
    finished = true;
  });
  await immediate();
  assert.equal(finished, false);
  delayed.resolve();
  await assert.rejects(failed, /worker/);
  assert.deepEqual(entries, [1, 2]);

  const r = runtime(t),
    capture = Promise.withResolvers(),
    regions = [];
  r.service.instances = (filter) => ({
    items: [{ ...filter, id: "i-fixture", publicNetwork: "eip" }],
  });
  r.service.history.sync = async (i) => {
    regions.push(i.region);
    if (regions.length === 1) await capture.promise;
  };
  const first = r.service.captureTraffic(scope);
  const other = r.service.captureTraffic({ ...scope, region: "cn-hangzhou" });
  const duplicate = r.service.captureTraffic({
    ...scope,
    region: "cn-hangzhou",
  });
  capture.resolve();
  await Promise.all([first, other, duplicate]);
  assert.deepEqual(regions, ["cn-hongkong", "cn-hangzhou"]);
});

test("日报跨午夜补发沿用原计划日期，下一日晚间的日报仍发送", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-03-03T23:59:00+08:00"),
  });
  const r = runtime(t);
  telegram(r, ["daily"]);
  const settings = r.store.settings();
  Object.assign(settings, { reportTime: "23:59", billingEnabled: false });
  r.store.saveSettings(settings);
  await r.service.refresh();
  await r.engine.reports();
  t.mock.timers.setTime(Date.parse("2026-03-04T00:01:00+08:00"));
  await r.engine.reports();
  assert.deepEqual(
    r.store.list("outbox").map((x) => x.id),
    ["report:2026-03-03:telegram"],
  );
  t.mock.timers.setTime(Date.parse("2026-03-04T23:59:00+08:00"));
  await r.engine.reports();
  assert.equal(r.store.list("outbox").length, 2);
});

test("Telegram 发送期间更换凭证仍遮盖原令牌；超长错误先脱敏再截断", async (t) => {
  const r = runtime(t);
  telegram(r, ["manual"]);
  r.notify.test();
  const wait = Promise.withResolvers();
  r.notify.sendOverride = () => wait.promise;
  const sending = r.notify.tick();
  const settings = r.store.settings();
  settings.notifications.telegramToken = "fixture-replacement-token";
  r.store.saveSettings(settings);
  wait.reject(Error("provider echoed /botfixture-first-token/sendMessage"));
  await sending;
  assert.doesNotMatch(r.store.list("outbox")[0].error, /fixture-first/);
  const text = errorText("a".repeat(2991) + "sensitive-token", [
    "sensitive-token",
  ]);
  assert.doesNotMatch(text, /sensitive/);
  assert.ok(text.length <= 3000);
});

test("Telegram 已送达后日志失败也不会重发", async (t) => {
  const r = runtime(t);
  telegram(r, ["manual"]);
  r.notify.test();
  let sent = 0;
  r.notify.sendOverride = async () => {
    sent++;
  };
  r.store.audit = () => {
    throw Error("audit unavailable");
  };
  await assert.rejects(r.notify.tick(), /audit unavailable/);
  await r.notify.tick();
  assert.equal(sent, 1);
  assert.equal(r.store.list("outbox")[0].status, "sent");
});

test("Telegram 网关返回超长说明时不会暴露被截断的令牌片段", async (t) => {
  const token = "fixture-private-provider-token";
  const server = createServer((_req, res) =>
    res
      .writeHead(400)
      .end(JSON.stringify({ ok: false, description: "a".repeat(170) + token })),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const old = process.env.no_proxy;
  process.env.no_proxy = "127.0.0.1";
  t.after(() => {
    if (old === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = old;
  });
  await assert.rejects(
    telegramRequest(
      {
        apiBase: "http://127.0.0.1:" + server.address().port,
        telegramToken: token,
      },
      { text: "fixture" },
    ),
    (error) =>
      /Telegram HTTP 400/.test(error.message) &&
      !error.message.includes("fixture-"),
  );
});

test("验证用临时 SDK 客户端和地域数据不进入长期缓存，SDK 业务错误保留分类", async (t) => {
  const r = runtime(t);
  let temporary;
  const rpc = r.gateway.rpc;
  r.gateway.rpc = (...args) => {
    temporary = args[0];
    return rpc(...args);
  };
  await r.gateway.identity({
    ...r.store.account(target.accountId).credentials,
    site: "china",
  });
  assert.equal(temporary.temporary, true);
  r.gateway.client("sts", temporary, "cn-hangzhou");
  await r.gateway.regions(temporary);
  assert.equal(r.gateway.clients.size, 0);
  assert.equal(r.gateway.cache.size, 0);
  r.gateway.rpc = undefined;
  r.gateway.client = () => ({
    describeInstancesWithOptions: async () => ({
      body: { success: false, code: "Forbidden.RAM", message: "denied" },
    }),
  });
  await assert.rejects(r.gateway.instances(target.accountId, target.region), {
    code: "Forbidden.RAM",
  });
  r.gateway.instance = async () => ({ id: target.id });
  await assert.rejects(r.gateway.status(target), /未返回 ECS 实例状态/);
});

test("关闭时未完成的任务、账单、流量和通知均可收尾，重复启动只保留一组计时器", async (t) => {
  const r = runtime(t);
  await r.service.refresh();
  telegram(r, ["manual"]);
  r.notify.test();
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers());
  r.notify.sendOverride = () => gates[0].promise;
  r.gateway.billRows = () => gates[1].promise;
  r.gateway.monitor = () => gates[2].promise;
  r.gateway.status = () => gates[3].promise;
  r.gateway.statuses = () => gates[4].promise;
  r.jobs.enqueue(target, "stop", "manual");
  const tasks = [
    r.gateway.cached("during-shutdown", 30000, () => gates[2].promise),
    r.notify.tick(),
    r.engine.billing.refresh(),
    r.service.traffic(target, 7),
    r.jobs.tick(),
    r.engine.cycle(true),
  ];
  r.engine.start();
  r.engine.start();
  assert.equal(r.engine.timers.length, 4);
  r.store.close();
  assert.equal(r.notify.controller.signal.aborted, true);
  for (const gate of gates) gate.resolve([]);
  await Promise.all(tasks);
  await immediate();
  assert.equal(r.engine.timers.length, 0);
  assert.equal(r.jobs.running.size, 0);
  assert.equal(r.notify.running, false);
  assert.equal(r.service.statusReads.size, 0);
  assert.equal(r.gateway.cache.size, 0);
  assert.equal(r.gateway.pending.size, 0);
});
