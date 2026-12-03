import assert from "node:assert/strict";
import test from "node:test";
import { parseForecastLink } from "../lib/forecast-market";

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
