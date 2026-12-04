import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { GET } from "../app/api/forecast/receipt/route";
import fixture from "./fixtures/forecast-receipt-concurrency.json" with { type: "json" };

// Finalized records from the December 4 06:30–06:45 UTC live check, limited to verifier fields.
const url = new URL(fixture.path, "http://localhost");
const pins = url.searchParams.get("receipt")!.split(",");
const [opening, closing] = pins;
const captureKey = (method: string, param: unknown) => JSON.stringify([method, param]);
const records = new Map(fixture.captured.map(({ method, param, result }) => [captureKey(method, param), result]));

function holdFirstClosingRead(limitOverlap = false) {
  return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), calls: 0, limitOverlap };
}

test("shares identical in-flight receipt verification and independently checks a new request", { timeout: 5_000 }, async t => {
  t.mock.method(Date, "now", () => (fixture.receipt.window.closesAt + 120) * 1_000);
  let gate: ReturnType<typeof holdFirstClosingRead> | undefined = holdFirstClosingRead(true);
  let limited = false;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (!["api.mainnet-beta.solana.com", "polygon-bor-rpc.publicnode.com"].includes(hostname)) {
      return new Response(null, { status: 503 });
    }
    const { id, method, params } = JSON.parse(String(options?.body));
    const param = params[0];
    if (method === "getTransaction") {
      reads.push(param);
      if (param === closing) {
        const active = gate;
        if (limited || (active && ++active.calls > 1 && active.limitOverlap)) {
          return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
        }
        if (active?.calls === 1) {
          active.entered.resolve();
          await active.release.promise;
        }
      }
    }
    const result = records.get(captureKey(method, param));
    return result === undefined ? new Response(null, { status: 503 }) : Response.json({ jsonrpc: "2.0", id, result });
  });

  const original = GET(new Request(url));
  await gate.entered.promise;
  const overlapping = GET(new Request(url));
  await setImmediate();
  gate.release.resolve();
  const responses = await Promise.all([original, overlapping]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.notEqual(responses[0], responses[1]);
  for (const response of responses) {
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), fixture.receipt);
  }
  assert.deepEqual(reads, [closing, opening]);

  gate = undefined;
  limited = true;
  const offline = await GET(new Request(url));
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("Cache-Control"), "no-store");
  limited = false;
  const recovered = await GET(new Request(url));
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), fixture.receipt);
  assert.deepEqual(reads, [closing, opening, closing, closing, opening]);

  gate = holdFirstClosingRead();
  const verified = GET(new Request(url));
  await gate.entered.promise;
  const foreignPins = new URL(url);
  foreignPins.searchParams.set("receipt", [opening, fixture.foreignClose, ...pins.slice(2)].join(","));
  const foreignMarket = new URL(url);
  foreignMarket.searchParams.set("market", `https://jup.ag/prediction/BISON-${fixture.foreignMarket}`);
  const duplicate = new URL(url);
  duplicate.searchParams.append("receipt", pins.join(","));
  const otherPins = GET(new Request(foreignPins));
  const otherMarket = GET(new Request(foreignMarket));
  assert.equal((await GET(new Request(duplicate))).status, 400);
  gate.release.resolve();
  const [trusted, rejectedPins, rejectedMarket] = await Promise.all([verified, otherPins, otherMarket]);
  assert.equal(trusted.status, 200);
  assert.equal(rejectedPins.status, 422);
  assert.equal(rejectedMarket.status, 422);
});
