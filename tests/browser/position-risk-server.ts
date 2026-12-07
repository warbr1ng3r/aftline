import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";

// The production build of this checkout behind fetch wrappers, started by the position-risk specs only. Each wrapper
// is a preload of the server process, in the order given; the last one runs first. A wrapper's mode file holds the
// mode it answers from, and a missing file is the healthy mode of the outage wrappers. A helper, not a spec: Playwright
// loads only the *.spec.ts files.

export type BuildServer = { base: string; file: string; setMode(mode: string | undefined): Promise<void>; stop(): Promise<void> };

export async function startBuildServer(preloads: string | string[], variable: string, mode?: string): Promise<BuildServer> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  listener.close();
  await once(listener, "close");

  const directory = await mkdtemp(join(tmpdir(), "aftline-position-risk-"));
  const file = join(directory, "mode");
  if (mode !== undefined) await writeFile(file, mode);
  const base = `http://127.0.0.1:${address.port}`;
  // Keep an earlier successful catalog lookup from hiding a later fixture mode.
  const build = join(directory, ".next");
  await mkdir(build);
  for (const entry of await readdir(".next")) {
    if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
  }
  await symlink(resolve("node_modules"), join(directory, "node_modules"));
  await symlink(resolve("package.json"), join(directory, "package.json"));
  const server = spawn(process.execPath, [
    ...[preloads].flat().flatMap(preload => ["--require", preload]),
    "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
  ], { env: { ...process.env, [variable]: file }, stdio: "inherit" });
  const closed = once(server, "close");
  const stop = async () => {
    server.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await expect.poll(async () => {
      const response = await fetch(`${base}/compare?live=1`, { redirect: "manual" }).catch(() => undefined);
      return response?.status;
    }).toBe(307);
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, file, setMode: next => next === undefined ? rm(file, { force: true }) : writeFile(file, next), stop };
}
