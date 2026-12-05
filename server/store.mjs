import {
  defaultNotificationTypes,
  notificationSelection,
} from "../shared/notification-preferences.ts";
import { randomUUID } from "node:crypto";
import { logPreview } from "../shared/log-presentation.ts";
import { actionLabel } from "../shared/actions.ts";
import { Store as BaseStore } from "./base-store.mjs";
import { sortByName } from "../shared/resource-order.ts";
import { zoned } from "../shared/policy.mjs";
import {
  defaultLogRetention,
  logRetentionOptions,
} from "../shared/log-retention.ts";
const retainedLogs = (value) =>
  logRetentionOptions.includes(value) ? value : defaultLogRetention;
export const resourceKey = ({ accountId, region, id }) =>
  JSON.stringify([accountId, region, id]);
const holdMonth = (at = Date.now()) =>
  zoned(new Date(at), "Asia/Shanghai").month;
const validHoldMonth = (value) =>
  typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value);
const timestamp = (value) => {
  const at =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  return new Date(at).getTime();
};
function normalizeHold(old, changes) {
  const next = { ...old, ...changes };
  if (next.hold !== "traffic") {
    delete next.holdMonth;
    delete next.trafficRecoveryCancelled;
  } else {
    const previous = old.hold === "traffic" ? old.holdMonth : undefined;
    next.holdMonth = validHoldMonth(changes.holdMonth)
      ? changes.holdMonth
      : validHoldMonth(previous)
        ? previous
        : holdMonth();
    if (next.holdMonth !== previous) delete next.trafficRecoveryCancelled;
  }
  return next;
}
export const defaultRule = ({ accountId, region, id }) => ({
  accountId,
  region,
  id,
  keepAlive: null,
  paused: false,
  thresholdEnabled: false,
  thresholdPercent: 90,
  thresholdAction: "stop",
  thresholdUnit: "percent",
  thresholdGiB: 180,
  autoRecover: false,
  stoppedMode: "KeepCharging",
  scheduleStopEnabled: true,
  scheduleEnabled: false,
  start: "08:00",
  stop: "23:00",
  timezone: "Asia/Shanghai",
});
export const defaultSettings = () => ({
  keepAliveDefault: true,
  billingEnabled: true,
  checkInterval: 60,
  billingInterval: 3600,
  logRetentionLimit: defaultLogRetention,
  dailyReport: true,
  reportTime: "00:00",
  timezone: "Asia/Shanghai",
  notifications: {
    telegramToken: "",
    telegramChatId: "",
    telegramEnabled: true,
    events: [...defaultNotificationTypes],
    apiBase: "https://api.telegram.org",
  },
});
export class Store extends BaseStore {
  _secretsCache = null;
  #retentionConfig;
  #retentionLimit = defaultLogRetention;
  constructor(dir) {
    super(dir);
    this.dir = dir;
    this.db.function("action_label", { deterministic: true }, actionLabel);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS entities(kind TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS entity_kind ON entities(kind);
      CREATE INDEX IF NOT EXISTS active_jobs ON entities(kind) WHERE
        kind='job' AND json_extract(body,'$.status') IN ('queued','submitted','attention');
      CREATE INDEX IF NOT EXISTS queued_notifications ON entities(kind) WHERE
        kind='outbox' AND json_extract(body,'$.status')='queued';
      CREATE INDEX IF NOT EXISTS metric_range ON entities(
        json_extract(body,'$.accountId'),json_extract(body,'$.region'),json_extract(body,'$.id'),
        json_extract(body,'$.metric'),json_extract(body,'$.at')) WHERE kind='metric';
      CREATE TRIGGER IF NOT EXISTS audit_delete_detail AFTER DELETE ON audit BEGIN
        DELETE FROM entities WHERE kind='log-detail' AND id=OLD.id;
      END;
      CREATE TABLE IF NOT EXISTS traffic_bindings(
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, owner TEXT NOT NULL,
        region TEXT NOT NULL, instance_id TEXT NOT NULL, source TEXT NOT NULL,
        from_at INTEGER NOT NULL, to_at INTEGER, seen_at INTEGER NOT NULL,
        legacy INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS traffic_binding_instance ON traffic_bindings(account_id,region,instance_id,from_at);
      CREATE INDEX IF NOT EXISTS traffic_binding_source ON traffic_bindings(owner,region,source,to_at);
      CREATE TABLE IF NOT EXISTS traffic_samples(
        binding_id TEXT NOT NULL REFERENCES traffic_bindings(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, period INTEGER NOT NULL, in_bytes REAL, out_bytes REAL,
        PRIMARY KEY(binding_id,at,period));`);
    this.migrateTrafficHoldMonths();
  }
  migrateTrafficHoldMonths() {
    // Rules live in the JSON bodies of SQLite entities, not a dedicated rule
    // table. Backfill only missing/invalid fields and preserve them on restart.
    this.transaction(() => {
      const legacy = this.prepare(
        "SELECT id,body FROM entities WHERE kind='rule' AND json_extract(body,'$.hold')='traffic'",
      )
        .all()
        .map(({ id, body }) => ({ key: id, rule: JSON.parse(body) }))
        .filter(({ rule }) => !validHoldMonth(rule.holdMonth));
      if (!legacy.length) return;
      const evidence = new Map(
        legacy.map(({ key }) => [key, { held: [], releasedAt: -Infinity }]),
      );
      const rules = this.list("rule");
      const target = (accountId, region, id) => {
        if (accountId && region)
          return evidence.get(resourceKey({ accountId, region, id }));
        // Older audit rows sometimes omit region or account. Only trust an
        // unambiguous instance match across all stored rules in that case.
        const matches = rules.filter(
          (rule) =>
            (!accountId || rule.accountId === accountId) &&
            (!region || rule.region === region) &&
            rule.id === id,
        );
        return matches.length === 1
          ? evidence.get(resourceKey(matches[0]))
          : undefined;
      };
      const record = (entry, at, held) => {
        const time = timestamp(at);
        if (!entry || !Number.isFinite(time)) return;
        if (held) entry.held.push(time);
        else entry.releasedAt = Math.max(entry.releasedAt, time);
      };
      for (const job of this.list("job")) {
        const hit = target(job.accountId, job.region, job.instanceId);
        if (job.action === "stop" && job.source === "traffic")
          record(hit, job.at, true);
        else if (job.action === "start" && job.status === "success")
          record(hit, job.updatedAt ?? job.at, false);
      }
      for (const row of this.prepare(
        `SELECT a.*, e.body AS detail_body FROM audit a
        LEFT JOIN entities e ON e.kind='log-detail' AND e.id=a.id
        WHERE a.action IN ('traffic-stop','traffic-recovery','monitor-cycle','start') OR a.action LIKE '%-start'`,
      ).all()) {
        const context = JSON.parse(row.detail_body || "{}").context || {};
        if (row.action === "monitor-cycle") {
          // Monitor logs also capture latches triggered while already stopped,
          // where there is no traffic-stop job to recover the date from.
          for (const item of Array.isArray(context.resources)
            ? context.resources
            : [])
            record(
              target(item.accountId, item.region, item.id),
              row.at,
              item.hold === "traffic",
            );
        } else if (row.action === "traffic-recovery") {
          // Older optional same-month auto-recovery could clear a latch even
          // if no subsequent start was performed (e.g. a schedule OFF window).
          if (context.released === true)
            record(
              target(row.account, context.region, context.instanceId),
              row.at,
              false,
            );
        } else {
          const hit = target(row.account, context.region, row.target);
          if (row.action === "traffic-stop") record(hit, row.at, true);
          else if (row.status === "success")
            record(hit, context.completedAt ?? row.at, false);
        }
      }
      for (const { key, rule } of legacy) {
        const { held, releasedAt } = evidence.get(key);
        const first = held.reduce(
          (oldest, at) => (at > releasedAt ? Math.min(oldest, at) : oldest),
          Infinity,
        );
        // The old engine persisted lastCheck and the traffic latch together.
        // It is a conservative upper bound on the original billing month when
        // all trigger records have been pruned. lastAction may instead refer
        // to an unrelated operation and is not sufficient evidence on its own.
        const lastCheck = timestamp(rule.lastCheck);
        const inferred = Number.isFinite(first)
          ? first
          : lastCheck > releasedAt
            ? lastCheck
            : Date.now();
        this.put("rule", key, {
          ...rule,
          holdMonth: holdMonth(inferred),
        });
      }
    });
  }
  get(kind, id) {
    const r = this.prepare(
      "SELECT body FROM entities WHERE kind=? AND id=?",
    ).get(kind, id);
    return r ? JSON.parse(r.body) : null;
  }
  list(kind) {
    return this.prepare("SELECT body FROM entities WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(r.body));
  }
  recent(kind, limit) {
    return this.prepare(
      "SELECT body FROM entities WHERE kind=? ORDER BY rowid DESC LIMIT ?",
    )
      .all(kind, limit)
      .map((r) => JSON.parse(r.body));
  }
  activeJobs() {
    return this.prepare(
      `SELECT body FROM entities WHERE kind='job'
      AND json_extract(body,'$.status') IN ('queued','submitted','attention') ORDER BY rowid`,
    )
      .all()
      .map((row) => JSON.parse(row.body));
  }
  dueNotifications(now) {
    return this.prepare(
      `SELECT body FROM entities WHERE kind='outbox'
      AND json_extract(body,'$.status')='queued' AND json_extract(body,'$.nextAt')<=?
      ORDER BY rowid LIMIT 3`,
    )
      .all(now)
      .map((row) => JSON.parse(row.body));
  }
  put(kind, id, body) {
    this.prepare(
      "INSERT INTO entities VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body",
    ).run(kind, id, JSON.stringify(body));
    this.emit(kind);
    return body;
  }
  invalidateAccountCache() {
    super.invalidateAccountCache();
    this._secretsCache = null;
  }
  accounts() {
    return sortByName(super.accounts());
  }
  remove(kind, id) {
    this.db.prepare("DELETE FROM entities WHERE kind=? AND id=?").run(kind, id);
    this.emit(kind);
  }
  rule(t) {
    return { ...defaultRule(t), ...this.get("rule", resourceKey(t)) };
  }
  saveRule(t, changes) {
    return this.transaction(() => {
      const old = this.rule(t);
      const next = normalizeHold(old, changes);
      if (
        old.hold === "traffic" &&
        next.hold === "traffic" &&
        old.holdMonth < holdMonth()
      ) {
        for (const job of this.activeJobs().filter(
          (job) =>
            job.source === "traffic-recovery" &&
            job.accountId === t.accountId &&
            job.region === t.region &&
            job.instanceId === t.id,
        )) {
          next.trafficRecoveryCancelled = true;
          // A queued/rejected write has not reached ECS and can be cancelled
          // in the same transaction as the user's rule change. A submitted
          // or uncertain write must still be reconciled, but cannot clear hold.
          if (
            job.id &&
            (job.status === "queued" ||
              (job.status === "attention" && !job.submittedAt))
          ) {
            const detail = "用户已修改规则，取消未提交的跨月恢复开机";
            this.put("job", job.id, {
              ...job,
              status: "failed",
              updatedAt: Date.now(),
              detail,
            });
            if (job.auditId)
              this.updateAudit(job.auditId, {
                status: "failed",
                detail,
                context: { phase: "failed", completedAt: Date.now() },
              });
          }
        }
      }
      return this.put("rule", resourceKey(t), {
        ...next,
        accountId: t.accountId,
        region: t.region,
        id: t.id,
        revision: randomUUID(),
      });
    });
  }
  progress(t, changes) {
    return this.transaction(() =>
      this.put("rule", resourceKey(t), normalizeHold(this.rule(t), changes)),
    );
  }
  settings() {
    const stored = this.config("settings");
    const old = stored ? this.decrypt(stored) : {};
    const defaults = defaultSettings();
    const notifications = Object.fromEntries(
      Object.keys(defaults.notifications).map((k) => [
        k,
        old.notifications?.[k] ?? defaults.notifications[k],
      ]),
    );
    if (Array.isArray(old.notifications?.events))
      notifications.events = notificationSelection(old);
    else if (old.notifications?.mode !== undefined) {
      // Keep legacy preferences until the user saves checkbox selections
      delete notifications.events;
      notifications.mode = old.notifications.mode;
    }
    return {
      ...defaults,
      ...old,
      logRetentionLimit: retainedLogs(old.logRetentionLimit),
      keepAliveDefault: true,
      notifications,
    };
  }
  publicSettings() {
    const s = this.settings();
    const { mode, ...notifications } = s.notifications;
    return {
      ...s,
      notifications: {
        ...notifications,
        events: notificationSelection(s),
        telegramToken: "",
        telegramConfigured: !!s.notifications.telegramToken,
      },
    };
  }
  saveSettings(value) {
    if (Array.isArray(value.notifications.events))
      value = {
        ...value,
        dailyReport: value.notifications.events.includes("daily"),
        notifications: {
          ...value.notifications,
          events: notificationSelection(value),
        },
      };
    this._secretsCache = null;
    this.transaction(() => {
      this.config(
        "settings",
        this.encrypt({
          ...value,
          logRetentionLimit: value.logRetentionLimit ?? this.logLimit(),
          keepAliveDefault: true,
        }),
      );
      if (this.pruneLogs()) this.emit("audit");
      this.emit("settings");
    });
  }
  logLimit() {
    const stored = this.config("settings");
    if (stored !== this.#retentionConfig) {
      this.#retentionLimit = stored
        ? retainedLogs(this.decrypt(stored).logRetentionLimit)
        : defaultLogRetention;
      this.#retentionConfig = stored;
    }
    return this.#retentionLimit;
  }
  _secrets() {
    if (!this._secretsCache) {
      const secrets = this.prepare("SELECT secret FROM accounts")
        .all()
        .flatMap((row) => Object.values(this.decrypt(row.secret)))
        .concat(this.settings().notifications.telegramToken)
        .filter((v) => typeof v === "string" && v.length >= 6);
      this._secretsCache = [...new Set(secrets)].sort(
        (a, b) => b.length - a.length,
      );
    }
    return this._secretsCache;
  }
  redact(value) {
    const secrets = this._secrets();
    const walk = (v, key = "") => {
      if (/secret|token|password|authorization|accessKeyId/i.test(key))
        return "[已隐藏]";
      if (typeof v === "string")
        return secrets.reduce(
          (text, secret) => text.split(secret).join("[已隐藏]"),
          v,
        );
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === "object")
        return Object.fromEntries(
          Object.entries(v).map(([k, x]) => [k, walk(x, k)]),
        );
      return v;
    };
    return walk(value);
  }
  audit(entry) {
    const safe = this.redact(entry);
    return super.audit(safe, (id) =>
      this.put("log-detail", id, {
        category:
          safe.category ||
          (/keepalive|traffic|schedule/.test(safe.action)
            ? "automation"
            : /notification/.test(safe.action)
              ? "notification"
              : /billing/.test(safe.action)
                ? "billing"
                : "operation"),
        level: safe.level || (safe.status === "failed" ? "error" : "info"),
        context: safe.context || {},
      }),
    );
  }
  updateAudit(id, entry) {
    const safe = this.redact(entry);
    return this.transaction(() => {
      const changed = super.updateAudit(id, safe);
      if (changed) {
        const old = this.get("log-detail", id) || {};
        this.put("log-detail", id, {
          ...old,
          level:
            safe.level ||
            (safe.status === "failed"
              ? "error"
              : safe.status === "submitted"
                ? "warning"
                : "info"),
          context: { ...old.context, ...safe.context },
        });
      }
      return changed;
    });
  }
  logs() {
    return this.db
      .prepare(
        `SELECT a.*, e.body AS detail_body
         FROM audit a
         LEFT JOIN entities e ON e.kind='log-detail' AND e.id=a.id
         ORDER BY a.at DESC, a.rowid DESC
         LIMIT ?`,
      )
      .all(this.logLimit())
      .map(({ detail_body, ...r }) => ({
        ...r,
        ...(detail_body ? JSON.parse(detail_body) : null),
      }));
  }
  logPage({ page, size, view, level, instance, search }) {
    const filters = [],
      values = [];
    if (view !== "all") {
      const category = "coalesce(json_extract(e.body,'$.category'), '')";
      filters.push(
        view === "checks"
          ? category + " = 'monitor'"
          : category + " != 'monitor'",
      );
    }
    if (level !== "all") {
      filters.push(
        "coalesce(json_extract(e.body,'$.level'), CASE WHEN a.status='failed' THEN 'error' ELSE 'info' END) = ?",
      );
      values.push(level);
    }
    if (instance !== "all") {
      filters.push(
        "(a.target = ? OR EXISTS (SELECT 1 FROM json_each(e.body,'$.context.resources') r WHERE json_extract(r.value,'$.id') = ?))",
      );
      values.push(instance, instance);
    }
    if (search) {
      filters.push(
        "instr(lower(json_array(a.id,a.at,a.account,a.action,action_label(a.action),a.target,a.status,a.detail) || coalesce(e.body,'')), ?) > 0",
      );
      values.push(search.toLowerCase());
    }
    const join =
      " FROM audit a LEFT JOIN entities e ON e.kind='log-detail' AND e.id=a.id";
    const where = filters.length ? " WHERE " + filters.join(" AND ") : "";
    const total = this.db
      .prepare(
        "SELECT count(*) AS n" +
          (filters.length ? join + where : " FROM audit"),
      )
      .get(...values).n;
    const active = Math.min(page, Math.max(0, Math.ceil(total / size) - 1));
    const items = this.db
      .prepare(
        "SELECT a.*, e.body AS detail_body" +
          join +
          where +
          " ORDER BY a.at DESC, a.rowid DESC LIMIT ? OFFSET ?",
      )
      .all(...values, size, active * size)
      .map(({ detail_body, ...row }) =>
        logPreview({ ...row, ...JSON.parse(detail_body || "{}") }, instance),
      );
    return { items, total, page: active };
  }
  logDetail(id) {
    const row = this.db.prepare("SELECT * FROM audit WHERE id=?").get(id);
    return row ? { ...row, ...this.get("log-detail", id) } : null;
  }
  clearLogs() {
    return this.transaction(() => {
      this.db.exec("DELETE FROM entities WHERE kind='log-detail'");
      return super.clearLogs();
    });
  }
  deleteAccount(id) {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM traffic_bindings WHERE account_id=?")
        .run(id);
      super.deleteAccount(id);
      this.db
        .prepare(
          "DELETE FROM entities WHERE json_extract(body,'$.accountId')=?",
        )
        .run(id);
      this.emit("accounts");
    });
  }
  saveMetric(t, metric, at, value) {
    this.prepare("INSERT OR REPLACE INTO entities VALUES(?,?,?)").run(
      "metric",
      JSON.stringify([resourceKey(t), metric, at]),
      JSON.stringify({ ...t, metric, at, value }),
    );
  }
  metrics(t, metric, start, end) {
    return this.prepare(
      "SELECT body FROM entities WHERE kind='metric' AND json_extract(body,'$.accountId')=? AND json_extract(body,'$.region')=? AND json_extract(body,'$.id')=? AND json_extract(body,'$.metric')=? AND json_extract(body,'$.at')>? AND json_extract(body,'$.at')<=? ORDER BY json_extract(body,'$.at')",
    )
      .all(t.accountId, t.region, t.id, metric, start, end)
      .map((r) => JSON.parse(r.body));
  }
  prune() {
    const cutoff = Date.now() - 93 * 86400000;
    this.transaction(() => {
      this.db.prepare("DELETE FROM traffic_samples WHERE at<?").run(cutoff);
      this.db.prepare("DELETE FROM traffic_bindings WHERE to_at<?").run(cutoff);
      this.db.exec(`DELETE FROM entities
        WHERE kind IN ('traffic-binding-sync','traffic-binding-error','traffic-binding-unavailable')
          AND CASE WHEN kind='traffic-binding-sync' THEN json_extract(id,'$[0]') ELSE id END
              NOT IN (SELECT id FROM traffic_bindings);
        DELETE FROM entities WHERE kind='log-detail' AND id NOT IN (SELECT id FROM audit)`);
      this.db
        .prepare(
          "DELETE FROM entities WHERE kind='metric' AND json_extract(body,'$.at')<?",
        )
        .run(cutoff);
    });
  }
}
