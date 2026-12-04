import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { getBase58Decoder } from "@solana/kit";
import windows from "../app/evidence/btc-windows.json";
import { forecastConfig, forecastExample, forecastIssuer, spotFeed } from "../lib/forecast-market";
import { replayJupiter, replayPolymarket } from "../lib/forecast-receipt";

const pair = forecastExample;
const row = windows.find(window => window.opensAt === pair.opensAt)!;
const foreign = windows[0];
const encode = getBase58Decoder();
const verifier = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";
const open = 53_100n;
const close = 53_200n;

function jupiterTransaction(signature: string, market: string, opening = false) {
  const [slot, boundary, price] = opening ? [11, pair.opensAt, open] : [12, pair.closesAt, close];
  const instruction = opening ? "update_market_with_chainlink" : "resolve_market_with_chainlink";
  const report = Buffer.alloc(288);
  report.write(spotFeed, 0, "hex");
  report.writeBigUInt64BE(BigInt(boundary), 56);
  report.writeBigUInt64BE(BigInt(boundary), 88);
  report.writeBigUInt64BE(price, 216);
  return {
    slot, blockTime: boundary, transaction: {
      signatures: [signature], message: { instructions: [{ programId: forecastIssuer,
        data: encode.decode(createHash("sha256").update(`global:${instruction}`).digest().subarray(0, 8)),
        accounts: [market, market, forecastConfig, verifier],
      }] },
    },
    meta: {
      err: null, innerInstructions: [{ index: 0, instructions: [{ programId: verifier }] }],
      logMessages: [`Program return: ${verifier} ${report.toString("base64")}`, `Program ${verifier} success`],
    },
  };
}

test("verifies known Jupiter transactions while market history is unavailable", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const account = Buffer.alloc(676);
  account.write("dbbed53700e3c69a", 0, "hex");
  account[8] = 1;
  account.write(spotFeed, 22, "hex");
  account.writeBigUInt64LE(BigInt(pair.opensAt), 9);
  account.writeBigUInt64LE(BigInt(pair.closesAt), 62);
  account.writeBigUInt64LE(open, 70);
  account.writeBigUInt64LE(close, 86);
  account.writeUInt16LE(10_000, 592);
  account.writeBigUInt64LE(12n, 594);

  const transactions = new Map([
    [openingTransaction, jupiterTransaction(openingTransaction, market, true)],
    [settlementTransaction, jupiterTransaction(settlementTransaction, market)],
    [foreign.jupiter.settlementTransaction, jupiterTransaction(foreign.jupiter.settlementTransaction, foreign.jupiter.market)],
  ]);
  let historyAvailable = true;
  let historyReads = 0;
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    let result: unknown;
    if (method === "getSignaturesForAddress") {
      historyReads++;
      if (!historyAvailable) return new Response(null, { status: 503 });
      result = [settlementTransaction, openingTransaction].map(signature => {
        const { slot, blockTime } = transactions.get(signature)!;
        return { signature, slot, blockTime, err: null };
      });
    } else if (method === "getTransaction") {
      result = transactions.get(params[0]);
    } else {
      assert.equal(method, "getAccountInfo");
      result = { context: { slot: 12 }, value: {
        owner: forecastIssuer, executable: false, data: [account.toString("base64"), "base64"],
      } };
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const discovered = await replayJupiter(pair);
  assert.equal(discovered?.outcome, "UP");
  historyAvailable = false;
  assert.deepEqual(await replayJupiter(pair, undefined, row.jupiter), discovered);
  await assert.rejects(replayJupiter(pair, foreign.jupiter.settlementTransaction, row.jupiter), /different Jupiter Forecast market/);
  assert.equal(historyReads, 1);
});

test("verifies the known Polygon report without querying indexed logs", async t => {
  const { reportTransaction, settlementTransaction } = row.polymarket;
  const condition = pair.polymarket.condition;
  const question = `0x${"f".repeat(64)}`;
  const reporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
  const encodeWords = (...values: bigint[]) => `0x${values.map(value => value.toString(16).padStart(64, "0")).join("")}`;
  let reportBlock = "0xfd";
  let logReads = 0;
  t.mock.method(globalThis, "fetch", async (_: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    if (method === "eth_getLogs") {
      logReads++;
      return new Response(null, { status: 503 });
    } else if (method === "eth_getTransactionReceipt") {
      const report = params[0] === reportTransaction;
      result = { transactionHash: params[0], status: "0x1", blockNumber: report ? reportBlock : "0xfe", logs: [{
        address: report ? reporter : "0x1000008dd9001b968442c1000017eae6e0da00ba",
        topics: [report ? "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f" :
          "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa", condition, question],
        data: report ? encodeWords(open, close, 1_000_000n) : encodeWords(32n, 2n, 1_000_000n, 0n),
      }] };
    } else if (method === "eth_getBlockByNumber") {
      assert.equal(params[0], "finalized");
      result = { number: "0xff" };
    } else {
      assert.equal(method, "eth_call");
      assert.equal(params[1], "finalized");
      result = params[0].data.startsWith("0x310e8bae")
        ? encodeWords(0x4254435f5553445f545741505f36300000000000000000000000000000000000n,
          900n, BigInt(pair.opensAt), BigInt(pair.closesAt))
        : question;
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const result = await replayPolymarket(pair, settlementTransaction, reportTransaction);
  assert.equal(result?.outcome, "UP");
  assert.equal(result?.records[0].url, `https://polygonscan.com/tx/${reportTransaction}`);
  reportBlock = "0x7d";
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), /payout does not match/);
  assert.equal(logReads, 0);
});
