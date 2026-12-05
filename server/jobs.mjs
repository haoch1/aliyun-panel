import { randomUUID } from "node:crypto";
import { errorText } from "./aliyun.mjs";
import { decide, usageOver, schedule, zoned } from "./policy.mjs";
import { operationTitle } from "../shared/notifications.ts";
import { resourceKey } from "./store.mjs";
export class Jobs {
  constructor(store, gateway, service, notify) {
    Object.assign(this, { store, gateway, service, notify });
    this.running = new Set();
  }
  public(j) {
    const { secretPayload, secretResult, ...safe } = j;
    return { ...safe, hasResult: !!secretResult };
  }
  busy(t) {
    return this.store
      .activeJobs()
      .find(
        (j) =>
          j.accountId === t.accountId &&
          j.region === t.region &&
          j.instanceId === t.id,
      );
  }
  controlBackoff(t) {
    const state = this.store.get("health", "control:" + resourceKey(t));
    return state?.retryAt > Date.now() ? state : undefined;
  }
  enqueue(t, action, source, payload = {}) {
    return this.store.transaction(() =>
      this.enqueueAtomic(t, action, source, payload),
    );
  }
  enqueueAtomic(t, action, source, payload = {}) {
    if (!["start", "stop"].includes(action)) throw new Error("此功能已移除");
    if (source !== "manual" && this.controlBackoff(t))
      throw new Error("云端权限或安全限制，等待冷却后按当前规则重试");
    const id = randomUUID();
    const active = this.store
      .activeJobs()
      .filter(
        (j) =>
          j.accountId === t.accountId &&
          j.region === t.region &&
          j.instanceId === t.id,
      );
    if (
      active.length &&
      !(
        source === "manual" &&
        action === "stop" &&
        active.length === 1 &&
        active[0].source === "traffic-recovery" &&
        active[0].id === payload.afterRecovery
      )
    ) {
      const e = new Error("该实例有未完成操作，请先查看操作进度");
      e.status = 409;
      throw e;
    }
    const at = Date.now();
    const auditId = this.store.audit({
      account: t.accountId,
      action: source + "-" + action,
      target: t.id,
      status: "submitted",
      detail:
        source === "traffic-recovery"
          ? "新账月流量安全，等待恢复开机"
          : "等待提交",
      category: source === "manual" ? "operation" : "automation",
      context: {
        source,
        region: t.region,
        instanceName: this.service.instance(t)?.name,
        accountName: this.store.account(t.accountId).name,
        jobId: id,
        phase: "queued",
        rule: this.store.rule(t),
        stoppedMode:
          action === "stop" ? payload.stoppedMode || "KeepCharging" : undefined,
        before: this.service.instance(t)?.status,
        ...(source === "traffic-recovery"
          ? {
              holdMonth: payload.holdMonth,
              recoveryMonth: payload.recoveryMonth,
            }
          : {}),
      },
    });
    const job = {
      id,
      accountId: t.accountId,
      region: t.region,
      instanceId: t.id,
      action,
      source,
      status: "queued",
      at,
      updatedAt: at,
      clientToken: id,
      auditId,
      secretPayload: this.store.encrypt(payload),
    };
    this.store.put("job", id, job);
    return this.public(job);
  }
  finish(j, status, detail, result, notify = true) {
    return this.store.transaction(() =>
      this.finishAtomic(j, status, detail, result, notify),
    );
  }
  sameAttempt(j) {
    const latest = this.store.get("job", j.id);
    return (
      latest?.status === j.status &&
      (latest.recoveryAttempts || 0) === (j.recoveryAttempts || 0)
    );
  }
  finishAtomic(j, status, detail, result, notify) {
    // A late preflight must not restore a removed job or overwrite a newer claim.
    if (!this.sameAttempt(j)) return;
    j = {
      ...j,
      status,
      updatedAt: Date.now(),
      detail,
      ...(result ? { result } : {}),
    };
    this.store.put("job", j.id, j);
    this.store.updateAudit(j.auditId, {
      status: status === "attention" ? "submitted" : status,
      detail,
      context: {
        phase: status,
        completedAt: Date.now(),
        requestId: j.requestId,
        expected: j.action === "start" ? "Running" : "Stopped",
        actual: this.service.instance({
          accountId: j.accountId,
          region: j.region,
          id: j.instanceId,
        })?.status,
      },
    });
    if (notify && ["success", "failed", "attention"].includes(status))
      this.notify.event(
        "job:" + j.id + ":" + status,
        operationTitle(j.source, j.action),
        detail,
        {
          level: status === "success" ? "info" : "error",
          instance: {
            region: j.region,
            usage: ["traffic", "traffic-recovery"].includes(j.source)
              ? this.service.instance({
                  accountId: j.accountId,
                  region: j.region,
                  id: j.instanceId,
                })?.usage
              : undefined,
            name:
              this.service.instance({
                accountId: j.accountId,
                region: j.region,
                id: j.instanceId,
              })?.name || j.instanceId,
          },
        },
      );
    return j;
  }
  releaseTraffic(t, rule, i, reason, notify = true) {
    // Called in the same transaction as the decision or successful job completion.
    const month = zoned(Date.now(), "Asia/Shanghai").month;
    this.store.progress(t, { hold: undefined, reason });
    this.store.audit({
      account: t.accountId,
      action: "traffic-recovery",
      category: "automation",
      target: t.id,
      detail: reason,
      context: {
        instanceId: t.id,
        instanceName: i.name,
        region: t.region,
        usage: i.usage,
        holdMonth: rule.holdMonth,
        recoveryMonth: month,
        released: true,
      },
    });
    if (notify)
      this.notify.event(
        "traffic-recovery:" + resourceKey(t) + ":" + month,
        "流量保护恢复",
        reason,
        { instance: { name: i.name, region: t.region, usage: i.usage } },
      );
  }
  retryRecovery(j, detail) {
    return this.store.transaction(() => {
      if (!this.sameAttempt(j)) return;
      const rule = this.store.rule({
        accountId: j.accountId,
        region: j.region,
        id: j.instanceId,
      });
      if (
        rule.hold !== "traffic" ||
        rule.trafficRecoveryCancelled ||
        rule.paused ||
        this.store.decrypt(j.secretPayload).revision !== rule.revision
      )
        return this.finish(j, "failed", "用户已修改规则，取消跨月恢复重试");
      const attempts = (j.recoveryAttempts || 0) + 1;
      if (attempts >= 5) {
        // These failures definitively did not start the instance. A manual
        // operation can supersede this exhausted job without racing a write.
        return this.finish(
          { ...j, submittedAt: undefined },
          "attention",
          detail + "；跨月恢复已达到重试上限，需人工核对",
        );
      }
      const nextPollAt = Math.max(
        Date.now() + 60000 * 2 ** (attempts - 1),
        this.controlBackoff({
          accountId: j.accountId,
          region: j.region,
          id: j.instanceId,
        })?.retryAt || 0,
      );
      this.store.put("job", j.id, {
        ...j,
        status: "queued",
        submittedAt: undefined,
        recoveryAttempts: attempts,
        nextPollAt,
        updatedAt: Date.now(),
        detail,
      });
      this.store.updateAudit(j.auditId, {
        status: "submitted",
        detail: detail + "；稍后重试跨月恢复开机",
        context: { phase: "queued", attempts, nextPollAt },
      });
    });
  }
  async manual(
    t,
    action,
    { override = false, stoppedMode = "KeepCharging" } = {},
  ) {
    const pending = this.busy(t);
    const canReplace = (job) =>
      job?.source === "traffic-recovery" &&
      (job.status === "queued" ||
        (job.status === "attention" && !job.submittedAt));
    if (
      pending &&
      !(
        pending.source === "traffic-recovery" &&
        (action === "stop" || canReplace(pending))
      )
    )
      throw Object.assign(new Error("实例有未完成操作，请先核对"), {
        status: 409,
      });
    // Persist a manual stop immediately if it is superseding recovery. The
    // pending recovery already establishes the target; the stop job performs
    // its own fresh cloud preflight. Awaiting one here could allow a queued
    // automatic start to win while the user's stop is waiting on the network.
    if (action === "stop" && pending?.source === "traffic-recovery")
      return this.store.transaction(() => this.manualStop(t, stoppedMode));
    const normalized = action === "resume" ? "start" : action;
    const i = await this.service.refreshTarget(t, {
      usage: normalized === "start" && this.store.rule(t).thresholdEnabled,
    });
    if (normalized === "start") {
      const rule = this.store.rule(t),
        traffic = usageOver(rule, i.usage);
      if (
        (!traffic.valid ||
          traffic.over ||
          !schedule(rule, new Date()).allowed ||
          (rule.hold === "traffic" && action !== "resume")) &&
        !override
      )
        throw Object.assign(
          new Error("流量保护或定时规则禁止开机；请先修改流量保护或定时设置"),
          { status: 409 },
        );
      if (i.expires && Date.parse(i.expires) <= Date.now())
        throw new Error("实例已到期，无法保活或开机");
    }
    return this.store.transaction(() => {
      if (normalized === "start" && canReplace(this.busy(t)))
        this.finish(
          this.busy(t),
          "failed",
          "用户手动开机，取消尚未提交的跨月恢复开机",
          undefined,
          false,
        );
      if (action === "stop") return this.manualStop(t, stoppedMode);
      if (normalized === "start" && override)
        this.store.saveRule(t, { paused: true });
      return this.enqueue(t, normalized, "manual", {
        resume: action === "resume",
        override,
        stoppedMode,
      });
    });
  }
  manualStop(t, stoppedMode) {
    this.store.saveRule(t, {
      hold: "manual",
      reason: "手动停机，禁止自动启动",
    });
    const busy = this.busy(t);
    if (busy?.source === "traffic-recovery") {
      if (
        busy.status === "queued" ||
        (busy.status === "attention" && !busy.submittedAt)
      )
        this.finish(
          busy,
          "failed",
          "用户手动停机，取消尚未提交的跨月恢复开机",
          undefined,
          false,
        );
      else {
        // The cloud may already be starting the instance. Reconcile that claim
        // before dispatching the user's opposing write.
        return this.enqueueAtomic(t, "stop", "manual", {
          stoppedMode,
          afterRecovery: busy.id,
        });
      }
    }
    return this.enqueueAtomic(t, "stop", "manual", { stoppedMode });
  }
  async tick() {
    const available = 3 - this.running.size;
    if (available <= 0 || this.store.closed) return;
    const jobs = this.store
      .activeJobs()
      .filter(
        (j) =>
          ["queued", "submitted"].includes(j.status) &&
          !this.running.has(j.id) &&
          (j.nextPollAt || 0) <= Date.now(),
      )
      .sort((a, b) => (a.nextPollAt || 0) - (b.nextPollAt || 0));
    for (const job of jobs.slice(0, available)) {
      this.running.add(job.id);
      this.run(job)
        .catch((e) => {
          if (this.store.closed) return;
          const latest = this.store.get("job", job.id);
          if (!latest || !["queued", "submitted"].includes(latest.status))
            return;
          if (Date.now() - (latest.submittedAt || latest.at) < 600000)
            this.store.put("job", job.id, {
              ...latest,
              detail: "状态查询失败，稍后继续核对：" + errorText(e),
              nextPollAt: Date.now() + 15000,
            });
          else this.finish(latest, "attention", errorText(e));
        })
        .finally(() => {
          this.running.delete(job.id);
          if (this.store.closed) return;
          const latest = this.store.get("job", job.id);
          if (latest?.status === "submitted")
            this.store.put("job", job.id, {
              ...latest,
              nextPollAt: Math.max(latest.nextPollAt || 0, Date.now() + 5000),
            });
        })
        .catch((e) => console.error("操作进度保存失败", errorText(e)));
    }
  }
  async run(j) {
    const current = () => !this.store.closed && this.sameAttempt(j);
    if (!current() || !["queued", "submitted"].includes(j.status)) return;
    const t = { accountId: j.accountId, region: j.region, id: j.instanceId };
    if (!this.store.accounts().some((a) => a.id === t.accountId))
      return this.finish(j, "failed", "账号已移除");
    if (!["start", "stop"].includes(j.action))
      return this.finish(j, "failed", "此功能已移除，未执行云端操作");
    const payload = this.store.decrypt(j.secretPayload);
    const recovery = j.source === "traffic-recovery";
    if (payload.afterRecovery) {
      const previous = this.store.get("job", payload.afterRecovery);
      if (previous && ["queued", "submitted"].includes(previous.status)) return;
      if (previous?.status === "attention") {
        // Tracking exhausted: never repeat the uncertain start. A user's
        // requested stop can proceed after a fresh stable cloud status, rather
        // than waiting indefinitely behind the old automatic action.
        const state = await this.service.refreshTarget(t);
        if (!current() || !["Running", "Stopped"].includes(state.status))
          return;
        const ready = this.store.transaction(() => {
          if (!current() || this.store.rule(t).hold !== "manual") return false;
          if (!this.sameAttempt(previous)) return false;
          this.finish(
            previous,
            "failed",
            "跨月开机结果未确认，按用户手动停机终止恢复，请核对云端状态",
            undefined,
            false,
          );
          return true;
        });
        if (!ready) return;
      }
    }
    if (j.status === "queued") {
      let writeAttempted = false;
      try {
        if (j.source !== "manual" && !recovery) {
          const first = await this.service.refreshTarget(t, {
            usage: this.store.rule(t).thresholdEnabled,
          });
          if (!current()) return;
          const rule = this.store.rule(t);
          if (
            payload.revision !== rule.revision ||
            decide(first, rule, this.store.settings()).action !== j.action
          )
            return this.finish(j, "failed", "规则已改变，取消未提交动作");
        }
        const i = await this.service.refreshTarget(t, {
          usage: j.action === "start" && this.store.rule(t).thresholdEnabled,
        });
        if (!current()) return;
        const rule = this.store.rule(t);
        if (
          j.source === "manual" &&
          j.action === "start" &&
          !payload.override
        ) {
          const traffic = usageOver(rule, i.usage);
          if (
            !traffic.valid ||
            traffic.over ||
            !schedule(rule, new Date()).allowed ||
            (rule.hold === "traffic" && !payload.resume)
          )
            return this.finish(j, "failed", "当前保护规则禁止启动，请重新确认");
        }
        if (recovery) {
          const d = decide(i, rule, this.store.settings(), {
            statusFresh:
              !!i.statusAt && Date.now() - i.statusAt < 70000 && !i.statusError,
          });
          if (
            payload.revision !== rule.revision ||
            rule.hold !== "traffic" ||
            rule.holdMonth !== payload.holdMonth ||
            rule.paused ||
            rule.trafficRecoveryCancelled
          )
            return this.finish(
              j,
              "failed",
              "规则或人工操作已改变，取消跨月恢复开机",
              undefined,
              false,
            );
          if (!d.releaseTraffic) {
            if (d.latch) {
              return this.store.transaction(() => {
                if (!current() || this.store.rule(t).revision !== rule.revision)
                  return;
                this.store.progress(t, {
                  holdMonth: zoned(Date.now(), "Asia/Shanghai").month,
                  reason: d.reason,
                });
                return this.finish(
                  j,
                  "failed",
                  "新账月流量达到阈值，继续流量保护",
                );
              });
            }
            return this.retryRecovery(j, d.reason);
          }
          if (d.action !== "start") {
            return this.store.transaction(() => {
              if (!current() || this.store.rule(t).revision !== rule.revision)
                return;
              const reason =
                i.status === "Running"
                  ? "新账月流量安全，实例已运行，解除流量保护"
                  : "新账月流量安全，解除流量保护，等待定时开机窗口";
              this.releaseTraffic(t, rule, i, reason);
              return this.finish(j, "success", reason, undefined, false);
            });
          }
        }
        if (
          j.source !== "manual" &&
          !recovery &&
          (payload.revision !== rule.revision ||
            decide(i, rule, this.store.settings()).action !== j.action)
        )
          return this.finish(j, "failed", "提交前规则已改变，取消动作");

        // Persist the claim immediately before dispatch. A restarted worker only reconciles a claimed job.
        const now = Date.now();
        const claimed = this.store.transaction(() => {
          if (
            !current() ||
            (j.source !== "manual" &&
              this.store.rule(t).revision !== payload.revision)
          )
            return false;
          j = { ...j, status: "submitted", submittedAt: now, updatedAt: now };
          this.store.put("job", j.id, j);
          return true;
        });
        if (!claimed) return;
        const expected = j.action === "start" ? "Running" : "Stopped";
        let b;
        if (i.status !== expected) {
          writeAttempted = true;
          b = await this.gateway.control(t, j.action, j.clientToken, {
            stoppedMode: payload.stoppedMode || "KeepCharging",
          });
          if (!current()) return;
        }
        this.store.transaction(() => {
          if (!current()) return;
          j.requestId = b?.requestId;
          this.store.put("job", j.id, j);
          this.store.updateAudit(j.auditId, {
            status: "submitted",
            detail: "请求已提交，正在核对实例状态",
            context: {
              phase: "submitted",
              requestId: j.requestId,
              submittedAt: j.submittedAt,
            },
          });
        });
      } catch (e) {
        if (!current()) return;
        let backoff = false;
        if (
          j.source !== "manual" &&
          /AccessDenied|Forbidden|Unauthorized|NoPermission|InvalidAccessKey|SignatureDoesNotMatch|LockedForSecurity/i.test(
            e.code || "",
          )
        ) {
          backoff = true;
          this.store.put("health", "control:" + resourceKey(t), {
            code: e.code,
            at: Date.now(),
            retryAt: Date.now() + 300000,
          });
          this.store.progress(t, {
            reason: "云端权限或安全限制，5 分钟后按当前规则重试",
          });
        }
        const rejected =
          /^(?:Forbidden|AccessDenied|Unauthorized|NoPermission|Invalid|Incorrect|Missing|OperationDenied|Insufficient|Unsupported|SignatureDoesNotMatch|LockedForSecurity)/i.test(
            e.code || "",
          );
        const uncertain = writeAttempted && !rejected;
        if (recovery) {
          // ECS StartInstance has no ClientToken. Retry only requests known not
          // to have reached/been accepted by ECS; ambiguous writes reconcile.
          const safelyRetryable =
            !writeAttempted ||
            /^(?:Throttl|RequestLimit|TooManyRequests|ServiceBusy|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)/i.test(
              e.code || "",
            );
          if (safelyRetryable || rejected)
            return this.retryRecovery(j, errorText(e));
          this.store.transaction(() => {
            if (!current()) return;
            const detail = errorText(e) + "；提交结果未知，自动核对云端状态";
            this.store.put("job", j.id, {
              ...j,
              detail,
              nextPollAt: Date.now() + 15000,
            });
            this.store.updateAudit(j.auditId, {
              status: "submitted",
              detail,
              context: { phase: "submitted" },
            });
          });
          return;
        }
        return this.finish(
          j,
          uncertain ? "attention" : "failed",
          errorText(e) +
            (backoff
              ? "；5 分钟后按当前规则重试"
              : uncertain
                ? "；请核对云端状态"
                : !writeAttempted
                  ? "；未提交开关机请求，可重试"
                  : ""),
        );
      }
    }
    if (Date.now() - (j.submittedAt || j.at) > 600000)
      return this.finish(j, "attention", "超过跟踪时间，请核对云端状态");
    if (["start", "stop"].includes(j.action)) {
      const i = await this.service.refreshTarget(t),
        expected = j.action === "stop" ? "Stopped" : "Running";
      if (!current() || i.status !== expected) return;
      return this.store.transaction(() => {
        if (!current()) return;
        const rule = this.store.rule(t);
        const unchanged =
          j.source === "manual" || payload.revision === rule.revision;
        this.store.remove("health", "control:" + resourceKey(t));
        if (
          recovery &&
          unchanged &&
          rule.hold === "traffic" &&
          !rule.paused &&
          !rule.trafficRecoveryCancelled &&
          rule.holdMonth === payload.holdMonth
        ) {
          this.releaseTraffic(
            t,
            rule,
            i,
            "新账月流量安全，已确认自动恢复开机",
            false,
          );
        }
        this.store.progress(t, {
          lastAction: new Date().toISOString(),
          ...(!recovery && unchanged && j.action === "start"
            ? { hold: undefined }
            : {}),
          ...(payload.resume && unchanged ? { paused: false } : {}),
          ...(payload.scheduleKey && unchanged
            ? { lastSchedule: payload.scheduleKey }
            : {}),
          ...(unchanged
            ? {
                reason: recovery
                  ? "已确认跨月恢复开机"
                  : expected === "Stopped"
                    ? "实例已停止"
                    : "实例运行中",
              }
            : {}),
        });
        return this.finish(
          j,
          "success",
          recovery
            ? "已确认跨月恢复开机"
            : expected === "Stopped"
              ? "已确认实例停止"
              : "已确认实例运行",
        );
      });
    }
  }
}
