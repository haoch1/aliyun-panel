import {
  errorText,
  monitorSource,
  trafficMetric,
  networkErrorCode,
} from "./aliyun.mjs";
import { resourceKey } from "./store.mjs";
import {
  billKey,
  billingCycle,
  instanceAmount,
  instanceAmounts,
} from "./billing.mjs";
import { nextSchedule } from "./policy.mjs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sortByName } from "../shared/resource-order.ts";
import { aggregateTrafficSnapshots } from "../shared/traffic-presentation.ts";
import {
  TrafficHistory,
  MINUTE,
  HOUR,
  trafficStateOverlaps,
} from "./traffic-history.mjs";
import {
  currentMonthUsage,
  trafficSnapshot,
  trafficWindow,
} from "./traffic-snapshot.mjs";
export async function mapLimit(items, n, run) {
  const output = new Array(items.length);
  let index = 0;
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (index < items.length) {
        const i = index++;
        try {
          output[i] = await run(items[i], i);
        } catch (error) {
          index = items.length;
          throw error;
        }
      }
    }),
  );
  const failure = workers.find((w) => w.status === "rejected");
  if (failure) throw failure.reason;
  return output;
}
export class ResourceService {
  constructor(store, gateway) {
    this.store = store;
    this.gateway = gateway;
    this.refreshing = null;
    this.statusReads = new Map();
    this.trafficSync = new Map();
    this.trafficReads = new Map();
    this.closed = false;
    this.capturing = null;
    this.history = new TrafficHistory(store, gateway, (t) =>
      this.closed ? undefined : this.instance(t),
    );
    store.onClose.add(() => {
      this.closed = true;
    });
  }
  observeTraffic(items) {
    for (const i of items)
      if (i.publicNetwork === "eip" || this.history.has(i))
        this.history.observe(i, i.statusAt || Date.now());
  }
  async captureTraffic(filter = {}) {
    const key = JSON.stringify([
      filter.accountId || "all",
      filter.region || "all",
    ]);
    while (this.capturing && this.captureKey !== key)
      await this.capturing.catch(() => {});
    if (this.closed) return;
    if (this.capturing) return this.capturing;
    this.captureKey = key;
    const items = this.instances(filter).items.filter(
      (i) => i.publicNetwork === "eip" || this.history.has(i),
    );
    this.capturing = mapLimit(items, 2, async (i) => {
      if (this.closed) return;
      const now = Date.now(),
        start = Date.parse(
          new Date(now + 8 * HOUR).toISOString().slice(0, 7) +
            "-01T00:00:00+08:00",
        );
      await this.history.sync(i, start, Math.floor(now / MINUTE) * MINUTE);
    }).finally(() => {
      this.capturing = null;
    });
    return this.capturing;
  }
  scopes() {
    const accountMap = new Map(this.store.accounts().map((a) => [a.id, a]));
    return this.store
      .list("scope")
      .filter((s) => accountMap.has(s.accountId))
      .map((s) => {
        const a = accountMap.get(s.accountId);
        return {
          ...s,
          items: s.items.filter(
            (i) =>
              !a.monitors ||
              a.monitors.some((m) => m.id === i.id && m.region === i.region),
          ),
        };
      });
  }
  async withStatusRead(scope, read) {
    // Only overlapping reads share this sequence. A slow batch can still update
    // its other instances after a newer single-instance read has committed.
    const key = JSON.stringify([scope.accountId, scope.region]);
    const group = this.statusReads.get(key) || {
      active: 0,
      next: 0,
      applied: new Map(),
    };
    this.statusReads.set(key, group);
    const sequence = ++group.next;
    group.active++;
    try {
      return await read((id) => {
        if (group.applied.get(id) > sequence) return false;
        group.applied.set(id, sequence);
        return true;
      });
    } finally {
      if (--group.active === 0) this.statusReads.delete(key);
    }
  }
  writePartial(scope, updates, usageIds, metadata, accept) {
    if (
      this.closed ||
      !this.store.accounts().some((a) => a.id === scope.accountId)
    )
      return;
    const id = JSON.stringify([scope.accountId, scope.region]),
      latest = this.store.get("scope", id);
    if (!latest) return;
    // A concurrent discovery may have replaced names, network bindings and
    // statuses while this request was in flight. Keep that newer snapshot.
    const sameDiscovery = latest.discoveryVersion === scope.discoveryVersion;
    if (!sameDiscovery) return;
    const accepted = new Set(Object.keys(updates).filter(accept));
    const completeMetadata =
      latest.items.length > 0 &&
      latest.items.every((i) => accepted.has(i.id) && metadata[i.id]);
    const usage = { ...latest.usage };
    for (const key of usageIds) {
      const incoming = scope.usage?.[key],
        current = usage[key];
      if (
        incoming &&
        Math.max(incoming.at || 0, incoming.errorAt || 0) >=
          Math.max(current?.at || 0, current?.errorAt || 0) &&
        accept("cdt:" + key)
      )
        usage[key] = incoming;
    }
    this.store.put("scope", id, {
      ...latest,
      ...(accept(null)
        ? {
            statusAt: scope.statusAt,
            statusError: scope.error,
            discoveryError: completeMetadata
              ? undefined
              : latest.discoveryError,
            error:
              scope.error ||
              (completeMetadata ? undefined : latest.discoveryError),
            ...(completeMetadata ? { at: scope.statusAt } : {}),
          }
        : {}),
      items: latest.items.map((i) =>
        accepted.has(i.id) ? { ...i, ...metadata[i.id], ...updates[i.id] } : i,
      ),
      usage,
    });
    this.observeTraffic(
      this.store
        .get("scope", id)
        .items.filter((i) => accepted.has(i.id) && metadata[i.id]),
    );
  }
  instances(filter = {}, { traffic = false } = {}) {
    const settings = this.store.settings(),
      accountMap = new Map(this.store.accounts().map((a) => [a.id, a])),
      active = this.store.activeJobs();
    const billingMap = new Map();
    const cycle = billingCycle();
    const scopes = this.scopes().filter(
      (s) =>
        (!filter.accountId ||
          filter.accountId === "all" ||
          s.accountId === filter.accountId) &&
        (!filter.region ||
          filter.region === "all" ||
          s.region === filter.region),
    );
    const items = scopes.flatMap((s) =>
      s.items.map((i) => {
        const acc = accountMap.get(i.accountId);
        if (settings.billingEnabled && !billingMap.has(i.accountId)) {
          const bill = this.store.get("billing", billKey(i.accountId, cycle));
          billingMap.set(i.accountId, {
            bill,
            amounts: bill?.items && instanceAmounts(bill.items),
          });
        }
        const { bill, amounts } = billingMap.get(i.accountId) || {};
        const rule = this.store.rule(i),
          job = active.find(
            (j) =>
              j.accountId === i.accountId &&
              j.region === i.region &&
              j.instanceId === i.id,
          );
        const result = {
          ...i,
          name:
            acc?.monitors?.find((m) => m.region === i.region && m.id === i.id)
              ?.name || i.name,
          usage: currentMonthUsage(s.usage?.[i.id]),
          rule,
          effectiveKeepAlive: rule.keepAlive ?? settings.keepAliveDefault,
          job: job
            ? {
                id: job.id,
                action: job.action,
                status: job.status,
                source: job.source,
                at: job.at,
                detail: job.detail,
              }
            : undefined,
          error: s.error,
          billing: settings.billingEnabled
            ? {
                amount: amounts ? instanceAmount(amounts, i.id) : null,
                currency:
                  bill?.currency ||
                  (acc?.site === "international" ? "USD" : "CNY"),
                at: bill?.at,
                error: bill?.billError,
                stale:
                  !!bill?.billError ||
                  !bill?.at ||
                  Date.now() - bill.at > settings.billingInterval * 1000,
              }
            : undefined,
          schedule: rule.scheduleEnabled
            ? nextSchedule(rule, new Date())
            : undefined,
          trafficAt: this.store.get("health", "traffic:" + resourceKey(i))?.at,
        };
        if (traffic)
          result.traffic = trafficSnapshot(
            this.store,
            this.history,
            result,
            "month",
          );
        return result;
      }),
    );
    return {
      items: sortByName(items),
      at: Math.min(...scopes.map((s) => s.at || 0), Date.now()),
      errors: scopes
        .filter((s) => s.error)
        .map((s) => `${s.region}: ${s.error}`),
      refreshing: !!this.refreshing,
    };
  }
  instance(t) {
    return this.instances({
      accountId: t.accountId,
      region: t.region,
    }).items.find((i) => i.id === t.id);
  }
  async collectUsage(scope, ids, options = {}) {
    const requestedAt = Date.now();
    try {
      const rows = await this.gateway.usage(
          scope.accountId,
          scope.region,
          ids,
          options,
        ),
        at = Date.now();
      const { start: billingMonthStart } = trafficWindow("month", true, at);
      const byId = new Map(rows.map((r) => [r.instanceId, r]));
      const instances = new Map(scope.items.map((i) => [i.id, i]));
      const fresh = Object.fromEntries(
        ids.map((id) => {
          const row = byId.get(id),
            i = instances.get(id);
          // Never re-stamp a stale CDT response with the local completion time.
          // If an RPC straddles Beijing midnight, the next poll must verify
          // the new month instead of using the old response to make decisions.
          if (
            requestedAt < billingMonthStart ||
            requestedAt > at ||
            (row &&
              (!Number.isFinite(row.at) ||
                row.at < billingMonthStart ||
                row.at > at))
          )
            return [
              id,
              {
                used: null,
                total: null,
                remaining: null,
                overflow: null,
                quota: "unknown",
                at: 0,
                errorAt: at,
                error: "CDT 流量未确认属于当前账期，等待重新查询",
              },
            ];
          const finite =
            row &&
            Number.isFinite(row.trafficUsed) &&
            Number.isFinite(row.trafficPackageTotal) &&
            row.trafficPackageTotal > 0;
          const none = i?.flow === 0;
          return [
            id,
            {
              used: row?.trafficUsed ?? null,
              total: row?.trafficPackageTotal ?? null,
              remaining: row?.trafficPackageRemaining ?? null,
              overflow: row?.trafficOverflow ?? null,
              quota: finite ? "finite" : none ? "none" : "unknown",
              at: row?.at ?? at,
              scope: row?.scope,
              pool: row?.pool,
              ...(!row && !none ? { error: "云端未返回 CDT 用量" } : {}),
            },
          ];
        }),
      );
      scope.usage = { ...scope.usage, ...fresh };
    } catch (e) {
      const error = errorText(e),
        errorAt = Date.now();
      scope.usage = { ...scope.usage };
      for (const id of ids)
        scope.usage[id] = {
          used: null,
          total: null,
          remaining: null,
          overflow: null,
          quota: "unknown",
          at: 0,
          ...currentMonthUsage(scope.usage[id], errorAt),
          error,
          errorAt,
        };
    }
    return scope;
  }
  async refresh(filter = {}) {
    const key = JSON.stringify([
      filter.accountId || "all",
      filter.region || "all",
      this.gateway.epoch,
    ]);
    while (this.refreshing && this.refreshKey !== key) await this.refreshing;
    if (this.closed) return;
    if (!this.refreshing) {
      this.refreshKey = key;
      this.refreshing = this.discover(filter).finally(() => {
        this.refreshing = null;
        if (!this.closed) this.store.emit("resources");
      });
    }
    await this.refreshing;
    if (this.closed) return;
    return this.instances(filter);
  }
  async discover(filter) {
    const epoch = this.gateway.epoch;
    const active = () => !this.closed && epoch === this.gateway.epoch;
    const scopes = [];
    for (const a of this.store
      .accounts()
      .filter(
        (a) =>
          !filter.accountId ||
          filter.accountId === "all" ||
          a.id === filter.accountId,
      )) {
      if (!active()) return;
      try {
        const regions = a.monitors
          ? [...new Set(a.monitors.map((t) => t.region))]
              .map((regionId) => ({ regionId }))
              .filter(
                (r) =>
                  !filter.region ||
                  filter.region === "all" ||
                  r.regionId === filter.region,
              )
          : filter.region && filter.region !== "all"
            ? [{ regionId: filter.region }]
            : await this.gateway.regions(a.id);
        for (const r of regions)
          scopes.push({ accountId: a.id, region: r.regionId });
      } catch (e) {
        if (!active() || !this.store.accounts().some((x) => x.id === a.id))
          continue;
        this.store.put("scope", JSON.stringify([a.id, a.region]), {
          ...this.store.get("scope", JSON.stringify([a.id, a.region])),
          accountId: a.id,
          region: a.region,
          items:
            this.store.get("scope", JSON.stringify([a.id, a.region]))?.items ||
            [],
          error: errorText(e),
          at: 0,
        });
      }
    }
    await mapLimit(scopes, 4, async (t) => {
      if (!active()) return;
      const key = JSON.stringify([t.accountId, t.region]),
        old = this.store.get("scope", key);
      try {
        const a = this.store.account(t.accountId);
        const items = (
            await this.gateway.instances(
              t.accountId,
              t.region,
              a.monitors?.filter((m) => m.region === t.region).map((m) => m.id),
            )
          ).filter(
            (i) =>
              !a.monitors ||
              a.monitors.some((m) => m.id === i.id && m.region === i.region),
          ),
          scope = {
            ...t,
            items: items.map((i) => ({ ...i, statusAt: Date.now() })),
            at: Date.now(),
            statusAt: Date.now(),
            discoveryVersion: randomUUID(),
            usage: old?.usage || {},
          };
        if (!active()) return;
        if (items.length)
          await this.collectUsage(
            scope,
            items.map((i) => i.id),
          );
        if (
          active() &&
          this.store.accounts().some((a) => a.id === t.accountId)
        ) {
          const current = this.store.account(t.accountId);
          scope.items = scope.items.filter(
            (i) =>
              !current.monitors ||
              current.monitors.some(
                (m) => m.region === i.region && m.id === i.id,
              ),
          );
          this.store.put("scope", key, scope);
          this.observeTraffic(scope.items);
        }
      } catch (e) {
        if (
          active() &&
          this.store.accounts().some((a) => a.id === t.accountId)
        ) {
          const latest = this.store.get("scope", key);
          this.store.put("scope", key, {
            ...t,
            ...latest,
            items: latest?.items || [],
            error: errorText(e),
            discoveryError: errorText(e),
            statusAt: 0,
          });
        }
      }
    });
  }
  async refreshTarget(t, { usage = false } = {}) {
    if (this.refreshing) await this.refreshing;
    if (this.closed) throw new Error("服务已关闭");
    const account = this.store.account(t.accountId);
    if (
      account.monitors &&
      !account.monitors.some((m) => m.region === t.region && m.id === t.id)
    )
      throw new Error("此实例未接入监控");
    const key = JSON.stringify([t.accountId, t.region]);
    let scope = this.store.get("scope", key);
    if (!scope) {
      await this.refresh({ accountId: t.accountId, region: t.region });
      if (this.closed) throw new Error("服务已关闭");
      scope = this.store.get("scope", key);
    }
    if (!scope?.items.find((i) => i.id === t.id))
      throw new Error("实例尚未发现或不存在，请刷新列表");
    return this.withStatusRead(t, (accept) =>
      this.readTarget(t, scope, usage, accept),
    );
  }
  async readTarget(t, scope, usage, accept) {
    const status = await this.gateway.status(t);
    if (this.closed) throw new Error("服务已关闭");
    scope = {
      ...scope,
      items: scope.items.map((i) => (i.id === t.id ? { ...i, status } : i)),
      statusAt: Date.now(),
    };
    if (usage) await this.collectUsage(scope, [t.id]);
    if (this.closed) throw new Error("服务已关闭");
    if (!this.store.accounts().some((a) => a.id === t.accountId))
      throw new Error("账号已移除");
    this.writePartial(
      scope,
      { [t.id]: { status, statusAt: scope.statusAt, statusError: undefined } },
      usage ? [t.id] : [],
      {},
      accept,
    );
    const item = this.instance(t);
    if (!item) throw new Error("此实例已移除");
    if (item.statusError || !item.statusAt)
      throw new Error(item.statusError || "云端未返回 ECS 实例状态");
    return item;
  }
  async statusCycle(filter = {}) {
    if (this.refreshing) await this.refreshing;
    if (this.closed) return;
    const cycleCache = new Map();
    await mapLimit(
      this.scopes().filter(
        (s) =>
          (!filter.accountId ||
            filter.accountId === "all" ||
            s.accountId === filter.accountId) &&
          (!filter.region ||
            filter.region === "all" ||
            s.region === filter.region),
      ),
      3,
      (old) =>
        this.withStatusRead(old, async (accept) => {
          if (this.closed) return;
          // Failed initial discovery must remain recoverable on the next due
          // poll even when other regions already contain healthy instances.
          if (!old.items.length) {
            await this.refresh({
              accountId: old.accountId,
              region: old.region,
            });
            return;
          }
          const scope = { ...old };
          const updates = {};
          const metadata = {};
          try {
            const statuses = await this.gateway.statuses(
              scope.accountId,
              scope.region,
              scope.items.map((i) => i.id),
            );
            scope.statusAt = Date.now();
            const byId = new Map(statuses.map((x) => [x.instanceId, x]));
            for (const i of scope.items) {
              const result = byId.get(i.id);
              if (result?.status && !result.error && result.instance)
                metadata[i.id] = result.instance;
              updates[i.id] =
                !result?.status || result.error
                  ? {
                      statusAt: 0,
                      statusError: result?.error || "云端未返回 ECS 实例状态",
                    }
                  : {
                      status: result.status,
                      statusAt: scope.statusAt,
                      statusError: undefined,
                    };
            }
            delete scope.error;
          } catch (e) {
            scope.error = errorText(e);
            scope.statusAt = 0;
            for (const i of scope.items)
              updates[i.id] = { statusAt: 0, statusError: scope.error };
          }
          const ids = scope.items.map((i) => i.id);
          if (this.closed) return;
          if (ids.length) await this.collectUsage(scope, ids, { cycleCache });
          this.writePartial(scope, updates, ids, metadata, accept);
        }),
    );
  }
  readTraffic(t, days) {
    const instance = this.instance(t);
    if (!instance) throw new Error("此实例未添加监控或尚未同步");
    return this.readTrafficForInstance(instance, days);
  }
  readAllTraffic(days) {
    const entries = this.instances().items.map((instance) => ({
      name: instance.name,
      snapshot: this.readTrafficForInstance(instance, days),
    }));
    return aggregateTrafficSnapshots(entries, trafficWindow(days, false));
  }
  readTrafficForInstance(instance, days) {
    const t = {
      accountId: instance.accountId,
      region: instance.region,
      id: instance.id,
    };
    const snapshot = trafficSnapshot(this.store, this.history, instance, days);
    const id = resourceKey(t);
    const key = JSON.stringify([id, days, snapshot.start]);
    const failed = this.store.get("traffic-read-error", id);
    const cooling =
      failed?.source === monitorSource(instance) &&
      failed.retryAt > Date.now() &&
      trafficStateOverlaps(failed, snapshot.start, snapshot.end, true);
    if (!this.closed && !cooling && !this.trafficReads.has(key)) {
      // Return saved bytes before network work. Reuse the same persisted cadence,
      // cooling and in-flight monitor locks as the scheduled background collector.
      const pending = Promise.resolve()
        .then(async () => {
          if (this.closed) return;
          await this.traffic(t, days);
          if (
            !this.closed &&
            failed &&
            isDeepStrictEqual(this.store.get("traffic-read-error", id), failed)
          )
            this.store.remove("traffic-read-error", id);
        })
        .catch((e) => {
          if (this.closed) return;
          const current = this.instance(t);
          if (current && monitorSource(current) === monitorSource(instance))
            this.store.put("traffic-read-error", id, {
              ...t,
              source: monitorSource(instance),
              retryAt: Date.now() + MINUTE,
              at: Date.now(),
              attemptStart: snapshot.start,
              attemptEnd: snapshot.end,
              error: errorText(e),
            });
        })
        .catch(() => console.error("后台流量查询错误未能写入数据库"))
        .finally(() => this.trafficReads.delete(key));
      this.trafficReads.set(key, pending);
    }
    return snapshot;
  }
  async traffic(t, days) {
    if (this.closed) return;
    let instance = this.instance(t);
    if (!instance) throw new Error("此实例未添加监控或尚未同步");
    if (!instance.publicNetwork) {
      if (this.refreshing) await this.refreshing;
      if (this.closed) return;
      if (!this.instance(t)?.publicNetwork)
        await this.refresh({ accountId: t.accountId, region: t.region });
      if (this.closed) return;
      instance = this.instance(t);
      if (!instance?.publicNetwork)
        throw new Error("实例公网类型尚未同步，请稍后重试");
    }
    if (instance.publicNetwork === "eip" && !instance.eipAllocationId)
      throw new Error("EIP 标识尚未同步，请刷新实例后重试");
    const tracked = instance.publicNetwork === "eip" || this.history.has(t);
    const { start, end } = trafficWindow(days, tracked);
    if (tracked) await this.history.sync(t, start, end);
    else if (end > start) await this.syncTraffic(t, start, end);
    if (this.closed) return;
    const latest = this.instance(t);
    if (!latest) throw new Error("实例已移除");
    return trafficSnapshot(this.store, this.history, latest, days);
  }
  async syncTraffic(t, start, end) {
    if (this.closed) return;
    const key = resourceKey(t);
    if (this.trafficSync.has(key)) {
      await this.trafficSync.get(key);
      return this.syncTraffic(t, start, end);
    }
    const instance = this.instance(t);
    if (!instance) throw new Error("实例已移除");
    const source = monitorSource(instance);
    const saved = this.store.get("traffic-sync", key);
    // Do not reuse old ECS zeroes, units or a previous EIP's history after rebinding.
    const previous = saved?.source === source ? saved : undefined;
    const now = Date.now();
    if (
      previous?.retryAt > now &&
      trafficStateOverlaps(previous, start, end, true)
    )
      return previous;
    if (
      !previous?.error &&
      previous?.start <= start &&
      previous.end >= end &&
      now - previous.checkedAt < 300000
    )
      return previous;
    // Completed history is persistent; revisit the latest two hours for delayed data.
    const from =
      previous?.start <= start && previous.end >= start
        ? Math.max(start, Math.min(previous.end, end) - 2 * 3600000)
        : start;
    const run = async () => {
      try {
        const metrics = ["INTERNET_IN", "INTERNET_OUT"];
        const series = await Promise.all(
          metrics.map((metric) =>
            this.gateway.monitor(
              {
                ...t,
                publicNetwork: instance.publicNetwork,
                eipAllocationId: instance.eipAllocationId,
              },
              metric,
              from,
              end,
              3600,
            ),
          ),
        );
        if (this.closed) return;
        const current = this.instance(t);
        if (!current) throw new Error("实例已移除，已丢弃监控查询结果");
        if (monitorSource(current) !== source)
          throw new Error("实例公网配置已变化，已丢弃旧监控结果，请重新查询");
        return this.store.transaction(() => {
          for (let n = 0; n < metrics.length; n++) {
            for (const p of series[n]) {
              const raw =
                p.timestamp ?? p.Timestamp ?? p.time ?? p.TimeStamp ?? p[0];
              const numeric =
                typeof raw === "number" ||
                (typeof raw === "string" && /^\d{10,13}$/.test(raw));
              const at = numeric
                ? +raw < 1e12
                  ? +raw * 1000
                  : +raw
                : Date.parse(raw);
              const value =
                p.value ?? p.Value ?? p.average ?? p.Average ?? p[1];
              if (
                value != null &&
                value !== "" &&
                Number.isFinite(at) &&
                Number.isFinite(+value) &&
                +value >= 0 &&
                at > from &&
                at <= end
              )
                this.store.saveMetric(
                  t,
                  trafficMetric(source, metrics[n]),
                  at,
                  +value,
                );
            }
          }
          const state = {
            ...t,
            source,
            start:
              previous && previous.end >= from
                ? Math.min(previous.start, from)
                : from,
            end,
            checkedAt: Date.now(),
          };
          this.store.put("traffic-sync", key, state);
          return state;
        });
      } catch (e) {
        if (this.closed) return;
        const errorCode = networkErrorCode(e);
        const error = errorText(e)
          .split(/(?:POST|GET) https?:\/\//)[0]
          .trim();
        const state = {
          ...previous,
          ...t,
          source,
          error,
          errorCode,
          errorAt: Date.now(),
          attemptStart: from,
          attemptEnd: end,
          // Transient network failures recover sooner; permission failures stay cooled.
          retryAt: Date.now() + (errorCode ? 60000 : 300000),
        };
        if (this.instance(t) && monitorSource(this.instance(t)) === source) {
          this.store.put("traffic-sync", key, state);
          this.store.audit({
            account: t.accountId,
            action: "traffic-query",
            category: "query",
            target: this.instance(t).name,
            status: "failed",
            detail: error,
            context: {
              api: source.startsWith("eip:")
                ? "DescribeEipMonitorData"
                : "DescribeInstanceMonitorData",
              region: t.region,
              instanceId: t.id,
              start: from,
              end,
              retryAt: state.retryAt,
              errorCode: errorCode || e.code,
            },
          });
        }
        return state;
      }
    };
    const pending = run().finally(() => this.trafficSync.delete(key));
    this.trafficSync.set(key, pending);
    return pending;
  }
}
