import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateTrafficSnapshots,
  chartTooltipPosition,
  trafficBars,
  trafficTotals,
  trafficRange,
  singleDirectionTraffic,
} from "../shared/traffic-presentation.ts";

test("实例月流量取整月入出累计值较大者，不累加每日较大值或双向总量", () => {
  const rows = [
    { date: "2026-10-01", inBytes: 100, outBytes: 20 },
    { date: "2026-10-02", inBytes: 10, outBytes: 200 },
  ];
  assert.equal(singleDirectionTraffic(rows), 220);
  assert.equal(
    singleDirectionTraffic(
      rows.map((r) => ({ ...r, inBytes: r.outBytes, outBytes: r.inBytes })),
    ),
    220,
  );
  assert.equal(singleDirectionTraffic([]), null);
  assert.equal(
    singleDirectionTraffic([{ date: "2026-10-01", inBytes: 0, outBytes: 0 }]),
    0,
  );
  for (const missing of [null, NaN, Infinity, -1]) {
    assert.equal(
      singleDirectionTraffic([
        { date: "2026-10-01", inBytes: missing, outBytes: 200 },
      ]),
      null,
    );
  }
});

test("流量汇总使用所选范围的入出字节，柱状图按合计排序与缩放且不修改原数据", () => {
  const rows = [
    { date: "2026-10-02", inBytes: 80, outBytes: 20 },
    { date: "2026-10-01", inBytes: 10, outBytes: 40 },
  ];
  assert.deepEqual(trafficTotals(rows), {
    inbound: 90,
    outbound: 60,
    total: 150,
  });
  assert.deepEqual(
    trafficBars(rows).map((x) => [x.date, x.total, x.percent]),
    [
      ["2026-10-01", 50, 50],
      ["2026-10-02", 100, 100],
    ],
  );
  assert.equal(rows[0].date, "2026-10-02");
  assert.deepEqual(trafficTotals(rows.slice(1)), {
    inbound: 10,
    outbound: 40,
    total: 50,
  });
});

test("缺失或非法流量不补零，空数据与真实零流量分开", () => {
  assert.deepEqual(trafficTotals([]), {
    inbound: null,
    outbound: null,
    total: null,
  });
  assert.deepEqual(
    trafficTotals([{ date: "2026-10-01", inBytes: 0, outBytes: 0 }]),
    { inbound: 0, outbound: 0, total: 0 },
  );
  for (const missing of [null, NaN, Infinity, -1]) {
    const rows = [{ date: "2026-10-01", inBytes: missing, outBytes: 50 }];
    assert.deepEqual(trafficTotals(rows), {
      inbound: null,
      outbound: 50,
      total: null,
    });
    assert.equal(trafficBars(rows)[0].percent, 0);
  }
});

test("只求流量总数时无需读取日期或排序，缺失的方向不影响另一方向", () => {
  const rows = [
    { inBytes: 10, outBytes: null },
    { inBytes: 20, outBytes: 40 },
  ].map((row) => ({
    ...row,
    get date() {
      throw new Error("汇总不依赖图表顺序");
    },
  }));
  assert.deepEqual(trafficTotals(rows), {
    inbound: 30,
    outbound: null,
    total: null,
  });
  assert.equal(singleDirectionTraffic(rows), null);
});

test("提示框跟随鼠标，右边缘换到左边，上边缘换到下方，四角和窄屏不越界", () => {
  const size = { width: 190, height: 130 },
    viewport = { width: 1280, height: 800 };
  assert.deepEqual(chartTooltipPosition({ x: 400, y: 300 }, size, viewport), {
    left: 412,
    top: 158,
  });
  assert.deepEqual(chartTooltipPosition({ x: 430, y: 320 }, size, viewport), {
    left: 442,
    top: 178,
  });
  assert.ok(
    chartTooltipPosition({ x: 1270, y: 300 }, size, viewport).left +
      size.width <
      1270,
  );
  assert.ok(chartTooltipPosition({ x: 400, y: 8 }, size, viewport).top > 8);
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 360, height: 640 },
  ]) {
    for (const anchor of [
      { x: 1, y: 1 },
      { x: viewport.width - 1, y: 1 },
      { x: 1, y: viewport.height - 1 },
      { x: viewport.width - 1, y: viewport.height - 1 },
    ]) {
      const p = chartTooltipPosition(anchor, size, viewport);
      assert.ok(p.left >= 8 && p.top >= 8);
      assert.ok(p.left + size.width <= viewport.width - 8);
      assert.ok(p.top + size.height <= viewport.height - 8);
    }
  }
});

