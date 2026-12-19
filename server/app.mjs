import express from "express";
import helmet from "helmet";
import { compressedAssets } from "./compressed-assets.mjs";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import * as V from "./validation.mjs";
import { errorText } from "./aliyun.mjs";
import { registerConnections } from "./connections.mjs";
import { BillingService, billingCycle } from "./billing.mjs";
export function createApp(
  { store, gateway, service, jobs, notify, engine },
  {
    dist = resolve("dist"),
    publicOrigin = process.env.PUBLIC_ORIGIN || "",
    testMode = false,
  } = {},
) {
  const app = express();
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          connectSrc: ["'self'"],
          fontSrc: ["'self'", "data:"],
          imgSrc: ["'self'", "data:"],
          upgradeInsecureRequests: publicOrigin.startsWith("https:")
            ? []
            : null,
        },
      },
      strictTransportSecurity: publicOrigin.startsWith("https:")
        ? undefined
        : false,
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use("/api", (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const expected = publicOrigin || `${req.protocol}://${req.headers.host}`;
      if (
        (req.headers.origin && req.headers.origin !== expected) ||
        req.headers["sec-fetch-site"] === "cross-site"
      )
        return res.status(403).json({ error: "请求来源不被允许" });
    }
    next();
  });
  app.use("/api", express.json({ limit: "256kb" }));
  const token = (req) =>
    /(?:^|;\s*)aliyun_panel_session=([a-f0-9]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    )?.[1];
  const cookie = (res, s) =>
    res.cookie("aliyun_panel_session", s.token, {
      httpOnly: true,
      sameSite: "strict",
      secure: publicOrigin.startsWith("https:"),
      path: "/",
      maxAge: s.expires - Date.now(),
    });
  const route = (method, path, fn) => app[method](path, fn);
  const tries = new Map();
  const authBody = z
    .object({
      password: z.string().min(1).max(200),
      sessionHours: z.number().int().min(12).max(2160).default(720),
    })
    .strict();
  app.get("/api/health", (_req, res) =>
    res.json({
      ok: true,
      service: "aliyun-panel",
      version: "0.1.0",
      testMode,
      heartbeat: store.get("health", "engine")?.at,
    }),
  );
  const sessionInfo = (req) => {
    const s = store.session(token(req));
    return {
      initialized: !!store.config("admin"),
      authenticated: !!s,
      csrf: s?.csrf,
      expires: s?.expires,
      testMode,
    };
  };
  app.get("/api/auth", (req, res) => res.json(sessionInfo(req)));
  for (const path of ["setup", "login"])
    route("post", "/api/" + path, (req, res) => {
      const key = req.socket.remoteAddress || "local",
        old = tries.get(key) || { count: 0, until: 0 };
      if (old.until > Date.now() && old.count >= 10)
        throw Object.assign(new Error("尝试过多，请稍后重试"), { status: 429 });
      const n =
        old.until > Date.now()
          ? { ...old, count: old.count + 1 }
          : { count: 1, until: Date.now() + 600000 };
      tries.set(key, n);
      if (tries.size > 2000)
        for (const [k, v] of tries) if (v.until < Date.now()) tries.delete(k);
      const data = authBody.parse(req.body);
      const s = store.transaction(() => {
        if (path === "setup") {
          if (store.config("admin"))
            throw Object.assign(new Error("面板已初始化"), { status: 409 });
          if (data.password.length < 12) throw new Error("管理员密码至少 12 位");
          store.setPassword(data.password);
        } else if (!store.verifyPassword(data.password))
          throw Object.assign(new Error("密码不正确"), { status: 401 });
        return store.createSession(data.sessionHours);
      });
      tries.delete(key);
      cookie(res, s);
      res.json({ csrf: s.csrf, expires: s.expires });
    });
  app.use("/api", (req, res, next) => {
    const s = store.session(token(req));
    if (!s) return res.status(401).json({ error: "请先登录" });
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const csrf = req.headers["x-csrf-token"];
      if (
        typeof csrf !== "string" ||
        Buffer.byteLength(csrf) !== Buffer.byteLength(s.csrf) ||
        !timingSafeEqual(Buffer.from(csrf), Buffer.from(s.csrf))
      )
        return res.status(403).json({ error: "会话校验失败，请重新登录" });
    }
    req.panelSession = s;
    next();
  });
  const billing = engine.billing || new BillingService(store, gateway, service);
  registerConnections(route, { store, gateway, service, jobs });
  route("post", "/api/logout", (req, res) => {
    store.deleteSession(token(req));
    res.clearCookie("aliyun_panel_session", { path: "/" });
    res.json({ ok: true });
  });
  route("post", "/api/session", (req, res) => {
    const hours = z.number().int().min(12).max(2160).parse(req.body.hours),
      s = store.renewSession(token(req), hours);
    if (!s) return res.status(401).json({ error: "会话已过期，请重新登录" });
    cookie(res, { token: token(req), expires: s.expires });
    res.json(s);
  });
  route("get", "/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("X-Accel-Buffering", "no");
    if (req.method === "HEAD") return res.end();
    res.flushHeaders();
    const cleanup = () => {
      clearInterval(timer);
      store.onEvent.delete(event);
      store.onClose.delete(end);
      res.off("close", cleanup);
      res.off("error", disconnect);
    };
    const end = () => {
      cleanup();
      res.end();
    };
    const disconnect = () => {
      cleanup();
      res.destroy();
    };
    const write = (frame) => {
      if (res.destroyed || res.writableEnded) return cleanup();
      try {
        // EventSource reconciles on reconnect. Bound the buffer of a stalled reader.
        if (!res.write(frame)) disconnect();
      } catch {
        disconnect();
      }
    };
    const event = (type) => write("data: " + JSON.stringify({ type }) + "\n\n");
    const timer = setInterval(() => {
      try {
        if (!store.sessionByHash(req.panelSession.hash)) return end();
        write(": heartbeat\n\n");
      } catch {
        disconnect();
      }
    }, 15000).unref();
    res.once("close", cleanup);
    res.once("error", disconnect);
    store.onEvent.add(event);
    store.onClose.add(end);
    event("connected");
  });
  route("get", "/api/accounts", (_req, res) => {
    const scopesByAccount = Map.groupBy(store.list("scope"), (scope) => scope.accountId);
    res.json({
      items: store.accounts().map((a) => {
        const scopes = scopesByAccount.get(a.id) || [];
        return {
          ...a,
          accessStatus: scopes.some((s) => s.error)
            ? "error"
            : scopes.length
              ? "readable"
              : "pending",
          accessError: scopes
            .filter((s) => s.error)
            .map((s) => s.error)
            .join("；"),
        };
      }),
    });
  });
  route("get", "/api/regions", async (req, res) =>
    res.json({
      items: await gateway.regions(z.string().parse(req.query.accountId)),
    }),
  );
  route("get", "/api/instances", (req, res) =>
    res.json(service.instances(req.query, { traffic: req.query.summary !== "1" })),
  );
  route("post", "/api/refresh", async (req, res) => {
    const { check, ...filter } = z
      .object({
        accountId: z.string().optional(),
        region: V.region.or(z.literal("all")).optional(),
        check: z.boolean().default(false),
      })
      .strict()
      .parse(req.body);
    if (check) {
      await engine.cycle(true, filter);
      await jobs.tick();
    } else await service.refresh(filter);
    res.json(service.instances(filter, { traffic: true }));
  });
  route("put", "/api/keepalive", (req, res) => {
    const v = z
      .object({ target: V.target, keepAlive: z.boolean().nullable() })
      .strict()
      .parse(req.body);
    const i = service.instance(v.target);
    if (!i) throw new Error("实例未纳入监控");
    const rule = store.saveRule(v.target, { keepAlive: v.keepAlive });
    store.audit({
      account: v.target.accountId,
      target: v.target.id,
      action: "keepalive-update",
      detail:
        "保活设置：" +
        (v.keepAlive === null
          ? "跟随全局默认"
          : v.keepAlive
            ? "单独开启"
            : "单独关闭"),
      context: {
        instanceName: i.name,
        accountName: i.accountName,
        region: i.region,
        rule,
      },
    });
    res.json(rule);
  });
  route("put", "/api/rules", async (req, res) => {
    const t = V.target.parse(req.body.target),
      v = V.ruleInput.parse(req.body.rule);
    store.account(t.accountId);
    const i = await service.refreshTarget(t, { usage: v.thresholdEnabled });
    if (v.thresholdEnabled && (i.usage?.quota !== "finite" || i.usage.error))
      throw new Error("CDT 流量不可校验，不能启用流量保护");
    const rule = store.saveRule(t, v);
    store.audit({
      account: t.accountId,
      action: "rule-update",
      target: t.id,
      context: {
        instanceName: i.name,
        accountName: i.accountName,
        region: t.region,
        rule,
      },
      detail: `保活 ${rule.keepAlive === null ? "跟随全局" : rule.keepAlive ? "启用" : "关闭"}；定时 ${v.scheduleEnabled ? "启用" : "关闭"}；流量保护 ${v.thresholdEnabled ? "启用" : "关闭"}`,
    });
    res.json(rule);
  });
  for (const [kind, fields] of Object.entries({
    traffic: [
      "thresholdEnabled",
      "thresholdPercent",
      "thresholdAction",
      "thresholdUnit",
      "thresholdGiB",
      "autoRecover",
      "stoppedMode",
    ],
    schedule: [
      "scheduleEnabled",
      "scheduleStopEnabled",
      "start",
      "stop",
      "timezone",
      "stoppedMode",
    ],
  })) {
    const shape = Object.fromEntries(fields.map((k) => [k, V.ruleInput.shape[k]]));
    const changesSchema = z.object(shape).strict();
    route("put", "/api/rules/" + kind, async (req, res) => {
      const t = V.target.parse(req.body.target);
      const changes = changesSchema.parse(req.body.rule);
      const previous = store.rule(t);
      const merged = V.ruleInput.parse({
        ...Object.fromEntries(
          Object.keys(V.ruleInput.shape).map((k) => [k, previous[k]]),
        ),
        ...changes,
      });
      const i = await service.refreshTarget(t, {
        usage: merged.thresholdEnabled,
      });
      if (
        merged.thresholdEnabled &&
        (i.usage?.quota !== "finite" || i.usage?.error)
      )
        throw new Error("CDT 流量不可校验，不能启用流量保护");
      const rule = store.saveRule(t, changes);
      store.audit({
        account: t.accountId,
        target: t.id,
        action: "rule-update",
        category: "automation",
        detail: (kind === "traffic" ? "流量保护" : "定时关机") + "设置已保存",
        context: { instanceName: i.name, region: t.region, rule },
      });
      res.json(rule);
    });
  }
  route("post", "/api/operations", async (req, res) => {
    const { action, override, stoppedMode, ...t } = V.operationInput.parse(
      req.body,
    );
    res
      .status(202)
      .json(await jobs.manual(t, action, { override, stoppedMode }));
  });
  route("get", "/api/jobs", (_req, res) =>
    res.json({
      items: store
        .recent("job", 100)
        .map((j) => jobs.public(j)),
    }),
  );
  route("post", "/api/jobs/:id/recheck", (req, res) => {
    const j = store.get("job", req.params.id);
    if (!j || j.status !== "attention") throw new Error("此任务不需要核对");
    store.put("job", j.id, {
      ...j,
      status: "submitted",
      submittedAt: Date.now(),
    });
    res.json({ ok: true });
  });
  route("get", "/api/traffic", async (req, res) => {
    const { days, scope, ...q } = req.query;
    const range =
      days === "month"
        ? "month"
        : z.coerce
            .number()
            .int()
            .min(1)
            .max(30)
            .parse(days || 7);
    if (scope === "all" && !Object.keys(q).length)
      return res.json(service.readAllTraffic(range));
    if (scope !== undefined) throw new Error("无效的流量查询范围");
    const t = V.target.parse(q);
    res.json(service.readTraffic(t, range));
  });
  route("get", "/api/settings", (_req, res) =>
    res.json(store.publicSettings()),
  );
  route("put", "/api/settings", (req, res) => {
    const v = V.settingsInput.parse(req.body),
      old = store.settings().notifications,
      n = v.notifications;
    const base = new URL(n.apiBase);
    if (
      !["https:", "http:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new Error("TG API 地址须为有效 HTTP(S) 根地址");
    if (!n.telegramToken) n.telegramToken = old.telegramToken;
    store.saveSettings(v);
    store.audit({
      action: "settings-update",
      detail: "面板设置已保存",
      context: {
        checkInterval: v.checkInterval,
        billingEnabled: v.billingEnabled,
        billingInterval: v.billingInterval,
        logRetentionLimit: store.logLimit(),
        telegramEnabled: n.telegramEnabled,
        events: store.publicSettings().notifications.events,
        dailyReport: store.settings().dailyReport,
      },
    });
    res.json(store.publicSettings());
  });
  route("post", "/api/notifications/test", (_req, res) =>
    res.json({ channels: notify.test() }),
  );
  route("get", "/api/notifications", (_req, res) =>
    res.json({
      items: store.recent("outbox", 50),
      at: Date.now(),
    }),
  );
  route("get", "/api/billing", (_req, res) =>
    res.json(
      billing.view(
        V.cycle.parse(
          typeof _req.query.cycle === "string"
            ? _req.query.cycle
            : billingCycle(),
        ),
        typeof _req.query.accountId === "string" && _req.query.accountId
          ? _req.query.accountId
          : "all",
      ),
    ),
  );
  route("post", "/api/billing/refresh", async (req, res) => {
    const v = z
      .object({
        cycle: V.cycle.default(billingCycle()),
        accountId: z.string().default("all"),
      })
      .strict()
      .parse(req.body);
    res.json(await billing.refresh({ ...v, force: true }));
  });
  route("post", "/api/check", async (_req, res) => {
    await engine.cycle(true);
    await jobs.tick();
    res.json({ ok: true });
  });
  route("get", "/api/audit", (_req, res) =>
    res.json({ items: store.logs(), at: Date.now() }),
  );
  const logQuery = z.object({
    page: z.coerce
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .default(0),
    size: z.coerce.number().int().min(1).max(100).default(20),
    view: z.enum(["all", "events", "checks"]).default("all"),
    level: z.enum(["all", "info", "warning", "error"]).default("all"),
    instance: z.string().default("all"),
    search: z.string().trim().default(""),
  });
  route("get", "/api/audit/page", (req, res) =>
    res.json(store.logPage(logQuery.parse(req.query))),
  );
  route("get", "/api/audit/entry/:id", (req, res) => {
    const entry = store.logDetail(req.params.id);
    return entry
      ? res.json(entry)
      : res.status(404).json({ error: "日志已清理" });
  });
  route("delete", "/api/audit", (_req, res) =>
    res.json({ deleted: store.clearLogs() }),
  );
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在" }));
  app.use((e, req, res, next) => {
    if (res.headersSent) return next(e);
    const raw = e.type === "entity.parse.failed"
      ? "请求体须为有效 JSON"
      : e instanceof z.ZodError
        ? e.issues.map((x) => x.message).join("；")
        : e;
    const message = errorText(raw, [
      req.body?.accessKeyId,
      req.body?.accessKeySecret,
      req.body?.password,
      req.body?.notifications?.telegramToken,
    ].filter((value) => typeof value === "string" && value.length));
    try {
      if (!store.closed && (req.panelSession || store.session(token(req))))
        store.audit({
          action: "request-error",
          status: "failed",
          level: "error",
          detail: message,
          context: {
            endpoint: req.path,
            method: req.method,
            requestId: e.data?.requestId || e.requestId,
          },
        });
    } catch {
      console.error("请求错误未能写入审计日志");
    }
    const status = Number.isInteger(e.status) && e.status >= 400 && e.status <= 599
      ? e.status
      : 400;
    res.status(status).json({ error: message });
  });
  if (existsSync(resolve(dist, "index.html"))) {
    app.use(
      "/assets",
      compressedAssets(resolve(dist, "assets")),
      express.static(resolve(dist, "assets"), {
        immutable: true,
        maxAge: "1y",
      }),
      (_req, res) =>
        res
          .status(404)
          .set("Cache-Control", "no-store")
          .type("text")
          .send("页面资源已更新，请刷新页面。"),
    );
    const template = readFileSync(resolve(dist, "index.html"), "utf8");
    const entry = (req, res) => {
      const json = JSON.stringify(sessionInfo(req)).replace(/</g, "\\u003c");
      const html = template.replace("<!--panel-bootstrap-->", () =>
        `<script id="panel-bootstrap" type="application/json">${json}</script>`,
      );
      res.set("Cache-Control", "no-store").type("html").send(html);
    };
    app.get("/index.html", entry);
    app.use(express.static(dist, { index: false }));
    app.get("/{*path}", entry);
  }
  return app;
}
