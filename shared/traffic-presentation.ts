export type TrafficDay = {
  date: string;
  inBytes: number | null;
  outBytes: number | null;
  inPoints?: number;
  outPoints?: number;
};

export type TrafficSnapshotLike = {
  items: TrafficDay[];
  errors: string[];
  warnings?: string[];
  start: number;
  end: number;
  timezone: string;
  estimated?: boolean;
  checkedAt?: number;
};

const valid = (value: number | null) =>
  value != null && Number.isFinite(value) && value >= 0 ? value : null;

export function aggregateTrafficSnapshots(
  entries: { name?: string; snapshot: TrafficSnapshotLike }[],
  fallbackWindow: { start: number; end: number },
): TrafficSnapshotLike {
  if (!entries.length) {
    return {
      start: fallbackWindow.start,
      end: fallbackWindow.end,
      timezone: "Asia/Shanghai",
      estimated: true,
      checkedAt: 0,
      items: [],
      errors: [],
      warnings: [],
    };
  }
  const buckets = new Map<
    string,
    {
      date: string;
      inBytes: number | null;
      outBytes: number | null;
      inMissing: boolean;
      outMissing: boolean;
      inPoints: number;
      outPoints: number;
    }
  >();
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const entry of entries) {
    const prefix = entry.name ? `${entry.name}：` : "";
    for (const msg of entry.snapshot.errors || []) {
      errors.push(prefix + msg);
    }
    for (const msg of entry.snapshot.warnings || []) {
      warnings.push(prefix + msg);
    }
    for (const row of entry.snapshot.items || []) {
      let bucket = buckets.get(row.date);
      if (!bucket) {
        bucket = {
          date: row.date,
          inBytes: null,
          outBytes: null,
          inMissing: false,
          outMissing: false,
          inPoints: 0,
          outPoints: 0,
        };
        buckets.set(row.date, bucket);
      }
      const received = valid(row.inBytes);
      if (received === null) bucket.inMissing = true;
      else bucket.inBytes = (bucket.inBytes ?? 0) + received;
      const sent = valid(row.outBytes);
      if (sent === null) bucket.outMissing = true;
      else bucket.outBytes = (bucket.outBytes ?? 0) + sent;
      bucket.inPoints += row.inPoints ?? 0;
      bucket.outPoints += row.outPoints ?? 0;
    }
  }
  const items = [...buckets.values()]
    .map((b) => ({
      date: b.date,
      inBytes: b.inMissing ? null : b.inBytes,
      outBytes: b.outMissing ? null : b.outBytes,
      inPoints: b.inPoints,
      outPoints: b.outPoints,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
  return {
    start: Math.min(...entries.map((e) => e.snapshot.start)),
    end: Math.max(...entries.map((e) => e.snapshot.end)),
    timezone: entries[0].snapshot.timezone || "Asia/Shanghai",
    estimated: entries.some((e) => e.snapshot.estimated !== false),
    checkedAt: Math.max(0, ...entries.map((e) => e.snapshot.checkedAt || 0)),
    items,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
  };
}

export function trafficBars(rows: TrafficDay[]) {
  const days = rows
    .map((row) => {
      const inbound = valid(row.inBytes),
        outbound = valid(row.outBytes);
      return {
        date: row.date,
        inbound,
        outbound,
        total:
          inbound === null || outbound === null ? null : inbound + outbound,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
  const maximum = Math.max(1, ...days.map((day) => day.total ?? 0));
  return days.map((day) => ({
    ...day,
    percent: day.total === null ? 0 : (day.total / maximum) * 100,
  }));
}

export function trafficTotals(rows: TrafficDay[]) {
  let inbound: number | null = rows.length ? 0 : null;
  let outbound: number | null = inbound;
  for (const row of rows) {
    const received = valid(row.inBytes);
    const sent = valid(row.outBytes);
    inbound = inbound === null || received === null ? null : inbound + received;
    outbound = outbound === null || sent === null ? null : outbound + sent;
  }
  return {
    inbound,
    outbound,
    total: inbound === null || outbound === null ? null : inbound + outbound,
  };
}

/** Single-direction monthly usage: compare the two range totals, not daily peaks. */
export function singleDirectionTraffic(rows: TrafficDay[]) {
  const { inbound, outbound } = trafficTotals(rows);
  return inbound === null || outbound === null
    ? null
    : Math.max(inbound, outbound);
}

export function chartTooltipPosition(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
) {
  const gap = 12,
    edge = 8;
  const x =
    anchor.x + gap + size.width <= viewport.width - edge
      ? anchor.x + gap
      : anchor.x - gap - size.width;
  const y =
    anchor.y - gap - size.height >= edge
      ? anchor.y - gap - size.height
      : anchor.y + gap;
  return {
    left: Math.max(edge, Math.min(x, viewport.width - size.width - edge)),
    top: Math.max(edge, Math.min(y, viewport.height - size.height - edge)),
  };
}

const rangeFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
export function trafficRange(start?: number, end?: number) {
  return start != null &&
    end != null &&
    Number.isFinite(start) &&
    Number.isFinite(end)
    ? `${rangeFormatter.format(start)} → ${rangeFormatter.format(end)}（UTC+08:00）`
    : "—";
}
