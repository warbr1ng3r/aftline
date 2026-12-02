import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, writeKeyPairSigner } from "@solana/kit";
import { DEVNET_GENESIS, DEVNET_RPC_URL } from "../lib/devnet";
import { parseRule } from "../lib/evidence";
import type { ReviewResult } from "../lib/settlement";

const children = new Set<ChildProcess>();

async function testRpc(url: string, method: string, params: unknown[] = []) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`The test RPC returned HTTP ${response.status} for ${method}.`);
  const reply = await response.json();
  if (reply.error) throw new Error(`The test RPC rejected ${method}.`);
  return reply.result;
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Could not reserve a loopback port.");
  server.close();
  await once(server, "close");
  return bound.port;
}

function launch(command: string, args: string[], env = process.env, capture = false, cwd?: string) {
  const child = spawn(command, args, { env, cwd, stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
  children.add(child);
  child.on("close", () => children.delete(child));
  let output = "";
  child.stdout?.on("data", chunk => {
    output += chunk.toString();
    process.stdout.write(chunk);
  });
  const result = once(child, "close").then(([code]) => {
    if (code !== 0) throw new Error(`${command} exited with status ${code}`);
    return output;
  });
  void result.catch(() => {});
  return result;
}

async function waitFor(url: string, ready: () => Promise<boolean>, attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await ready().catch(() => false)) return;
    await delay(500);
  }
  throw new Error(`The test service did not start at ${url}.`);
}

