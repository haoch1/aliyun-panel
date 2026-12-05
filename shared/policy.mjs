// Reuse ICU formatters across polling, billing and DST compensation checks.
const formatters = new Map();
function timeFormatters(timezone) {
  let hit = formatters.get(timezone);
  if (hit) formatters.delete(timezone);
  else
    hit = {
      date: new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
      clock: new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
    };
  formatters.set(timezone, hit);
  if (formatters.size > 32) formatters.delete(formatters.keys().next().value);
  return hit;
}
export function zoned(now, timezone) {
  const p = Object.fromEntries(
    timeFormatters(timezone)
      .date.formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    clock: `${p.hour}:${p.minute}`,
    month: `${p.year}-${p.month}`,
  };
}
export const inWindow = (clock, start, stop) =>
  start < stop
    ? clock >= start && clock < stop
    : clock >= start || clock < stop;
const minutes = (clock) => +clock.slice(0, 2) * 60 + +clock.slice(3);
const previousDate = (date) =>
  new Date(Date.parse(date + "T00:00:00Z") - 86400000)
    .toISOString()
    .slice(0, 10);

function crossedClock(before, after, clock) {
  if (after.clock === clock) return after.date;
  const date = clock < after.clock ? after.date : before.date;
  const target = date + "T" + clock;
  if (
    before.date + "T" + before.clock < target &&
    target <= after.date + "T" + after.clock
  )
    return date;
}
export function clockDueDate(
  now,
  timezone,
  clock,
  local = zoned(now, timezone),
) {
  if (local.clock === clock) return local.date;
  const at = Number(now);
  let before = zoned(at - 10 * 60000, timezone);
  if ((minutes(local.clock) - minutes(before.clock) + 1440) % 1440 === 10)
    return crossedClock(before, local, clock);
  // Real minutes on either side of a DST jump may be skipped or repeated.
  for (let ago = 9; ago >= 0; ago--) {
    const after = ago === 0 ? local : zoned(at - ago * 60000, timezone);
    const due = crossedClock(before, after, clock);
    if (due) return due;
    before = after;
  }
}
export function clockDue(now, timezone, clock) {
  return clockDueDate(now, timezone, clock) !== undefined;
}
export function schedule(rule, now) {
  const local = zoned(now, rule.timezone);
  const allowed =
    !rule.scheduleEnabled ||
    rule.scheduleStopEnabled === false ||
    inWindow(local.clock, rule.start, rule.stop);
  const dueDate =
    rule.scheduleEnabled && clockDueDate(now, rule.timezone, rule.start, local);
  const startDue = !!dueDate;
  const cycleDate =
    rule.scheduleStopEnabled !== false &&
    rule.start > rule.stop &&
    local.clock < rule.start
      ? previousDate(local.date)
      : dueDate || local.date;
  const key = cycleDate + ":" + rule.start;
  return {
    ...local,
    allowed,
    startDue,
    key,
    token: JSON.stringify([
      rule.timezone,
      rule.start,
      rule.stop,
      rule.scheduleStopEnabled !== false,
      allowed,
      key,
    ]),
    startPending:
      !!rule.scheduleEnabled &&
      allowed &&
      rule.lastSchedule !== key &&
      (rule.scheduleStopEnabled !== false || startDue),
  };
}
export function usageOver(rule, usage, now = Date.now()) {
  if (!rule.thresholdEnabled) return { valid: true, over: false };
  const valid =
    !!usage &&
    !usage.error &&
    usage.quota === "finite" &&
    Number.isFinite(usage.used) &&
    usage.used >= 0 &&
    Number.isFinite(usage.total) &&
    usage.total > 0 &&
    now - usage.at >= 0 &&
    now - usage.at <= 300000 &&
    zoned(new Date(usage.at), "Asia/Shanghai").month ===
      zoned(new Date(now), "Asia/Shanghai").month;
  return {
    valid,
    over:
      valid &&
      (rule.thresholdUnit === "gib"
        ? usage.used >= rule.thresholdGiB * 1024 ** 3
        : (usage.used / usage.total) * 100 >= rule.thresholdPercent),
  };
}
export function thresholdTransition(previous, rule, usage, now = Date.now()) {
  const traffic = usageOver(rule, usage, now);
  const old = previous || { active: false, sequence: 0 };
  if (!rule.thresholdEnabled) return { state: { ...old, active: false } };
  if (!traffic.valid) return { state: old };
  const month = zoned(new Date(now), "Asia/Shanghai").month;
  const configuration = JSON.stringify([
    rule.thresholdUnit,
    rule.thresholdPercent,
    rule.thresholdGiB,
    rule.thresholdAction,
  ]);
  const crossing =
    traffic.over &&
    (!old.active || old.month !== month || old.configuration !== configuration);
  return {
    state: {
      active: traffic.over,
      month,
      configuration,
      sequence: (old.sequence || 0) + (crossing ? 1 : 0),
    },
    event: crossing
      ? "threshold"
      : old.active && !traffic.over
        ? "recovery"
        : undefined,
  };
}
export function decide(
  instance,
  rule,
  settings,
  { now = Date.now(), busy = false, statusFresh = true } = {},
) {
  const time = schedule(rule, new Date(now)),
    traffic = usageOver(rule, instance.usage, now),
    keep = rule.keepAlive ?? settings.keepAliveDefault;
  if (instance.locked) return { reason: "实例被云端锁定，禁止自动操作" };
  if (rule.paused) return { reason: "自动化已暂停" };
  if (!statusFresh) return { reason: "实例状态查询失败，等待更新" };
  if (["Disabled", "Unknown"].includes(instance.status) || !instance.status)
    return { reason: "实例不可用" };
  if (instance.expires && new Date(instance.expires).getTime() <= now)
    return { reason: "实例已到期，保活暂停" };
  if (
    busy ||
    ["Pending", "Starting", "Stopping", "Resetting", "Upgrading"].includes(
      instance.status,
    )
  )
    return { reason: "正在处理实例操作" };
  if (rule.hold === "traffic") {
    // Traffic is billed in Beijing time, independently of the schedule's
    // timezone. Missing/invalid legacy metadata must not unlock a hold.
    const month = zoned(new Date(now), "Asia/Shanghai").month;
    const rolledOver =
      typeof rule.holdMonth === "string" &&
      /^\d{4}-(?:0[1-9]|1[0-2])$/.test(rule.holdMonth) &&
      month > rule.holdMonth;
    const safe = rule.thresholdEnabled && traffic.valid && !traffic.over;
    if (rolledOver && safe && !rule.trafficRecoveryCancelled) {
      if (!time.allowed)
        return {
          releaseTraffic: true,
          reason: "新账月流量已确认安全，解除熔断，等待定时开机窗口",
          action: instance.status === "Running" ? "stop" : undefined,
          source: "schedule",
        };
      if (instance.status === "Stopped")
        return {
          releaseTraffic: true,
          reason: "新账月流量已确认安全，准备跨月恢复开机",
          action: "start",
          source: "traffic-recovery",
          ...(rule.scheduleEnabled ? { scheduleKey: time.key } : {}),
        };
      if (instance.status === "Running")
        return {
          releaseTraffic: true,
          reason: "新账月流量已确认安全，实例已运行，解除熔断",
        };
    }
    if (rolledOver && traffic.over)
      // A new billing month may itself already be over the configured
      // limit. Renew its latch; a later dip cannot unlock this new month.
      return {
        reason: "新账月已达到流量阈值，继续保持熔断",
        latch: true,
        notify: true,
        action: instance.status === "Running" ? "stop" : undefined,
        source: "traffic",
      };
    return {
      reason: rule.trafficRecoveryCancelled
        ? "流量保护恢复已因人工修改取消，等待手动恢复"
        : rolledOver
          ? "等待确认新账月流量安全后自动恢复"
          : "当月流量保护已触发，等待新账月自动恢复",
      // Don't stop a running instance solely on last month's traffic when
      // current-month usage has not been verified yet.
      action:
        instance.status === "Running" && (!rolledOver || traffic.over)
          ? "stop"
          : undefined,
      source: "traffic",
    };
  }
  if (traffic.over)
    return {
      reason:
        rule.thresholdAction === "stop"
          ? "达到流量阈值"
          : "达到阈值，仅告警，禁止自动开机",
      notify: true,
      ...(rule.thresholdAction === "stop" &&
      rule.hold !== "manual" &&
      instance.status === "Running"
        ? { latch: true }
        : {}),
      action:
        rule.thresholdAction === "stop" && instance.status === "Running"
          ? "stop"
          : undefined,
      source: "traffic",
    };
  if (!time.allowed)
    return {
      reason: "当前处于定时停机时段",
      action: instance.status === "Running" ? "stop" : undefined,
      source: "schedule",
    };
  if (rule.hold === "manual") return { reason: "手动停机，禁止自动启动" };
  if (!traffic.valid) return { reason: "CDT 流量不可用，禁止自动开机" };
  if (instance.status === "Stopped" && (keep || time.startPending))
    return {
      reason: time.startPending ? "准备定时开机" : "意外停止，准备保活启动",
      action: "start",
      source: time.startPending ? "schedule" : "keepalive",
      ...(time.startPending ? { scheduleKey: time.key } : {}),
    };
  return {
    reason: keep
      ? "保活已启用"
      : rule.scheduleEnabled
        ? "定时开关机已启用"
        : "保活未启用",
  };
}
const upcoming = new Map();
export function nextSchedule(rule, now) {
  if (!rule.scheduleEnabled) return undefined;
  const startOnly = rule.scheduleStopEnabled === false;
  const key = JSON.stringify([
    rule.timezone,
    rule.start,
    rule.stop,
    startOnly,
    startOnly ? rule.lastSchedule : undefined,
  ]);
  const base = Math.floor(now.getTime() / 60000) * 60000;
  const cached = upcoming.get(key);
  if (cached && base >= cached.from && base < cached.until)
    return { ...cached.value };
  const current = schedule(rule, now);
  // Search real minutes so DST gaps and repeated local hours remain accurate.
  const formatter = timeFormatters(rule.timezone).clock;
  let previousMinute = minutes(current.clock);
  for (let minute = 1; minute <= 60 * 49; minute++) {
    const at = base + minute * 60000;
    const clock = formatter.format(at);
    const allowed = inWindow(clock, rule.start, rule.stop);
    const localMinute = minutes(clock);
    if (startOnly) {
      const jumped = localMinute !== (previousMinute + 1) % 1440;
      previousMinute = localMinute;
      if (clock !== rule.start && !jumped) continue;
      const after = zoned(at, rule.timezone);
      const due =
        clock === rule.start
          ? after.date
          : crossedClock(zoned(at - 60000, rule.timezone), after, rule.start);
      if (!due || due + ":" + rule.start === rule.lastSchedule) continue;
    } else if (allowed === current.allowed) continue;
    const value = {
      allowed: current.allowed,
      nextAction: startOnly || allowed ? "start" : "stop",
      nextAt: new Date(at).toISOString(),
    };
    if (upcoming.size >= 128 && !upcoming.has(key))
      upcoming.delete(upcoming.keys().next().value);
    upcoming.set(key, { from: base, until: at, value });
    return { ...value };
  }
  return undefined;
}
