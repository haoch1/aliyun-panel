import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import express from "express";
import { compressedAssets } from "../server/compressed-assets.mjs";

const execute = promisify(execFile);
const scripts = join(import.meta.dirname, "..", "scripts");

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), ".aliyun-assets-scripts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("gzip 与原文件的 HEAD、缓存验证及构建文件替换", async (t) => {
  const dir = await scratch(t);
  const source = "console.log('panel');".repeat(100);
  const zipped = gzipSync(source);
  await writeFile(join(dir, "main.js"), source);
  await writeFile(join(dir, "main.js.gz"), zipped);
  await writeFile(join(dir, "plain.js"), source);
  await writeFile(join(dir, "old.js.gz"), zipped);
  const app = express();
  app.use(
    compressedAssets(dir),
    express.static(dir, { immutable: true, maxAge: "1y" }),
  );
  app.use((_req, res) => res.status(404).type("text").send("missing"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) =>
    server.once("listening", resolve).once("error", reject),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const send = (path, method = "GET", headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path,
          method,
          headers: { "Accept-Encoding": "gzip", ...headers },
          agent: false,
        },
        async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.once("error", reject).end();
    });
  const head = await send("/main.js", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal(Number(head.headers["content-length"]), zipped.length);
  assert.match(head.headers["content-type"], /javascript/);
  assert.match(head.headers.vary, /Accept-Encoding/i);
  assert.match(head.headers["cache-control"], /immutable/);
  assert.ok(head.headers.etag);
  const cached = await send("/main.js", "GET", {
    "If-None-Match": head.headers.etag,
  });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
  assert.equal(cached.headers.vary, head.headers.vary);
  const identity = await send("/main.js", "GET", {
    "Accept-Encoding": "gzip;q=0.3, identity;q=1",
    "If-None-Match": head.headers.etag,
  });
  assert.equal(identity.status, 200);
  assert.equal(identity.body.toString(), source);
  assert.notEqual(identity.headers.etag, head.headers.etag);
  assert.equal(identity.headers.vary, head.headers.vary);
  const refused = { "Accept-Encoding": "gzip;q=0, identity;q=0" };
  const gzipOnly = { "Accept-Encoding": "gzip, identity;q=0" };
  for (const [path, method, headers] of [
    ["/main.js", "HEAD", refused],
    ["/plain.js", "GET", gzipOnly],
    ["/plain.js", "GET", { "Accept-Encoding": "*;q=0" }],
  ]) {
    const response = await send(path, method, headers);
    assert.equal(response.status, 406);
    assert.equal(response.body.length, 0);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers.vary, head.headers.vary);
    assert.equal(response.headers["content-encoding"], undefined);
  }
  assert.equal((await send("/plain.js")).headers.vary, head.headers.vary);
  // A gzip-only client can pick up a sidecar published after startup.
  await writeFile(join(dir, "plain.js.gz"), zipped);
  const added = await send("/plain.js", "GET", gzipOnly);
  assert.equal(added.status, 200);
  assert.equal(added.headers["content-encoding"], "gzip");
  assert.deepEqual(added.body, zipped);
  assert.equal((await send("/old.js")).status, 404);
  assert.equal((await send("/old.js", "GET", gzipOnly)).status, 404);
  await rm(join(dir, "main.js.gz"));
  const fallback = await send("/main.js");
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.toString(), source);
  assert.equal(fallback.headers["content-encoding"], undefined);
  assert.equal(fallback.headers.etag, identity.headers.etag);
  const lostGzip = await send("/main.js", "GET", gzipOnly);
  assert.equal(lostGzip.status, 406);
  assert.equal(lostGzip.headers["cache-control"], "no-store");
  assert.equal(lostGzip.headers["content-encoding"], undefined);
  await rm(join(dir, "main.js"));
  const missing = await send("/main.js");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.toString(), "missing");
  assert.equal(missing.headers["content-encoding"], undefined);
  assert.equal((await send("/main.js", "GET", gzipOnly)).status, 404);
});