test("范围显示与后台北京时间一致，不受浏览器系统时区影响", () => {
  assert.equal(
    trafficRange(
      Date.parse("2026-09-30T16:00:00Z"),
      Date.parse("2026-10-15T11:00:00Z"),
    ),
    "2026-10-01 00:00 → 2026-10-15 19:00（UTC+08:00）",
  );
  assert.equal(trafficRange(undefined, undefined), "—");
});

test("多实例流量快照汇总支持重叠与非重叠日期、保留零值并传播缺失方向与错误前缀", () => {
  const empty = aggregateTrafficSnapshots([], { start: 100, end: 200 });
  assert.deepEqual(empty, {
    start: 100,
    end: 200,
    timezone: "Asia/Shanghai",
    estimated: true,
    checkedAt: 0,
    items: [],
    errors: [],
    warnings: [],
  });

  const merged = aggregateTrafficSnapshots(
    [
      {
        name: "CDT1",
        snapshot: {
          start: 1000,
          end: 5000,
          timezone: "Asia/Shanghai",
          estimated: false,
          checkedAt: 4000,
          items: [
            {
              date: "2026-12-01",
              inBytes: 100,
              outBytes: 200,
              inPoints: 24,
              outPoints: 24,
            },
            {
              date: "2026-12-02",
              inBytes: 0,
              outBytes: 0,
              inPoints: 10,
              outPoints: 10,
            },
            {
              date: "2026-12-03",
              inBytes: null,
              outBytes: 30,
              inPoints: 1,
              outPoints: 2,
            },
          ],
          errors: ["查询失败", "查询失败"],
          warnings: ["历史缺失"],
        },
      },
      {
        name: "CDT2",
        snapshot: {
          start: 500,
          end: 6000,
          timezone: "Asia/Shanghai",
          estimated: true,
          checkedAt: 5500,
          items: [
            {
              date: "2026-12-01",
              inBytes: 50,
              outBytes: 70,
              inPoints: 12,
              outPoints: 12,
            },
            {
              date: "2026-12-03",
              inBytes: 40,
              outBytes: 50,
              inPoints: 3,
              outPoints: 4,
            },
            {
              date: "2026-12-04",
              inBytes: 10,
              outBytes: 20,
              inPoints: 5,
              outPoints: 5,
            },
          ],
          errors: ["超时"],
          warnings: ["旧 EIP 警告"],
        },
      },
    ],
    { start: 0, end: 0 },
  );

  assert.equal(merged.start, 500);
  assert.equal(merged.end, 6000);
  assert.equal(merged.estimated, true);
  assert.equal(merged.checkedAt, 5500);
  assert.deepEqual(merged.items, [
    {
      date: "2026-12-04",
      inBytes: 10,
      outBytes: 20,
      inPoints: 5,
      outPoints: 5,
    },
    {
      date: "2026-12-03",
      inBytes: null,
      outBytes: 80,
      inPoints: 4,
      outPoints: 6,
    },
    {
      date: "2026-12-02",
      inBytes: 0,
      outBytes: 0,
      inPoints: 10,
      outPoints: 10,
    },
    {
      date: "2026-12-01",
      inBytes: 150,
      outBytes: 270,
      inPoints: 36,
      outPoints: 36,
    },
  ]);
  assert.deepEqual(merged.errors, ["CDT1：查询失败", "CDT2：超时"]);
  assert.deepEqual(merged.warnings, ["CDT1：历史缺失", "CDT2：旧 EIP 警告"]);
});
