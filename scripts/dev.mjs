import { execFile, spawn } from "node:child_process";
import { join } from "node:path";

const children = [
  spawn(process.execPath, ["--watch", "bin/aliyun-panel.mjs"], {
    stdio: "inherit",
  }),
  spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    stdio: "inherit",
  }),
];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      continue;
    if (process.platform === "win32") {
      // Terminating the watcher alone leaves its backend process running.
      const taskkill = join(process.env.SystemRoot, "System32", "taskkill.exe");
      execFile(
        taskkill,
        ["/PID", String(child.pid), "/T", "/F"],
        {
          windowsHide: true,
        },
        (error) => {
          if (error) child.kill();
        },
      );
    } else {
      child.kill();
    }
  }
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
for (const child of children) {
  child.once("error", (error) => {
    console.error(error.message);
    stop(1);
  });
  child.once("exit", (code) => stop(code ?? 1));
}
