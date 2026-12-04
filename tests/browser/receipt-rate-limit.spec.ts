import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { DEVNET_GENESIS } from "../../lib/devnet";
import { pythExampleSignature } from "../../lib/pyth-receipt";

test("waits for the receipt RPC retry time before requesting the same signature again", async ({ page, request }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated receipt RPC fixture");
  let rateLimited = true;
  let transactionReads = 0;
  const rpc = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    let result: unknown;
    if (method === "getGenesisHash") result = DEVNET_GENESIS;
    else if (method === "getSignatureStatuses") result = { context: { slot: 1 }, value: [null] };
    else if (method === "getTransaction" && params[0] === pythExampleSignature && (params[1].commitment ?? "finalized") === "finalized") {
      transactionReads++;
      if (rateLimited) {
        res.writeHead(429, { "Retry-After": "10" }).end();
        return;
      }
      result = null;
    } else {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }).listen(0, "127.0.0.1");
  await once(rpc, "listening");
  const rpcAddress = rpc.address();
  if (!rpcAddress || typeof rpcAddress === "string") throw new Error("No local port available for the RPC fixture");

  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const appAddress = portProbe.address();
  portProbe.close();
  await once(portProbe, "close");
  if (!appAddress || typeof appAddress === "string") throw new Error("No local port available for the app");
  const base = `http://127.0.0.1:${appAddress.port}`;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(appAddress.port)], {
    env: { ...process.env, PREDICT_DEVNET_RPC_URL: `http://127.0.0.1:${rpcAddress.port}` }, stdio: "inherit",
  });
  const closed = once(server, "close");
  try {
    await expect.poll(async () => (await request.get(base).catch(() => undefined))?.ok()).toBe(true);
    const apiError = await request.get(`${base}/api/receipts/${pythExampleSignature}`, { timeout: 3_000 });
    const initialTime = Date.parse("2026-12-03T22:00:00Z");
    await page.clock.install({ time: new Date(initialTime) });
    await page.clock.pauseAt(new Date(initialTime + 200));
    await page.goto(`${base}/receipts/${pythExampleSignature}`, { timeout: 3_000 });
    await expect(page.getByRole("heading", { name: "Receipt unavailable" })).toBeVisible();
    expect(transactionReads).toBe(2);

    const tooEarly = page.waitForRequest(req => req.headers().rsc === "1" &&
      new URL(req.url()).pathname === `/receipts/${pythExampleSignature}`, { timeout: 500 }).catch(() => undefined);
    await page.clock.runFor(9_000);
    expect(await tooEarly, "The browser must respect the upstream retry window").toBeUndefined();
    expect(transactionReads).toBe(2);

    rateLimited = false;
    await page.clock.runFor(1_100);
    await expect(page.getByRole("heading", { name: "Receipt pending" })).toBeVisible();
    expect(transactionReads).toBe(3);
    expect(apiError.status()).toBe(503);
    expect(apiError.headers()["retry-after"]).toBe("10");
    expect(await apiError.json()).toMatchObject({ error: expect.stringContaining("Try again in 10 seconds") });
  } finally {
    server.kill();
    await closed;
    rpc.close();
    await once(rpc, "close");
  }
});
