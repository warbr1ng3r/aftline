// Server helpers for the recording pipeline. Not a command: imported by capture.mjs, assemble.mjs and serve.mjs.
//
// Two servers, both bound to 127.0.0.1 and both stopped by their stop() function:
//
// 1. startPinnedServer({ checkout, port, mode }) — the production build of <checkout> served with the repository's
//    fixture preload tests/browser/fixtures/pinned-catalog.cjs, laid out exactly like the pinnedServer fixture of
//    tests/browser/pinned-catalog-recovery.spec.ts: a fresh directory that holds a .next directory of symlinks to
//    every entry of the checkout's .next except "cache", a symlink to node_modules and one to package.json. It has
//    no public/ directory. The catalog mode is read from a file before every provider call, so the caller switches
//    the page's state with setMode(name) between two page loads. In a "captured-proof-*" mode no request reaches a
//    public provider: every chain read is answered from tests/fixtures/forecast-receipt-concurrency.json and every
//    uncaptured read fails.
// 2. startStaticServer({ directory, port }) — the files of one directory over HTTP with Range support, to play a
//    recorded clip in Chromium through the real <video> element as the deployed page does.
//
// Nothing is written into the checkout: the fresh directory is created under the system's temporary directory and
// removed by stop().

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const FIXTURE = "./tests/browser/fixtures/pinned-catalog.cjs";
const FIXTURE_MODE_FILE = "AFTLINE_TEST_PINNED_CATALOG_MODE_FILE";
const TYPES = { ".mp4": "video/mp4", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".vtt": "text/vtt; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".json": "application/json" };
export const PORTS = [3185, 3186, 3187, 3188, 3189, 3190];

/** The first port of `ports` that nothing listens on. */
export async function freePort(ports = PORTS) {
  for (const port of ports) {
    const probe = createNetServer();
    const busy = await new Promise(settle => {
      probe.once("error", () => settle(true));
      probe.listen(port, "127.0.0.1", () => settle(false));
    });
    if (!busy) {
      await new Promise(close => probe.close(close));
      return port;
    }
  }
  throw new Error(`Every port is in use: ${ports.join(", ")}`);
}

async function waitUntil(check, label, log, attempts = 300) {
  for (let attempt = 0; ; attempt++) {
    if (await check().catch(() => false)) return;
    if (attempt >= attempts) throw new Error(`${label} did not start:\n${log()}`);
    await new Promise(wait => setTimeout(wait, 100));
  }
}

/**
 * Serves the build of `checkout`; with `fixture` (the default) through the catalog preload and its mode file.
 * `preloads` are further modules the server requires after the repository's fixture (see preloads/live-lead.cjs);
 * `env` are further variables of the server's environment.
 */
export async function startPinnedServer({ checkout, port, mode = "outage", fixture = true, tag = "pinned", preloads = [], env = {} }) {
  const buildId = await readFile(join(checkout, ".next", "BUILD_ID"), "utf8").catch(() => undefined);
  if (!buildId) throw new Error(`No production build in ${checkout} (.next/BUILD_ID is missing).`);
  const directory = await mkdtemp(join(tmpdir(), `aftline-walkthrough-${tag}-`));
  const app = join(directory, "app");
  const build = join(app, ".next");
  const modeFile = join(directory, "catalog-mode");
  await mkdir(build, { recursive: true });
  await writeFile(modeFile, mode);
  // No "cache" symlink, so that no earlier catalog lookup can answer from a cache entry and no write reaches the checkout.
  for (const entry of await readdir(join(checkout, ".next"))) {
    if (entry !== "cache") await symlink(resolve(checkout, ".next", entry), join(build, entry));
  }
  await symlink(resolve(checkout, "node_modules"), join(app, "node_modules"));
  await symlink(resolve(checkout, "package.json"), join(app, "package.json"));
  const base = `http://127.0.0.1:${port}`;
  const args = [...(fixture ? ["--require", FIXTURE] : []), ...preloads.flatMap(file => ["--require", resolve(file)])];
  args.push("node_modules/next/dist/bin/next", "start", fixture ? app : ".", "-H", "127.0.0.1", "-p", String(port));
  let log = "";
  const server = spawn(process.execPath, args, {
    cwd: checkout, env: { ...process.env, ...env, [FIXTURE_MODE_FILE]: modeFile }, stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", chunk => { log += chunk; });
  server.stderr.on("data", chunk => { log += chunk; });
  const closed = once(server, "close");
  // /compare?live=1 only redirects to the window of the current quarter hour; no provider is asked.
  await waitUntil(async () => (await fetch(`${base}/compare?live=1`, { redirect: "manual" }).catch(() => undefined))?.status === 307,
    "The server", () => log);
  return {
    base, port, modeFile, directory,
    async setMode(next) { await writeFile(modeFile, next); },
    async stop() {
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        const force = setTimeout(() => server.kill("SIGKILL"), 5_000);
        await closed;
        clearTimeout(force);
      }
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Serves the files of `directory` at "/" (the default document is index.html when present). */
export async function startStaticServer({ directory, port }) {
  const root = resolve(directory);
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
      let file = join(root, pathname);
      if (!file.startsWith(root)) throw new Error("outside the directory");
      if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, "index.html");
      const { size } = await stat(file);
      const type = TYPES[extname(file)] ?? "application/octet-stream";
      response.setHeader("content-type", type);
      response.setHeader("accept-ranges", "bytes");
      response.setHeader("cache-control", "no-store");
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
      if (range) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start >= size || start > end) { response.writeHead(416, { "content-range": `bytes */${size}` }); response.end(); return; }
        response.writeHead(206, { "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
        if (request.method === "HEAD") response.end(); else createReadStream(file, { start, end }).pipe(response);
        return;
      }
      response.writeHead(200, { "content-length": size });
      if (request.method === "HEAD") response.end(); else createReadStream(file).pipe(response);
    } catch {
      response.writeHead(404);
      response.end("not found");
    }
  });
  await new Promise(listen => server.listen(port, "127.0.0.1", listen));
  return {
    base: `http://127.0.0.1:${port}`, port,
    async stop() {
      server.closeAllConnections?.();
      await new Promise(close => server.close(close));
    },
  };
}