test("压缩构建限制同时读取的文件数，原子替换产物并移除失效副本", async (t) => {
  const dir = await scratch(t);
  const assets = join(dir, "dist", "assets");
  await mkdir(join(assets, "folder.js"), { recursive: true });
  const source = "body{color:blue}".repeat(200);
  const names = Array.from({ length: 12 }, (_, index) => index + ".css");
  await Promise.all(names.map((name) => writeFile(join(assets, name), source)));
  await writeFile(join(assets, "tiny.js"), "small");
  await writeFile(join(assets, "noise.js"), randomBytes(1024));
  for (const name of ["tiny.js", "noise.js", names[0]])
    await writeFile(join(assets, name + ".gz"), "old");
  const old = join(dir, "previous");
  await link(join(assets, names[0] + ".gz"), old);

  // Observe the real CLI under delayed file reads, independently of host I/O speed.
  const observer = `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { setTimeout } from "node:timers/promises";
    const read = fs.readFile;
    let pending = 0, peak = 0;
    fs.readFile = async (...args) => {
      peak = Math.max(peak, ++pending);
      try { await setTimeout(10); return await read(...args); }
      finally { pending--; }
    };
    syncBuiltinESMExports();
    process.once("beforeExit", () => assert.ok(peak > 1 && peak <= 4, "concurrent reads: " + peak));
  `;
  await execute(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(observer),
      join(scripts, "compress-assets.mjs"),
    ],
    { cwd: dir },
  );
  for (const name of names)
    assert.equal(
      gunzipSync(await readFile(join(assets, name + ".gz"))).toString(),
      source,
    );
  assert.equal(await readFile(old, "utf8"), "old");
  const generated = await readdir(assets);
  for (const name of ["tiny.js.gz", "noise.js.gz", "folder.js.gz"])
    assert.ok(!generated.includes(name));
  assert.ok(!generated.some((name) => name.endsWith(".tmp")));
});

test("写入压缩产物失败时清理临时文件，完成其他已启动的任务", async (t) => {
  const dir = await scratch(t);
  const assets = join(dir, "dist", "assets");
  await mkdir(join(assets, "bad.js.gz"), { recursive: true });
  const source = "a".repeat(2048);
  for (const name of ["bad.js", "good.js"])
    await writeFile(join(assets, name), source);
  await assert.rejects(
    execute(process.execPath, [join(scripts, "compress-assets.mjs")], {
      cwd: dir,
    }),
  );
  assert.equal(
    gunzipSync(await readFile(join(assets, "good.js.gz"))).toString(),
    source,
  );
  assert.ok(!(await readdir(assets)).some((name) => name.endsWith(".tmp")));
});

test("开发服务退出时保留失败码并停止 watch 派生的后端", async (t) => {
  const dir = await scratch(t);
  await mkdir(join(dir, "bin"));
  const vite = join(dir, "node_modules", "vite", "bin");
  await mkdir(vite, { recursive: true });
  await writeFile(
    join(dir, "bin", "aliyun-panel.mjs"),
    `
    import { writeFileSync } from "node:fs";
    writeFileSync("backend.pid", String(process.pid));
    setTimeout(() => writeFileSync("orphan", "still running"), 9000);
  `,
  );
  await writeFile(
    join(vite, "vite.js"),
    `
    const { existsSync } = require("node:fs");
    setInterval(() => { if (existsSync("backend.pid")) process.exit(23); }, 20);
    setTimeout(() => process.exit(24), 5000);
  `,
  );
  await assert.rejects(
    execute(process.execPath, [join(scripts, "dev.mjs")], {
      cwd: dir,
      windowsHide: true,
      timeout: 15000,
    }),
    (error) => error.code === 23,
  );
  const pid = Number(await readFile(join(dir, "backend.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.ok(!(await readdir(dir)).includes("orphan"));
});
