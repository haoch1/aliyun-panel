import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const directory = "dist/assets";
const compress = promisify(gzip);
const files = (await readdir(directory, { withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name);
const existing = new Set(files);
const assets = files.filter((name) => /\.(?:css|js)$/.test(name)).values();

async function worker() {
  for (const name of assets) {
    const path = join(directory, name);
    const source = await readFile(path);
    const result =
      source.length >= 1024 ? await compress(source, { level: 9 }) : null;
    const sidecar = path + ".gz";
    if (!result || result.length >= source.length) {
      if (existing.has(name + ".gz")) await rm(sidecar, { force: true });
      continue;
    }
    const temporary = sidecar + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, result);
      await rename(temporary, sidecar);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

// Keep at most four source buffers and gzip operations in flight at once.
const workers = await Promise.allSettled(Array.from({ length: 4 }, worker));
const failure = workers.find((result) => result.status === "rejected");
if (failure) throw failure.reason;
