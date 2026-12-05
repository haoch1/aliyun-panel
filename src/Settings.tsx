import { Form } from "./components/ui/Form";
import { Input } from "./components/ui/Input";
import { Checkbox } from "./components/ui/Checkbox";
import {
  notificationChoices,
  notificationSelection,
} from "../shared/notification-preferences";
import type { NotificationType } from "../shared/notification-preferences";
import {
  formatNotification,
  notificationIcon,
  notificationExamples,
} from "../shared/notifications";
import {
  ChevronDown,
  SlidersHorizontal as HeadingSettingsIcon,
} from "lucide-react";
import Select from "./components/ui/Select";
import TimePicker from "./components/ui/TimePicker";
import TimezoneSelect from "./components/ui/TimezoneSelect";
import {
  api,
  date,
  Empty,
  ErrorBox,
  Field,
  Switch,
  useData,
  usePanel,
} from "./lib";
import { useMemo, useState } from "react";
import type { Settings } from "../shared/types";
import { logRetentionOptions } from "../shared/log-retention";
import { PendingButton } from "./components/ui/PendingButton";
import { PageHeader } from "./components/ui/PageHeader";
import { Card } from "./components/ui/Card";
import { Table } from "./components/ui/Table";
import {
  DataRegion,
  LoadingTable,
  PageLoading,
} from "./components/ui/DataRegion";

const notificationFields = [
  "telegramToken",
  "telegramChatId",
  "telegramEnabled",
  "events",
  "apiBase",
] as const;

