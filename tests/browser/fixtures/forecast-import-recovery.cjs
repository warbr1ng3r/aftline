const { existsSync, readFileSync } = require("node:fs");

const publishedFile = process.env.AFTLINE_TEST_MARKET_PUBLISHED_FILE;
const opensAt = 1796325300;
const closesAt = opensAt + 900;
const slug = `btc-updown-15m-${opensAt}`;
const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const condition = `0x${"a".repeat(64)}`;
const issuer = "2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3";
const source = "https://data.chain.link/streams/btc-usd-twap-60s-streams";
const fromNetwork = globalThis.fetch;

Date.now = () => (opensAt + 60) * 1_000;

const data = Buffer.alloc(676);
data.write("dbbed53700e3c69a", 0, "hex");
data[8] = 1;
data.writeBigUInt64LE(BigInt(opensAt), 9);
data.write("00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8", 22, "hex");
data.writeBigUInt64LE(BigInt(closesAt), 62);
const account = {
  data: [data.toString("base64"), "base64"], owner: issuer, executable: false, lamports: 1, rentEpoch: 0, space: 676,
};
const word = value => value.toString(16).padStart(64, "0");
const polygonWindow = `0x4254435f5553445f545741505f36300000000000000000000000000000000000${word(900)}${word(opensAt)}${word(closesAt)}`;

globalThis.fetch = async (input, options) => {
  const { hostname, pathname } = new URL(input.url ?? input);
  if (hostname === "gamma-api.polymarket.com") {
    if (pathname !== `/markets/slug/${slug}` || !existsSync(publishedFile)) return new Response(null, { status: 404 });
    const retryAfter = readFileSync(publishedFile, "utf8");
    if (retryAfter) return new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
    return Response.json({
      slug, conditionId: condition, eventStartTime: new Date(opensAt * 1_000).toISOString(),
      endDate: new Date(closesAt * 1_000).toISOString(), resolutionSource: source, outcomes: '["Up","Down"]',
    });
  }
  if (hostname === "api.mainnet-beta.solana.com" || hostname === "solana-rpc.publicnode.com" || hostname === "polygon.drpc.org") {
    const { id, method, params } = JSON.parse(String(options?.body));
    if (method === "getProgramAccounts") return Response.json({ jsonrpc: "2.0", id, result: [{ pubkey: market, account }] });
    if (method === "getAccountInfo" && params[0] === market) {
      return Response.json({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: account } });
    }
    if (method === "eth_call" && params[0].data === `0x310e8bae${condition.slice(2)}`) {
      return Response.json({ jsonrpc: "2.0", id, result: polygonWindow });
    }
    throw new Error(`Unexpected ${method} request during the import recovery test`);
  }
  return fromNetwork(input, options);
};
