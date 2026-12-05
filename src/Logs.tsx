import { notificationChoices } from "../shared/notification-preferences";
import { sortByName } from "../shared/resource-order";
import { displayTrafficUnits, groupDataTimes } from "../shared/presentation";
import { logErrorText, type logPreview } from "../shared/log-presentation";
import { Modal } from "./components/ui/Modal";
import { Fragment, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Trash2 } from "lucide-react";
import Select from "./components/ui/Select";
import { SearchInput } from "./components/ui/SearchInput";
import { actionLabel } from "../shared/actions";
import { api, bytes, date, Empty, ErrorBox, useData, usePanel } from "./lib";
import { DataRegion, LoadingLogs } from "./components/ui/DataRegion";
import { LoadingRegion, Skeleton } from "./components/ui/Skeleton";
import { PendingButton } from "./components/ui/PendingButton";
import { PageHeader } from "./components/ui/PageHeader";
import { SegmentedControl } from "./components/ui/SegmentedControl";
import { Pagination } from "./components/ui/Pagination";
import { Button } from "./components/ui/Button";
const levels: Record<string, string> = {
  info: "信息",
  warning: "警告",
  error: "错误",
};
const states: Record<string, string> = {
  Running: "运行中",
  Stopped: "已停止",
  Starting: "启动中",
  Stopping: "停止中",
  Unknown: "未知",
  queued: "等待提交",
  submitted: "已提交",
  success: "成功",
  failed: "失败",
  attention: "需核对",
  sent: "已发送",
};
const sources: Record<string, string> = {
  manual: "手动",
  automatic: "后台检测",
  keepalive: "保活",
  schedule: "定时",
  traffic: "流量保护",
  "traffic-recovery": "跨月流量恢复",
};
const labels: Record<string, string> = {
  endpoint: "接口",
  api: "阿里云 API",
  retryAt: "下次重试",
  method: "请求方法",
  keepAlive: "启用保活",
  checkInterval: "检测间隔（秒）",
  billingEnabled: "自动查询账单",
  billingInterval: "账单刷新间隔（秒）",
  keepAliveDefault: "默认保活",
  telegramEnabled: "Telegram 通知",
  mode: "通知模式",
  events: "通知类型",
  dailyReport: "每日汇总",
  source: "触发方式",
  holdMonth: "触发账月",
  recoveryMonth: "恢复账月",
  durationMs: "耗时（毫秒）",
  region: "地域",
  instanceName: "实例名称",
  stoppedMode: "停机模式",
  execution: "执行阶段",
  jobId: "操作编号",
  phase: "执行阶段",
  before: "操作前状态",
  actual: "核实状态",
  expected: "目标状态",
  requestId: "阿里云请求 ID",
  submittedAt: "提交时间",
  completedAt: "完成时间",
  cycle: "账期",
  site: "站点",
  currency: "币种",
  availableAmount: "可用余额",
  balanceStatus: "余额查询",
  billStatus: "账单查询",
  balanceAt: "余额刷新",
  billAt: "账单刷新",
  checkedAt: "最近尝试",
  rows: "账单条目",
  retainedCache: "保留历史数据",
  attempts: "发送次数",
  nextAt: "下次重试",
  notificationId: "通知编号",
  title: "通知标题",
  content: "通知内容",
};
function valueText(k: string, v: any) {
  if (k.endsWith("At")) return date(v);
  if (k === "events" && Array.isArray(v))
    return v.length
      ? v
          .map(
            (type) =>
              notificationChoices.find((c) => c.value === type)?.label || type,
          )
          .join("、")
      : "全部关闭";
  if (k === "mode")
    return (
      (
        {
          events: "动作与异常",
          errors: "仅错误",
          always: "每轮汇总",
          off: "关闭",
        } as Record<string, string>
      )[v] || v
    );
  if (k === "source") return sources[v] || v;
  if (k === "site") return v === "china" ? "国内站" : "国际站";
  if (k === "stoppedMode")
    return v === "KeepCharging" ? "普通停机" : "节省停机";
  if (typeof v === "boolean") return v ? "是" : "否";
  return states[v] || displayTrafficUnits(String(v));
}