export default function SettingsPage() {
  const p = usePanel();
  const [draft, setS] = useState<Settings>();
  const s = draft ?? p.settings;
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [error, setError] = useState("");
  const [example, setExample] = useState("keepalive");
  const [hours, setHours] = useState(720);
  const outbox = useData<{ items: any[]; at: number }>(
    "/notifications",
    p.revision,
  );
  const selected = useMemo(() => (s ? notificationSelection(s) : []), [s]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!s || saving) return;
    setSaving(true);
    setError("");
    try {
      const clean = Object.fromEntries(
        notificationFields.map((k) => [
          k,
          k === "events" ? notificationSelection(s) : s.notifications[k],
        ]),
      );
      const { keepAliveDefault: _, ...editable } = s;
      setS(
        await api("/settings", { ...editable, notifications: clean }, "PUT"),
      );
      p.refresh();
      p.notice("设置已保存");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const testNotify = async () => {
    if (testing) return;
    setTesting(true);
    try {
      const r = await api("/notifications/test", {});
      p.notice(
        r.channels.length
          ? "TG 测试消息已入队"
          : "请先保存 Token、Chat ID 并启用 TG",
      );
      p.refresh();
    } catch (e) {
      p.notice((e as Error).message, true);
    } finally {
      setTesting(false);
    }
  };
  const renewSession = async () => {
    if (renewing) return;
    setRenewing(true);
    try {
      const r = await api("/session", { hours });
      p.notice("会话有效至 " + date(r.expires));
    } catch (e) {
      p.notice((e as Error).message, true);
    } finally {
      setRenewing(false);
    }
  };
  if (!s)
    return p.initialLoading ? (
      <PageLoading page="settings" />
    ) : (
      <Empty>暂时无法读取设置，请刷新重试</Empty>
    );
  const n = s.notifications;
  const dailyEnabled = selectedSet.has("daily");
  const preview =
    notificationExamples.find((v) => v.id === example) ||
    notificationExamples[0];
  const selectNotifications = (events: NotificationType[]) => {
    setS({
      ...s,
      dailyReport: events.includes("daily"),
      notifications: { ...n, events },
    });
  };
  const toggleNotification = (type: NotificationType, checked: boolean) =>
    selectNotifications(
      checked
        ? selectedSet.has(type)
          ? selected
          : [...selected, type]
        : selected.filter((v) => v !== type),
    );
  const setN = (key: string, value: string | boolean) =>
    setS({ ...s, notifications: { ...n, [key]: value } });
  return (
    <div className="settings-page">
      <PageHeader title="系统设置" icon={HeadingSettingsIcon} />
      <Form id="panel-settings" className="form-stack" onSubmit={save}>
        <Card title="监控设置">
          <div className="form-stack">
            <div className="form-grid">
              <Field label="检测间隔">
                <Select
                  disabled={saving}
                  value={s.checkInterval}
                  onChange={(e) =>
                    setS({ ...s, checkInterval: +e.target.value })
                  }
                >
                  {[60, 300, 900, 1800, 3600].map((v) => (
                    <option key={v} value={v}>
                      {v / 60} 分钟
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="账单刷新间隔">
                <Select
                  disabled={saving}
                  value={s.billingInterval}
                  onChange={(e) =>
                    setS({ ...s, billingInterval: +e.target.value })
                  }
                >
                  {[300, 900, 3600, 21600, 86400].map((v) => (
                    <option key={v} value={v}>
                      {v < 3600 ? v / 60 + " 分钟" : v / 3600 + " 小时"}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <label className="check-row">
              <Checkbox
                disabled={saving}
                checked={s.billingEnabled}
                onChange={(e) =>
                  setS({ ...s, billingEnabled: e.target.checked })
                }
              />
              <span>读取账单和余额</span>
            </label>
          </div>
        </Card>
        <Card title="日志设置">
          <div className="log-settings-row">
            <Field
              label="最多保留日志条数"
              hint="各类型共用上限；调低后立即删除最早的超额记录。"
            >
              <Select
                disabled={saving}
                value={s.logRetentionLimit}
                onChange={(e) =>
                  setS({ ...s, logRetentionLimit: +e.target.value })
                }
              >
                {logRetentionOptions.map((v) => (
                  <option key={v} value={v}>
                    {v.toLocaleString("zh-CN")} 条
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </Card>
        <Card
          title="Telegram 通知"
          className="notification-settings"
          action={
            <Switch
              disabled={saving}
              checked={n.telegramEnabled}
              onChange={(v) => setN("telegramEnabled", v)}
              label="启用 Telegram"
            />
          }
        >
          <div className="form-stack">
            <div className="form-grid">
              <Field label="Bot Token">
                <Input
                  type="password"
                  autoComplete="off"
                  disabled={saving}
                  placeholder={
                    n.telegramConfigured ? "已配置，留空保留" : "输入 Bot Token"
                  }
                  value={n.telegramToken}
                  onChange={(e) => setN("telegramToken", e.target.value)}
                />
              </Field>
              <Field label="Chat ID">
                <Input
                  disabled={saving}
                  value={n.telegramChatId}
                  onChange={(e) => setN("telegramChatId", e.target.value)}
                />
              </Field>
            </div>
            <Field label="Telegram API 地址">
              <Input
                type="url"
                required
                disabled={saving}
                value={n.apiBase}
                onChange={(e) => setN("apiBase", e.target.value)}
              />
            </Field>
            <fieldset
              className="notification-types"
              aria-labelledby="notification-types-title"
              disabled={saving}
            >
              <legend>
                <span id="notification-types-title">通知类型</span>
                <span className="notification-selection-actions">
                  <button
                    type="button"
                    className="button small"
                    disabled={
                      saving || selected.length === notificationChoices.length
                    }
                    onClick={() =>
                      selectNotifications(
                        notificationChoices.map((v) => v.value),
                      )
                    }
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="button small"
                    disabled={saving || selected.length === 0}
                    onClick={() => selectNotifications([])}
                  >
                    取消全选
                  </button>
                </span>
              </legend>
              <div className="notification-type-grid">
                {notificationChoices.map((v) => (
                  <label key={v.value} className="check-row">
                    <Checkbox
                      checked={selectedSet.has(v.value)}
                      onChange={(e) =>
                        toggleNotification(v.value, e.target.checked)
                      }
                    />
                    <span>{v.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div
              className="form-grid notification-report-settings"
              data-enabled={dailyEnabled}
            >
              <Field label="日报时间">
                <TimePicker
                  disabled={saving || !dailyEnabled}
                  value={s.reportTime}
                  onChange={(value) => setS({ ...s, reportTime: value })}
                />
              </Field>
              <Field label="日报时区">
                <TimezoneSelect
                  disabled={saving || !dailyEnabled}
                  value={s.timezone}
                  onChange={(value) => setS({ ...s, timezone: value })}
                />
              </Field>
            </div>
            <details className="notification-preview notification-preview-disclosure">
              <summary>
                <ChevronDown size={15} aria-hidden="true" />
                <span>通知示例</span>
              </summary>
              <div className="notification-preview-body">
                <div className="section-heading">
                  <span className="muted">消息类型</span>
                  <Select
                    aria-label="消息类型"
                    value={example}
                    onChange={(e) => setExample(e.target.value)}
                  >
                    {notificationExamples.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div
                  className="notification-example"
                  dangerouslySetInnerHTML={{
                    __html: formatNotification(preview.item, true),
                  }}
                />
              </div>
            </details>
          </div>
        </Card>
        <ErrorBox error={error} />
        <div className="form-actions">
          <PendingButton
            type="button"
            className="button"
            busy={testing}
            pendingLabel="正在发送测试通知"
            onClick={testNotify}
          >
            测试通知
          </PendingButton>
          <PendingButton
            type="submit"
            className="button primary"
            busy={saving}
            pendingLabel="正在保存"
          >
            保存设置
          </PendingButton>
        </div>
      </Form>
      <Card title="登录有效期">
        <div className="form-stack">
          <div className="row session-row">
            <Select
              aria-label="续期时长"
              disabled={renewing}
              value={hours}
              onChange={(e) => setHours(+e.target.value)}
            >
              {[
                [12, "12 小时"],
                [24, "1 天"],
                [168, "7 天"],
                [720, "30 天"],
                [2160, "90 天"],
              ].map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
            <PendingButton
              type="button"
              className="button"
              busy={renewing}
              pendingLabel="正在续期登录"
              onClick={renewSession}
            >
              续期登录
            </PendingButton>
          </div>
        </div>
      </Card>
      <Card title="最近通知">
        <ErrorBox error={outbox.error} />
        <DataRegion
          pending={outbox.initialLoading}
          placeholder={
            <LoadingTable
              tableClassName="notification-table"
              columns={["时间", "通知", "投递状态"]}
            />
          }
        >
          <div className="table-wrap">
            <Table className="notification-table" aria-label="最近通知记录">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>通知</th>
                  <th>投递状态</th>
                </tr>
              </thead>
              <tbody>
                {outbox.data?.items.slice(0, 5).map((r) => (
                  <tr key={r.id}>
                    <td data-label="时间">{date(r.at)}</td>
                    <td data-label="通知">
                      <span aria-hidden="true">{notificationIcon(r)}</span>{" "}
                      {r.title}
                      {r.error && (
                        <div className="subline danger-text">{r.error}</div>
                      )}
                    </td>
                    <td data-label="投递状态">
                      {r.status === "sent"
                        ? "已发送"
                        : r.status === "failed"
                          ? "失败"
                          : r.status === "skipped"
                            ? "已跳过"
                            : "等待发送"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
            {!outbox.data?.items.length && <Empty>暂无 TG 通知</Empty>}
          </div>
        </DataRegion>
      </Card>
    </div>
  );
}
