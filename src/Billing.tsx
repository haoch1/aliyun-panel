import { groupDataTimes } from "../shared/presentation";
import { sortByName } from "../shared/resource-order";
import { regionName } from "../shared/regions";
import { CreditCard } from "lucide-react";
import { useMemo, useState } from "react";
import type { Instance } from "../shared/types";
import Select from "./components/ui/Select";
import { RefreshButton } from "./components/ui/RefreshButton";
import { api, date, Empty, ErrorBox, useData, usePanel } from "./lib";
import { money } from "./lib/format";
import { DataRegion, LoadingTable } from "./components/ui/DataRegion";
import { PageHeader } from "./components/ui/PageHeader";
import { Table, TablePanel } from "./components/ui/Table";
import { Pagination } from "./components/ui/Pagination";

export { money } from "./lib/format";

const number = (v: unknown) =>
  v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);

export default function Billing({
  accountId = "all",
  region = "all",
  instance,
}: {
  accountId?: string;
  region?: string;
  instance?: Instance;
}) {
  const p = usePanel();
  const current = new Date()
    .toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" })
    .slice(0, 7);
  const [cycle, setCycle] = useState(current),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [page, setPage] = useState(0);
  const scope = instance?.accountId || accountId;
  const d = useData<{ items: any[] }>(
    "/billing?" + new URLSearchParams({ cycle, accountId: scope }),
    p.revision,
    true,
  );
  const instanceId = instance?.id;
  const instanceRegion = instance?.region;
  const rows = useMemo(() => {
    const bills: any[] = d.data?.items || [];
    return sortByName(
      bills.flatMap((b) =>
        (b.instances || [])
          .filter((i: any) =>
            instanceId
              ? i.id === instanceId && i.region === instanceRegion
              : region === "all" || i.region === region,
          )
          .map((i: any) => ({
            ...i,
            accountId: b.accountId,
            currency: b.currency,
            balance: number(b.balance?.availableAmount),
            balanceCurrency: b.balance?.currency || b.currency,
            balanceError: b.balanceError,
            balanceAt: b.balanceAt,
            billError: b.billError,
            error: b.error,
            at: b.at,
            checkedAt: b.checkedAt,
            stale: b.stale,
          })),
      ),
    );
  }, [d.data?.items, scope, region, instanceId, instanceRegion]);
  const freshnessDetail = useMemo(
    () =>
      rows
        .map(
          (i) =>
            i.name +
            "：" +
            groupDataTimes([
              { label: "余额", value: i.balanceAt },
              { label: "账单", value: i.at },
            ])
              .map((g) => g.labels.join(" / ") + " " + g.text)
              .join("；"),
        )
        .join("\n"),
    [rows],
  );
  const pages = Math.max(1, Math.ceil(rows.length / 6)),
    activePage = Math.min(page, pages - 1);
  const months = useMemo(() => {
    const [y, m] = current.split("-").map(Number);
    return Array.from({ length: 12 }, (_, n) =>
      new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7),
    );
  }, [current]);
  const refresh = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await api("/billing/refresh", { cycle, accountId: scope });
      p.refresh();
      p.notice(
        result.items?.some((b: any) => b.error)
          ? "部分查询失败，已保留上次成功数据"
          : "账单与余额已同步",
        result.items?.some((b: any) => b.error),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={"billing-view" + (instance ? " embedded-view" : "")}>
      {!instance && <PageHeader title="账单与余额" icon={CreditCard} />}
      {p.settings && !p.settings.billingEnabled && (
        <div className="info-box">自动查询已关闭，仍可手动同步</div>
      )}
      <ErrorBox error={error || d.error} />
      <TablePanel>
        <div className="toolbar table-toolbar billing-toolbar">
          <div className="billing-filter">
            <span className="muted">账期</span>
            <Select
              aria-label="账期"
              value={cycle}
              onChange={(e) => {
                setCycle(e.target.value);
                setPage(0);
              }}
            >
              {months.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          </div>
          <RefreshButton
            text="同步账单"
            title={
              "立即查询阿里云账单与余额" +
              (freshnessDetail ? "\n" + freshnessDetail : "")
            }
            loading={busy || d.loading}
            onClick={refresh}
          />
        </div>
        <DataRegion
          pending={d.initialLoading}
          placeholder={
            <LoadingTable
              tableClassName="compact-table billing-table"
              columns={["实例", "地域", "可用余额", "税前金额", "查询状态"]}
              rows={Math.min(6, Math.max(1, p.snapshot.items.length))}
            />
          }
        >
          {rows.length > 0 ? (
            <>
              <div className="table-wrap">
                <Table
                  className="compact-table billing-table"
                  aria-label="实例账单明细"
                >
                  <thead>
                    <tr>
                      <th>实例</th>
                      <th>地域</th>
                      <th title="同一凭据归属的实例共用余额，不能逐行相加">
                        可用余额
                      </th>
                      <th>税前金额</th>
                      <th>查询状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(activePage * 6, activePage * 6 + 6).map((i) => (
                      <tr key={i.accountId + i.region + i.id}>
                        <td title={i.id} data-label="实例">
                          {i.name}
                        </td>
                        <td data-label="地域">{regionName(i.region)}</td>
                        <td className="amount-cell" data-label="可用余额">
                          {money(i.balance, i.balanceCurrency)}
                          {i.balanceError && i.balance != null && (
                            <div className="subline danger-text">
                              上次成功数据
                            </div>
                          )}
                        </td>
                        <td className="amount-cell" data-label="税前金额">
                          {money(i.amount, i.currency)}
                          {i.billError && i.amount != null && (
                            <div className="subline danger-text">
                              上次成功数据
                            </div>
                          )}
                        </td>
                        <td data-label="查询状态">
                          <span className={"badge " + (i.error ? "warn" : "")}>
                            {i.error
                              ? "部分失败"
                              : !i.at && !i.balanceAt
                                ? "待同步"
                                : i.stale
                                  ? "待刷新"
                                  : "已同步"}
                          </span>
                          {i.error && (
                            <details className="billing-error">
                              <summary>查看原因</summary>
                              <div>{i.error}</div>
                              <small>
                                保留上次成功数据；最近尝试 {date(i.checkedAt)}
                              </small>
                            </details>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
              {pages > 1 && (
                <Pagination
                  page={activePage}
                  pages={pages}
                  onChange={setPage}
                  total={rows.length}
                />
              )}
            </>
          ) : (
            <Empty>
              {p.snapshot.items.length
                ? d.error
                  ? "暂时无法读取账单，请刷新重试"
                  : "该账期暂无账单数据"
                : "添加实例后查看账单与余额"}
            </Empty>
          )}
        </DataRegion>
      </TablePanel>
    </div>
  );
}
