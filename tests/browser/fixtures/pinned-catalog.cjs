const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const captured = require("../../fixtures/forecast-receipt-concurrency.json");
const compactedMarket = require("../../fixtures/jupiter-compacted-market.json");

const modeFile = process.env.AFTLINE_TEST_PINNED_CATALOG_MODE_FILE;
const checkout = globalThis.fetch;
const actualClock = Date.now;
const opensAt = 1796358600;
const closesAt = opensAt + 900;
const slug = `btc-updown-15m-${opensAt}`;
const condition = "0x01c20675ce6dc2883d27085e44ffa8966b000000000000000000000000000000";
const payout = "0x08a31067eb64de205fefdbae9069c64c1112bf405ec69edf9daf17692d2149cc";
const polygonHosts = new Set(["polygon.drpc.org", "polygon-bor-rpc.publicnode.com"]);
const primaryRpcs = new Set(["solana-rpc.publicnode.com", "polygon.drpc.org"]);
const alternateRpcs = new Set(["api.mainnet-beta.solana.com", "polygon-bor-rpc.publicnode.com"]);
// The jupiter-gap modes: Jupiter Forecast has published nothing for the requested window, and the clock is one minute after that
// window opened. The issuer's listing carries the latest market published before it. "jupiter-gap" is on 2026-12-03: the
// 11:30–11:45 UTC market of that day, which the evidence journal lists, so the page shows that comparison from the journal and
// finalized records. "jupiter-gap-december-5" is the recorded pause: the market of 06:30–06:45 UTC on 2026-12-05, the last window
// of the December 5 journal, for which the comparison page adds where the series stopped.
const gaps = {
  "jupiter-gap": require("../../../app/evidence/btc-windows.json").find(entry => entry.opensAt === 1796297400),
  "jupiter-gap-december-5": require("../../../app/evidence/btc-windows-2026-12-05.json").at(-1),
};
function gap(mode) {
  const entry = gaps[mode];
  const latest = entry.opensAt;
  // Bytes 8–70 of that market's 676-byte account: the layout version, the opening time and the closing time.
  const row = Buffer.alloc(62);
  row[0] = 1;
  row.writeBigUInt64LE(BigInt(latest), 1);
  row.writeBigUInt64LE(BigInt(latest + 900), 54);
  return { latest, requested: latest + 1_800, market: entry.jupiter.market, row };
}
// Finalized reporter response for the recorded 04:30–04:45 UTC condition.
const reporterWindow = [
  "0x4254435f5553445f545741505f36300000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000384",
  "000000000000000000000000000000000000000000000000000000006b1241c8",
  "000000000000000000000000000000000000000000000000000000006b12454c",
].join("");
const polygonBinary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const payoutTopic = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";

const readMode = () => readFileSync(modeFile, "utf8");
const capturedRecords = new Map(captured.captured.map(({ method, param, result }) => [JSON.stringify([method, param]), result]));
const capturedOpening = captured.receipt.jupiter.proofs[0].url.split("/").at(-1);
const capturedReport = captured.receipt.polymarket.proofs[0].url.split("/").at(-1);
const capturedPayout = captured.receipt.polymarket.proofs[1].url.split("/").at(-1);
const capturedPayoutBlock = capturedRecords.get(JSON.stringify(["eth_getTransactionReceipt", capturedPayout])).blockNumber;

