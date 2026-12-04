import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { address, blockhash, createKeyPairSignerFromBytes, getAddressEncoder, getSignatureFromTransaction, signature as parseSignature, type Address } from "@solana/kit";
import { DEVNET_RPC_URL, explorerUrl, getDevnetRpc, rpcRequest } from "../../lib/devnet";
import { evidenceDigest, evidenceMemo, parseRule, type BlockEvidence } from "../../lib/evidence";
import type { MarketSnapshot } from "../../lib/markets";
import { findMarketPda } from "../../lib/predict-generated/pdas/market";
import { findVaultPda } from "../../lib/predict-generated/pdas/vault";
import type { Receipt, ReviewResult } from "../../lib/settlement";
import { buildSettlementTransaction, inspectSettlement, readWireTransaction, wireTransaction } from "../../lib/transaction";

test.use({ trace: "off" });

test("replays both sides on three finalized markets without a wallet", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/");
  await page.getByRole("link", { name: "Try a real market" }).click();
  await expect(page.getByRole("heading", { name: "Try a real market" })).toBeVisible();
  await expect(page.getByText("16 transactions", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "YES", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Blocked before signing" })).toBeVisible();
  await expect(page.getByText(/In the original run, Solana simulation passed for YES/)).toBeVisible();
  const receipt = page.getByRole("link", { name: "Verify the finalized receipt" });
  await expect(receipt).toHaveAttribute("href", /\/receipts\/5fRwufug/);
  await page.getByRole("button", { name: "NO", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Matches the rule" })).toBeVisible();

  await page.getByRole("button", { name: "Coinbase SOL/USD", exact: true }).click();
  await expect(page.getByText("$72.05 closing price", { exact: true })).toBeVisible();
  await expect(receipt).toHaveCount(0);
  await page.getByRole("button", { name: "YES", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Blocked before signing" })).toBeVisible();
  await expect(receipt).toHaveAttribute("href", /\/receipts\/3SVv91fU/);
  await page.getByRole("button", { name: "NO", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Matches the rule" })).toBeVisible();

  await page.getByRole("button", { name: "Solana block production", exact: true }).click({ timeout: 3_000 });
  await expect(page.getByText("Slot 528674453 is produced", { exact: true })).toBeVisible();
  await expect(page.getByText("Block produced", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Inspect the source on Solana devnet" })).toHaveAttribute(
    "href", "https://explorer.solana.com/block/528674453?cluster=devnet",
  );
  await expect(receipt).toHaveCount(0);
  await page.getByRole("button", { name: "NO", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Blocked before signing" })).toBeVisible();
  await expect(page.getByText("The recorded evidence yields YES.")).toBeVisible();
  await expect(page.getByText(/In the original run, Solana simulation passed/)).toHaveCount(0);
  await page.getByRole("button", { name: "YES", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Matches the rule" })).toBeVisible();
  await expect(receipt).toHaveAttribute(
    "href", "/receipts/4nSiPn8Yvf2rkknFAKsL8mVDtY7TbCempPuaypUzi2mnDrgujZ7Bvth8PpHjeoKGQoKknb55x8LZ5PWpeQHCyaHN",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("audits verified, conflicting, and external outcomes without a wallet", async ({ page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "These finalized markets live on public devnet.");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/audit");
  const receipt = page.getByRole("link", { name: "Open settlement receipt" });
  const resolve = page.getByRole("link", { name: "View the resolve transaction" });
  await expect(receipt).toHaveCount(0);
  await page.getByRole("link", { name: "Example with recorded evidence" }).click();
  await expect(page.getByText("Outcome matches the source")).toBeVisible();
  await expect(page.getByText("The recorded snapshot matches the source.")).toBeVisible();
  await expect(resolve).toHaveAttribute("href", /^https:\/\/explorer\.solana\.com\/tx\//);
  const signature = new URL((await resolve.getAttribute("href")) ?? "").pathname.split("/").at(-1);
  await expect(receipt).toHaveAttribute("href", `/receipts/${signature}`);
  await page.getByRole("link", { name: "Deliberate mismatch on devnet" }).click();
  await expect(page.getByText("Outcome conflicts with the source")).toBeVisible();
  await expect(resolve).toHaveAttribute("href", /\/tx\/4wKyw9Gw/);
  await page.getByRole("link", { name: "AutoCall example" }).click();
  await expect(page.getByRole("heading", { name: "AC SOL>70.87 @1795859551" })).toBeVisible();
  await expect(page.getByText("This market’s rule cannot be recalculated here.")).toBeVisible();
  await expect(page.getByText("No evidence memo in this transaction.")).toBeVisible();
  await expect(resolve).toHaveAttribute("href", /\/tx\/3FimoVug/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

type Registration = { register(wallet: unknown): void };
declare global {
  interface Window {
    settlementTestSigns: number;
    settlementTestChangeNextMessage: boolean;
    settlementTestSelectAccount: (index: number) => void;
  }
}

async function installTestWallet(context: BrowserContext, keypair: string | number[]) {
  const keys: number[] = typeof keypair === "string" ? JSON.parse(await readFile(keypair, "utf8")) : keypair;
  const signer = await createKeyPairSignerFromBytes(Uint8Array.from(keys));
  await context.addInitScript(({ publicAddress, keypair }) => {
    window.settlementTestSigns = 0;
    window.settlementTestChangeNextMessage = false;
    const chain = "solana:devnet";
    const signFeature = "solana:signTransaction";
    const account = Object.freeze({
      address: publicAddress,
      publicKey: new Uint8Array(keypair.slice(32)),
      chains: [chain],
      features: [signFeature],
    });
    let accounts: readonly typeof account[] = [];
    const wallet = {
      version: "1.0.0",
      name: "Settlement Test Wallet",
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==",
      chains: [chain],
      get accounts() { return accounts; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: (accounts = [account]) }) },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { accounts = []; } },
        "standard:events": { version: "1.0.0", on: () => () => {} },
        [signFeature]: {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy"],
          async signTransaction(...inputs: { transaction: Uint8Array; chain?: string }[]) {
            window.settlementTestSigns += 1;
            const key = await crypto.subtle.importKey("pkcs8", new Uint8Array([
              0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
              ...keypair.slice(0, 32),
            ]), { name: "Ed25519" }, false, ["sign"]);
            return Promise.all(inputs.map(async input => {
              if (input.chain !== chain || input.transaction[0] !== 1) throw new Error("Unexpected settlement transaction");
              const signedTransaction = Uint8Array.from(input.transaction);
              if (window.settlementTestChangeNextMessage) {
                window.settlementTestChangeNextMessage = false;
                signedTransaction[signedTransaction.length - 1] ^= 0x01;
              }
              const signature = await crypto.subtle.sign("Ed25519", key, signedTransaction.slice(65));
              signedTransaction.set(new Uint8Array(signature), 1);
              return { signedTransaction };
            }));
          },
        },
      },
    };
    const register = (api: Registration) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", event => register((event as CustomEvent<Registration>).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  }, { publicAddress: signer.address, keypair: keys });
  return signer.address;
}

async function mockReviewableMarket(page: Page, walletAuthority?: Address) {
  let authority = walletAuthority;
  if (!authority) {
    const key = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    authority = await installTestWallet(page.context(), [...Buffer.from(key.d!, "base64url"), ...Buffer.from(key.x!, "base64url")]);
  }
  const [market] = await findMarketPda({ marketId: 1234n });
  const name = "SD2 SLOT 1042 TX >= 16";
  const endTime = 1_790_000_000;
  const snapshot: MarketSnapshot = {
    address: market, authority, id: "1234", name, endTime, phase: "expired", winningSide: null,
    rule: parseRule(name, endTime), ruleDescription: "Slot 1042 contains at least 16 transactions.", reviewBlockedReason: null,
  };
  const evidence: BlockEvidence = {
    witnessSlot: "1042", parentSlot: "1041", blockhash: "EfJvt1kgECbWKJJaLeQTM6S5q43tzkvaHnasVUdcDQQp", transactionCount: 15,
  };
  const approval: ReviewResult = {
    decision: "ready", reason: "The rule, proposed outcome, and devnet simulation agree.", candidate: "NO", simulation: "passed",
    observation: { evidence, outcome: "NO", description: "15 transactions", digest: evidenceDigest(evidence),
      sourceUrl: "https://explorer.solana.com/block/1042?cluster=devnet" },
    transaction: wireTransaction(buildSettlementTransaction(market, authority, "NO", evidence, {
      blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 200n,
    })),
    lastValidBlockHeight: "200",
  };
  await page.route(`**/api/markets/${market}`, route => route.fulfill({ json: snapshot }));
  return { market, name, authority, approval, evidence, snapshot };
}

test("imports the PREDICT market typed before hydration without editing it again", async ({ page }) => {
  const [market] = await findMarketPda({ marketId: 1234n });
  const name = "SD2 SLOT 1042 TX >= 16";
  const endTime = 1_790_000_000;
  const snapshot: MarketSnapshot = {
    address: market, authority: market, id: "1234", name, endTime, phase: "expired", winningSide: null,
    rule: parseRule(name, endTime), ruleDescription: "Slot 1042 contains at least 16 transactions.", reviewBlockedReason: null,
  };
  const releaseScripts = Promise.withResolvers<void>();
  let waitingScripts = 0;
  const imports: string[] = [];
  await page.route(url => url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js"), async route => {
    waitingScripts++;
    await releaseScripts.promise;
    return route.continue();
  });
  await page.route(`**/api/markets/${market}`, route => {
    imports.push(route.request().method());
    return route.fulfill({ json: snapshot });
  });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const input = page.getByLabel("PREDICT market address or link");
    const submit = page.getByRole("button", { name: "Import market" });
    await expect(input).toHaveValue("");
    await expect.poll(() => waitingScripts).toBeGreaterThan(0);
    await input.pressSequentially(market);
    await expect(input).toHaveValue(market);
    await expect(submit).toBeDisabled();
    expect(imports).toHaveLength(0);

    releaseScripts.resolve();
    await expect(submit).toBeEnabled({ timeout: 8_000 });
    await expect(input).toHaveValue(market);
    await expect(input).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name })).toBeVisible();
    expect(imports).toEqual(["GET"]);
  } finally {
    releaseScripts.resolve();
  }
});

test("withdraws stale PREDICT approval while rechecking an unavailable source before signing", async ({ page }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
  const { market, name, authority, approval, evidence } = await mockReviewableMarket(page);
  const unavailable = "The finalized block witness is temporarily unavailable.";
  const respondWithFailure = Promise.withResolvers<void>();
  let reviews = 0;
  const submissions: unknown[] = [];

  await page.route("**/api/review", async route => {
    expect(route.request().postDataJSON()).toEqual({ market, candidate: "NO", wallet: authority });
    if (++reviews === 2) {
      await respondWithFailure.promise;
      await route.fulfill({ status: 503, json: { error: unavailable } });
    } else await route.fulfill({ json: approval });
  });
  await page.route("**/api/submit", route => {
    const transaction = readWireTransaction(route.request().postDataJSON().transaction);
    submissions.push(inspectSettlement(transaction.messageBytes));
    return route.fulfill({ json: { signature: getSignatureFromTransaction(transaction) } });
  });
  await page.route("**/api/receipts/*", route => route.fulfill({ status: 409, json: { error: "Local test submission only." } }));

  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill(market);
  await page.getByRole("button", { name: "Import market" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();

  const check = page.getByRole("button", { name: "Check proposed outcome" });
  const side = page.getByRole("button", { name: "NO", exact: true });
  const sign = page.getByRole("button", { name: "Sign and submit to devnet" });
  const approved = page.getByRole("heading", { name: "Approved for signing" });
  await side.click();
  await check.click();
  await expect(approved).toBeVisible();
  let staleApproval = false;
  try {
    await sign.click();
    await expect(page.getByRole("button", { name: "Checking source…" })).toBeDisabled();
    await expect(page.getByRole("status").filter({ hasText: "Rechecking the published source and devnet simulation." })).toBeVisible();
    staleApproval = await approved.isVisible();
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
    expect(submissions).toHaveLength(0);
  } finally {
    respondWithFailure.resolve();
  }
  await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
  await expect(approved).toHaveCount(0);
  await expect(sign).toHaveCount(0);
  await expect(side).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
  expect(submissions).toHaveLength(0);

  await check.click();
  await expect(approved).toBeVisible();
  await sign.click();
  await expect.poll(() => submissions).toEqual([{ market, authority, outcome: "NO", memo: evidenceMemo(evidence) }]);
  await expect(page.getByText("Local test submission only.")).toBeVisible();
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(1);
  expect(reviews).toBe(4);
  expect(staleApproval, "Approval must be withdrawn while the app rechecks the source").toBe(false);
});

test("requires a fresh PREDICT approval after the wallet account changes", async ({ page }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked wallet on a local application");
  const addresses = [
    address("GSfAML4DamiTRmmtZPLNJ1cvtfVSeDoeLdRhqNSbDWMx"),
    address("4E4gA7dobgKvneKRiTYJE2WobiLAQENxhZLr3qPMUTdA"),
  ];
  const { market, name, authority, approval } = await mockReviewableMarket(page, addresses[0]);
  await page.context().addInitScript(({ accounts }) => {
    window.settlementTestSigns = 0;
    const chain = "solana:devnet";
    const sign = "solana:signTransaction";
    const available = accounts.map(({ address, publicKey }) => ({
      address, publicKey: new Uint8Array(publicKey), chains: [chain], features: [sign],
    }));
    let active = [available[0]];
    type AccountListener = (change: { accounts: typeof active }) => void;
    const listeners = new Set<AccountListener>();
    window.settlementTestSelectAccount = index => {
      active = [available[index]];
      for (const listener of listeners) listener({ accounts: active });
    };
    const register = (api: Registration) => api.register({
      version: "1.0.0",
      name: "Read-only Test Wallet",
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==",
      chains: [chain],
      get accounts() { return active; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: active }) },
        "standard:events": { version: "1.0.0", on(event: string, listener: AccountListener) {
          if (event === "change") listeners.add(listener);
          return () => { listeners.delete(listener); };
        } },
        [sign]: { version: "1.0.0", supportedTransactionVersions: ["legacy"], async signTransaction() {
          window.settlementTestSigns += 1;
          throw new Error("This test wallet cannot sign.");
        } },
      },
    });
    window.addEventListener("wallet-standard:app-ready", event => register((event as CustomEvent<Registration>).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  }, { accounts: addresses.map(address => ({ address, publicKey: [...getAddressEncoder().encode(address)] })) });

  const releaseReview = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  const requestedWallets: string[] = [];
  let submits = 0;
  await page.route("**/api/review", async route => {
    const proposed = route.request().postDataJSON();
    expect(proposed).toMatchObject({ market, candidate: "NO" });
    requestedWallets.push(proposed.wallet);
    if (requestedWallets.length === 1) await releaseReview.promise;
    if (requestedWallets.length === 4) await releaseRefresh.promise;
    if (proposed.wallet !== authority) {
      return route.fulfill({ json: { ...approval, decision: "needs-authority", transaction: undefined } });
    }
    await route.fulfill({ json: approval });
  });
  await page.route("**/api/submit", route => {
    submits += 1;
    return route.abort();
  });

  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill(market);
  await page.getByRole("button", { name: "Import market" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await page.getByRole("button", { name: "Connect Read-only Test Wallet" }).click();
  await page.getByRole("button", { name: "NO", exact: true }).click();
  const wallet = page.locator(".wallet-row strong");
  const check = page.getByRole("button", { name: "Check proposed outcome" });
  const sign = page.getByRole("button", { name: "Sign and submit to devnet" });
  const approved = page.getByRole("heading", { name: "Approved for signing" });
  const selectAccount = async (index: number) => {
    await page.evaluate(index => window.settlementTestSelectAccount(index), index);
    await expect(wallet).toHaveText(new RegExp(`^${addresses[index].slice(0, 8)}`));
  };

  try {
    await check.click();
    await expect.poll(() => requestedWallets).toEqual([authority]);
    await selectAccount(1);
  } finally { releaseReview.resolve(); }
  await expect(check).toBeEnabled();
  await expect(approved).toHaveCount(0);
  await expect(sign).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "The connected wallet changed. Review and approve again." })).toBeVisible();
  await selectAccount(0);
  await expect(approved).toHaveCount(0);
  await expect(sign).toHaveCount(0);
  expect(requestedWallets).toEqual([authority]);

  await selectAccount(1);
  await check.click();
  await expect(page.getByRole("heading", { name: "Rule agrees" })).toBeVisible();
  await expect(sign).toHaveCount(0);
  await selectAccount(0);
  await expect(sign).toHaveCount(0);
  await check.click();
  await expect(sign).toBeEnabled();

  try {
    await sign.click();
    await expect.poll(() => requestedWallets).toEqual([authority, addresses[1], authority, authority]);
    await page.evaluate(() => {
      window.settlementTestSelectAccount(1);
      window.settlementTestSelectAccount(0);
    });
  } finally { releaseRefresh.resolve(); }
  await expect(check).toBeEnabled();
  await expect(approved).toHaveCount(0);
  await expect(sign).toHaveCount(0);
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
  expect(submits).toBe(0);
});

async function mockPendingSubmission(
  page: Page,
  reply: (route: Route, signature: string) => Promise<void> = (route, signature) => route.fulfill({ json: { signature } }),
) {
  const { market, name, approval } = await mockReviewableMarket(page);
  const submissions: string[] = [];
  await page.route("**/api/review", route => route.fulfill({ json: approval }));
  await page.route("**/api/submit", route => {
    const signature = getSignatureFromTransaction(readWireTransaction(route.request().postDataJSON().transaction));
    submissions.push(signature);
    return reply(route, signature);
  });
  return {
    submissions,
    async start(signWithKeyboard = false) {
      await page.goto("/");
      await page.getByLabel("PREDICT market address or link").fill(market);
      await page.getByRole("button", { name: "Import market" }).click();
      await expect(page.getByRole("heading", { name })).toBeVisible();
      await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
      await page.getByRole("button", { name: "NO", exact: true }).click();
      await page.getByRole("button", { name: "Check proposed outcome" }).click();
      const sign = page.getByRole("button", { name: "Sign and submit to devnet" });
      if (signWithKeyboard) {
        await expect(sign).toBeEnabled();
        await page.getByRole("button", { name: "Disconnect" }).focus();
        await page.keyboard.press("Tab");
        await expect(sign).toBeFocused();
        await page.keyboard.press("Enter");
      } else {
        await sign.click();
      }
    },
  };
}

const isReceiptRead = (url: string) => new URL(url).pathname.startsWith("/api/receipts/");

test("reopens review for an expired settlement on the first keyboard submission", async ({ page }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route("**/api/receipts/*", route => route.fulfill({ status: 202, json: { status: "pending" } }));
  const { start, submissions } = await mockPendingSubmission(page, (route, signature) => route.fulfill({
    status: 409, json: { code: "SETTLEMENT_BLOCKHASH_UNAVAILABLE", signature, finalizedBlockHeight: "201" },
  }));
  await start(true);

  const check = page.getByRole("button", { name: "Check proposed outcome" });
  await expect(page.getByRole("alert").filter({ hasText: /transaction expired/i })).toBeVisible();
  await expect(check).toBeFocused();
  await expect(page.getByRole("button", { name: "NO", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: "Open my latest receipt" })).toHaveAttribute("href", `/receipts/${submissions[0]}`);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Approved for signing" })).toBeVisible();
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(1);
  expect(submissions).toHaveLength(1);
});

for (const moveFocus of [false, true]) {
  test(`reopens review for an expired settlement without changing the selected side or receipt link (${moveFocus ? "focus moved" : "keyboard retry"})`, async ({ page }) => {
    test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
    await page.setViewportSize({ width: 320, height: 568 });
    const other = {
      market: "ATCfJeK27Tnq859u5X2svhHruTHM96d9PgfZ8UTsRR2j",
      signature: "4nSiPn8Yvf2rkknFAKsL8mVDtY7TbCempPuaypUzi2mnDrgujZ7Bvth8PpHjeoKGQoKknb55x8LZ5PWpeQHCyaHN",
    };
    const pendingKey = "settlement-check:pending-settlements";
    await page.addInitScript(({ pendingKey, other }) => sessionStorage.setItem(pendingKey, JSON.stringify([other])), { pendingKey, other });
    await page.route("**/api/receipts/*", route => route.fulfill({ status: 202, json: { status: "pending" } }));
    const expiryRequested = Promise.withResolvers<void>();
    const releaseExpiry = Promise.withResolvers<void>();
    const { start, submissions } = await mockPendingSubmission(page, async (route, signature) => {
      const unavailable = { code: "SETTLEMENT_BLOCKHASH_UNAVAILABLE", signature, finalizedBlockHeight: "201" };
      const replies = [
        { status: 503, json: { error: "Coinbase temporarily unavailable." } },
        { status: 409, json: { error: "Review the updated evidence." } },
        { status: 409, json: { ...unavailable, signature: other.signature, error: "The response names a different signature." } },
        { status: 409, json: { ...unavailable, finalizedBlockHeight: "200", error: "The finalized height has not passed the deadline." } },
        { status: 409, json: { ...unavailable, error: "Solana could not validate the transaction blockhash." } },
      ];
      if (submissions.length === replies.length) {
        expiryRequested.resolve();
        await releaseExpiry.promise;
      }
      return route.fulfill(replies[submissions.length - 1]);
    });
    await start();

    const check = page.getByRole("button", { name: "Check proposed outcome" });
    const retry = page.getByRole("button", { name: "Retry submission" });
    for (const message of ["Coinbase temporarily unavailable.", "Review the updated evidence.",
      "The response names a different signature."]) {
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      await expect(check).toBeDisabled();
      await retry.click();
    }
    await expect(page.getByText("The finalized height has not passed the deadline.", { exact: true })).toBeVisible();
    await expect(check).toBeDisabled();
    await page.getByRole("link", { name: "View transaction" }).focus();
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await page.keyboard.press("Enter");
    const lookup = page.getByLabel("Settlement transaction signature or devnet link from Solana Explorer or Solscan");
    try {
      await expiryRequested.promise;
      if (moveFocus) {
        await page.keyboard.press("Tab");
        await expect(lookup).toBeFocused();
      }
    } finally {
      releaseExpiry.resolve();
    }
    await expect(check).toBeEnabled({ timeout: 3_000 });
    await expect(moveFocus ? lookup : check).toBeFocused();
    await expect(page.getByRole("button", { name: "NO", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("alert").filter({ hasText: /transaction expired/i })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Approved for signing" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open my latest receipt" })).toHaveAttribute("href", `/receipts/${submissions[0]}`);
    expect(await page.evaluate(pendingKey => JSON.parse(sessionStorage.getItem(pendingKey)!), pendingKey)).toEqual([other]);
    expect(submissions).toEqual(Array(5).fill(submissions[0]));

    if (moveFocus) await check.click();
    else await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Approved for signing" })).toBeVisible();
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(1);
    expect(submissions).toHaveLength(5);
  });
}

for (const primaryStorageWrites of [true, false]) {
  test(`recovers the exact pending receipt after a lost response and reload (${primaryStorageWrites ? "saved in local storage" : "session fallback"})`, async ({ page }) => {
    test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
    const { start, submissions } = await mockPendingSubmission(page, route => route.abort("connectionreset"));
    await page.addInitScript(({ primaryStorageWrites, previous }) => {
      const key = "settlement-check:latest-signature";
      if (!sessionStorage.getItem("seeded-receipt")) {
        const withPreviousReceipt = primaryStorageWrites ? sessionStorage : localStorage;
        withPreviousReceipt.setItem(key, previous);
        sessionStorage.setItem("seeded-receipt", "true");
      }
      if (primaryStorageWrites) return;
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (entry, value) {
        if (this === localStorage && entry === key) throw new DOMException("Storage quota is exhausted", "QuotaExceededError");
        write.call(this, entry, value);
      };
    }, { primaryStorageWrites,
      previous: "33txPZLbz2oF33WB8Nn4LW7rsaRTpPM1VZvF2buYTM8QTJpE9VkGZxt2L8RWyc3Gxyiz4JYZbM9qtaCttThGyAze",
    });
    const reads: string[] = [];
    await page.route("**/api/receipts/*", route => {
      reads.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 202, json: { status: "pending" } });
    });
    const receiptNavigations: string[] = [];
    await page.route(url => url.pathname.startsWith("/receipts/"), route => {
      if (route.request().isNavigationRequest()) receiptNavigations.push(new URL(route.request().url()).pathname);
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><h1>Local test receipt still pending</h1>" });
    });

    const failed = page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === "/api/submit");
    await start();
    expect((await failed).method()).toBe("POST");
    await expect.poll(() => submissions).toHaveLength(1);
    const path = `/receipts/${submissions[0]}`;
    await expect.poll(() => reads).toContain(`/api${path}`);
    await expect(page.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", explorerUrl("tx", submissions[0]));
    const recovery = page.getByRole("link", { name: "Open my latest receipt" });
    await expect(recovery).toHaveAttribute("href", path);
    await expect(page.getByRole("button", { name: "Retry submission" })).toBeEnabled();
    expect(await page.evaluate(primary => {
      const storage = primary ? localStorage : sessionStorage;
      return storage.getItem("settlement-check:latest-signature");
    }, primaryStorageWrites)).toBe(submissions[0]);
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(1);

    await page.reload();
    await expect(recovery).toHaveAttribute("href", path, { timeout: 3_000 });
    await recovery.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === path);
    await expect(page.getByRole("heading", { name: "Local test receipt still pending" })).toBeVisible();
    expect(receiptNavigations).toEqual([path]);
    expect(reads.every(read => read === `/api${path}`)).toBe(true);
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
    expect(submissions).toHaveLength(1);
  });
}

for (const outcome of ["pending", "failed", "finalized"] as const) {
  test(`restores a ${outcome} PREDICT submission only for the reimported market`, async ({ page }) => {
    test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
    const { market, name, authority, approval, evidence, snapshot } = await mockReviewableMarket(page);
    const [other] = await findMarketPda({ marketId: 1235n });
    const otherMarket = { ...snapshot, address: other, id: "1235", name: "Another PREDICT market" };
    await page.route(`**/api/markets/${other}`, route => route.fulfill({ json: otherMarket }));
    await page.route("**/api/review", route => {
      if (route.request().postDataJSON().market === market) return route.fulfill({ json: approval });
      const transaction = wireTransaction(buildSettlementTransaction(other, authority, "NO", evidence, {
        blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 200n,
      }));
      return route.fulfill({ json: { ...approval, transaction } });
    });
    const posts: string[] = [];
    await page.route("**/api/submit", route => {
      const wire = readWireTransaction(route.request().postDataJSON().transaction);
      posts.push(getSignatureFromTransaction(wire));
      return route.abort("connectionreset");
    });
    let receiptStatus = 202;
    let receiptError = "The transaction failed on Solana.";
    const receiptReads: string[] = [];
    await page.route("**/api/receipts/*", route => {
      receiptReads.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: receiptStatus, ...(receiptStatus === 503 ? { headers: { "Retry-After": "30" } } : {}),
        json: receiptStatus === 422 ? { error: receiptError } : {} });
    });
    await page.route(url => url.pathname.startsWith("/receipts/"), route => route.fulfill({
      contentType: "text/html", body: "<!doctype html><h1>Local test finalized receipt</h1>",
    }));
    const sign = page.getByRole("button", { name: "Sign and submit to devnet" });
    const no = page.getByRole("button", { name: "NO", exact: true });
    const check = page.getByRole("button", { name: "Check proposed outcome" });
    const clear = page.getByRole("button", { name: "Clear pending transaction" });
    const retry = page.getByRole("button", { name: "Retry submission" });
    const latest = page.getByRole("link", { name: "Open my latest receipt" });
    async function importMarket(address: string, label?: string) {
      await page.getByLabel("PREDICT market address or link").fill(address);
      await page.getByRole("button", { name: "Import market" }).click();
      if (label) await expect(page.getByRole("heading", { name: label })).toBeVisible();
    }

    await page.goto("/");
    await importMarket(market, name);
    await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
    await no.click();
    await check.click();
    const submitted = page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === "/api/submit");
    await sign.click();
    await submitted;
    const path = `/receipts/${posts[0]}`;
    await expect(retry).toBeEnabled();
    await expect.poll(() => receiptReads).toContain(`/api${path}`);
    const readsBeforeReload = receiptReads.length;
    await page.reload();
    await expect(latest).toHaveAttribute("href", path);
    await expect(clear).toHaveCount(0);
    expect(receiptReads).toHaveLength(readsBeforeReload);
    const restored = await page.evaluate(() => JSON.parse(sessionStorage.getItem("settlement-check:pending-settlements") ?? "null"));

    receiptStatus = outcome === "failed" ? 422 : outcome === "finalized" ? 200 : 202;
    const checked = page.waitForResponse(response => new URL(response.url()).pathname === `/api${path}` && response.status() === receiptStatus,
      { timeout: 8_000 });
    await importMarket(market, outcome === "finalized" ? undefined : name);
    await checked;
    if (outcome === "pending") {
      await expect(no).toBeDisabled();
      await expect(sign).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Open receipt ↗", exact: true })).toHaveAttribute("href", path);
      await expect(retry).toHaveCount(0);
      await importMarket(other, otherMarket.name);
      await expect(clear).toHaveCount(0);
      await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
      await no.click();
      await check.click();
      await expect(sign).toBeEnabled();
      receiptStatus = 503;
      const unavailable = page.waitForResponse(response => new URL(response.url()).pathname === `/api${path}` && response.status() === 503);
      await importMarket(market, name);
      await unavailable;
      await expect(no).toBeDisabled();
      receiptStatus = 422;
      receiptError = "The transaction does not match the requested signature.";
      await importMarket(market, name);
      await expect(page.getByText(receiptError, { exact: true })).toBeVisible();
      await expect(no).toBeDisabled({ timeout: 3_000 });
      await clear.click();
      await expect(no).toBeEnabled();
    } else if (outcome === "failed") {
      await expect(page.getByRole("alert").filter({ hasText: "The transaction failed on Solana." })).toBeVisible();
      await expect(no).toBeEnabled();
    } else {
      await expect(page).toHaveURL(url => url.pathname === path);
      await expect(page.getByRole("heading", { name: "Local test finalized receipt" })).toBeVisible();
    }
    expect(restored).toEqual([{ signature: posts[0], market }]);
    expect(await page.evaluate(() => sessionStorage.getItem("settlement-check:pending-settlements"))).toBeNull();
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
    expect(posts).toHaveLength(1);
    expect(receiptReads.every(read => read === `/api${path}`)).toBe(true);
  });
}

test("honors receipt Retry-After after a local submission and opens the same receipt on recovery", async ({ page }) => {
  test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
  const { start, submissions } = await mockPendingSubmission(page);
  const releaseFirstRead = Promise.withResolvers<void>();
  const receiptReads: string[] = [];
  await page.route(url => url.pathname.startsWith("/receipts/"), route => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><h1>Local test receipt</h1>",
  }));
  await page.route("**/api/receipts/*", async route => {
    receiptReads.push(new URL(route.request().url()).pathname);
    if (receiptReads.length === 1) {
      await releaseFirstRead.promise;
      return route.fulfill({ status: 503, headers: { "Retry-After": "10" }, json: { error: "RPC rate-limited" } });
    }
    if (receiptReads.length === 2) {
      return route.fulfill({ status: 503, headers: { "Retry-After": "invalid" }, json: { error: "Still unavailable" } });
    }
    return route.fulfill({ json: {} });
  });

  try {
    await start();
    await expect.poll(() => receiptReads.length).toBe(1);
    const initialTime = Date.parse("2026-12-03T22:00:00Z");
    await page.clock.install({ time: new Date(initialTime) });
    await page.clock.pauseAt(new Date(initialTime + 200));
    const initialResponse = page.waitForResponse(response => isReceiptRead(response.url()));
    releaseFirstRead.resolve();
    await (await initialResponse).finished();
    await expect.poll(() => submissions.length).toBe(1);
    const path = `/receipts/${submissions[0]}`;
    await expect(page.getByRole("link", { name: "Open my latest receipt" })).toHaveAttribute("href", path);

    const earlyRead = page.waitForRequest(request => isReceiptRead(request.url()), { timeout: 500 }).catch(() => undefined);
    await page.clock.runFor(9_000);
    expect(await earlyRead, "Do not poll while the RPC rate limit remains active").toBeUndefined();
    expect(receiptReads).toHaveLength(1);

    const secondResponse = page.waitForResponse(response => isReceiptRead(response.url()));
    await page.clock.runFor(1_100);
    await (await secondResponse).finished();
    await page.clock.runFor(3_100);
    await expect(page).toHaveURL(url => url.pathname === path);
    await expect(page.getByRole("heading", { name: "Local test receipt" })).toBeVisible();
    expect(receiptReads).toEqual(Array(3).fill(`/api${path}`));
    expect(submissions).toHaveLength(1);
  } finally {
    releaseFirstRead.resolve();
  }
});

for (const { name, hint, leavePage } of [
  { name: "keeps the receipt link when Retry-After exceeds the browser timer", hint: "2147484", leavePage: false },
  { name: "cancels the scheduled receipt read on navigation", hint: "10", leavePage: true },
]) {
  test(name, async ({ page }) => {
    test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Only run the mocked signer on a local application");
    const { start, submissions } = await mockPendingSubmission(page);
    const releaseRead = Promise.withResolvers<void>();
    let reads = 0;
    await page.route("**/api/receipts/*", async route => {
      reads++;
      await releaseRead.promise;
      return route.fulfill({ status: 503, headers: { "Retry-After": hint }, json: { error: "RPC rate-limited" } });
    });

    try {
      await start();
      await expect.poll(() => reads).toBe(1);
      const initialTime = Date.parse("2026-12-03T22:00:00Z");
      await page.clock.install({ time: new Date(initialTime) });
      await page.clock.pauseAt(new Date(initialTime + 200));
      const response = page.waitForResponse(response => isReceiptRead(response.url()));
      releaseRead.resolve();
      await (await response).finished();
      await expect.poll(() => submissions.length).toBe(1);

      if (leavePage) {
        await page.getByRole("link", { name: "Compare", exact: true }).focus();
        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(url => url.pathname === "/compare");
      } else {
        await expect(page.getByText("Finalization is taking longer than expected.", { exact: false })).toBeVisible();
        await expect(page.getByRole("link", { name: "Open my latest receipt" })).toHaveAttribute("href", `/receipts/${submissions[0]}`);
      }
      await page.clock.runFor(15_000);
      expect(reads).toBe(1);
      expect(submissions).toHaveLength(1);
    } finally {
      releaseRead.resolve();
    }
  });
}

async function saveReport(path: string, report: Record<string, string>) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`);
  await rename(temporaryPath, path);
}

async function saveDevnetReceipt(receipt: Receipt) {
  await expect.poll(async () => {
    const response = await fetch(DEVNET_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getSignatureStatuses",
        params: [[receipt.signature], { searchTransactionHistory: true }],
      }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
    if (!response?.ok) return null;
    const body = await response.json().catch(() => null);
    const status = body?.result?.value?.[0];
    return status?.confirmationStatus === "finalized" && status.err === null ? String(status.slot) : null;
  }, { message: "The public devnet RPC independently confirms the settlement slot" }).toBe(receipt.slot);

  const reportPath = `.settlement/devnet-receipts/${parseSignature(receipt.signature)}.json`;
  const report = {
    cluster: "devnet",
    market: receipt.market.address,
    signature: receipt.signature,
    finalizedSlot: receipt.slot,
    outcome: receipt.observation.outcome,
    witnessDigest: receipt.observation.digest,
    receiptPath: `/receipts/${receipt.signature}`,
    explorerUrl: receipt.chainUrl,
  };
  await saveReport(reportPath, report);
  await saveReport(".settlement/devnet-receipt.json", report);
  console.log("Verified public devnet receipt saved to", reportPath);
}

async function checkPublicReceipt(page: Page, signature: string, market: string, expected: string) {
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
  await expect(page.getByText(/Block witness verified on Solana|Closing price matches the published Coinbase candle/)).toBeVisible();
  const json = page.getByRole("link", { name: "Open machine-readable receipt" });
  await expect(json).toBeVisible();
  const receiptUrl = await json.getAttribute("href");
  const response = await page.request.get(new URL(receiptUrl!, page.url()).href);
  expect(response.status()).toBe(200);
  const receipt: Receipt = await response.json();
  expect(receipt).toMatchObject({
    signature,
    market: { address: market, winningSide: expected },
    observation: { outcome: expected },
    sourceCheck: "matches",
  });
  return receipt;
}

async function findPublicReceipt(page: Page, market: string, confirmedUrl: string) {
  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill(market);
  await page.getByRole("button", { name: "Import market" }).click();
  await page.getByRole("button", { name: "Find public receipt" }).click();
  await expect(page).toHaveURL(confirmedUrl);
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
}

test("imports a public devnet market in read-only mode", async ({ page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "Run this check against the public devnet endpoint.");
  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill("v6bXtQemZiofKUbs79gVgc9kwBBqZRvQ413cm1oAMCi");
  await page.getByRole("button", { name: "Import market" }).click();
  await expect(page.getByText("Authority", { exact: true })).toBeVisible();
  await expect(page.getByText("The market name does not commit to a supported rule.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign and submit to devnet" })).toHaveCount(0);
});

test("tracks multiple markets and refreshes the queue after reload", async ({ page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "Run this check against the public devnet endpoint.");
  const queue = page.getByRole("region", { name: "Tracked markets" });
  const markets = [
    { address: "ATCfJeK27Tnq859u5X2svhHruTHM96d9PgfZ8UTsRR2j", status: "Settled · YES" },
    { address: "VGy51t84VLQBNHL9WHfcr1VCbjvdmFY4FQQ11mmF7ke", status: "Settled · NO" },
  ];
  await page.goto("/");
  for (const market of markets) {
    await page.getByLabel("PREDICT market address or link").fill(market.address);
    await page.getByRole("button", { name: "Import market" }).click();
    await queue.getByRole("button", { name: "Track this market" }).click();
  }
  await page.reload();
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  await expect(queue.getByText(markets[0].status)).toBeVisible();
  await expect(queue.getByText(markets[1].status)).toBeVisible();
  await queue.getByRole("button", { name: /^SD2 SLOT .* PRODUCED$/ }).click();
  await expect(page.getByRole("heading", { name: /SD2 SLOT/ })).toBeVisible();
  await queue.getByRole("button", { name: "Refresh statuses" }).click();
  await queue.getByRole("button", { name: /^Remove SD2 SLOT .* PRODUCED/ }).click();
  await expect(queue.getByRole("listitem")).toHaveCount(1);
});

test("creates and funds a market from the organizer interface", async ({ browser, page }) => {
  const keypairFile = process.env.SETTLEMENT_CREATE_E2E_KEYPAIR;
  const createWithPrice = process.env.SETTLEMENT_CREATE_E2E_RULE === "coinbase";
  test.skip(!keypairFile, "Provide a funded devnet test wallet with SOL and mUSDC.");
  await installTestWallet(page.context(), keypairFile!);
  await page.goto("/create");
  await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
  if (createWithPrice) {
    await page.getByRole("combobox", { name: "Rule" }).selectOption("coinbase-price");
    await page.getByLabel("Price threshold in USD").fill("100000");
  }
  await page.getByLabel("Close in minutes").fill("6");
  await page.getByLabel("Initial liquidity in mUSDC").fill("5");
  await page.getByRole("button", { name: "Review market creation" }).click();
  await expect(page.getByRole("heading", { name: "Review committed rule" })).toBeVisible();
  await page.evaluate(() => { window.settlementTestChangeNextMessage = true; });
  await page.getByRole("button", { name: "Sign and create market" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The wallet changed the approved transaction." })).toBeVisible();

  let submitted: string | undefined;
  const statusRequest = /\/api\/markets\/create\?signature=/;
  await page.route(statusRequest, route => route.fulfill({ json: { status: "pending" } }));
  await page.route("**/api/markets/create", async route => {
    const body = route.request().postDataJSON();
    if (typeof body?.transaction !== "string") return route.continue();
    submitted = getSignatureFromTransaction(readWireTransaction(body.transaction));
    console.log("Market creation signature:", submitted);
    const tampered = await route.fetch({ postData: { ...body, plan: { ...body.plan, liquidity: 6 } } });
    expect(tampered.status()).toBe(422);
    await route.continue();
  });
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === "/api/markets/create" &&
    response.request().method() === "POST");
  await page.getByRole("button", { name: "Sign and create market" }).click();
  expect((await accepted).status()).toBe(200);
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(2);
  await page.unroute(statusRequest);
  await page.reload();
  await expect(page).toHaveURL(/\?market=/, { timeout: 65_000 });
  await expect(page.getByRole("heading", { name: createWithPrice ? "SD3 CB SOL-USD > 100000" : /^SD3 FROM \d+ TX >= 100$/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Browse PREDICT markets" })).toBeVisible();
  const market = address(new URL(page.url()).searchParams.get("market")!);
  const early = await page.request.post("/api/review", { data: { market, candidate: "YES", wallet: null } });
  expect(early.status()).toBe(409);
  const [vault] = await findVaultPda({ market });
  const rpc = await getDevnetRpc();
  const { value: balance } = await rpc.getTokenAccountBalance(vault, { commitment: "finalized" }).send(rpcRequest());
  expect(balance.amount).toBe("5000000");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "NO", exact: true }).click();
  const checkOutcome = page.getByRole("button", { name: "Check proposed outcome" });
  await checkOutcome.evaluate(button => button.scrollIntoView({ block: "center" }));
  await checkOutcome.click();
  await expect(page.getByRole("alert").filter({ hasText: "The market is still open." })).toBeInViewport();
  await page.getByText("Private draft", { exact: true }).click();
  await page.getByLabel("Review note").fill("Recheck the observed transaction count.");
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText("Draft saved in this browser.")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "NO", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByText("Private draft", { exact: true }).click();
  await expect(page.getByLabel("Review note")).toHaveValue("Recheck the observed transaction count.");
  const visitor = await browser.newPage();
  try {
    await visitor.goto(page.url());
    await visitor.getByText("Private draft", { exact: true }).click();
    await expect(visitor.getByLabel("Review note")).toHaveValue("");
  } finally {
    await visitor.close();
  }
  const id = parseSignature(submitted!);
  await saveReport(createWithPrice ? ".settlement/devnet-market-created-coinbase.json" : ".settlement/devnet-market-created-closing.json", {
    market, signature: id, liquidity: "5 mUSDC", marketUrl: explorerUrl("address", market), transactionUrl: explorerUrl("tx", id),
  });
});

test("blocks the wrong side, signs the correct side, and opens a public receipt", async ({ browser, page }) => {
  const market = process.env.SETTLEMENT_E2E_MARKET;
  const keypairFile = process.env.SETTLEMENT_E2E_KEYPAIR;
  test.skip(!market || !keypairFile, "Set SETTLEMENT_E2E_MARKET and SETTLEMENT_E2E_KEYPAIR for a funded, expired test market.");
  test.setTimeout(150_000);

  const expected = process.env.SETTLEMENT_E2E_EXPECTED ?? "NO";
  const wrong = expected === "NO" ? "YES" : "NO";
  const isFork = process.env.SETTLEMENT_E2E_RPC_KIND === "fork";
  const isPublicDevnet = process.env.SETTLEMENT_E2E_RPC_KIND === "devnet";
  let submissionReportPath = test.info().outputPath("submission.json");
  await installTestWallet(page.context(), keypairFile!);
  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill(market!);
  await page.getByRole("button", { name: "Import market" }).click();
  await expect(page.getByRole("heading", { name: /SD[23]/ })).toBeVisible();
  await page.getByRole("button", { name: "Connect Settlement Test Wallet" }).click();
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
  await page.getByRole("button", { name: wrong, exact: true }).click();
  await page.getByRole("button", { name: "Check proposed outcome" }).click();
  await expect(page.getByRole("heading", { name: "Blocked before signing" })).toBeVisible({ timeout: 33_000 });
  await expect(page.getByText("Passed", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign and submit to devnet" })).toHaveCount(0);
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
  await page.getByRole("button", { name: expected, exact: true }).click();
  await page.getByRole("button", { name: "Check proposed outcome" }).click();
  await expect(page.getByRole("heading", { name: "Approved for signing" })).toBeVisible({ timeout: 33_000 });
  let submissions = 0;
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/submit") submissions += 1; });
  if (isFork) {
    const unavailable = "The finalized block witness is temporarily unavailable.";
    await page.route("**/api/review", route => route.fulfill({ status: 503, json: { error: unavailable } }), { times: 1 });
    await page.getByRole("button", { name: "Sign and submit to devnet" }).click();
    await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign and submit to devnet" })).toHaveCount(0);
    expect(await page.evaluate(() => window.settlementTestSigns)).toBe(0);
    expect(submissions).toBe(0);
    await page.getByRole("button", { name: "Check proposed outcome" }).click();
    await expect(page.getByRole("heading", { name: "Approved for signing" })).toBeVisible();
  }
  await page.evaluate(() => { window.settlementTestChangeNextMessage = true; });
  await page.getByRole("button", { name: "Sign and submit to devnet" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The wallet changed the approved transaction." })).toBeVisible();
  expect(submissions).toBe(0);
  let serverSubmissionStatus: number | undefined;
  await page.route("**/api/submit", async route => {
    const { transaction } = route.request().postDataJSON();
    const signature = getSignatureFromTransaction(readWireTransaction(transaction));
    if (isPublicDevnet) submissionReportPath = `.settlement/devnet-submissions/${signature}.json`;
    await saveReport(submissionReportPath, {
      cluster: isFork ? "fork" : "devnet",
      market: market!,
      signature,
      status: "unverified",
      expectedOutcome: expected,
      receiptPath: `/receipts/${signature}`,
      ...(isFork ? {} : { explorerUrl: explorerUrl("tx", signature) }),
    });
    if (!isFork) {
      console.log("Unverified public devnet submission:", signature);
      await route.continue();
      return;
    }
    try {
      serverSubmissionStatus = (await route.fetch()).status();
    } finally {
      // The server received the signed transaction, but the browser lost the response.
      await route.abort("connectionreset");
    }
  }, { times: 1 });
  await page.getByRole("button", { name: "Sign and submit to devnet" }).click();
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible({ timeout: 55_000 });
  expect(await page.evaluate(() => window.settlementTestSigns)).toBe(2);
  expect(submissions).toBe(1);
  if (isFork) expect(serverSubmissionStatus).toBe(200);
  const signedSubmission = JSON.parse(await readFile(submissionReportPath, "utf8"));
  expect(signedSubmission).toMatchObject({ market, status: "unverified", receiptPath: new URL(page.url()).pathname });

  const viewer = await browser.newContext();
  try {
    const publicPage = await viewer.newPage();
    const confirmedUrl = page.url();
    await publicPage.goto(confirmedUrl);
    const receipt = await checkPublicReceipt(publicPage, signedSubmission.signature, market!, expected);
    if (isPublicDevnet) await saveDevnetReceipt(receipt);
    await findPublicReceipt(publicPage, market!, confirmedUrl);
    const signingContext = page.context();
    await page.close();
    const reopened = await signingContext.newPage();
    await reopened.goto(new URL("/", confirmedUrl).href);
    await reopened.getByRole("link", { name: "Open my latest receipt" }).click();
    await expect(reopened).toHaveURL(confirmedUrl);
    await expect(reopened.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
    expect(await reopened.evaluate(() => window.settlementTestSigns)).toBe(0);
    console.log("Public receipt:", confirmedUrl);
  } finally {
    await viewer.close();
  }
});

test("verifies a saved public devnet submission without signing again", async ({ page }) => {
  const reportPath = process.env.SETTLEMENT_E2E_SUBMISSION_REPORT;
  test.skip(!reportPath, "Provide a saved devnet submission report to recover the existing receipt.");
  const submission = JSON.parse(await readFile(reportPath!, "utf8"));
  expect(submission).toMatchObject({ cluster: "devnet", status: "unverified" });
  const signature = parseSignature(submission.signature);
  await page.goto(`/receipts/${signature}`);
  const confirmedUrl = page.url();
  const receipt = await checkPublicReceipt(page, signature, submission.market, submission.expectedOutcome);
  await findPublicReceipt(page, submission.market, confirmedUrl);
  await saveDevnetReceipt(receipt);
  console.log("Recovered public receipt:", confirmedUrl);
});

test("recalculates the finalized Pyth receipt without a wallet", async ({ browser, page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "Run this check against the public devnet endpoint.");
  await page.goto("/");
  await page.getByRole("link", { name: "See a finalized Pyth settlement on devnet" }).click();
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
  await expect(page.getByText("$89.83391792", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Slot 519688026" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy receipt link" })).toBeVisible();
  const ruleTest = page.getByRole("region", { name: "Test this rule" });
  await expect(ruleTest.getByRole("status")).toContainText("Accepted · NO");
  await ruleTest.getByRole("button", { name: "One second early" }).click();
  await expect(ruleTest.getByRole("status")).toContainText("Simulated observation");
  await expect(ruleTest.getByRole("status")).toContainText("before the rule cutoff");
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
  await ruleTest.getByRole("button", { name: "Different feed" }).click();
  await expect(ruleTest.getByRole("status")).toContainText("different Pyth feed");
  await ruleTest.getByRole("button", { name: "Actual update" }).click();
  await expect(ruleTest.getByRole("status")).toContainText("Accepted · NO");

  const receiver = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 280, height: 800 } });
  try {
    const reopened = await receiver.newPage();
    await reopened.goto(page.url());
    await reopened.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Receipts" }).focus();
    await reopened.keyboard.press("Tab");
    const share = reopened.getByRole("link", { name: "Open receipt link", exact: true });
    await expect(share).toHaveAttribute("href", new URL(page.url()).pathname);
    await expect(share).toBeFocused();
    await reopened.keyboard.press("Tab");
    await expect(reopened.getByRole("link", { name: "Ftwpwa1xswwq6prPpsqAtrL68qLoHXND7xoWYXt6ZSVL" })).toBeFocused();
  } finally {
    await receiver.close();
  }
});

test("opens a different Pyth settlement by signature and verifies its YES outcome", async ({ page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "Run this check against the public devnet endpoint.");
  const confirmed = "63DnYUdbobTCEg2nyu2vBWDXgvDBYXyyci5d8753U2qhoKF7xSWVviKfKo91XgFJ7EfC83Bs4vsLzYD1hKgHD4pv";
  await page.goto("/");
  await page.getByLabel("Settlement transaction signature").fill(confirmed);
  await page.getByRole("button", { name: "Open receipt" }).click();
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
  await expect(page.getByText("$89.80435575", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Slot 519662492" })).toBeVisible();
  await expect(page.getByText("YES", { exact: true }).first()).toBeVisible();
});

test("opens one public receipt from a signature or a devnet transaction link", async ({ page }) => {
  const signature = "3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE";
  const receiptPath = `/receipts/${signature}`;
  const explorer = `https://explorer.solana.com/tx/${signature}`;
  const solscan = `https://solscan.io/tx/${signature}`;
  const opened: string[] = [];
  await page.route(url => url.pathname.startsWith("/receipts/"), route => {
    const path = new URL(route.request().url()).pathname;
    if (path === receiptPath || route.request().isNavigationRequest()) opened.push(path);
    return route.fulfill({ contentType: "text/html", body: "<h1>Local test finalized receipt</h1>" });
  });

  const lookup = page.getByLabel(/Settlement transaction signature/);
  const open = page.getByRole("button", { name: "Open receipt", exact: true });
  await page.goto("/#open-receipt");
  const lookupUrl = page.url();
  for (const invalid of [
    explorer,
    `${explorer}?cluster=mainnet-beta`,
    `${explorer}?cluster=devnet&cluster=devnet`,
    `${solscan.replace("solscan.io", "solscan.io.example.com")}?cluster=devnet`,
  ]) {
    await lookup.fill(invalid);
    await open.click();
    await expect(page.getByRole("alert").filter({ hasText: "Paste a valid Solana transaction signature" })).toBeVisible();
    await expect(page).toHaveURL(lookupUrl);
  }
  expect(opened).toEqual([]);

  for (const input of [signature, `${explorer}?cluster=devnet`, `${solscan}?cluster=devnet`]) {
    await page.goto("/#open-receipt");
    await lookup.fill("");
    await page.keyboard.insertText(input);
    await expect(lookup).toHaveValue(input);
    await open.click();
    await expect(page).toHaveURL(url => url.pathname === receiptPath);
    await expect(page.getByRole("heading", { name: "Local test finalized receipt" })).toBeVisible();
  }
  expect(new Set(opened)).toEqual(new Set([receiptPath]));
});

test("opens a public receipt pasted before hydration without editing it again", async ({ page }) => {
  const signature = "3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE";
  const solscan = `https://solscan.io/tx/${signature}?cluster=devnet`;
  const receiptPath = `/receipts/${signature}`;
  const releaseScripts = Promise.withResolvers<void>();
  let waitingScripts = 0;
  const nativeLookups: string[] = [];
  await page.addInitScript(signature => sessionStorage.setItem("settlement-check:latest-signature", signature), signature);
  await page.route(url => url.pathname === "/receipts", route => {
    nativeLookups.push(route.request().url());
    return route.continue();
  });
  await page.route(url => url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js"), async route => {
    waitingScripts++;
    await releaseScripts.promise;
    return route.continue();
  });
  await page.route(url => url.pathname === receiptPath, route => {
    return route.fulfill({ contentType: "text/html", body: "<h1>Local test finalized receipt</h1>" });
  });

  try {
    await page.goto("/#open-receipt", { waitUntil: "commit" });
    await expect.poll(() => waitingScripts).toBeGreaterThan(0);
    const lookup = page.getByLabel("Settlement transaction signature or devnet link from Solana Explorer or Solscan", { exact: true });
    const opener = page.getByRole("button", { name: "Open receipt", exact: true });
    await lookup.focus();
    await page.keyboard.insertText(solscan);
    await expect(lookup).toHaveValue(solscan);
    await expect(opener).toBeEnabled();
    const latestReceipt = page.getByRole("link", { name: "Open my latest receipt" });
    await expect(latestReceipt).toHaveCount(0);

    releaseScripts.resolve();
    await expect(latestReceipt).toBeVisible({ timeout: 5_000 });
    await expect(lookup).toHaveValue(solscan);
    await expect(lookup).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === receiptPath);
    await expect(page.getByRole("heading", { name: "Local test finalized receipt" })).toBeVisible();
    expect(nativeLookups).toEqual([]);
  } finally {
    releaseScripts.resolve();
  }
});

test("finds and shares a public Pyth receipt on a narrow screen", async ({ page }) => {
  test.skip(process.env.SETTLEMENT_E2E_RPC_KIND === "fork", "Run this check against the public devnet endpoint.");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => { throw new DOMException("Permission denied", "NotAllowedError"); } },
    });
  });
  await page.goto("/");
  await page.getByLabel("PREDICT market address or link").fill("Ftwpwa1xswwq6prPpsqAtrL68qLoHXND7xoWYXt6ZSVL");
  await page.getByRole("button", { name: "Import market" }).click();
  const findReceipt = page.getByRole("button", { name: "Find public receipt" });
  await expect(findReceipt).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await findReceipt.click();
  await expect(page.getByRole("heading", { name: "Settlement confirmed" })).toBeVisible();
  await expect(page.getByText("$89.83391792", { exact: true })).toBeVisible();
  await page.getByText("View oracle details").click();
  await page.getByRole("button", { name: "Copy receipt link" }).click();
  await expect(page.getByRole("textbox", { name: "Copy this receipt URL" })).toHaveValue(page.url());
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
