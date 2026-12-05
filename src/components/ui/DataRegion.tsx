import type { ReactNode } from "react";
import { ChartSkeleton, InventorySkeleton, Skeleton } from "./Skeleton";
import { TableLoading } from "./TableLoading";
import {
  ArrowDownUp,
  CreditCard,
  FileText,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import { PageHeader } from "./PageHeader";
import { TablePanel } from "./Table";
import { Card } from "./Card";

export { Skeleton } from "./Skeleton";

/** Keep the loading and content layers in one place; cached refreshes never hide content. */
export function DataRegion({
  pending,
  placeholder,
  children,
  className = "",
  inline = false,
}: {
  pending: boolean;
  placeholder: ReactNode;
  children: ReactNode;
  className?: string;
  inline?: boolean;
}) {
  const Layer = inline ? "span" : "div";
  return (
    <Layer
      className={
        "data-region " + (inline ? "data-region-inline " : "") + className
      }
      aria-busy={pending}
    >
      {pending && (
        <Layer className="data-region-placeholder" aria-hidden="true">
          {placeholder}
        </Layer>
      )}
      {pending && (
        <span className="sr-only" role="status">
          正在读取数据…
        </span>
      )}
      <Layer
        className="data-region-content"
        aria-hidden={pending || undefined}
        inert={pending || undefined}
      >
        {children}
      </Layer>
    </Layer>
  );
}

export function LoadingTable({
  columns,
  rows = 3,
  className = "",
  tableClassName = "",
}: {
  columns: string[];
  rows?: number;
  className?: string;
  tableClassName?: string;
}) {
  return (
    <div className={"table-wrap loading-table " + className}>
      <table className={tableClassName || undefined}>
        <thead>
          <tr>
            {columns.map((v, i) => (
              <th key={i}>
                {v || (
                  <span className="selection-box">
                    <Skeleton className="skeleton-count" />
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: rows }, (_, i) => (
            <TableLoading key={i} columns={columns} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function LoadingLogs() {
  return (
    <div className="loading-logs">
      {Array.from({ length: 3 }, (_, i) => (
        <div className="loading-log" key={i}>
          <Skeleton className="skeleton-title" />
          <div className="loading-log-columns">
            {Array.from({ length: 5 }, (_, n) => (
              <Skeleton key={n} />
            ))}
          </div>
          <Skeleton className="skeleton-meta" />
        </div>
      ))}
    </div>
  );
}

export function LoadingForm() {
  return (
    <div className="loading-form form-grid">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i}>
          <Skeleton className="skeleton-label" />
          <Skeleton className="skeleton-input" />
        </div>
      ))}
    </div>
  );
}

export function PageLoading({
  page,
  embedded = false,
}: {
  page: string;
  embedded?: boolean;
}) {
  if (page === "instances")
    return (
      <div className="page-loading instances-loading instance-inventory">
        <PageHeader
          title="实例管理"
          icon={Server}
          actions={
            <div className="row loading-actions">
              <Skeleton />
              <Skeleton />
            </div>
          }
        >
          <div className="instances-overview">
            <div className="instance-counts" aria-label="实例概况">
              {["实例", "运行中", "已停止", "保活开启"].map((label) => (
                <span key={label}>
                  <span>{label}</span>
                  <strong>
                    <Skeleton className="skeleton-count" />
                  </strong>
                </span>
              ))}
            </div>
          </div>
        </PageHeader>
        <TablePanel>
          <div className="toolbar table-toolbar instances-toolbar">
            <Skeleton className="skeleton-search" />
            <Skeleton className="skeleton-filter" />
          </div>
          <LoadingTable
            className="loading-desktop-inventory"
            tableClassName="inventory-table instances-table"
            rows={3}
            columns={[
              "",
              "实例",
              "状态",
              "公网 IP",
              "本月流量",
              "保活",
              "流量保护",
              "定时关机",
              "本月费用",
              "操作",
            ]}
          />
          <div className="loading-mobile-inventory">
            <InventorySkeleton />
            <InventorySkeleton />
          </div>
        </TablePanel>
      </div>
    );
  if (page === "traffic")
    return (
      <div className="page-loading">
        {!embedded && (
          <>
            <PageHeader title="流量统计" icon={ArrowDownUp} />
            <section className="resource-picker" aria-hidden="true">
              <div className="field">
                <label>实例</label>
                <div className="custom-select">
                  <Skeleton className="skeleton-input" />
                </div>
              </div>
            </section>
          </>
        )}
        <div className={"traffic-content" + (embedded ? " embedded-view" : "")}>
          <div className="toolbar traffic-toolbar" aria-hidden="true">
            <Skeleton className="skeleton-segment" />
          </div>
          <section className="traffic-overview" aria-hidden="true">
            {["入站流量", "出站流量", "合计流量"].map((label) => (
              <div key={label}>
                <span>{label}</span>
                <Skeleton className="skeleton-stat" />
              </div>
            ))}
          </section>
          <div className="traffic-range" aria-hidden="true">
            <Skeleton />
          </div>
          <section className="daily-chart" aria-hidden="true">
            <div className="daily-chart-heading">
              <h2>每日流量</h2>
              <span>入站 + 出站</span>
            </div>
            <ChartSkeleton />
          </section>
        </div>
      </div>
    );
  if (page === "audit")
    return (
      <div className="page-loading">
        <PageHeader
          title="运行日志"
          icon={FileText}
          actions={<Skeleton className="skeleton-button" />}
        />
        <section className="table-panel log-feed" aria-hidden="true">
          <div className="toolbar table-toolbar log-stream-filters">
            <div className="custom-select">
              <Skeleton className="skeleton-input" />
            </div>
            <div className="custom-select">
              <Skeleton className="skeleton-input" />
            </div>
            <div className="search skeleton-search-box">
              <Skeleton />
            </div>
          </div>
          <div className="log-feed-head">
            <Skeleton className="skeleton-segment" />
          </div>
          <LoadingLogs />
          <nav className="pagination">
            <div className="pagination-info">
              <Skeleton className="skeleton-input" />
              <Skeleton className="skeleton-meta" />
            </div>
            <div className="pagination-controls">
              <Skeleton className="skeleton-button" />
            </div>
          </nav>
        </section>
      </div>
    );
  if (page === "settings")
    return (
      <div className="page-loading settings-page">
        <PageHeader title="系统设置" icon={SlidersHorizontal} />
        <Card title="监控设置">
          <LoadingForm />
        </Card>
        <Card title="日志设置">
          <Skeleton className="skeleton-label" />
          <Skeleton className="skeleton-input" />
        </Card>
        <Card title="Telegram 通知">
          <LoadingForm />
        </Card>
      </div>
    );
  return (
    <div
      className={
        "page-loading billing-view" + (embedded ? " embedded-view" : "")
      }
    >
      {!embedded && <PageHeader title="账单与余额" icon={CreditCard} />}
      <TablePanel>
        <div
          className="toolbar table-toolbar billing-toolbar"
          aria-hidden="true"
        >
          <div className="billing-filter">
            <span className="muted">账期</span>
            <div className="custom-select">
              <Skeleton className="skeleton-input" />
            </div>
          </div>
          <Skeleton className="skeleton-button" />
        </div>
        <LoadingTable
          tableClassName="compact-table billing-table"
          columns={["实例", "地域", "可用余额", "税前金额", "查询状态"]}
        />
      </TablePanel>
    </div>
  );
}
