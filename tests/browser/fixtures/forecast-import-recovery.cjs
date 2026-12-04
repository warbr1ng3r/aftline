const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { getBase58Decoder } = require("@solana/kit");
const archive = require("../../fixtures/forecast-receipt-concurrency.json");

const publishedFile = process.env.AFTLINE_TEST_MARKET_PUBLISHED_FILE;
const opensAt = 1796325300;
const closesAt = opensAt + 900;
const slug = `btc-updown-15m-${opensAt}`;
const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const condition = `0x${"a".repeat(64)}`;
const issuer = "2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3";
const source = "https://data.chain.link/streams/btc-usd-twap-60s-streams";
const fromNetwork = globalThis.fetch;
const actualClock = Date.now;
const liveShareOpensAt = Math.floor(actualClock() / 900_000) * 900;
const liveShareMarket = "11111111111111111111111111111112";
// The Jupiter catalog lists the DOWN and UP legs of one window under the same market PDA.
const liveShareCatalog = () => Response.json({ data: [{
  eventId: `BISON-${liveShareMarket}`, category: "crypto", tags: ["crypto", "15m"], isActive: true,
  markets: ["DOWN", "UP"].map(side => ({
    provider: "bisonfi", marketId: `BISON-${liveShareMarket}-${side}`, status: "open", sideLabel: side,
    marketPda: liveShareMarket, openTime: liveShareOpensAt, closeTime: liveShareOpensAt + 900,
  })),
}] });

const published = () => existsSync(publishedFile) ? readFileSync(publishedFile, "utf8") : undefined;
// Next compares the write timestamp with a real monotonic clock when it reads the match cache.
Date.now = () => {
  const mode = published();
  if (mode?.startsWith("archive-")) return Math.max(actualClock(), (archive.receipt.window.closesAt + 120) * 1_000);
  if (mode?.startsWith("live-share-")) return (liveShareOpensAt + 60) * 1_000;
  return (opensAt + 60) * 1_000;
};

const data = Buffer.alloc(676);
data.write("dbbed53700e3c69a", 0, "hex");
data[8] = 1;
data.writeBigUInt64LE(BigInt(opensAt), 9);
data.write("00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8", 22, "hex");
data.writeBigUInt64LE(BigInt(closesAt), 62);
const account = {
  data: [data.toString("base64"), "base64"], owner: issuer, executable: false, lamports: 1, rentEpoch: 0, space: 676,
};
const liveShareData = Buffer.from(data);
liveShareData.writeBigUInt64LE(BigInt(liveShareOpensAt), 9);
liveShareData.writeBigUInt64LE(BigInt(liveShareOpensAt + 900), 62);
const liveShareAccount = { ...account, data: [liveShareData.toString("base64"), "base64"] };
const word = value => value.toString(16).padStart(64, "0");
const polygonWindow = start => `0x4254435f5553445f545741505f36300000000000000000000000000000000000${word(900)}${word(start)}${word(start + 900)}`;

const { window: archiveWindow, jupiter, polymarket } = archive.receipt;
const archivedMarketId = "7554256";
const archiveOpening = Buffer.alloc(8);
archiveOpening.writeBigUInt64LE(BigInt(archiveWindow.opensAt));
const archiveFilter = getBase58Decoder().decode(archiveOpening);
const key = (method, param) => JSON.stringify([method, param]);
const captured = new Map(archive.captured.map(({ method, param, result }) => [key(method, param), result]));
const proofIds = [...jupiter.proofs, ...polymarket.proofs].map(proof => new URL(proof.url).pathname.split("/").at(-1));
const [opening, closing, report, payout] = proofIds;
const archivedPayout = captured.get(key("eth_getTransactionReceipt", payout));
const archivedReport = captured.get(key("eth_getTransactionReceipt", report));

function archiveResponse(url, options, mode) {
  const reads = `${publishedFile}.archive-reads`;
  const unavailable = () => new Response(null, { status: 503 });
  const listing = {
    slug: polymarket.slug, conditionId: polymarket.condition,
    eventStartTime: new Date(archiveWindow.opensAt * 1_000).toISOString(),
    endDate: new Date(archiveWindow.closesAt * 1_000).toISOString(), resolutionSource: source, outcomes: '["Up","Down"]',
  };
  const discoveryAvailable = ["archive-healthy", "archive-id-throttled", "archive-id-wrong-condition"].includes(mode);
  if (url.hostname === "gamma-api.polymarket.com" && url.pathname === `/markets/${archivedMarketId}`) {
    appendFileSync(reads, `${mode} Gamma ID\n`);
    if (mode === "archive-id-throttled") return new Response(null, { status: 429, headers: { "Retry-After": "37" } });
    return Response.json({ ...listing,
      id: mode === "archive-id-wrong-echo" ? "7554257" : archivedMarketId,
      slug: mode === "archive-id-other-series" ? listing.slug.replace("btc", "eth") : listing.slug,
      conditionId: mode === "archive-id-wrong-condition" ? `0x${"a".repeat(64)}` : listing.conditionId,
    });
  }
  if (url.hostname === "gamma-api.polymarket.com" && url.pathname === `/markets/slug/${polymarket.slug}`) {
    appendFileSync(reads, `${mode} Gamma\n`);
    return discoveryAvailable ? Response.json(listing) : unavailable();
  }
  if (url.hostname === "data-api.polymarket.com" && url.searchParams.get("condition") === polymarket.condition) {
    return Response.json({ data: [{ condition_id: polymarket.condition, status: "resolved", resolved_block: Number(archivedPayout.blockNumber) }] });
  }
  const { id, method, params: [param, config] } = JSON.parse(String(options?.body ?? '{"params":[]}'));
  const respond = result => Response.json({ jsonrpc: "2.0", id, result });
  if (method === "getProgramAccounts" && param === issuer && config?.filters?.some(({ memcmp }) =>
    memcmp?.offset === 9 && memcmp.bytes === archiveFilter)) {
    appendFileSync(reads, `${mode} ${method}\n`);
    if (!discoveryAvailable) return unavailable();
    return respond(config.filters.some(({ dataSize }) => dataSize === 676)
      ? [{ pubkey: jupiter.market, account: captured.get(key("getAccountInfo", jupiter.market)).value }] : []);
  }
  if (method === "getSignaturesForAddress" && param === jupiter.market) {
    return respond([closing, opening].map(signature => {
      const { slot, blockTime } = captured.get(key("getTransaction", signature));
      return { signature, slot, blockTime, err: null, memo: null, confirmationStatus: "finalized" };
    }));
  }
  if (method === "eth_call" && param.data === `0x8b005065${polymarket.condition.slice(2)}`) return respond(`0x${word(1)}`);
  if (method === "eth_getLogs") {
    const receipts = [archivedReport, archivedPayout].filter(({ blockNumber }) =>
      BigInt(blockNumber) >= BigInt(param.fromBlock) && BigInt(blockNumber) <= BigInt(param.toBlock));
    return respond(receipts.flatMap(receipt => receipt.logs).filter(log => log.address === param.address &&
      param.topics.every((topic, index) => log.topics[index] === topic)));
  }
  if (proofIds.includes(param)) appendFileSync(reads, `${mode} ${param}\n`);
  const result = captured.get(key(method, param));
  return result === undefined ? unavailable() : respond(result);
}

globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  const { hostname, pathname } = url;
  const mode = published();
  if (mode?.startsWith("archive-")) return archiveResponse(url, options, mode);
  const testingLiveShare = mode?.startsWith("live-share-");
  const opening = testingLiveShare ? liveShareOpensAt : opensAt;
  const expectedSlug = testingLiveShare ? `btc-updown-15m-${opening}` : slug;
  // A hedged lookup must never reach the real catalog, whatever live-share mode it starts in.
  if (testingLiveShare && hostname === "lite-api.jup.ag" && pathname === "/prediction/v1/events") return liveShareCatalog();
  if (mode?.startsWith("live-share-overlap-")) {
    const method = hostname === "gamma-api.polymarket.com" ? "Gamma" : JSON.parse(String(options?.body ?? "null"))?.method;
    if (["Gamma", "getProgramAccounts", "getAccountInfo"].includes(method)) {
      appendFileSync(`${publishedFile}.overlap-reads`, `${mode} ${method}\n`);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  if (hostname === "gamma-api.polymarket.com") {
    if (pathname !== `/markets/slug/${expectedSlug}` || mode === undefined) return new Response(null, { status: 404 });
    if (mode === "live-share-outage") return new Response(null, { status: 503, headers: { "Retry-After": "45" } });
    if (mode === "live-share-overlap-rate-limited") return new Response(null, { status: 429, headers: { "Retry-After": "37" } });
    if (!testingLiveShare && mode && !mode.startsWith("rule-")) return new Response(null, { status: 429, headers: { "Retry-After": mode } });
    return Response.json({
      slug: expectedSlug, conditionId: condition, eventStartTime: new Date(opening * 1_000).toISOString(),
      endDate: new Date((opening + 900) * 1_000).toISOString(), resolutionSource: source, outcomes: '["Up","Down"]',
    });
  }
  // The alternate index is included: a hedged lookup asks it too, and it must never reach the network.
  if (["api.mainnet-beta.solana.com", "api.mainnet.solana.com", "solana-rpc.publicnode.com", "polygon.drpc.org", "polygon-bor-rpc.publicnode.com"].includes(hostname)) {
    const { id, method, params } = JSON.parse(String(options?.body));
    const snapshot = testingLiveShare ? liveShareAccount : account;
    const marketAddress = testingLiveShare ? liveShareMarket : market;
    if (method === "getProgramAccounts") {
      // The primary index alone is slow; the catalog and the alternate index answer at once.
      if (mode === "live-share-slow-index" && hostname === "api.mainnet-beta.solana.com") {
        await new Promise(resolve => setTimeout(resolve, 2_500));
      }
      return Response.json({ jsonrpc: "2.0", id, result: [{ pubkey: marketAddress, account: snapshot }] });
    }
    if (method === "getAccountInfo" && params[0] === marketAddress) {
      return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: snapshot } });
    }
    if (method === "eth_call" && params[0].data === `0x310e8bae${condition.slice(2)}`) {
      if (mode?.startsWith("live-share-rule-overlap-")) {
        appendFileSync(`${publishedFile}.rule-overlap-reads`, `${mode} ${hostname}\n`);
        await new Promise(resolve => setTimeout(resolve, 150));
        if (mode === "live-share-rule-overlap-rate-limited") {
          const retryAfter = hostname === "polygon.drpc.org" ? "23" : "37";
          return new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
        }
      }
      if (mode === "rule-unreachable") throw new TypeError("Simulated Polygon transport outage");
      if (mode === "rule-throttled") return new Response(null, { status: 429, headers: { "Retry-After": "24" } });
      return Response.json({ jsonrpc: "2.0", id, result: polygonWindow(mode === "rule-mismatched" ? opening - 900 : opening) });
    }
    throw new Error(`Unexpected ${method} request during the import recovery test`);
  }
  return fromNetwork(input, options);
};