async function capturedProofReply(mode, url, options) {
  const { window, polymarket } = captured.receipt;
  if (url.hostname === "gamma-api.polymarket.com" && url.pathname === `/markets/slug/${polymarket.slug}`) {
    if (mode.startsWith("captured-proof-catalog-backoff-")) return new Response(null, { status: 503, headers: { "Retry-After": "67" } });
    if (mode === "captured-proof-import") return new Response(null, { status: 503, headers: { "Retry-After": "12" } });
    if (mode === "captured-proof-partial") return new Response(null, { status: 503 });
    return Response.json({ slug: polymarket.slug, conditionId: polymarket.condition,
      eventStartTime: new Date(window.opensAt * 1_000).toISOString(), endDate: new Date(window.closesAt * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"],
    });
  }
  const { id, method, params } = JSON.parse(String(options?.body));
  const reply = result => Response.json({ jsonrpc: "2.0", id, result });
  const limited = seconds => new Response(null, { status: 429, headers: { "Retry-After": String(seconds) } });
  if (mode === "captured-proof-manual-live" &&
      !(method === "getAccountInfo" && !params[1]?.minContextSlot) &&
      !(method === "eth_call" && params[0].data.startsWith("0x310e8bae"))) {
    appendFileSync(`${modeFile}.before-close-payout-reads`, `${url.hostname} ${method}\n`);
  }
  if (mode.startsWith("captured-proof-jupiter-") && method === "getAccountInfo" && params[1]?.minContextSlot) {
    appendFileSync(`${modeFile}.${mode}`, `${url.hostname} bounded account\n`);
    if (mode === "captured-proof-jupiter-account-conflict") {
      const account = capturedRecords.get(JSON.stringify([method, params[0]]));
      return reply({ ...account, value: { ...account.value, owner: "11111111111111111111111111111111" } });
    }
    return new Response(null, { status: 503, headers: { "Retry-After": "19" } });
  }
  if (mode === "captured-proof-jupiter-split-backoff" && method === "getTransaction" && params[0] === capturedOpening) {
    appendFileSync(`${modeFile}.${mode}`, `${url.hostname} opening\n`);
    await delay(150);
    return limited(url.hostname === "solana-rpc.publicnode.com" ? 61 : 37);
  }
  if (mode.startsWith("captured-proof-block-count-") && method === "eth_getBlockByNumber") {
    appendFileSync(`${modeFile}.${mode}`, `${url.hostname} ${params[0]} ${params[1]}\n`);
    await delay(80);
  }
  if (mode.startsWith("captured-proof-reporter-count-") && method === "eth_call" && params[0].data.startsWith("0x310e8bae")) {
    appendFileSync(`${modeFile}.${mode}`, `${url.hostname} ${params[1]}\n`);
    await delay(150);
    if (mode.endsWith("limited")) return limited(url.hostname === "polygon.drpc.org" ? 29 : 67);
  }
  if (mode.startsWith("captured-proof-shared-")) {
    const mark = event => `${modeFile}.${mode}.${event}`;
    if (method === "eth_getTransactionReceipt" && params[0] === capturedReport) {
      const event = existsSync(mark("first-report")) ? "second-report" : "first-report";
      setImmediate(() => writeFileSync(mark(event), ""));
    }
    if (method === "eth_getTransactionReceipt" && params[0] === capturedPayout) {
      if (mode !== "captured-proof-shared-serial" && url.hostname === "polygon.drpc.org") {
        writeFileSync(mark("payout"), "");
        const deadline = Date.now() + 5_000;
        while (!existsSync(mark("release")) && Date.now() < deadline) await delay(5);
        if (!existsSync(mark("release"))) throw new Error("The shared payout fixture was not released");
      }
      return limited(67);
    }
  }
  if (mode === "captured-proof-catalog-backoff-total" && polygonHosts.has(url.hostname)) return limited(19);
  if (mode === "captured-proof-catalog-backoff-jupiter" && method === "getTransaction" && params[0] === capturedOpening) {
    return limited(19);
  }
  if (method === "eth_getTransactionReceipt" && params[0] === capturedPayout) {
    if (mode === "captured-proof-catalog-backoff-partial") return limited(19);
    if (mode === "captured-proof-partial") return limited(1);
    if (mode === "captured-proof-rate-limit") return limited(61);
  }
  if (mode === "captured-proof-finality" && method === "eth_getBlockByNumber" && params[0] === "finalized") {
    return url.hostname === "polygon.drpc.org"
      ? reply({ number: `0x${(BigInt(capturedPayoutBlock) - 1n).toString(16)}` }) : limited(61);
  }
  const result = capturedRecords.get(JSON.stringify([method, params[0]]));
  if (result === undefined) throw new Error(`Missing captured proof for ${method}`);
  return reply(result);
}

// No exact search, from either index, lists a market; the listings of what the issuer published last are recorded in
// <mode file>.listing and, by "jupiter-gap" and "jupiter-gap-december-5" alone, the open one carries the earlier market. A
// Polymarket link of any window has a valid listing, so that Jupiter's missing market is the error shown. Everything else
// goes to the chain.
function jupiterGapReply(mode, url, options) {
  const { hostname, pathname } = url;
  if (hostname === "lite-api.jup.ag") return Response.json({ data: [] });
  const listing = /^\/markets\/slug\/btc-updown-15m-(\d+)$/.exec(pathname);
  if (hostname === "gamma-api.polymarket.com" && listing) {
    const opensAt = Number(listing[1]);
    return Response.json({
      slug: `btc-updown-15m-${opensAt}`, conditionId: `0x02${"0".repeat(62)}`,
      eventStartTime: new Date(opensAt * 1_000).toISOString(), endDate: new Date((opensAt + 900) * 1_000).toISOString(),
      resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: ["Up", "Down"],
    });
  }
  const call = String(options?.body ?? "");
  const request = call.startsWith("{") ? JSON.parse(call) : undefined;
  if (!["api.mainnet-beta.solana.com", "api.mainnet.solana.com"].includes(hostname) || request?.method !== "getProgramAccounts") {
    return undefined;
  }
  const { id, params } = request;
  if (params[0] === "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM") return Response.json({ jsonrpc: "2.0", id, result: [] });
  const filters = params[1].filters;
  if (filters.some(filter => filter.memcmp?.offset === 9)) return Response.json({ jsonrpc: "2.0", id, result: [] });
  if (params[1].dataSlice.offset !== 8) return undefined;
  appendFileSync(`${modeFile}.listing`, `${filters[0].dataSize}\n`);
  const listed = mode === "jupiter-gap" || mode === "jupiter-gap-december-5";
  return Response.json({ jsonrpc: "2.0", id, result: filters[0].dataSize === 676 && listed
    ? [{ pubkey: gap(mode).market, account: { data: [gap(mode).row.toString("base64"), "base64"] } }] : [] });
}

// Replay a finalized World listing while the Jupiter index is missing the same window.
const worldListing = require("../../fixtures/world-adversarial-listing.json");
const worldProgram = worldListing.listing[0].account.owner;
function worldWhileJupiterUnavailable(mode, url, options) {
  if (url.hostname === "gamma-api.polymarket.com" && mode === "jupiter-gap-world-conflict") {
    return Response.json({ slug: "btc-updown-15m-0" });
  }
  const { id, method, params } = JSON.parse(String(options?.body ?? "{}"));
  const reply = result => Response.json({ jsonrpc: "2.0", id, result });
  if (method === "getProgramAccounts") {
    if (params[0] === worldProgram) return reply(worldListing.listing);
    if (mode === "jupiter-gap-world-index-down") return new Response(null, { status: 503 });
    if (params[1].dataSlice.offset === 8 && params[1].filters[0].dataSize === 676) {
      const { market, row } = gap("jupiter-gap");
      row.writeBigUInt64LE(BigInt(worldListing.opensAt - 900), 1);
      row.writeBigUInt64LE(BigInt(worldListing.opensAt), 54);
      return reply([{ pubkey: market, account: { data: [row.toString("base64"), "base64"] } }]);
    }
  }
  if (method === "getMultipleAccounts") return reply(worldListing.mints);
  if (method === "getSignaturesForAddress" && params[0] === worldListing.market) return reply(worldListing.history);
  if (method === "getTransaction" && params[0] === worldListing.creation.transaction.signatures[0]) {
    return reply(worldListing.creation);
  }
}

let crossedClose = false;
Date.now = () => {
  const mode = readMode();
  if (mode.startsWith("jupiter-gap")) {
    const clockFile = `${modeFile}.clock`;
    return existsSync(clockFile) ? Number(readFileSync(clockFile, "utf8"))
      : (gap(gaps[mode] ? mode : "jupiter-gap").requested + 60) * 1_000;
  }
  if (mode === "captured-proof-manual-live") return (captured.receipt.window.closesAt - 1) * 1_000;
  if (mode === "closing-during-import" || mode.startsWith("reporter-")) {
    return (closesAt + (crossedClose ? 1 : -1)) * 1_000;
  }
  if (mode === "before-close" || mode === "missing-before-close") return (opensAt + 60) * 1_000;
  return actualClock();
};

globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  const { hostname, pathname } = url;
  const mode = readMode();
  if (mode.startsWith("captured-proof-")) return capturedProofReply(mode, url, options);
  if (mode === "journal-proof-only" && (hostname === "gamma-api.polymarket.com" ||
      JSON.parse(String(options?.body ?? "null"))?.method === "getProgramAccounts")) {
    appendFileSync(`${modeFile}.listing`, "discovery request\n");
    return new Response(null, { status: 503 });
  }
  if ((mode === "rpc-primary" && primaryRpcs.has(hostname)) ||
      (mode === "rpc-offline" && (primaryRpcs.has(hostname) || alternateRpcs.has(hostname)))) {
    return new Response(null, { status: 503 });
  }
  if (mode.startsWith("jupiter-gap")) {
    if (mode.startsWith("jupiter-gap-world")) {
      const reply = worldWhileJupiterUnavailable(mode, url, options);
      if (reply) return reply;
    }
    const reply = jupiterGapReply(mode, url, options);
    if (reply) return reply;
  }
  if (hostname === "gamma-api.polymarket.com") {
    if (mode === "healthy") return checkout(input, options);
    const catalogAvailable = mode === "payout-unavailable-healthy-catalog" || mode === "closing-during-import" ||
      mode.startsWith("reporter-");
    if (mode === "missing" || mode === "missing-before-close") return new Response(null, { status: 404 });
    if (mode === "truncated") {
      return new Response('{"slug":', { headers: { "content-type": "application/json" } });
    }
    if ((catalogAvailable || ["conflict", "corrupt", "mixed-conflict", "foreign-condition", "payout-unavailable-foreign-condition"].includes(mode)) &&
        pathname === `/markets/slug/${slug}`) {
      if (mode === "closing-during-import") {
        await new Promise(resolve => setTimeout(resolve, 25));
        crossedClose = true;
      }
      const wrongTime = mode === "conflict" || mode === "mixed-conflict";
      return Response.json({
        slug, conditionId: mode.endsWith("foreign-condition") ? `0x${"a".repeat(64)}` : condition,
        eventStartTime: wrongTime ? "2026-12-04T04:30:01Z" : "2026-12-04T04:30:00Z",
        endDate: "2026-12-04T04:45:00Z",
        resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams",
        outcomes: catalogAvailable || mode === "conflict" ? '["Up","Down"]' : {},
      });
    }
    return new Response(null, { status: 503 });
  }
  if (hostname === "data-api.polymarket.com") return new Response(null, { status: 503 });
  if (!polygonHosts.has(hostname)) {
    // The market of the plain modes closed on 2026-12-04 at 04:45 UTC and its account was compacted about a day
    // later. That live change altered the suite's result once, so every plain mode reads the recorded account.
    const call = String(options?.body ?? "");
    const request = call.startsWith("{") ? JSON.parse(call) : undefined;
    if (request?.method === "getAccountInfo" && request.params?.[0] === compactedMarket.market) {
      return Response.json({ jsonrpc: "2.0", id: request.id, result: compactedMarket.result });
    }
    return checkout(input, options);
  }
  const { id, method, params } = JSON.parse(String(options?.body));
  if (mode.startsWith("reporter-") && !crossedClose) {
    appendFileSync(`${modeFile}.before-close-rpc`, `${hostname} ${method}\n`);
  }
  if (mode.startsWith("reporter-") && !crossedClose && method === "eth_call" && params[0]?.data === `0x310e8bae${condition.slice(2)}`) {
    if (mode !== "reporter-live") {
      if (hostname === "polygon.drpc.org") return new Response(null, { status: 503 });
      await new Promise(resolve => setTimeout(resolve, 25));
      crossedClose = true;
    }
    const result = mode === "reporter-close-conflict" ? `${reporterWindow.slice(0, -1)}0` : reporterWindow;
    return Response.json({ jsonrpc: "2.0", id, result });
  }
  if (method === "eth_getLogs") return new Response(null, { status: 503 });
  if (mode.startsWith("payout-unavailable") && method === "eth_getTransactionReceipt" && params[0] === payout) {
    return new Response(null, { status: 503 });
  }
  if (mode === "payout-unavailable-unfinalized-report" && method === "eth_getBlockByNumber" && params[0] === "finalized") {
    return Response.json({ jsonrpc: "2.0", id, result: { number: "0x5de03b1" } });
  }
  const response = await checkout(input, options);
  if (mode === "payout-unavailable-noncanonical-report" && method === "eth_getBlockByNumber" &&
      params[0] === "0x5de03b2" && response.ok) {
    const body = await response.json();
    if (body.result) body.result.transactions = [];
    return Response.json(body);
  }
  if (mode !== "ambiguous" || method !== "eth_getTransactionReceipt" || params[0] !== payout || !response.ok) return response;
  const body = await response.json();
  const event = body.result?.logs.find(log => log.address.toLowerCase() === polygonBinary && log.topics[0] === payoutTopic &&
    log.topics[1] === condition);
  if (event) body.result.logs.push(event);
  return Response.json(body);
};
