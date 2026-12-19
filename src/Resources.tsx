import { ArrowDownUp, ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";
import type { Instance } from "../shared/types";
import { trafficRange, trafficTotals } from "../shared/traffic-presentation";
import DailyTrafficChart from "./components/DailyTrafficChart";
import { DataRegion, Skeleton, LoadingTable } from "./components/ui/DataRegion";
import {
  bytes,
  date,
  Empty,
  ErrorBox,
  Field,
  InstanceSelect,
  key,
  useInstance,
  usePanel,
} from "./lib";
import { useTraffic } from "./traffic-data";
import { PageHeader } from "./components/ui/PageHeader";
import { SegmentedControl } from "./components/ui/SegmentedControl";
import { Table } from "./components/ui/Table";

function TrafficAmount({ value }: { value: number | null }) {
  const [amount, unit] = bytes(value).split(" ");
  return (
    <strong>
      <span>{amount}</span>
      {unit && <span className="traffic-unit">{unit}</span>}
    </strong>
  );
}

export function TrafficPage() {
  const selection = useInstance({ allowAll: true });
  return (
    <>
      <PageHeader title="流量统计" icon={ArrowDownUp} />
      <section className="resource-picker" aria-label="选择实例">
        <Field label="实例">
          <InstanceSelect
            includeAll
            value={selection.value}
            onChange={selection.setValue}
          />
        </Field>
      </section>
      <Traffic instance={selection.instance} all={selection.all} />
    </>
  );
}

export function Traffic({
  instance: supplied,
  all = false,
  embedded = false,
}: {
  instance?: Instance;
  all?: boolean;
  embedded?: boolean;
}) {
  const p = usePanel();
  const instance = useMemo(
    () =>
      !all && supplied
        ? p.snapshot.items.find((i) => key(i) === key(supplied)) || supplied
        : undefined,
    [all, supplied, p.snapshot.items],
  );
  const [days, setDays] = useState("month");
  const hasScope = all ? p.snapshot.items.length > 0 : Boolean(instance);
  const d = useTraffic(
    all ? "all" : instance,
    days,
    p.revision,
    all ? p.snapshot.items : undefined,
  );
  const rows = useMemo(
    () =>
      [...(d.data?.items || [])].sort((a, b) => b.date.localeCompare(a.date)),
    [d.data?.items],
  );
  const totals = useMemo(() => trafficTotals(rows), [rows]);
  return (
    <div className={"traffic-content" + (embedded ? " embedded-view" : "")}>
      <div className="toolbar traffic-toolbar">
        <SegmentedControl
          label="统计范围"
          value={days}
          onChange={setDays}
          disabled={!hasScope}
          options={[
            ["month", "本月"],
            ["7", "近 7 天"],
            ["30", "近 30 天"],
          ]}
        />
      </div>
      <ErrorBox error={d.error || d.data?.errors.join("；")} />
      {!!d.data?.warnings?.length && (
        <div className="traffic-warning" role="status">
          {d.data.warnings.join("；")}
        </div>
      )}
      {hasScope && (
        <>
          <section
            className="traffic-overview"
            aria-label="流量汇总"
            aria-busy={d.loading}
          >
            <div>
              <span>入站流量</span>
              <DataRegion
                pending={d.initialLoading}
                placeholder={<Skeleton className="skeleton-stat" />}
              >
                <TrafficAmount value={totals.inbound} />
              </DataRegion>
            </div>
            <div>
              <span>出站流量</span>
              <DataRegion
                pending={d.initialLoading}
                placeholder={<Skeleton className="skeleton-stat" />}
              >
                <TrafficAmount value={totals.outbound} />
              </DataRegion>
            </div>
            <div>
              <span>合计流量</span>
              <DataRegion
                pending={d.initialLoading}
                placeholder={<Skeleton className="skeleton-stat" />}
              >
                <TrafficAmount value={totals.total} />
              </DataRegion>
            </div>
          </section>
          <div
            className="traffic-range"
            title={"刷新时间 " + date(d.data?.checkedAt)}
          >
            <DataRegion pending={d.initialLoading} placeholder={<Skeleton />}>
              {trafficRange(d.data?.start, d.data?.end)}
            </DataRegion>
          </div>
        </>
      )}
      {!hasScope ? (
        <Empty>暂无实例，请先添加实例</Empty>
      ) : (
        <>
          <DailyTrafficChart
            key={(all ? "all:" : key(instance!)) + days}
            rows={rows}
            loading={d.initialLoading}
          />
          <details className="traffic-daily" open>
            <summary>
              <ChevronDown size={16} aria-hidden="true" />
              每日明细
            </summary>
            <DataRegion
              pending={d.initialLoading}
              placeholder={
                <LoadingTable
                  tableClassName="traffic-daily-table"
                  columns={["日期", "入站", "出站", "合计"]}
                />
              }
            >
              <div className="table-wrap">
                <Table
                  className="compact-table traffic-daily-table"
                  aria-label="每日流量明细"
                >
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>入站</th>
                      <th>出站</th>
                      <th>合计</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.date}>
                        <td data-label="日期">{r.date}</td>
                        <td data-label="入站">{bytes(r.inBytes)}</td>
                        <td data-label="出站">{bytes(r.outBytes)}</td>
                        <td data-label="合计">
                          {bytes(
                            r.inBytes != null && r.outBytes != null
                              ? r.inBytes + r.outBytes
                              : null,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            </DataRegion>
          </details>
        </>
      )}
    </div>
  );
}
