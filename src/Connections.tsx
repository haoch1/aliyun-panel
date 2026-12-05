import { Form } from "./components/ui/Form";
import { Input } from "./components/ui/Input";
import { Checkbox } from "./components/ui/Checkbox";
import { Table } from "./components/ui/Table";
import {
  commonRegions,
  regionName,
  type RegionOption,
} from "../shared/regions";
import { useEffect, useMemo, useState } from "react";
import { sortByName } from "../shared/resource-order";
import type { Account, Instance } from "../shared/types";
import {
  api,
  ErrorBox,
  Field,
  isAbortError,
  isDemo,
  target,
  usePanel,
} from "./lib";
import Select from "./components/ui/Select";
import { Modal } from "./components/ui/Modal";
import { PendingButton } from "./components/ui/PendingButton";
import {
  DataRegion,
  LoadingForm,
  LoadingTable,
} from "./components/ui/DataRegion";
import { LoadingRegion } from "./components/ui/Skeleton";

interface Candidate {
  id: string;
  name: string;
  region: string;
  status: string;
  ip: string[];
}

export default function ConnectionDialog({
  account,
  instance,
  onClose,
}: {
  account?: Account;
  instance?: Instance;
  onClose: () => void;
}) {
  const p = usePanel();
  const [form, setForm] = useState({
    name: instance?.name || "",
    accessKeyId: isDemo() ? "DEMO-ACCESSKEY" : "",
    accessKeySecret: isDemo() && !account ? "demo-only-secret" : "",
    site: account?.site || "china",
    region: instance?.region || account?.region || "",
    instanceId: instance?.id || "",
  });
  const [scan, setScan] = useState<{
    token: string;
    items: Candidate[];
    errors: string[];
    regions?: RegionOption[];
  }>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [regions, setRegions] = useState<RegionOption[]>(commonRegions);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [ready, setReady] = useState(!account);
  const [discovering, setDiscovering] = useState(false);

  useEffect(() => {
    if (!account) return;
    const controller = new AbortController();
    setReady(false);
    setError("");
    api("/connections/" + account.id, undefined, "GET", {
      signal: controller.signal,
    })
      .then((a) => {
        if (controller.signal.aborted) return;
        setForm((f) => ({
          ...f,
          accessKeyId: a.accessKeyId,
          site: a.site,
          region: a.region,
        }));
        setReady(true);
      })
      .catch((e) => {
        if (controller.signal.aborted || isAbortError(e)) return;
        setError((e as Error).message);
      });
    return () => {
      controller.abort();
    };
  }, [account?.id]);

  const sortedCandidates = useMemo(
    () => (scan ? sortByName(scan.items) : []),
    [scan?.items],
  );
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const displayName = (i: Candidate) => {
    const candidateKey = i.region + "|" + i.id;
    return (
      names[candidateKey] ??
      (selected.length === 1 &&
      selectedSet.has(candidateKey) &&
      form.name.trim()
        ? form.name.trim()
        : i.name)
    );
  };
  const set = (key: string, value: string) => {
    setForm({ ...form, [key]: value });
    if (key !== "name") {
      setScan(undefined);
      setSelected([]);
      setNames({});
    }
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setDiscovering(!account);
    setError("");
    try {
      if (account) {
        const { instanceId, ...data } = form;
        await api(
          "/connections/" + account.id,
          {
            ...data,
            name: account.name,
            ...(instance
              ? { instance: { target: target(instance), name: form.name } }
              : {}),
          },
          "PUT",
        );
        p.refresh();
        p.notice("实例设置已更新");
        onClose();
      } else {
        const result = await api("/connections/discover", {
          ...form,
          name: form.name.trim(),
        });
        if (result.regions?.length) setRegions(result.regions);
        setNames({});
        setScan(result);
        setSelected(
          result.items.length === 1
            ? [result.items[0].region + "|" + result.items[0].id]
            : [],
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDiscovering(false);
      setBusy(false);
    }
  };
  const importSelected = async () => {
    if (!scan || !selected.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const targets = scan.items
        .filter((i) => selectedSet.has(i.region + "|" + i.id))
        .map((i) => ({
          region: i.region,
          id: i.id,
          name: displayName(i).trim(),
        }));
      if (targets.some((t) => !t.name)) throw new Error("请填写所选实例的名称");
      const result = await api("/connections/import", {
        token: scan.token,
        targets,
        keepAlive: true,
      });
      p.refresh();
      p.notice(
        `已添加 ${result.added} 台实例${result.existing ? `，${result.existing} 台已存在` : ""}`,
      );
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={account ? "编辑实例" : "添加实例"}
      onClose={onClose}
      busy={busy}
      wide={!!scan || discovering}
    >
      <DataRegion pending={!ready && !error} placeholder={<LoadingForm />}>
        {!ready ? (
          <ErrorBox error={error} />
        ) : (
          <Form className="form-stack connection-form" onSubmit={submit}>
            {isDemo() && (
              <div className="info-box">
                演示凭证仅用于模拟发现，不会验证或保存真实 AccessKey
              </div>
            )}
            <div className="form-grid">
              <Field label="AccessKey ID">
                <Input
                  required
                  autoComplete="off"
                  value={form.accessKeyId}
                  disabled={busy}
                  onChange={(e) => set("accessKeyId", e.target.value)}
                />
              </Field>
              <Field label="AccessKey Secret">
                <Input
                  type="password"
                  required={!account}
                  autoComplete="off"
                  placeholder={account ? "留空保留已保存的 Secret" : undefined}
                  value={form.accessKeySecret}
                  disabled={busy}
                  onChange={(e) => set("accessKeySecret", e.target.value)}
                />
              </Field>
              <Field label="账号所属站点">
                <Select
                  value={form.site}
                  disabled={busy}
                  onChange={(e) => set("site", e.target.value)}
                >
                  <option value="china">国内站</option>
                  <option value="international">国际站</option>
                </Select>
              </Field>
              <Field label="实例名称">
                <Input
                  required
                  maxLength={80}
                  value={form.name}
                  disabled={busy}
                  onChange={(e) => set("name", e.target.value)}
                />
              </Field>
              <Field label="地域">
                <Select
                  aria-label="地域"
                  searchable
                  value={form.region}
                  disabled={busy}
                  onChange={(e) => set("region", e.target.value)}
                >
                  {!account && <option value="">自动识别地域</option>}
                  {regions.map((r) => (
                    <option key={r.regionId} value={r.regionId}>
                      {r.localName || regionName(r.regionId)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="实例 ID">
                <Input
                  required
                  readOnly={!!account}
                  placeholder="i-…"
                  value={form.instanceId}
                  disabled={busy}
                  onChange={(e) => set("instanceId", e.target.value)}
                />
              </Field>
            </div>
            <ErrorBox error={error} />
            {!scan && (
              <div className="form-actions">
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  onClick={onClose}
                >
                  取消
                </button>
                <PendingButton
                  type="submit"
                  disabled={!ready}
                  busy={busy}
                  pendingLabel={account ? "正在保存" : "正在查询"}
                >
                  {account ? "保存" : "查询实例"}
                </PendingButton>
              </div>
            )}
            {discovering && !scan && (
              <LoadingRegion label="正在查询实例">
                <LoadingTable
                  columns={["", "实例", "地域", "状态", "公网 IP"]}
                />
              </LoadingRegion>
            )}
            {scan && (
              <>
                <div className="section-heading">
                  <h2>选择要监控的实例</h2>
                  <span className="muted">
                    已选 {selected.length} / {scan.items.length}
                  </span>
                </div>
                {!!scan.errors.length && (
                  <details className="discovery-warnings">
                    <summary>
                      {scan.items.length ? "已找到实例；" : ""}
                      {scan.errors.length} 个地域暂未查询成功
                    </summary>
                    <ul>
                      {scan.errors.map((message, index) => (
                        <li key={index}>{message}</li>
                      ))}
                    </ul>
                  </details>
                )}
                <div
                  className="table-wrap discovery-table"
                  tabIndex={0}
                  role="region"
                  aria-label="发现的实例"
                >
                  <Table aria-label="发现的实例明细">
                    <thead>
                      <tr>
                        <th>
                          <Checkbox
                            aria-label="选择全部发现实例"
                            indeterminate={
                              selected.length > 0 &&
                              selected.length < scan.items.length
                            }
                            checked={
                              !!scan.items.length &&
                              selected.length === scan.items.length
                            }
                            onChange={(e) =>
                              setSelected(
                                e.target.checked
                                  ? scan.items.map((i) => i.region + "|" + i.id)
                                  : [],
                              )
                            }
                          />
                        </th>
                        <th>实例</th>
                        <th>地域</th>
                        <th>状态</th>
                        <th>公网 IP</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedCandidates.map((i) => {
                        const candidateKey = i.region + "|" + i.id;
                        return (
                          <tr key={candidateKey}>
                            <td>
                              <Checkbox
                                aria-label={"选择 " + i.name}
                                checked={selectedSet.has(candidateKey)}
                                onChange={(e) =>
                                  setSelected((prev) =>
                                    e.target.checked
                                      ? prev.includes(candidateKey)
                                        ? prev
                                        : [...prev, candidateKey]
                                      : prev.filter((x) => x !== candidateKey),
                                  )
                                }
                              />
                            </td>
                            <td className="discovery-name">
                              <Input
                                aria-label={i.name + " 实例名称"}
                                value={displayName(i)}
                                maxLength={80}
                                disabled={busy}
                                onChange={(e) =>
                                  setNames({
                                    ...names,
                                    [candidateKey]: e.target.value,
                                  })
                                }
                              />
                              <div className="subline mono">{i.id}</div>
                            </td>
                            <td data-label="地域" title={i.region}>
                              {regionName(i.region)}
                            </td>
                            <td data-label="状态">
                              {i.status === "Running"
                                ? "运行中"
                                : i.status === "Stopped"
                                  ? "已停止"
                                  : i.status}
                            </td>
                            <td data-label="公网 IP">
                              {i.ip.join(", ") || "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </Table>
                  {!scan.items.length && (
                    <p className="empty">没有发现可添加的实例</p>
                  )}
                </div>
                <small className="muted">
                  添加后默认启用保活，可在实例页面关闭；会按规则启动符合条件的已停止实例
                </small>
                <div className="form-actions">
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => setScan(undefined)}
                  >
                    重新填写
                  </button>
                  <PendingButton
                    busy={busy}
                    disabled={!selected.length}
                    pendingLabel="正在添加"
                    onClick={importSelected}
                  >
                    添加所选实例
                  </PendingButton>
                </div>
              </>
            )}
          </Form>
        )}
      </DataRegion>
    </Modal>
  );
}
