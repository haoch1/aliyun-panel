import { existsSync, readdirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

const assetPath = /^\/[\w-][\w.-]*\.(?:css|js)$/;

async function isFile(path) {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

function unavailable(res) {
  res.status(406).set("Cache-Control", "no-store").end();
}

export function compressedAssets(directory) {
  const files = new Set(
    (existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true })
      : []
    )
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );
  const compressed = new Set();
  for (const name of files) {
    if (files.has(name + ".gz")) compressed.add("/" + name);
  }
  return async (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const path = req.path;
    if (!assetPath.test(path)) return next();
    res.vary("Accept-Encoding");
    const hasGzip = compressed.has(path);
    const encoding = hasGzip
      ? req.acceptsEncodings("gzip", "identity")
      : req.acceptsEncodings("identity");
    if (encoding === "identity") return next();
    const sidecar = path.slice(1) + ".gz";
    if (!encoding) {
      // Recheck the directory only when the client rules out the usual fallback.
      if (!(await isFile(join(directory, path.slice(1))))) return next();
      if (
        hasGzip ||
        !req.acceptsEncodings("gzip") ||
        !(await isFile(join(directory, sidecar)))
      )
        return unavailable(res);
    }
    res.type(sidecar.endsWith(".css.gz") ? "css" : "js");
    res.set("Content-Encoding", "gzip");
    res.sendFile(
      sidecar,
      { root: directory, maxAge: "1y", immutable: true, acceptRanges: false },
      (error) => {
        if (!error || res.destroyed) return;
        if (!res.headersSent) {
          // A deployment can replace the sidecar between stat and stream open.
          for (const header of [
            "Content-Encoding",
            "Content-Type",
            "Content-Length",
            "Last-Modified",
            "ETag",
            "Cache-Control",
          ])
            res.removeHeader(header);
          if (error.status === 404 || error.code === "EISDIR") {
            if (req.acceptsEncodings("identity")) return next();
            return isFile(join(directory, path.slice(1))).then(
              (exists) => (exists ? unavailable(res) : next()),
              next,
            );
          }
        }
        next(error);
      },
    );
  };
}
