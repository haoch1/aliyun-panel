import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../server/app.mjs";
import { registerConnections } from "../server/connections.mjs";
import { fixture } from "./fixture.mjs";

async function serve(t, inspectResponse) {
  const dir = mkdtempSync(join(tmpdir(), "aliyun-http-"));
  const runtime = fixture(dir);
  const session = runtime.store.createSession();
  const app = createApp(runtime, { dist: join(dir, "dist") });
  const server = createServer((req, res) => {
    inspectResponse?.(req, res);
    app(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (!runtime.store.closed) runtime.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  const headers = {
    cookie: "aliyun_panel_session=" + session.token,
    "x-csrf-token": session.csrf,
    "content-type": "application/json",
  };
  const request = (path, options = {}) =>
    fetch(base + path, {
      ...options,
      headers: { ...headers, ...options.headers },
    });
  return { ...runtime, base, headers, request };
}

test("会话 cookie 必须完整匹配，写请求校验 CSRF 和 Origin，解析错误不回显请求体", async (t) => {
  const r = await serve(t);
  for (const suffix of ["-invalid", "0"]) {
    const response = await r.request("/accounts", {
      headers: { cookie: r.headers.cookie + suffix },
    });
    assert.equal(response.status, 401);
  }
  const wrong = await r.request("/logout", {
    method: "POST",
    headers: { "x-csrf-token": "z".repeat(r.headers["x-csrf-token"].length) },
  });
  assert.equal(wrong.status, 403);
  const malformed = { method: "POST", body: "sensitive-fixture-value" };
  const denied = await r.request("/login", {
    ...malformed,
    headers: { origin: "https://other.example" },
  });
  assert.equal(denied.status, 403);
  const response = await r.request("/login", malformed);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match((await response.json()).error, /JSON/);
  assert.doesNotMatch(
    JSON.stringify(r.store.logs()),
    /sensitive|fixture-value/,
  );
  assert.equal((await r.request("/accounts")).status, 200);
});

async function subscribe(r) {
  const req = get(r.base + "/events", { headers: r.headers });
  const [res] = await once(req, "response");
  const [first] = await once(res, "data");
  assert.equal(first.toString(), 'data: {"type":"connected"}\n\n');
  return res;
}

test("初始化的首个会话写入失败时回滚密码，并可使用同一请求重试", async (t) => {
  const r = await serve(t);
  const setup = () =>
    r.request("/setup", {
      method: "POST",
      body: JSON.stringify({ password: "fixture-initial-password" }),
    });
  r.store.db.exec(`CREATE TEMP TRIGGER reject_session BEFORE INSERT ON sessions
    BEGIN SELECT RAISE(ABORT, 'session failed'); END`);
  assert.equal((await setup()).status, 400);
  assert.equal(r.store.config("admin"), null);
  assert.equal((await r.request("/accounts")).status, 200);
  r.store.db.exec("DROP TRIGGER reject_session");
  assert.equal((await setup()).status, 200);
  assert.equal((await setup()).status, 409);
});

test("审计写入失败时 API 仍以 JSON 返回经过脱敏的原始错误", async (t) => {
  const r = await serve(t);
  r.gateway.regions = async (a) => {
    throw Object.assign(new Error("failed " + a.credentials.accessKeySecret), {
      status: 503,
    });
  };
  r.store.audit = () => {
    throw new Error("private diagnostic");
  };
  const log = t.mock.method(console, "error", () => {});
  const response = await r.request("/connections/regions", {
    method: "POST",
    body: JSON.stringify({
      site: "china",
      accessKeyId: "temporary-key",
      accessKeySecret: "private-secret",
    }),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "failed [已隐藏]" });
  assert.deepEqual(log.mock.calls[0].arguments, ["请求错误未能写入审计日志"]);
});

test("SSE 心跳复查会话，HEAD 请求和已撤销的连接不留下订阅", async (t) => {
  const r = await serve(t);
  const before = r.store.onClose.size;
  const head = await r.request("/events", { method: "HEAD" });
  assert.equal(head.headers.get("content-type"), "text/event-stream");
  assert.equal(r.store.onEvent.size, 0);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stream = await subscribe(r);
  const frame = once(stream, "data");
  r.store.emit("audit");
  assert.equal((await frame)[0].toString(), 'data: {"type":"audit"}\n\n');
  const heartbeat = once(stream, "data");
  t.mock.timers.tick(15000);
  assert.equal((await heartbeat)[0].toString(), ": heartbeat\n\n");
  await r.request("/logout", { method: "POST" });
  const end = once(stream, "end");
  t.mock.timers.tick(15000);
  await end;
  assert.equal(r.store.onEvent.size, 0);
  assert.equal(r.store.onClose.size, before);
});

test("慢速 SSE 客户端和主动断线释放监听，关闭存储会结束剩余事件流", async (t) => {
  let clientClosed;
  const r = await serve(t, (req, res) => {
    if (req.url !== "/api/events") return;
    clientClosed = once(res, "close");
    const write = res.write.bind(res);
    res.write = (frame) => (frame.includes("stalled") ? false : write(frame));
  });
  const before = r.store.onClose.size;
  const first = await subscribe(r);
  first.destroy();
  await clientClosed;
  assert.equal(r.store.onEvent.size, 0);
  assert.equal(r.store.onClose.size, before);
  await subscribe(r);
  r.store.emit("stalled");
  await clientClosed;
  assert.equal(r.store.onEvent.size, 0);
  assert.equal(r.store.onClose.size, before);
  const stream = await subscribe(r);
  const end = once(stream, "end");
  r.store.close();
  await end;
  assert.equal(r.store.onEvent.size, 0);
});

test("凭证发现的名额包含在途请求，失败和到期都释放容量", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const routes = new Map();
  const gate = Promise.withResolvers();
  let attempts = 0;
  const store = { onClose: new Set() };
  const gateway = {
    async identity() {
      attempts++;
      return gate.promise;
    },
    regions: async () => [{ regionId: "cn-hangzhou" }],
    instances: async () => [{ id: "i-cloud", region: "cn-hangzhou" }],
  };
  registerConnections((method, path, fn) => routes.set(method + path, fn), {
    store,
    gateway,
  });
  const req = {
    body: {
      name: "test",
      accessKeyId: "key",
      accessKeySecret: "secret",
      site: "china",
      instanceId: "i-cloud",
    },
    panelSession: { hash: "session" },
  };
  const discover = () =>
    routes.get("post/api/connections/discover")(req, { json() {} });
  const pending = Array.from({ length: 10 }, discover);
  await assert.rejects(discover(), /过多/);
  assert.equal(attempts, 10);
  gate.resolve({ cloudAccountId: "test" });
  await Promise.all(pending);
  await assert.rejects(discover(), /过多/);
  t.mock.timers.tick(600000);
  gateway.identity = async () => {
    throw new Error("fixture failure");
  };
  for (let i = 0; i < 11; i++)
    await assert.rejects(discover(), /fixture failure/);
});

test("校验凭证期间发生的监控修改不会被旧请求覆盖，已删除账号不会被恢复", async (t) => {
  const r = await serve(t);
  const account = r.store.account(r.account.id);
  async function editWhile(mutate) {
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    r.gateway.identity = () => {
      entered.resolve();
      return gate.promise;
    };
    const pending = r.request("/connections/" + account.id, {
      method: "PUT",
      body: JSON.stringify({
        name: "rename",
        accessKeyId: account.credentials.accessKeyId,
      }),
    });
    await entered.promise;
    mutate();
    gate.resolve({ cloudAccountId: account.cloudAccountId });
    return pending;
  }
  const { credentials, ...meta } = account;
  const conflict = await editWhile(() =>
    r.store.saveAccount({ ...meta, monitors: [] }, credentials, account.id),
  );
  assert.equal(conflict.status, 409);
  assert.deepEqual(r.store.account(account.id).monitors, []);
  const removed = await editWhile(() => r.store.deleteAccount(account.id));
  assert.equal(removed.status, 404);
  assert.equal(r.store.accounts().length, 0);
});

test("规则写入拒绝带错误的旧 CDT 配额，分项校验只读取一次规则快照", async (t) => {
  const r = await serve(t);
  const target = {
    accountId: r.account.id,
    region: "cn-hongkong",
    id: "i-data",
  };
  const { accountId, id, region, revision, ...rule } = r.store.rule(target);
  r.service.refreshTarget = async () => ({
    ...target,
    usage: { quota: "finite", error: "temporary" },
  });
  const put = (path, rule) =>
    r.request(path, {
      method: "PUT",
      body: JSON.stringify({ target, rule }),
    });
  const rejected = await put("/rules", { ...rule, thresholdEnabled: true });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /CDT/);
  assert.equal(r.store.rule(target).thresholdEnabled, false);
  const reads = t.mock.method(r.store, "rule");
  const result = await put("/rules/schedule", {
    scheduleEnabled: true,
    scheduleStopEnabled: true,
    start: "08:00",
    stop: "20:00",
    timezone: "Asia/Shanghai",
  });
  assert.equal(result.status, 200);
  assert.equal(reads.mock.callCount(), 2); // Validation and saveRule's merge.
});

test("导入、改凭证和移除监控在写入失败时整体回滚，发现结果仍可重试", async (t) => {
  const r = await serve(t);
  const target = { id: "i-edge", region: "cn-hangzhou" };
  const json = (path, method, body) =>
    r.request(path, { method, body: JSON.stringify(body) });
  const found = await json("/connections/discover", "POST", {
    name: "edge",
    accessKeyId: "new-account",
    accessKeySecret: "new-secret",
    site: "china",
    region: target.region,
    instanceId: target.id,
  });
  const { token } = await found.json();
  const failAudit = (action) => {
    r.store.db.exec(`CREATE TEMP TRIGGER reject_audit BEFORE INSERT ON audit
      WHEN NEW.action='${action}' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  };
  const resume = () => r.store.db.exec("DROP TRIGGER reject_audit");
  const add = () =>
    json("/connections/import", "POST", { token, targets: [target] });
  failAudit("monitor-add");
  assert.equal((await add()).status, 400);
  assert.deepEqual(
    r.store.accounts().map((a) => a.id),
    [r.account.id],
  );
  resume();
  const imported = await add();
  assert.equal(imported.status, 200);
  const { accountId } = await imported.json();
  const original = r.store.account(accountId);
  const bill = { accountId, cycle: "2026-10" };
  const key = JSON.stringify([accountId, bill.cycle]);
  r.store.put("billing", key, bill);
  failAudit("connection-update");
  const update = await json("/connections/" + accountId, "PUT", {
    name: "rotation",
    accessKeyId: "new-account",
    accessKeySecret: "rotated-secret",
  });
  assert.equal(update.status, 400);
  assert.deepEqual(r.store.account(accountId), original);
  assert.deepEqual(r.store.get("billing", key), bill);
  resume();
  failAudit("monitor-remove");
  const remove = () => json("/monitors", "DELETE", { ...target, accountId });
  assert.equal((await remove()).status, 400);
  assert.deepEqual(r.store.account(accountId), original);
  assert.equal(r.service.instance({ ...target, accountId }).id, target.id);
  resume();
  assert.equal((await remove()).status, 200);
  assert.deepEqual(
    r.store.accounts().map((a) => a.id),
    [r.account.id],
  );
});

test("移除其中一台监控只更新所属地域快照，同时移除对应的配额记录", async (t) => {
  const r = await serve(t);
  await r.service.refresh();
  const region = "cn-hongkong";
  const target = { id: "i-web", accountId: r.account.id, region };
  const key = JSON.stringify([target.accountId, region]);
  assert.ok(r.store.get("scope", key).usage[target.id]);
  r.store.db.exec(`CREATE TEMP TRIGGER guard_scope BEFORE UPDATE ON entities
    WHEN OLD.kind='scope' AND json_extract(OLD.body,'$.region')!='cn-hongkong'
    BEGIN SELECT RAISE(ABORT, 'unrelated scope'); END`);
  const removed = await r.request("/monitors", {
    method: "DELETE",
    body: JSON.stringify(target),
  });
  assert.equal(removed.status, 200);
  const scope = r.store.get("scope", key);
  assert.deepEqual(
    scope.items.map((i) => i.id),
    ["i-data"],
  );
  assert.equal(scope.usage[target.id], undefined);
  assert.ok(scope.usage["i-data"]);
});

test("任务和通知按插入顺序限制最近记录，旧记录不会被解析", async (t) => {
  const r = await serve(t);
  const old = { id: "outside-page", status: "success" };
  const parsed = t.mock.method(JSON, "parse");
  for (const [kind, path, limit] of [
    ["job", "/jobs", 100],
    ["outbox", "/notifications", 50],
  ]) {
    r.store.put(kind, old.id, old);
    for (let n = 0; n < limit; n++)
      r.store.put(kind, String(n), { id: String(n) });
    const response = await r.request(path);
    assert.equal(response.status, 200);
    const { items } = await response.json();
    assert.deepEqual(
      items.map((i) => i.id),
      Array.from({ length: limit }, (_, n) => String(limit - n - 1)),
    );
  }
  assert.ok(
    parsed.mock.calls.every(
      ({ arguments: [body] }) => body !== JSON.stringify(old),
    ),
  );
});
