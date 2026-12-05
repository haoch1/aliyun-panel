import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { billKey, billingCycle } from "../server/billing.mjs";
import { fixture } from "./fixture.mjs";

function runtime(t) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-billing-"));
  const r = fixture(dir);
  t.after(() => {
    r.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return r;
}
function addAccount(store, id, name) {
  store.saveAccount(
    { name, site: "international" },
    { accessKeyId: id, accessKeySecret: "fixture-value" },
    id,
  );
}

test("历史账单单次遍历实例与账单行，保留空金额、退款、排序和账号筛选", (t) => {
  const { store, service, engine, account } = runtime(t);
  const cycle = "2020-01";
  addAccount(store, "second", "Second");
  addAccount(store, "uncached", "Third");
  const region = "cn-hongkong";
  const instances = (accountId, items) =>
    store.put("scope", JSON.stringify([accountId, region]), {
      accountId,
      region,
      items: items.map(([id, name]) => ({ accountId, region, id, name })),
    });
  instances(account.id, [
    ["i-none", "Zoo"],
    ["i-known", "Alpha"],
    ["i-unknown", "Beta"],
  ]);
  instances("second", [["i-known", "Shared ID"]]);
  instances("uncached", [["i-other", "Other"]]);
  const rows = [
    ["i-known", "6"],
    ["i-known", "-2.5"],
    ["i-unknown", "3"],
    ["i-unknown", ""],
    ["i-unknown", "2"],
    ["unmonitored", "888"],
  ].map(([instanceID, pretaxAmount]) => ({ instanceID, pretaxAmount }));
  const key = billKey(account.id, cycle);
  store.put("billing", key, { items: rows, currency: "CNY", at: Date.now() });
  store.put("billing", billKey(account.id, billingCycle()), {
    items: [{ instanceID: "i-known", pretaxAmount: 99 }],
  });
  store.put("billing", billKey("second", cycle), { items: [], at: 1 });
  const accountOrder = store.accounts().map((a) => a.id);
  const list = t.mock.method(service, "instances");
  const settings = t.mock.method(store, "settings");
  const originalGet = store.get.bind(store);
  let rowVisits = 0;
  const reads = [];
  t.mock.method(store, "get", (kind, id) => {
    const value = originalGet(kind, id);
    if (kind !== "billing") return value;
    reads.push(id);
    if (id === key)
      value.items = new Proxy(value.items, {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property))
            rowVisits++;
          return Reflect.get(target, property, receiver);
        },
      });
    return value;
  });
  const result = engine.billing.view(cycle);
  assert.equal(list.mock.callCount(), 1);
  assert.ok(settings.mock.callCount() <= 2);
  assert.equal(rowVisits, rows.length);
  assert.deepEqual(
    result.items.map((a) => a.accountId),
    accountOrder,
  );
  const first = result.items.find((a) => a.accountId === account.id);
  assert.deepEqual(
    first.instances.map((i) => [i.name, i.amount]),
    [
      ["Alpha", 3.5],
      ["Beta", null],
      ["Zoo", 0],
    ],
  );
  assert.equal(first.stale, false);
  assert.equal(first.items.length, rows.length);
  const second = result.items.find((a) => a.accountId === "second");
  assert.equal(second.instances[0].amount, 0);
  assert.equal(second.currency, "USD");
  assert.equal(second.stale, true);
  assert.equal(
    result.items.find((a) => a.accountId === "uncached").instances[0].amount,
    null,
  );
  list.mock.resetCalls();
  reads.length = 0;
  assert.deepEqual(engine.billing.view(cycle, "second").items, [second]);
  assert.equal(list.mock.callCount(), 1);
  assert.deepEqual(list.mock.calls[0].arguments[0], { accountId: "second" });
  assert.ok(reads.every((value) => JSON.parse(value)[0] === "second"));
  assert.deepEqual(engine.billing.view(cycle, "missing"), { cycle, items: [] });
  assert.equal(list.mock.callCount(), 1);
});

test("更换凭据时多个强制刷新等待旧请求后只发起一次新查询", async (t) => {
  const { store, gateway, engine, account } = runtime(t);
  const first = Promise.withResolvers(),
    renewed = Promise.withResolvers();
  const cycle = billingCycle(),
    key = billKey(account.id, cycle);
  const calls = [];
  gateway.balance = async () => ({ currency: "CNY" });
  gateway.billRows = (id) => {
    calls.push(store.account(id).credentials.accessKeySecret);
    return calls.length === 1 ? first.promise : renewed.promise;
  };
  const previous = engine.billing.refresh({ force: true });
  const { credentials, ...meta } = store.account(account.id);
  store.saveAccount(
    meta,
    { ...credentials, accessKeySecret: "new-fixture-value" },
    account.id,
  );
  const refresh = () =>
    engine.billing.refresh({ accountId: account.id, force: true });
  const waiters = [refresh(), refresh()];
  first.resolve([{ instanceID: "i-one", pretaxAmount: 99 }]);
  await previous;
  assert.deepEqual(calls, [credentials.accessKeySecret, "new-fixture-value"]);
  assert.equal(store.get("billing", key), null);
  renewed.resolve([{ instanceID: "i-one", pretaxAmount: 3 }]);
  for (const view of await Promise.all(waiters))
    assert.equal(view.items[0].items[0].pretaxAmount, 3);
  assert.equal(engine.billing.running.size, 0);
  assert.equal(calls.length, 2);
});

test("轮询期间删除尚未处理的账号仍继续刷新其余账号", async (t) => {
  const { store, gateway, service, engine } = runtime(t);
  addAccount(store, "second", "Second");
  addAccount(store, "third", "Third");
  const [first, removed, last] = store.accounts().map((a) => a.id);
  const gate = Promise.withResolvers();
  const calls = [];
  gateway.balance = async () => ({ currency: "CNY" });
  gateway.billRows = (id) => {
    calls.push(id);
    return id === first ? gate.promise : Promise.resolve([]);
  };
  const instances = t.mock.method(service, "instances");
  const pending = engine.billing.refresh({ force: true });
  store.deleteAccount(removed);
  gate.resolve([]);
  const view = await pending;
  assert.deepEqual(calls, [first, last]);
  assert.deepEqual(
    view.items.map((a) => a.accountId),
    [first, last],
  );
  assert.equal(instances.mock.callCount(), 1);
  assert.equal(store.get("billing", billKey(removed, view.cycle)), null);
});
