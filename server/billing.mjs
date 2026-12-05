import { randomUUID } from "node:crypto";
import { errorText } from "./aliyun.mjs";
import { zoned } from "./policy.mjs";
export const billingCycle = () => zoned(new Date(), "Asia/Shanghai").month;
export const billKey = (accountId, cycle) => JSON.stringify([accountId, cycle]);
const billingError = (error) => {
  const text = errorText(error);
  return /AuthSiteFail|caller site matches|site.*(?:not match|mismatch)/i.test(
    text,
  )
    ? "账号所属站点与账单接口不匹配，请在编辑实例中核对国内站或国际站"
    : text;
};
export const amount = (value) =>
  value == null || value === "" || !Number.isFinite(Number(value))
    ? null
    : Number(value);
export function instanceAmounts(rows) {
  const totals = new Map();
  for (const row of rows) {
    const previous = totals.get(row.instanceID);
    if (previous === null) continue;
    const value = amount(row.pretaxAmount);
    totals.set(row.instanceID, value === null ? null : (previous ?? 0) + value);
  }
  return totals;
}
export function instanceAmount(rows, id) {
  const totals = rows instanceof Map ? rows : instanceAmounts(rows);
  return totals.has(id) ? totals.get(id) : 0;
}
export class BillingService {
  constructor(store, gateway, service, notify) {
    Object.assign(this, { store, gateway, service, notify });
    this.running = new Map();
  }
  view(cycle = billingCycle(), accountId = "all") {
    const accounts = this.store
      .accounts()
      .filter((a) => accountId === "all" || a.id === accountId);
    if (!accounts.length) return { cycle, items: [] };
    const instancesByAccount = Map.groupBy(
      this.service.instances({ accountId }).items,
      (i) => i.accountId,
    );
    const staleBefore =
      Date.now() - this.store.settings().billingInterval * 1000;
    return {
      cycle,
      items: accounts.map((a) => {
        const key = billKey(a.id, cycle);
        const b = this.store.get("billing", key);
        const instances = instancesByAccount.get(a.id) || [];
        const totals = b?.items ? instanceAmounts(b.items) : null;
        return {
          ...b,
          accountId: a.id,
          accountName: a.name,
          site: a.site,
          cycle,
          currency: b?.currency || (a.site === "international" ? "USD" : "CNY"),
          error: b?.error,
          instances: instances.map((i) => ({
            id: i.id,
            name: i.name,
            region: i.region,
            amount: totals ? instanceAmount(totals, i.id) : null,
          })),
          stale: !!b?.error || !b?.at || b.at < staleBefore,
          refreshing: this.running.has(key),
        };
      }),
    };
  }
  async refresh({
    cycle = billingCycle(),
    accountId = "all",
    force = false,
  } = {}) {
    if (this.store.closed) return { cycle, items: [] };
    const accounts = this.store
      .accounts()
      .filter((a) => accountId === "all" || a.id === accountId);
    for (const a of accounts) {
      if (this.store.closed) break;
      await this.refreshAccount(a.id, cycle, force);
    }
    return this.store.closed
      ? { cycle, items: [] }
      : this.view(cycle, accountId);
  }
  accountIfPresent(id) {
    try {
      return this.store.account(id);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }
  async refreshAccount(id, cycle, force) {
    const key = billKey(id, cycle);
    while (this.running.has(key)) {
      if (await this.running.get(key)) return;
      // The joined request was discarded after credentials changed.
    }
    if (this.store.closed) return;
    const old = this.store.get("billing", key);
    if (!force && old) {
      const interval = this.store.settings().billingInterval;
      const ttl = old.error ? Math.min(900, interval) : interval;
      if (Date.now() - old.checkedAt < ttl * 1000) return;
    }
    const account = this.accountIfPresent(id);
    if (!account) return;
    const promise = this.collect(account, cycle, old).finally(() =>
      this.running.delete(key),
    );
    this.running.set(key, promise);
    await promise;
  }
  async collect(a, cycle, old) {
    const startedAt = Date.now();
    const [balanceResult, billResult] = await Promise.allSettled([
      this.gateway.balance(a.id),
      this.gateway.billRows(a.id, cycle),
    ]);
    if (this.store.closed) return;
    // Balance permission failure must not suppress otherwise valid instance bills.
    const b = { ...old, accountId: a.id, cycle, checkedAt: Date.now() };
    const errors = [];
    if (balanceResult.status === "fulfilled") {
      b.balance = balanceResult.value;
      b.balanceAt = Date.now();
    } else errors.push("余额：" + billingError(balanceResult.reason));
    if (billResult.status === "fulfilled") {
      b.items = billResult.value;
      b.at = Date.now();
      b.currency =
        b.items[0]?.currency ||
        b.balance?.currency ||
        (a.site === "international" ? "USD" : "CNY");
    } else errors.push("账单：" + billingError(billResult.reason));
    b.error = errors.join("；") || undefined;
    b.billError =
      billResult.status === "rejected"
        ? billingError(billResult.reason)
        : undefined;
    b.balanceError =
      balanceResult.status === "rejected"
        ? billingError(balanceResult.reason)
        : undefined;
    const current = this.accountIfPresent(a.id);
    if (
      !current ||
      current.site !== a.site ||
      current.credentials.accessKeyId !== a.credentials.accessKeyId ||
      current.credentials.accessKeySecret !== a.credentials.accessKeySecret
    )
      return false;
    this.store.put("billing", billKey(a.id, cycle), b);
    const signature = (value) =>
      (value || "").replace(/[a-f0-9-]{20,}/gi, "...");
    const newError = b.error && signature(b.error) !== signature(old?.error);
    const recovered = !b.error && old?.error;
    if (this.notify && (newError || recovered)) {
      const affected = this.service.instances({ accountId: a.id }).items;
      const instance = affected.length
        ? { name: affected[0].name, region: affected[0].region }
        : undefined;
      const suffix =
        affected.length > 1
          ? `；另有 ${affected.length - 1} 台实例共用此凭据`
          : "";
      if (newError)
        this.notify.event(
          "billing-error:" + randomUUID(),
          "账单查询异常",
          b.error + (old ? "；已保留上次成功数据" : "；暂无可用缓存") + suffix,
          { level: "error", instance },
        );
      else
        this.notify.event(
          "billing-recovery:" + randomUUID(),
          "账单查询恢复",
          "账单与余额已成功刷新" + suffix,
          { instance },
        );
    }
    this.store.audit({
      account: a.id,
      action: "billing-refresh",
      category: "billing",
      status: b.error ? "failed" : "success",
      detail: b.error || "账单与余额查询完成",
      context: {
        accountName: a.name,
        site: a.site,
        cycle,
        durationMs: Date.now() - startedAt,
        balanceStatus:
          balanceResult.status === "fulfilled" ? "success" : "failed",
        billStatus: billResult.status === "fulfilled" ? "success" : "failed",
        balanceAt: b.balanceAt,
        billAt: b.at,
        checkedAt: b.checkedAt,
        currency: b.currency,
        availableAmount: b.balance?.availableAmount,
        rows: b.items?.length,
        retainedCache: !!b.error && !!old,
      },
    });
    return true;
  }
}