async function waitForDevnetFunds(rpcUrl: string, signerPath: string) {
  const values: number[] = JSON.parse(await readFile(signerPath, "utf8"));
  const signer = await createKeyPairSignerFromBytes(Uint8Array.from(values));
  const configuredDeadline = process.env.SETTLEMENT_E2E_FUNDING_DEADLINE;
  const deadline = configuredDeadline ? Date.parse(configuredDeadline) : Date.now();
  if (!Number.isFinite(deadline)) throw new Error("Provide the funding deadline as an ISO timestamp.");
  if (await testRpc(rpcUrl, "getGenesisHash") !== DEVNET_GENESIS) {
    throw new Error("The state-changing test requires Solana devnet.");
  }

  console.log(`Public devnet test authority ${signer.address}`);
  let announced = false;
  do {
    try {
      const balance = await testRpc(rpcUrl, "getBalance", [signer.address, { commitment: "confirmed" }]);
      if (Number(balance.value) >= 35_000_000) return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    if (Date.now() >= deadline || process.exitCode === 130) break;
    if (!announced) {
      console.log("Waiting for at least 0.035 test SOL on the public devnet authority.");
      announced = true;
    }
    await delay(Math.min(30_000, Math.max(0, deadline - Date.now())));
  } while (process.exitCode !== 130);
  throw new Error("The authority needs at least 0.035 test SOL for market rent and fees.");
}

async function waitForObservation(appUrl: string, market: string) {
  const deadline = Date.now() + 120_000;
  let issue = "Could not reach the review endpoint.";
  while (Date.now() < deadline && process.exitCode !== 130) {
    const response = await fetch(`${appUrl}/api/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ market, candidate: "YES", wallet: null }),
      signal: AbortSignal.timeout(Math.min(35_000, Math.max(1, deadline - Date.now()))),
    }).catch(() => null);
    if (response) {
      const { observation, error } = await response.json().catch(() => ({})) as {
        observation?: ReviewResult["observation"];
        error?: string;
      };
      if (response.ok && (observation?.outcome === "YES" || observation?.outcome === "NO")) return observation;
      issue = error ?? `The review endpoint returned HTTP ${response.status} without a valid observation.`;
      if (response.status !== 409 && response.status !== 429 && response.status < 500) throw new Error(issue);
    }
    await delay(Math.max(0, Math.min(3_000, deadline - Date.now())));
  }
  if (process.exitCode === 130) return null;
  throw new Error(`Could not read the finalized witness for ${market}. ${issue}`);
}

async function main() {
  const [mode, ...ruleArgs] = process.argv.slice(2);
  if (mode !== "fork" && mode !== "devnet") throw new Error("Choose fork or devnet.");
  const useFork = mode === "fork";
  const directory = await mkdtemp(join(tmpdir(), "settlement-fork-"));
  const signerPath = useFork ? join(directory, "wallet.json") : process.env.PREDICT_DEVNET_KEYPAIR;
  function stopChildren() {
    for (const child of children) child.kill();
  }
  function abort() {
    stopChildren();
    process.exitCode = 130;
  }
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    if (!signerPath) throw new Error("Set PREDICT_DEVNET_KEYPAIR to a separate test-only wallet file.");
    if (useFork) {
      await writeKeyPairSigner(await generateKeyPairSigner(true), signerPath);
      await chmod(signerPath, 0o600);
    }
    const [rpcPort, wsPort, appPort, studioPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
    const rpcUrl = useFork ? `http://127.0.0.1:${rpcPort}` : process.env.PREDICT_DEVNET_RPC_URL || DEVNET_RPC_URL;
    const appUrl = `http://127.0.0.1:${appPort}`;
    const env = {
      ...process.env,
      PREDICT_DEVNET_RPC_URL: rpcUrl,
      PREDICT_DEVNET_KEYPAIR: signerPath,
      NEXT_TELEMETRY_DISABLED: "1",
    };

    if (useFork) {
      void launch(process.env.SURFPOOL_BIN || "surfpool", [
        "start", "--network", "devnet", "--host", "127.0.0.1", "--port", String(rpcPort),
        "--ws-port", String(wsPort), "--studio-port", String(studioPort), "--tpu-quic-port", "0",
        "--no-tui", "--no-studio", "--no-deploy",
        "--airdrop-keypair-path", signerPath, "--airdrop-amount", "1000000000",
      ], env, false, directory);
      await waitFor(rpcUrl, async () => await testRpc(rpcUrl, "getGenesisHash") === DEVNET_GENESIS);
    } else {
      const endpoint = new URL(rpcUrl);
      if (endpoint.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) {
        throw new Error("Use a public HTTPS devnet RPC for the devnet test.");
      }
      await waitForDevnetFunds(rpcUrl, signerPath);
    }
    const output = await launch(process.execPath, [
      "--import", "tsx", "scripts/create-demo.ts", ...ruleArgs,
    ], env, true);
    const market = /^Market account: (\w+)$/m.exec(output)?.[1];
    const closes = /^Closes: (.+)$/m.exec(output)?.[1];
    const endsAt = closes ? Date.parse(closes) / 1_000 : NaN;
    const name = /^Committed name: (.+)$/m.exec(output)?.[1];
    const rule = name && parseRule(name, endsAt);
    if (!market || !rule || !("targetSlot" in rule)) throw new Error("Could not read the generated slot market.");

    void launch(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(appPort)], env);
    await waitFor(appUrl, async () => (await fetch(appUrl, { signal: AbortSignal.timeout(1_000) })).ok);
    if (useFork) {
      console.log(`Waiting for the local witness at slot ${rule.targetSlot}.`);
      await waitFor(rpcUrl, async () => {
        const blocks = await testRpc(rpcUrl, "getBlocksWithLimit", [Number(rule.targetSlot), 1, { commitment: "finalized" }]);
        return Array.isArray(blocks) && blocks.length === 1;
      }, 120);
      if (process.exitCode === 130) return;
      await testRpc(rpcUrl, "surfnet_timeTravel", [{ absoluteTimestamp: (endsAt + 3) * 1_000 }]);
    } else {
      console.log(`Waiting for the public devnet market to close at ${closes}.`);
      const target = (endsAt + 3) * 1_000;
      while (Date.now() < target && process.exitCode !== 130) {
        await delay(Math.min(30_000, Math.max(0, target - Date.now())));
      }
      if (process.exitCode === 130) return;
    }
    const observation = await waitForObservation(appUrl, market);
    if (!observation) return;
    console.log(`Finalized ${useFork ? "fork" : "devnet"} evidence ${observation.description} → ${observation.outcome}`);
    await launch(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--grep", "blocks the wrong side"], {
      ...env,
      SETTLEMENT_E2E_URL: appUrl,
      SETTLEMENT_E2E_RPC_KIND: mode,
      SETTLEMENT_E2E_MARKET: market,
      SETTLEMENT_E2E_KEYPAIR: signerPath,
      SETTLEMENT_E2E_EXPECTED: observation.outcome,
    });
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    stopChildren();
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "The settlement test failed.");
  process.exitCode = process.exitCode || 1;
});