function OriginalLogError({ value }: { value: string | undefined }) {
  if (!value || logErrorText(value) === displayTrafficUnits(value)) return null;
  return (
    <details className="log-technical">
      <summary>原始错误</summary>
      <p className="log-content">{value}</p>
    </details>
  );
}

function LogDetails({
  context: c,
  selectedInstance,
}: {
  context: any;
  selectedInstance: string;
}) {
  const resources = sortByName<any>(
    (c.resources || []).filter(
      (r: any) => selectedInstance === "all" || r.id === selectedInstance,
    ),
  );
  return (
    <div className="log-detail-view">
      <dl className="log-metadata">
        {Object.entries(c)
          .filter(
            ([k, v]) => labels[k] && !k.endsWith("At") && v != null && v !== "",
          )
          .map(([k, v]) => (
            <div key={k}>
              <dt>{labels[k]}</dt>
              <dd className={k === "content" ? "log-content" : ""}>
                {valueText(k, v)}
              </dd>
            </div>
          ))}
        {groupDataTimes(
          Object.entries(c)
            .filter(
              ([k, v]) =>
                labels[k] && k.endsWith("At") && v != null && v !== "",
            )
            .map(([k, v]) => ({
              label: labels[k],
              value: v as number | string,
            })),
        ).map((g) => (
          <div key={g.text}>
            <dt>{g.labels.join(" / ")}</dt>
            <dd>{g.text}</dd>
          </div>
        ))}
      </dl>
      {c.rule && (
        <div className="info-box">
          规则：保活 {c.rule.keepAlive !== false ? "开启" : "关闭"} · 流量保护{" "}
          {c.rule.thresholdEnabled
            ? c.rule.thresholdUnit === "gib"
              ? c.rule.thresholdGiB + " GB"
              : c.rule.thresholdPercent + "%"
            : "关闭"}
          {c.rule.scheduleEnabled &&
            " · 定时 " +
              c.rule.start +
              "–" +
              c.rule.stop +
              "（" +
              c.rule.timezone +
              "）"}
        </div>
      )}
      {resources.map((r: any) => (
        <article
          className="log-instance-detail"
          key={r.accountId + r.region + r.id}
        >
          <div className="section-heading">
            <h3>{r.name}</h3>
            <span className={"badge " + (r.status === "Running" ? "ok" : "")}>
              {states[r.status] || r.status}
            </span>
          </div>
          <p className="log-decision">{displayTrafficUnits(r.reason || "")}</p>
          <dl className="log-metadata">
            <div>
              <dt>本月流量</dt>
              <dd>
                {bytes(r.usage?.used)} / {bytes(r.usage?.total)}
              </dd>
            </div>
            <div>
              <dt>保活</dt>
              <dd>
                {r.keepAlive ? "开启" : "关闭"}
                {r.paused ? " · 自动化暂停" : ""}
              </dd>
            </div>
            <div>
              <dt>流量保护</dt>
              <dd>
                {r.thresholdEnabled
                  ? displayTrafficUnits(r.threshold || "") +
                    " · " +
                    (r.thresholdAction === "stop" ? "关机" : "仅通知")
                  : "关闭"}
              </dd>
            </div>
            <div>
              <dt>执行决定</dt>
              <dd>
                {r.decision === "start"
                  ? "准备开机"
                  : r.decision === "stop"
                    ? "准备关机"
                    : "无需操作"}
              </dd>
            </div>
            {r.execution && r.execution !== "none" && (
              <div>
                <dt>执行阶段</dt>
                <dd>{states[r.execution] || r.execution}</dd>
              </div>
            )}
            {r.stoppedMode && (
              <div>
                <dt>停机模式</dt>
                <dd>
                  {r.stoppedMode === "KeepCharging" ? "普通停机" : "节省停机"}
                </dd>
              </div>
            )}
            {r.billing && (
              <div>
                <dt>本月费用</dt>
                <dd>
                  {r.billing.amount == null
                    ? "待同步"
                    : r.billing.amount.toFixed(2) + " " + r.billing.currency}
                  {r.billing.stale ? " · 历史数据" : ""}
                </dd>
              </div>
            )}
            {r.hold && (
              <div>
                <dt>停止保护</dt>
                <dd>
                  {r.hold === "manual"
                    ? "手动停机"
                    : "流量保护" + (r.holdMonth ? `（${r.holdMonth}）` : "")}
                </dd>
              </div>
            )}
            {r.scheduleEnabled && (
              <div>
                <dt>定时</dt>
                <dd>
                  {r.start}–{r.stop} · {r.timezone}
                </dd>
              </div>
            )}
          </dl>
          {(r.error || r.usage?.error || r.billing?.error) && (
            <>
              <ErrorBox
                error={logErrorText(
                  r.error || r.usage?.error || r.billing?.error,
                )}
              />
              <OriginalLogError
                value={r.error || r.usage?.error || r.billing?.error}
              />
            </>
          )}
          <details className="log-technical">
            <summary>实例信息与数据时间</summary>
            <dl className="log-metadata">
              <div>
                <dt>地域</dt>
                <dd>{r.region}</dd>
              </div>
              <div>
                <dt>实例 ID</dt>
                <dd>{r.id}</dd>
              </div>
              {groupDataTimes([
                { label: "状态更新", value: r.statusAt },
                { label: "流量更新", value: r.usage?.at },
              ]).map((g) => (
                <div key={g.text}>
                  <dt>{g.labels.join(" / ")}</dt>
                  <dd>{g.text}</dd>
                </div>
              ))}
            </dl>
          </details>
        </article>
      ))}
    </div>
  );
}
const pageSizes = [20, 50, 100];
const pageSizeKey = "aliyun-panel:logs-page-size:v1";
function savedPageSize() {
  try {
    const value = Number(localStorage.getItem(pageSizeKey));
    if (pageSizes.includes(value)) return value;
  } catch {
    // Keep pagination usable when browser storage is unavailable
  }
  return 20;
}
export default function Logs() {
  const p = usePanel();
  const [view, setView] = useState("all"),
    [level, setLevel] = useState("all"),
    [instance, setInstance] = useState("all"),
    [search, setSearch] = useState(""),
    [page, setPage] = useState(0),
    [pageSize, setPageSize] = useState(savedPageSize),
    [detail, setDetail] = useState<ReturnType<typeof logPreview>>();
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (search.trim() === query) return;
    const timer = setTimeout(() => {
      setQuery(search.trim());
      setPage(0);
    }, 220);
    return () => clearTimeout(timer);
  }, [search, query]);
  const params = new URLSearchParams({
    page: String(page),
    size: String(pageSize),
    view,
    level,
    instance,
    search: query,
  });
  const d = useData<{
    items: ReturnType<typeof logPreview>[];
    total: number;
    page: number;
  }>("/audit/page?" + params, p.revision);
  const full = useData<any>(
    detail ? "/audit/entry/" + encodeURIComponent(detail.id) : null,
    0,
    false,
  );
  const visibleRows = d.data?.items || [],
    total = d.data?.total || 0;
  const pages = Math.max(1, Math.ceil(total / pageSize)),
    activePage = d.data?.page ?? 0;
  const scopeName =
    instance === "all"
      ? "系统日志"
      : p.snapshot.items.find((i) => i.id === instance)?.name || "实例日志";
  return (
    <>
      <PageHeader
        title="运行日志"
        icon={FileText}
        actions={
          <Button
            className="danger-text"
            disabled={!total}
            onClick={() => setClearOpen(true)}
          >
            <Trash2 size={15} />
            清空日志
          </Button>
        }
      />
      <ErrorBox error={d.error} />
      <section className="table-panel log-feed" aria-label="运行日志">
        <div className="toolbar table-toolbar log-stream-filters">
          <Select
            aria-label="日志来源"
            value={instance}
            onChange={(e) => {
              setInstance(e.target.value);
              setPage(0);
            }}
          >
            <option value="all">系统日志</option>
            {p.snapshot.items.map((i) => (
              <option key={i.accountId + i.region + i.id} value={i.id}>
                {i.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="日志级别"
            value={level}
            onChange={(e) => {
              setLevel(e.target.value);
              setPage(0);
            }}
          >
            <option value="all">全部级别</option>
            {Object.entries(levels).map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </Select>
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder="搜索实例、原因或请求 ID…"
          />
        </div>
        <div className="log-feed-head">
          <SegmentedControl
            label="日志类型"
            value={view}
            onChange={(v) => {
              setView(v);
              setPage(0);
            }}
            options={[
              ["all", "全部"],
              ["events", "事件"],
              ["checks", "检测"],
            ]}
          />
        </div>
        <DataRegion pending={d.initialLoading} placeholder={<LoadingLogs />}>
          <ol className="log-stream">
            {visibleRows.map((r) => {
              const { severity, name, resources, eventSummary, hasDetails } = r;
              const failedResources = resources.filter((item) => item.error);
              const resourceSummaryText = resources.length
                ? resources
                    .map(
                      (item) =>
                        item.name +
                        "（" +
                        item.status +
                        (item.action ? " · " + item.action : "") +
                        "）",
                    )
                    .join(" · ") +
                  (r.resourceCount > resources.length
                    ? ` · 等 ${r.resourceCount} 台`
                    : "")
                : "";
              return (
                <li className={"log-stream-row " + severity} key={r.id}>
                  <span
                    className={"log-dot " + severity}
                    aria-label={levels[severity]}
                  />
                  <div className="log-stream-copy">
                    <p>
                      {name && !r.title.includes(name) && (
                        <span className="log-object">{name} · </span>
                      )}
                      {r.title}
                    </p>
                    {resourceSummaryText && (
                      <div className="log-event-summary">
                        {resourceSummaryText}
                      </div>
                    )}
                    {failedResources.length > 0 && (
                      <div className="log-event-summary danger-text">
                        {failedResources
                          .map((item) => `${item.name}：${item.error}`)
                          .join("；")}
                      </div>
                    )}
                    {resources.length > 0 && (
                      <details className="log-resource-disclosure">
                        <summary>
                          <ChevronDown size={14} aria-hidden="true" />
                          <span>查看检测明细（{r.resourceCount} 台）</span>
                        </summary>
                        <div className="log-resource-preview">
                          <table
                            className="log-resource-table"
                            aria-label="实例检测明细"
                          >
                            <colgroup>
                              <col className="log-resource-name-column" />
                              <col className="log-resource-status-column" />
                              <col className="log-resource-traffic-column" />
                              <col className="log-resource-keepalive-column" />
                              <col className="log-resource-cost-column" />
                            </colgroup>
                            <thead>
                              <tr>
                                <th scope="col">实例</th>
                                <th scope="col">状态</th>
                                <th scope="col">本月流量</th>
                                <th scope="col">保活</th>
                                <th scope="col">本月费用</th>
                              </tr>
                            </thead>
                            <tbody>
                              {resources.map((summary) => (
                                <Fragment key={summary.key}>
                                  <tr>
                                    <th scope="row">
                                      {summary.name}
                                      {summary.action && (
                                        <span className="log-resource-action">
                                          {summary.action}
                                        </span>
                                      )}
                                    </th>
                                    <td data-label="状态">
                                      <span
                                        className={
                                          "log-resource-status " +
                                          (summary.running ? "running" : "")
                                        }
                                      >
                                        {summary.status}
                                      </span>
                                    </td>
                                    <td
                                      className="numeric"
                                      data-label="本月流量"
                                    >
                                      {summary.traffic}
                                    </td>
                                    <td data-label="保活">
                                      {summary.keepAlive}
                                    </td>
                                    <td
                                      className="numeric"
                                      data-label="本月费用"
                                    >
                                      {summary.cost}
                                    </td>
                                  </tr>
                                  {summary.error && (
                                    <tr className="log-resource-error">
                                      <td colSpan={5} className="danger-text">
                                        {summary.name} · {summary.error}
                                      </td>
                                    </tr>
                                  )}
                                </Fragment>
                              ))}
                            </tbody>
                          </table>
                          {r.resourceCount > 3 && (
                            <div className="log-resource-more">
                              其余 {r.resourceCount - 3} 台见详情
                            </div>
                          )}
                        </div>
                      </details>
                    )}
                    {!resources.length && eventSummary && (
                      <div className="log-event-summary">{eventSummary}</div>
                    )}
                    <div className="log-line-meta">
                      <time dateTime={new Date(r.at).toISOString()}>
                        {date(r.at)}
                      </time>
                      <span>
                        {r.action === "monitor-cycle"
                          ? r.source === "manual"
                            ? "手动检测"
                            : "后台检测"
                          : actionLabel(r.action)}
                      </span>
                      {severity !== "info" && (
                        <span className={"log-severity " + severity}>
                          {levels[severity]}
                        </span>
                      )}
                    </div>
                  </div>
                  {hasDetails && (
                    <button
                      type="button"
                      className="log-open icon-button"
                      aria-label={actionLabel(r.action) + "详情"}
                      title="查看详情"
                      onClick={() => setDetail(r)}
                    >
                      <ChevronRight size={17} aria-hidden="true" />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
          {!total && (
            <Empty>
              {view === "events"
                ? "暂无事件日志"
                : view === "checks"
                  ? "尚无检测记录"
                  : "暂无符合条件的日志"}
            </Empty>
          )}
          <Pagination
            page={activePage}
            pages={pages}
            onChange={setPage}
            total={total}
          >
            <Select
              aria-label="每页日志条数"
              menuMinWidth={160}
              value={pageSize}
              onChange={(e) => {
                const value = Number(e.target.value);
                setPageSize(value);
                setPage(0);
                try {
                  localStorage.setItem(pageSizeKey, String(value));
                } catch {
                  // The selection still applies for the current visit
                }
              }}
            >
              {pageSizes.map((size) => (
                <option key={size} value={size}>
                  {size} 条 / 页
                </option>
              ))}
            </Select>
          </Pagination>
        </DataRegion>
      </section>
      {clearOpen && (
        <Modal
          title="清空日志"
          onClose={() => setClearOpen(false)}
          busy={clearing}
        >
          <div className="form-stack">
            <p>将删除全部系统日志和检测记录，此操作无法撤销。</p>
            <div className="form-actions">
              <button
                className="button"
                disabled={clearing}
                onClick={() => setClearOpen(false)}
              >
                取消
              </button>
              <PendingButton
                className="button danger"
                busy={clearing}
                pendingLabel="正在清空"
                onClick={async () => {
                  setClearing(true);
                  try {
                    await api("/audit", undefined, "DELETE");
                    setClearOpen(false);
                    p.refresh();
                    p.notice("日志已清空");
                  } catch (e) {
                    p.notice((e as Error).message, true);
                  } finally {
                    setClearing(false);
                  }
                }}
              >
                清空日志
              </PendingButton>
            </div>
          </div>
        </Modal>
      )}
      {detail && (
        <Modal
          title={actionLabel(detail.action)}
          description={date(detail.at) + " · " + scopeName}
          onClose={() => setDetail(undefined)}
          className="log-detail-modal"
          wide={detail.resourceCount > 0}
        >
          {full.initialLoading && (
            <LoadingRegion
              label="正在读取日志详情"
              className="loading-log-detail"
            >
              <Skeleton className="skeleton-title" />
              <Skeleton />
              <Skeleton />
            </LoadingRegion>
          )}
          <ErrorBox error={full.error} />
          {full.data && (
            <>
              <p className="log-detail-summary">
                {logErrorText(full.data.detail)}
              </p>
              <OriginalLogError value={full.data.detail} />
              <LogDetails
                context={full.data.context || {}}
                selectedInstance={instance}
              />
            </>
          )}
        </Modal>
      )}
    </>
  );
}
