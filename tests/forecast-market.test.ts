import assert from "node:assert/strict";
import test from "node:test";
import { importForecastPair, parseForecastLink } from "../lib/forecast-market";
import { ReviewError } from "../lib/review-error";

const market = "4cSdaNzQtg8Dmf1BHypZr75TN33QhyEgPUzTJMqcQQ2w";
const slug = "btc-updown-15m-1796325300";

test("parses canonical market links from both supported venues", () => {
  assert.deepEqual(parseForecastLink(`https://jup.ag/prediction/BISON-${market}?ref=example`), { market });
  assert.deepEqual(parseForecastLink(`https://api.jup.ag/prediction/v1/markets/BISON-${market}-DOWN`), { market });
  assert.deepEqual(parseForecastLink(`https://polymarket.com/event/${slug}`), { opensAt: 1796325300 });
});

test("rejects foreign hosts, other series, and off-boundary windows", () => {
  assert.throws(() => parseForecastLink(`https://jup.ag.attacker.invalid/prediction/BISON-${market}`), /supported|international/);
  assert.throws(() => parseForecastLink(`https://polymarket.com/event/${slug.replace("btc", "eth")}`), /outside/);
  assert.throws(() => parseForecastLink("https://polymarket.com/event/btc-updown-15m-1796325301"), /quarter hour/);
});

test("keeps retrying for a missing market near its window and stops for archived pairs", async t => {
  const opensAt = 1796325300;
  let now = opensAt * 1_000;
  let catalogPublished = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (new URL(input).hostname === "gamma-api.polymarket.com") {
      if (!catalogPublished) return new Response(null, { status: 404 });
      return Response.json({
        slug, conditionId: `0x${"a".repeat(64)}`, eventStartTime: new Date(opensAt * 1_000).toISOString(),
        endDate: new Date((opensAt + 900) * 1_000).toISOString(),
        resolutionSource: "https://data.chain.link/streams/btc-usd-twap-60s-streams", outcomes: '["Up","Down"]',
      });
    }
    const { id } = JSON.parse(String(init?.body));
    return Response.json({ jsonrpc: "2.0", id, result: [] });
  });

  const link = `https://polymarket.com/event/${slug}`;
  for (const published of [false, true]) {
    catalogPublished = published;
    const venue = published ? "Jupiter Forecast" : "Polymarket";
    now = opensAt * 1_000;
    await assert.rejects(importForecastPair(link), error =>
      error instanceof ReviewError && error.status === 503 && error.message.startsWith(venue));
    now = (opensAt + 1_200) * 1_000;
    await assert.rejects(importForecastPair(link), error =>
      error instanceof ReviewError && error.status === 404 && error.message.startsWith(venue));
  }
});
