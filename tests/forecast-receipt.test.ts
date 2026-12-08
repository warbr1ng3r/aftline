import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { address, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import windows from "../app/evidence/btc-windows.json";
import { forecastConfig, forecastExample, forecastIssuer, spotFeed } from "../lib/forecast-market";
import { replayJupiter, replayPinnedPolymarket, replayPolymarket } from "../lib/forecast-receipt";
import closedMarket from "./fixtures/jupiter-closed-market.json" with { type: "json" };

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
  // Model the instruction envelope for the synthetic report rather than using a real signature.
  const mockReportVector = Buffer.alloc(4 + report.length);
  mockReportVector.writeUInt32LE(report.length);
  report.copy(mockReportVector, 4);
  const withReport = (name: string) => encode.decode(Buffer.concat([
    createHash("sha256").update(`global:${name}`).digest().subarray(0, 8), mockReportVector,
  ]));
  return {
    slot, blockTime: boundary, transaction: {
      signatures: [signature], message: { instructions: [{ programId: forecastIssuer,
        data: withReport(instruction),
        accounts: [market, market, forecastConfig, verifier],
      }] },
    },
    meta: {
      err: null, innerInstructions: [{ index: 0, instructions: [{ programId: verifier, data: withReport("verify") }] }],
      logMessages: [`Program return: ${verifier} ${report.toString("base64")}`, `Program ${verifier} success`],
    },
  };
}

function jupiterAccount(settledSlot = 12n) {
  const account = Buffer.alloc(676);
  account.write("dbbed53700e3c69a", 0, "hex");
  account[8] = 1;
  account.write(spotFeed, 22, "hex");
  account.writeBigUInt64LE(BigInt(pair.opensAt), 9);
  account.writeBigUInt64LE(BigInt(pair.closesAt), 62);
  account.writeBigUInt64LE(open, 70);
  account.writeBigUInt64LE(close, 86);
  account.writeUInt16LE(10_000, 592);
  account.writeBigUInt64LE(settledSlot, 594);
  return { owner: forecastIssuer, executable: false, data: [account.toString("base64"), "base64"] };
}

test("discovers exact unpinned ClosedMarket transactions only from covered finalized history", async t => {
  const archived = windows.find(window => window.opensAt === 1796286600)!;
  const pair = { opensAt: archived.opensAt, closesAt: archived.opensAt + 900,
    jupiter: { market: address(archived.jupiter.market) } };
  const { openingTransaction, settlementTransaction } = archived.jupiter;
  const actual = closedMarket.history;
  const auxiliary = closedMarket.auxiliary.transaction.signatures[0];
  const duplicate = actual.at(-1)!.signature;
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  let primaryHistory = actual;
  let alternateHistory = actual;
  let auxiliaryFailure: "limited" | "unavailable" | undefined;
  let closingThrottled = false;
  const reads: { host: string; method: string; value: string }[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    const value = params[0];
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    reads.push({ host, method, value });
    let result: unknown;
    if (method === "getAccountInfo") {
      assert.equal(value, pair.jupiter.market);
      result = { context: closedMarket.context, value: closedMarket.value };
    } else if (method === "getSignaturesForAddress") {
      assert.equal(value, pair.jupiter.market);
      assert.equal(params[1].minContextSlot, actual[0].slot);
      assert.equal(params[1].limit, 100);
      result = host === primary ? primaryHistory : alternateHistory;
    } else {
      assert.equal(method, "getTransaction");
      if (value === auxiliary && auxiliaryFailure) {
        return auxiliaryFailure === "limited" ? new Response(null, { status: 429, headers: { "Retry-After": "47" } }) :
          new Response(null, { status: 503 });
      }
      if (value === settlementTransaction && closingThrottled) {
        await setImmediate();
        return new Response(null, { status: 429, headers: { "Retry-After": host === primary ? "23" : "61" } });
      }
      result = value === openingTransaction ? closedMarket.opening : value === settlementTransaction ? closedMarket.settlement :
        value === auxiliary ? closedMarket.auxiliary : value === duplicate ? {
          ...closedMarket.opening, transaction: { ...closedMarket.opening.transaction, signatures: [duplicate] },
        } : undefined;
      assert.notEqual(result, undefined);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const replay = () => replayJupiter(pair);
  const proof = await replay();
  assert.equal(proof?.outcome, "UP");
  assert.equal(proof.open, 56018399304258125000000n);
  assert.equal(proof.close, 56154265000342700000000n);
  assert.deepEqual(proof.records.slice(0, 2).map(row => row.url),
    [openingTransaction, settlementTransaction].map(signature => `https://explorer.solana.com/tx/${signature}`));
  assert.deepEqual(reads.map(read => read.method),
    ["getAccountInfo", "getSignaturesForAddress", "getTransaction", "getTransaction", "getTransaction"]);

  reads.length = 0;
  primaryHistory = actual.slice(1);
  assert.deepEqual(await replay(), proof);
  assert.deepEqual(reads.filter(read => read.method === "getSignaturesForAddress").map(read => read.host), [primary, alternate]);
  assert(reads.filter(read => read.method === "getTransaction").every(read => read.host === alternate));

  reads.length = 0;
  primaryHistory = alternateHistory = actual.slice(0, 4);
  await assert.rejects(replay(), { status: 503 });
  assert.equal(reads.filter(read => read.method === "getTransaction").length, 0);

  reads.length = 0;
  const extra = windows.slice(0, 8).map(window => ({
    ...actual[3], signature: window.jupiter.openingTransaction,
  }));
  primaryHistory = alternateHistory = [...actual.slice(0, 4), ...extra, ...actual.slice(4)];
  await assert.rejects(replay(), { status: 503 });
  assert.equal(reads.filter(read => read.method === "getTransaction").length, 0);

  primaryHistory = alternateHistory = [...actual.slice(0, 4), { ...actual[3], signature: duplicate }, actual[4]];
  await assert.rejects(replay(), { status: 503 });

  primaryHistory = alternateHistory = actual;
  auxiliaryFailure = "limited";
  await assert.rejects(replay(), { status: 503, retryAfter: 47 });

  auxiliaryFailure = "unavailable";
  closingThrottled = true;
  reads.length = 0;
  try {
    await assert.rejects(replay(), { status: 503, retryAfter: 61 });
    const transactions = reads.filter(read => read.method === "getTransaction");
    assert.equal(transactions.filter(read => read.value === settlementTransaction).length, 2);
    assert.equal(transactions.filter(read => read.value === auxiliary).length, 4);
    assert.equal(transactions.filter(read => read.value === openingTransaction).length, 1);
    assert.deepEqual(reads.filter(read => read.method === "getSignaturesForAddress").map(read => read.host), [primary, alternate]);
  } finally {
    // Drain both providers' queued fixture replies before restoring fetch if replay fails early.
    for (let turn = 0; turn < 3; turn++) await setImmediate();
  }

  closingThrottled = false;
  auxiliaryFailure = undefined;
  assert.deepEqual(await replay(), proof);
});

test("verifies archived Jupiter payouts from the original issuer event after account compaction", async t => {
  const archived = windows.find(window => window.opensAt === 1796286600)!;
  const pair = { opensAt: archived.opensAt, closesAt: archived.opensAt + 900,
    jupiter: { market: address(archived.jupiter.market) } };
  const { openingTransaction, settlementTransaction } = archived.jupiter;
  let settlement = structuredClone(closedMarket.settlement);
  let incompleteOpening: "primary" | "both" | undefined;
  const openingReads: string[] = [];
  const primary = "solana-rpc.publicnode.com";
  const reserve = "api.mainnet-beta.solana.com";
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    if (incompleteOpening && method === "getTransaction" && params[0] === openingTransaction) {
      openingReads.push(host);
      if (host === primary || incompleteOpening === "both") {
        const opening = structuredClone(closedMarket.opening);
        const invoke = opening.meta.innerInstructions.flatMap(group => group.instructions)
          .find(ix => ix.programId === verifier);
        assert(invoke && "data" in invoke);
        invoke.data = "";
        return Response.json({ jsonrpc: "2.0", id, result: opening });
      }
    } else if (host === primary && !incompleteOpening) {
      return new Response(null, { status: 503 });
    }
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    if (method === "getAccountInfo") assert.equal(params[0], pair.jupiter.market);
    else assert.equal(method, "getTransaction");
    const result = method === "getAccountInfo" ? { context: closedMarket.context, value: closedMarket.value } :
      params[0] === openingTransaction ? closedMarket.opening : params[0] === settlementTransaction ? settlement : undefined;
    assert.notEqual(result, undefined);
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const replay = () => replayJupiter(pair, undefined, archived.jupiter);
  const result = await replay();
  assert.equal(result?.outcome, "UP");
  assert.equal(result?.open, 56018399304258125000000n);
  assert.equal(result?.close, 56154265000342700000000n);
  assert.deepEqual(result?.records.slice(0, 2).map(record => record.url),
    [openingTransaction, settlementTransaction].map(signature => `https://explorer.solana.com/tx/${signature}`));

  incompleteOpening = "primary";
  assert.deepEqual(await replay(), result);
  assert.deepEqual(openingReads, [primary, reserve]);
  incompleteOpening = "both";
  openingReads.length = 0;
  await assert.rejects(replay(), { status: 503 });
  assert.deepEqual(openingReads, [primary, reserve]);
  incompleteOpening = undefined;

  for (const [offset, value] of [[17, 0], [49, 0], [57, 0], [59, 0]] as const) {
    settlement = structuredClone(closedMarket.settlement);
    const event = settlement.meta.innerInstructions.flatMap(group => group.instructions)
      .find(instruction => instruction.programId === forecastIssuer);
    assert(event && "data" in event && typeof event.data === "string");
    const payload = Buffer.from(getBase58Encoder().encode(event.data));
    assert.notEqual(payload[offset], value);
    payload[offset] = value;
    event.data = encode.decode(payload);
    await assert.rejects(replay(), { status: 422 });
  }

  settlement = structuredClone(closedMarket.settlement);
  for (const group of settlement.meta.innerInstructions) {
    group.instructions = group.instructions.filter(instruction => instruction.programId !== forecastIssuer);
  }
  await assert.rejects(replay(), { status: 422 });
});

test("verifies known Jupiter transactions while market history is unavailable", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const primary = "solana-rpc.publicnode.com", alternate = "api.mainnet-beta.solana.com";
  const opening = jupiterTransaction(openingTransaction, market, true);
  const transactions = new Map([
    [openingTransaction, opening],
    [settlementTransaction, jupiterTransaction(settlementTransaction, market)],
    [foreign.jupiter.settlementTransaction, jupiterTransaction(foreign.jupiter.settlementTransaction, foreign.jupiter.market)],
  ]);
  let historyAvailable = true;
  let historyReads = 0;
  let primaryClosingUnavailable = false;
  let alternateOpening: unknown = opening;
  const proofReads: [string, string][] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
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
      const signature = params[0];
      proofReads.push([host, signature]);
      if (primaryClosingUnavailable && host === primary && signature === settlementTransaction) {
        return new Response(null, { status: 503 });
      }
      result = host === alternate && signature === openingTransaction ? alternateOpening : transactions.get(signature);
    } else {
      assert.equal(method, "getAccountInfo");
      if (!historyAvailable) assert.equal(Number(params[1].minContextSlot), 12);
      result = { context: { slot: 12 }, value: jupiterAccount() };
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const discovered = await replayJupiter(pair);
  assert.equal(discovered?.outcome, "UP");
  historyAvailable = false;
  const replay = () => replayJupiter(pair, undefined, row.jupiter);
  proofReads.length = 0;
  assert.deepEqual(await replay(), discovered);
  assert.deepEqual(proofReads, [[primary, settlementTransaction], [primary, openingTransaction]]);

  primaryClosingUnavailable = true;
  const alternateReads = [[primary, settlementTransaction], [alternate, settlementTransaction], [alternate, openingTransaction]];
  proofReads.length = 0;
  assert.deepEqual(await replay(), discovered);
  assert.deepEqual(proofReads, alternateReads);

  for (const incomplete of [null, { ...opening, meta: null }]) {
    alternateOpening = incomplete;
    proofReads.length = 0;
    assert.deepEqual(await replay(), discovered);
    assert.deepEqual(proofReads, [...alternateReads, [primary, openingTransaction]]);
  }

  for (const conflict of [jupiterTransaction(settlementTransaction, market, true),
    jupiterTransaction(openingTransaction, foreign.jupiter.market, true)]) {
    alternateOpening = conflict;
    proofReads.length = 0;
    await assert.rejects(replay(), { status: 422 });
    assert.deepEqual(proofReads, alternateReads);
  }

  primaryClosingUnavailable = false;
  proofReads.length = 0;
  assert.deepEqual(await replay(), discovered);
  assert.deepEqual(proofReads, [[primary, settlementTransaction], [primary, openingTransaction]]);
  await assert.rejects(replayJupiter(pair, foreign.jupiter.settlementTransaction, row.jupiter), /different Jupiter Forecast market/);
  assert.equal(historyReads, 1);
});

test("starts a pinned opening while the finalized Jupiter account is still being read", { timeout: 5_000 }, async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const primary = "solana-rpc.publicnode.com", alternate = "api.mainnet-beta.solana.com";
  const closingStarted = Promise.withResolvers<void>();
  const releaseClosing = Promise.withResolvers<void>();
  const accountStarted = Promise.withResolvers<void>();
  const releaseAccount = Promise.withResolvers<void>();
  const reads: [string, string, string][] = [];
  let accountState: "settled" | "pending" | "foreign" = "settled";
  let openingAvailable = true;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    reads.push([host, method, params[0]]);
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    if (method === "getAccountInfo") assert.equal(Number(params[1].minContextSlot), 12);
    if (host === primary) return new Response(null, { status: 503 });
    assert.equal(host, alternate);
    let result: unknown;
    if (method === "getAccountInfo") {
      assert.equal(params[0], market);
      accountStarted.resolve();
      await releaseAccount.promise;
      const account = jupiterAccount(accountState === "pending" ? 0n : 12n);
      result = { context: { slot: 12 }, value: accountState === "foreign" ? { ...account, owner: foreign.jupiter.market } : account };
    } else {
      assert.equal(method, "getTransaction");
      if (params[0] === settlementTransaction) {
        closingStarted.resolve();
        await releaseClosing.promise;
        result = jupiterTransaction(settlementTransaction, market);
      } else {
        assert.equal(params[0], openingTransaction);
        if (!openingAvailable) return new Response(null, { status: 429, headers: { "Retry-After": "10" } });
        result = jupiterTransaction(openingTransaction, market, true);
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const replay = () => replayJupiter(pair, undefined, row.jupiter);
  const pending = replay();
  try {
    await closingStarted.promise;
    assert.deepEqual(reads, [[primary, "getTransaction", settlementTransaction], [alternate, "getTransaction", settlementTransaction]]);
    releaseClosing.resolve();
    await accountStarted.promise;
    await setImmediate();
    assert.deepEqual(reads.filter(read => read[2] === openingTransaction), [[alternate, "getTransaction", openingTransaction]]);
  } finally {
    releaseClosing.resolve();
    releaseAccount.resolve();
    await pending;
  }
  assert.deepEqual(await pending, { outcome: "UP", open, close, records: [
    { label: "Opening price transaction", url: `https://explorer.solana.com/tx/${openingTransaction}` },
    { label: "Closing price and outcome transaction", url: `https://explorer.solana.com/tx/${settlementTransaction}` },
    { label: "Finalized market account", url: `https://explorer.solana.com/address/${market}` },
  ] });
  assert.equal(reads.length, 5);

  openingAvailable = false;
  accountState = "foreign";
  await assert.rejects(replay(), { status: 422, message: "The address is not a Jupiter Forecast market." });
  reads.length = 0;
  await assert.rejects(replayJupiter(pair, settlementTransaction, row.jupiter), { status: 422 });
  assert.equal(reads.some(read => read[2] === openingTransaction), false);
  accountState = "pending";
  assert.equal(await replay(), null);
  accountState = "settled";
  await assert.rejects(replay(), { status: 503, retryAfter: 10 });
});

test("retries incomplete finalized Jupiter transactions while keeping readable contradictions terminal", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const primary = "solana-rpc.publicnode.com", alternate = "api.mainnet-beta.solana.com";
  const opening = jupiterTransaction(openingTransaction, market, true);
  const closing = jupiterTransaction(settlementTransaction, market);
  let fault: { signature: string; fields: Record<string, unknown>; both?: boolean } | undefined;
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    let result: unknown;
    if (method === "getAccountInfo") result = { context: { slot: 12 }, value: jupiterAccount() };
    else {
      assert.equal(method, "getTransaction");
      const signature = params[0];
      result = signature === openingTransaction ? opening : closing;
      if (fault && signature === fault.signature) {
        reads.push(host);
        if (fault.both || host === primary) result = { ...(signature === openingTransaction ? opening : closing), ...fault.fields };
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const replay = () => replayJupiter(pair, undefined, row.jupiter);
  const trusted = await replay();
  assert.equal(trusted?.outcome, "UP");
  for (const [signature, record] of [[openingTransaction, opening], [settlementTransaction, closing]] as const) {
    const instruction = record.transaction.message.instructions[0];
    const incompleteInstructions = [
      { ...instruction, accounts: undefined },
      { ...instruction, accounts: [market, null, forecastConfig, verifier] },
      { ...instruction, data: undefined },
      { ...instruction, data: "not base58!" },
      { programId: forecastIssuer },
      { programId: forecastIssuer, program: "jupiter-forecast", parsed: null },
    ].map(ix => ({ transaction: { ...record.transaction, message: { instructions: [ix] } } }));
    for (const fields of [
      { meta: null }, { meta: { ...record.meta, err: undefined } }, { blockTime: null },
      { transaction: { ...record.transaction, message: null } }, { transaction: { ...record.transaction, signatures: [] } },
      { transaction: { ...record.transaction, message: { instructions: [null] } } },
      { meta: { ...record.meta, innerInstructions: null } }, { meta: { ...record.meta, logMessages: null } },
      { meta: { ...record.meta, innerInstructions: [null] } }, { meta: { ...record.meta, logMessages: [null] } },
      ...incompleteInstructions,
    ]) {
      fault = { signature, fields };
      reads.length = 0;
      assert.deepEqual(await replay(), trusted);
      assert.deepEqual(reads, [primary, alternate]);
    }
  }
  const returnPrefix = `Program return: ${verifier} `;
  const wrongReport = Buffer.from(closing.meta.logMessages[0].slice(returnPrefix.length), "base64");
  wrongReport[0] ^= 1;
  const closingInstruction = closing.transaction.message.instructions[0];
  const readableButWrong = [
    { ...closingInstruction, programId: verifier },
    { ...closingInstruction, accounts: [] },
    { ...closingInstruction, data: "" },
    { ...closingInstruction, data: "11111111" },
    { programId: forecastIssuer, program: "jupiter-forecast", parsed: { type: "other", info: {} } },
  ].map(ix => ({ transaction: { ...closing.transaction, message: { instructions: [ix] } } }));
  for (const fields of [
    { meta: { err: { InstructionError: [0, "InvalidArgument"] } }, blockTime: null },
    { transaction: { signatures: [openingTransaction] }, meta: null },
    { transaction: jupiterTransaction(settlementTransaction, market, true).transaction },
    { transaction: jupiterTransaction(settlementTransaction, foreign.jupiter.market).transaction },
    { meta: { ...closing.meta, innerInstructions: [] } },
    { meta: { ...closing.meta, innerInstructions: opening.meta.innerInstructions } },
    { meta: { ...closing.meta, logMessages: [returnPrefix + wrongReport.toString("base64"), closing.meta.logMessages[1]] } },
    { transaction: { ...closing.transaction, message: { instructions: [] } } },
    ...readableButWrong,
  ]) {
    fault = { signature: settlementTransaction, fields };
    reads.length = 0;
    await assert.rejects(replay(), { status: 422 });
    assert.deepEqual(reads, [primary]);
  }
  for (const fields of [
    { meta: null },
    { transaction: { ...closing.transaction, message: { instructions: [{ ...closingInstruction, accounts: undefined }] } } },
  ]) {
    fault = { signature: settlementTransaction, fields, both: true };
    reads.length = 0;
    await assert.rejects(replay(), { status: 503 });
    assert.deepEqual(reads, [primary, alternate]);
  }
});

test("shares active Solana transaction reads without sharing caller slot checks", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const otherSignature = foreign.jupiter.settlementTransaction;
  const primary = "solana-rpc.publicnode.com", alternate = "api.mainnet-beta.solana.com";
  const opening = jupiterTransaction(openingTransaction, market, true);
  const closing = jupiterTransaction(settlementTransaction, market);
  const settlementReaders: string[] = [];
  const otherReaders: string[] = [];
  let gate: { started: () => void; wait: Promise<void> } | undefined;
  let primarySlot = closing.slot;
  let unavailable = false;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    let result: unknown;
    if (method === "getAccountInfo") result = { context: { slot: 12 }, value: jupiterAccount() };
    else if (method === "getSignaturesForAddress") {
      result = [
        { signature: settlementTransaction, slot: closing.slot, blockTime: closing.blockTime, err: null },
        { signature: openingTransaction, slot: opening.slot, blockTime: opening.blockTime, err: null },
      ];
    } else {
      assert.equal(method, "getTransaction");
      assert.equal(params[1].encoding, "jsonParsed");
      assert.equal(Number(params[1].maxSupportedTransactionVersion), 0);
      if (params[0] === settlementTransaction) {
        settlementReaders.push(host);
        gate?.started();
        await gate?.wait;
        if (unavailable) return new Response(null, { status: 503 });
        result = { ...closing, slot: host === primary ? primarySlot : closing.slot };
      } else if (params[0] === openingTransaction) result = opening;
      else {
        assert.equal(params[0], otherSignature);
        otherReaders.push(host);
        result = jupiterTransaction(otherSignature, foreign.jupiter.market);
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const pinned = () => replayJupiter(pair, undefined, row.jupiter);
  const pause = () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    gate = { started: started.resolve, wait: release.promise };
    settlementReaders.length = 0;
    return { started: started.promise, release: release.resolve };
  };
  const successful = pause();
  const first = pinned();
  await successful.started;
  const concurrent = Promise.all([first, pinned(),
    assert.rejects(replayJupiter(pair, otherSignature, row.jupiter), { status: 422 })]);
  await setImmediate();
  successful.release();
  const [proof, shared] = await concurrent;
  assert.equal(proof?.outcome, "UP");
  assert.deepEqual(shared, proof);
  assert.deepEqual(settlementReaders, [primary]);
  assert.deepEqual(otherReaders, [primary]);
  assert.deepEqual(await pinned(), proof);
  assert.deepEqual(settlementReaders, [primary, primary]);

  primarySlot = 11;
  const differentSlot = pause();
  const wrongPinned = assert.rejects(pinned(), { status: 422 });
  await differentSlot.started;
  const discovered = replayJupiter(pair);
  await setImmediate();
  differentSlot.release();
  await wrongPinned;
  assert.deepEqual(await discovered, proof);
  assert.deepEqual(settlementReaders, [primary, alternate]);

  primarySlot = closing.slot;
  unavailable = true;
  const failing = pause();
  const failed = assert.rejects(pinned(), { status: 503 });
  await failing.started;
  const sharedFailure = assert.rejects(pinned(), { status: 503 });
  failing.release();
  await Promise.all([failed, sharedFailure]);
  assert.deepEqual(settlementReaders, [primary, alternate]);

  unavailable = false;
  assert.deepEqual(await pinned(), proof);
  assert.deepEqual(settlementReaders, [primary, alternate, primary]);
});

test("tries the other Solana node when a finalized account or market history is stale", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const opening = jupiterTransaction(openingTransaction, market, true);
  const transactions = new Map([
    [openingTransaction, opening],
    [settlementTransaction, jupiterTransaction(settlementTransaction, market)],
  ]);
  const primary = "solana-rpc.publicnode.com";
  const alternate = "api.mainnet-beta.solana.com";
  let state = "settled";
  let openingAtReserve: typeof opening | null = opening;
  const listed = [...transactions.entries()].reverse().map(([signature, { slot, blockTime }]) => (
    { signature, slot, blockTime, err: null }
  ));
  let primaryHistory: typeof listed = [];
  let reserveHistory: typeof listed | null = listed;
  const transactionReads: { host: string; signature: string }[] = [];
  const readersOf = (signature: string) => transactionReads
    .filter(read => read.signature === signature).map(read => read.host);
  const accountReads: string[] = [];
  const historyReads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const preferred = host === primary;
    const { id, method, params } = JSON.parse(String(init?.body));
    if (state === "offline") return new Response(null, { status: 503 });
    let result: unknown;
    if (method === "getAccountInfo") {
      accountReads.push(host);
      result = { context: { slot: 12 }, value: jupiterAccount(preferred || state === "pending" ? 0n : 12n) };
    } else if (method === "getSignaturesForAddress") {
      historyReads.push(host);
      assert.equal(params[1].commitment ?? "finalized", "finalized");
      assert.equal(Number(params[1].minContextSlot), 12);
      if (!preferred && reserveHistory === null) {
        return new Response(null, { status: 429, headers: { "Retry-After": "42" } });
      }
      result = preferred ? primaryHistory : reserveHistory;
    } else {
      assert.equal(method, "getTransaction");
      assert.equal(params[1].commitment ?? "finalized", "finalized");
      const signature = params[0];
      transactionReads.push({ host, signature });
      result = !preferred && signature === openingTransaction ? openingAtReserve : transactions.get(signature);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const proof = await replayJupiter(pair);
  assert.equal(proof?.outcome, "UP");
  assert.deepEqual(accountReads, [primary, alternate]);
  assert.deepEqual(historyReads, [alternate]);
  assert.deepEqual(readersOf(openingTransaction), [alternate]);
  assert.deepEqual(readersOf(settlementTransaction), [alternate]);

  for (const unavailable of [null, { ...opening, slot: 10 }]) {
    openingAtReserve = unavailable;
    transactionReads.length = 0;
    assert.deepEqual(await replayJupiter(pair), proof);
    assert.deepEqual(readersOf(openingTransaction), [alternate, primary]);
    assert.deepEqual(readersOf(settlementTransaction), [alternate]);
  }

  openingAtReserve = opening;
  primaryHistory = listed;
  const wrongSlot = listed.map(row => row.signature === settlementTransaction ? { ...row, slot: 13 } : row);
  for (const history of [[], wrongSlot, null]) {
    reserveHistory = history;
    historyReads.length = 0;
    assert.deepEqual(await replayJupiter(pair), proof);
    assert.deepEqual(historyReads, [alternate, primary]);
  }

  primaryHistory = [];
  await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: 42 });
  state = "pending";
  historyReads.length = 0;
  assert.equal(await replayJupiter(pair), null);
  assert.deepEqual(historyReads, []);
  state = "offline";
  await assert.rejects(replayJupiter(pair), { status: 503 });
});

test("scans past unavailable history candidates and requires the opening transaction's listed slot", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const unavailableAtOpen = foreign.jupiter.openingTransaction;
  const unavailableAtClose = foreign.jupiter.settlementTransaction;
  const reads = new Map<string, number>();
  let openingHistorySlot = 11;
  let preferredOpeningSlot = 11;

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const preferred = new URL(String(input)).hostname === "solana-rpc.publicnode.com";
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    if (method === "getAccountInfo") {
      result = { context: { slot: 12 }, value: jupiterAccount() };
    } else if (method === "getSignaturesForAddress") {
      result = [
        { signature: unavailableAtClose, slot: 12, blockTime: pair.closesAt, err: null },
        { signature: settlementTransaction, slot: 12, blockTime: pair.closesAt, err: null },
        { signature: openingTransaction, slot: openingHistorySlot, blockTime: pair.opensAt, err: null },
        { signature: unavailableAtOpen, slot: 9, blockTime: pair.opensAt, err: null },
      ];
    } else {
      assert.equal(method, "getTransaction");
      const signature = params[0];
      reads.set(signature, (reads.get(signature) ?? 0) + 1);
      if (signature === openingTransaction) result = {
        ...jupiterTransaction(signature, market, true), slot: preferred ? preferredOpeningSlot : 11,
      };
      else if (signature === settlementTransaction) result = jupiterTransaction(signature, market);
      else result = null;
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const proof = await replayJupiter(pair);
  assert.equal(proof?.outcome, "UP");
  assert.equal(proof?.records[0].url, `https://explorer.solana.com/tx/${openingTransaction}`);
  assert.equal(proof?.records[1].url, `https://explorer.solana.com/tx/${settlementTransaction}`);
  assert.equal(reads.get(unavailableAtOpen), 2);
  assert.equal(reads.get(unavailableAtClose), 2);

  reads.clear();
  preferredOpeningSlot = 10;
  assert.deepEqual(await replayJupiter(pair), proof);
  assert.equal(reads.get(openingTransaction), 2);

  reads.clear();
  preferredOpeningSlot = 11;
  openingHistorySlot = 10;
  await assert.rejects(replayJupiter(pair), { status: 503 });
  assert.equal(reads.get(openingTransaction), 4);
  assert.equal(reads.get(unavailableAtClose), 4);
  assert.equal(reads.get(settlementTransaction), 1);
});

test("checks finalized transaction time for bounded Jupiter opening candidates with no history time", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const future = foreign.jupiter.settlementTransaction;
  const distractors = windows.filter(window => window !== row).slice(0, 8).map((window, index) => ({
    signature: window.jupiter.openingTransaction, slot: 8 - index, blockTime: null, err: null,
  }));
  let older = distractors.slice(0, 1);
  let historyTime: number | null = pair.opensAt;
  let transactionTime = pair.opensAt;
  let historySlot = 11;
  const reads: string[] = [];

  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    let result: unknown;
    if (method === "getAccountInfo") result = { context: { slot: 12 }, value: jupiterAccount() };
    else if (method === "getSignaturesForAddress") {
      result = [
        { signature: future, slot: 13, blockTime: null, err: null },
        { signature: settlementTransaction, slot: 12, blockTime: pair.closesAt, err: null },
        { signature: openingTransaction, slot: historySlot, blockTime: historyTime, err: null },
        ...older,
      ];
    } else {
      assert.equal(method, "getTransaction");
      const signature = params[0];
      reads.push(signature);
      if (signature === openingTransaction) result = {
        ...jupiterTransaction(signature, market, true), blockTime: transactionTime,
      };
      else if (signature === settlementTransaction) result = jupiterTransaction(signature, market);
      else {
        const neighbor = older.find(row => row.signature === signature);
        assert(neighbor);
        result = { ...jupiterTransaction(signature, foreign.jupiter.market, true), slot: neighbor.slot };
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const proof = await replayJupiter(pair);
  assert.equal(proof?.outcome, "UP");
  assert(!reads.includes(distractors[0].signature));
  assert(!reads.includes(future));

  historyTime = null;
  reads.length = 0;
  assert.deepEqual(await replayJupiter(pair), proof);
  assert(reads.includes(openingTransaction));
  assert(!reads.includes(future));
  for (const outside of [pair.opensAt - 1, pair.closesAt + 1]) {
    transactionTime = outside;
    await assert.rejects(replayJupiter(pair), { status: 503 });
  }
  transactionTime = pair.opensAt;
  historySlot = 10;
  await assert.rejects(replayJupiter(pair), { status: 503 });

  older = distractors;
  historySlot = 11;
  reads.length = 0;
  await assert.rejects(replayJupiter(pair), { status: 503 });
  assert.equal(reads.filter(signature => signature !== settlementTransaction).length, 8);
  assert(!reads.includes(openingTransaction));
});

test("retries unavailable transactions from the alternate finalized Jupiter history", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const unreadable = foreign.jupiter.settlementTransaction;
  const historyReads: string[] = [];
  const transactionReads = new Map<string, number>();
  const opening = jupiterTransaction(openingTransaction, market, true);
  const closing = jupiterTransaction(settlementTransaction, market);
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(params[1].commitment ?? "finalized", "finalized");
    let result: unknown;
    if (method === "getAccountInfo") {
      result = { context: { slot: 12 }, value: jupiterAccount() };
    } else if (method === "getSignaturesForAddress") {
      historyReads.push(host);
      result = [
        { signature: unreadable, slot: closing.slot, blockTime: closing.blockTime, err: null },
        { signature: settlementTransaction, slot: closing.slot, blockTime: closing.blockTime, err: null },
        { signature: openingTransaction, slot: opening.slot, blockTime: opening.blockTime, err: null },
      ];
    } else {
      assert.equal(method, "getTransaction");
      const signature = params[0];
      transactionReads.set(signature, (transactionReads.get(signature) ?? 0) + 1);
      if (signature === openingTransaction && historyReads.length === 1) return new Response(null, { status: 503 });
      result = signature === openingTransaction ? opening : signature === settlementTransaction ? closing : null;
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const proof = await replayJupiter(pair);
  assert.equal(proof?.outcome, "UP");
  assert.equal(proof?.records[0].url, `https://explorer.solana.com/tx/${openingTransaction}`);
  assert.equal(proof?.records[1].url, `https://explorer.solana.com/tx/${settlementTransaction}`);
  assert.deepEqual(historyReads, ["solana-rpc.publicnode.com", "api.mainnet-beta.solana.com"]);
  assert.equal(transactionReads.get(openingTransaction), 3);
  assert.equal(transactionReads.get(settlementTransaction), 1);
  assert.equal(transactionReads.get(unreadable), 4);
});

test("keeps backoff from exhausted Jupiter history scans while using available proof", async t => {
  const { openingTransaction, settlementTransaction, market } = row.jupiter;
  const otherOpening = foreign.jupiter.openingTransaction;
  const opening = jupiterTransaction(openingTransaction, market, true);
  const closing = jupiterTransaction(settlementTransaction, market);
  const histories: boolean[] = [];
  const reads: { signature: string; preferred: boolean }[] = [];
  const limited = (retryAfter: number) => new Response(null, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  const closingStarted = Promise.withResolvers<void>();
  const releaseClosing = Promise.withResolvers<void>();
  let state = "both-limited";

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const preferred = new URL(String(input)).hostname === "solana-rpc.publicnode.com";
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    if (method === "getAccountInfo") result = { context: { slot: 12 }, value: jupiterAccount() };
    else if (method === "getSignaturesForAddress") {
      histories.push(preferred);
      if (state === "history-limited" && !preferred) return limited(41);
      result = [
        { signature: settlementTransaction, slot: closing.slot, blockTime: closing.blockTime, err: null },
        ...(state === "alternate-candidate" && preferred ? [] : [
          { signature: openingTransaction, slot: opening.slot, blockTime: opening.blockTime, err: null },
        ]),
        ...(state === "alternate-candidate" || state === "irrelevant-limit" ? [
          { signature: otherOpening, slot: 8, blockTime: opening.blockTime, err: null },
        ] : []),
      ];
    } else {
      assert.equal(method, "getTransaction");
      const signature = params[0];
      reads.push({ signature, preferred });
      if (state === "terminal" && signature === settlementTransaction) {
        closingStarted.resolve();
        await releaseClosing.promise;
      }
      if (signature === otherOpening) return limited(29);
      if (state === "both-limited" || state === "history-limited") {
        if (signature === settlementTransaction && !preferred) await setImmediate();
        return limited(signature === openingTransaction ? 11 : preferred ? 19 : 23);
      }
      if (state === "one-provider-limited" && signature === openingTransaction && preferred) return limited(30);
      if (state === "zero-delay" && signature === openingTransaction) return limited(0);
      if (state === "irrelevant-limit" && signature === settlementTransaction) return new Response(null, { status: 503 });
      result = signature === openingTransaction
        ? state === "terminal" ? { ...opening, transaction: { ...opening.transaction, signatures: [otherOpening] } } : opening
        : closing;
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: 23 });
  assert.deepEqual(histories, [true, false]);
  assert.equal(reads.filter(read => read.signature === openingTransaction).length, 2);
  assert.equal(reads.filter(read => read.signature === settlementTransaction).length, 2);

  state = "history-limited";
  await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: 41 });

  state = "zero-delay";
  await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: 0 });

  state = "alternate-candidate";
  reads.length = 0;
  histories.length = 0;
  assert.equal((await replayJupiter(pair))?.outcome, "UP");
  assert.deepEqual(histories, [true, false]);
  assert.equal(reads.filter(read => read.signature === otherOpening).length, 2);

  state = "one-provider-limited";
  histories.length = 0;
  assert.equal((await replayJupiter(pair))?.outcome, "UP");
  assert.deepEqual(histories, [true]);

  state = "irrelevant-limit";
  await assert.rejects(replayJupiter(pair), { status: 503, retryAfter: undefined });

  state = "terminal";
  histories.length = 0;
  const terminal = assert.rejects(replayJupiter(pair), { status: 422 });
  await closingStarted.promise;
  try {
    assert.equal(await Promise.race([terminal.then(() => true), setImmediate().then(() => false)]), true);
    assert.deepEqual(histories, [true]);
  } finally {
    releaseClosing.resolve();
    await setImmediate();
  }
});

test("verifies the known Polygon report without querying indexed logs", async t => {
  const { reportTransaction, settlementTransaction } = row.polymarket;
  const condition = pair.polymarket.condition;
  // Recorded finalized question ID for the exact BTC window in forecastExample.
  const question = "0x4534691ad72f061377e176a4d867f796251a40cfebd968af2a329d85705f627c";
  const reporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
  const encodeWords = (...values: bigint[]) => `0x${values.map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const windowWords = [0x4254435f5553445f545741505f36300000000000000000000000000000000000n,
    900n, BigInt(pair.opensAt), BigInt(pair.closesAt)];
  let reportBlock = "0xfd";
  let reportQuestion = question;
  let logReads = 0;
  let state = "direct";
  let receiptFault = "";
  let beforeReceiptRead: ((hash: string) => Promise<void>) | undefined;
  let unavailableReceipt: string | undefined;
  const receiptReads: string[] = [];
  let receiptOverride: { transaction: string; fields: Record<string, unknown>; replace?: boolean; both?: boolean } | undefined;
  let reporterFault: { selector: string; value: unknown; both?: boolean } | undefined;
  const reporterReads: { selector: string; preferred: boolean }[] = [];
  const overriddenReceiptReads: boolean[] = [];
  const reportBlockHash = `0x${"a".repeat(64)}`;
  const payoutBlockHash = `0x${"b".repeat(64)}`;
  const blockReads: string[] = [];
  const alternateReads: string[] = [];
  const payoutSearchBounds: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const host = new URL(String(input)).hostname;
    if (host === "data-api.polymarket.com") {
      if (state === "stale-range") return new Response(null, { status: 503 });
      return Response.json({ data: [{ condition_id: condition, resolved_block: 254, status: "resolved" }] });
    }
    const preferred = host === "polygon.drpc.org";
    const { id, method, params } = JSON.parse(String(init?.body));
    if (!preferred) alternateReads.push(method);
    if (state === "offline") return new Response(null, { status: 503 });
    let result: unknown;
    if (method === "eth_getLogs") {
      logReads++;
      if (state === "direct") return new Response(null, { status: 503 });
      const { address, topics, toBlock } = params[0];
      if (state === "stale-range" && address !== reporter) payoutSearchBounds.push(toBlock);
      result = preferred || BigInt(toBlock) < 254n ? [] : [{
        address, topics, transactionHash: address === reporter ? reportTransaction : settlementTransaction,
      }];
    } else if (method === "eth_getTransactionReceipt") {
      receiptReads.push(params[0]);
      await beforeReceiptRead?.(params[0]);
      if (params[0] === unavailableReceipt) return new Response(null, { status: 503 });
      if (params[0] === foreign.polymarket.settlementTransaction) {
        return Response.json({ jsonrpc: "2.0", id, result: { transactionHash: params[0], status: "0x0" } });
      }
      const report = params[0] === reportTransaction;
      const blockHash = report && reportBlock !== "0xfe" ? reportBlockHash : payoutBlockHash;
      const receipt = { transactionHash: params[0], status: "0x1", blockNumber: report ? reportBlock : "0xfe",
        blockHash: receiptFault === (report ? "report" : "payout") ? `0x${"c".repeat(64)}` : blockHash, logs: [{
        address: report ? reporter : "0x1000008dd9001b968442c1000017eae6e0da00ba",
        topics: [report ? "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f" :
          "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa", condition, report ? reportQuestion : question],
        transactionHash: params[0],
        data: report ? encodeWords(open, close, 1_000_000n) : encodeWords(32n, 2n, 1_000_000n, 0n),
      }] };
      result = receipt;
      if (receiptOverride && params[0] === receiptOverride.transaction) {
        overriddenReceiptReads.push(preferred);
        if (preferred || receiptOverride.both) {
          result = receiptOverride.replace ? receiptOverride.fields : { ...receipt, ...receiptOverride.fields };
        }
      }
    } else if (method === "eth_getBlockByNumber") {
      if (params[0] === "finalized") {
        const lowHead = ((state === "stale" || state === "stale-range") && preferred) || state === "pending" ||
          (receiptFault === "unfinalized-alternate" && !preferred);
        result = { number: lowHead ? "0xfc" : "0xff" };
      } else {
        assert.equal(params[1], false);
        blockReads.push(params[0]);
        if (receiptFault === "outage" && preferred) return new Response(null, { status: 503 });
        const payout = params[0] === "0xfe";
        const stale = preferred && ["stale-canonical", "unfinalized-alternate"].includes(receiptFault);
        result = { number: params[0], hash: stale ? `0x${"d".repeat(64)}` : payout ? payoutBlockHash : reportBlockHash, transactions:
          receiptFault === "membership" ? [] : payout && reportBlock === "0xfe" ? [settlementTransaction, reportTransaction] :
          [payout ? settlementTransaction : reportTransaction] };
      }
    } else {
      assert.equal(method, "eth_call");
      assert.equal(params[1], "finalized");
      if (params[0].data.startsWith("0x8b005065")) {
        result = encodeWords(state === "pending" || (state === "stale" && preferred) ? 0n : 1n);
      } else {
        const selector: string = params[0].data.slice(0, 10);
        reporterReads.push({ selector, preferred });
        assert.equal(selector, "0x310e8bae");
        result = reporterFault?.selector === selector && (preferred || reporterFault.both) ? reporterFault.value : encodeWords(...windowWords);
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const result = await replayPolymarket(pair, settlementTransaction, reportTransaction);
  assert.equal(result?.outcome, "UP");
  assert.equal(result?.records[0].url, `https://polygon.blockscout.com/tx/${reportTransaction}`);
  const readPinned = (window = pair) => replayPinnedPolymarket(window, settlementTransaction, reportTransaction);
  await t.test("overlaps supplied payout and report reads without masking payout conflicts", async () => {
    receiptReads.length = 0;
    const release = Promise.withResolvers<void>();
    beforeReceiptRead = async () => release.promise;
    const comparison = replayPolymarket(pair, settlementTransaction, reportTransaction);
    await setImmediate();
    const earlyReads = [...receiptReads];
    const pinned = readPinned();
    await setImmediate();
    release.resolve();
    const [html, json] = await Promise.all([comparison, pinned]);
    beforeReceiptRead = undefined;
    assert.deepEqual(earlyReads, [settlementTransaction, reportTransaction]);
    assert.deepEqual(receiptReads, earlyReads);
    assert.deepEqual(html, result);
    assert.deepEqual(json.evidence, result);

    receiptReads.length = 0;
    const releasePayout = Promise.withResolvers<void>();
    beforeReceiptRead = async hash => { if (hash === settlementTransaction) await releasePayout.promise; };
    unavailableReceipt = reportTransaction;
    receiptOverride = { transaction: settlementTransaction, fields: { logs: [{
      address: "0x1000008dd9001b968442c1000017eae6e0da00ba",
      topics: ["0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa", foreign.polymarket.condition],
      transactionHash: settlementTransaction, data: encodeWords(32n, 2n, 1_000_000n, 0n),
    }] } };
    const rejected = assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), {
      status: 422, message: "This transaction belongs to a different Polymarket condition.",
    });
    await setImmediate();
    const readsBeforePayout = [...receiptReads];
    releasePayout.resolve();
    await rejected;
    beforeReceiptRead = undefined;
    receiptOverride = undefined;
    assert.deepEqual(readsBeforePayout, [settlementTransaction, reportTransaction, reportTransaction]);

    await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 503 });
    unavailableReceipt = undefined;
    receiptReads.length = 0;
    await assert.rejects(replayPolymarket(pair, settlementTransaction, "invalid"), { status: 422 });
    assert.deepEqual(receiptReads, [settlementTransaction]);
  });

  await t.test("shares unfinished reads while checking each window and canonical block", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    receiptReads.length = 0;
    blockReads.length = 0;
    beforeReceiptRead = async hash => {
      if (hash === settlementTransaction || hash === reportTransaction) {
        started.resolve();
        await release.promise;
      }
    };
    const first = readPinned();
    await started.promise;
    const second = readPinned();
    const wrongWindow = assert.rejects(readPinned({ ...pair, opensAt: pair.opensAt + 900, closesAt: pair.closesAt + 900 }),
      { status: 422 });
    const differentHash = assert.rejects(replayPolymarket(pair, foreign.polymarket.settlementTransaction, reportTransaction),
      { status: 422 });
    const checked = Promise.all([first, second, wrongWindow, differentHash]);
    await setImmediate();
    const overlapping = [...receiptReads];
    release.resolve();
    beforeReceiptRead = undefined;

    const [verified, shared] = await checked;
    assert.deepEqual(overlapping, [settlementTransaction, reportTransaction, foreign.polymarket.settlementTransaction]);
    assert.deepEqual(verified.evidence, result);
    assert.deepEqual(shared, verified);
    assert.deepEqual(blockReads.sort(), ["0xfd", "0xfe"]);

    receiptReads.length = 0;
    blockReads.length = 0;
    assert.deepEqual(await readPinned(), verified);
    assert.deepEqual(receiptReads, [settlementTransaction, reportTransaction]);
    assert.deepEqual(blockReads.sort(), ["0xfd", "0xfe"]);
  });

  await t.test("clears an unfinished failed receipt so the same hash can recover", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    receiptReads.length = 0;
    unavailableReceipt = settlementTransaction;
    beforeReceiptRead = async hash => {
      if (hash === settlementTransaction) {
        started.resolve();
        await release.promise;
      }
    };
    const first = assert.rejects(readPinned(), { status: 503 });
    await started.promise;
    const second = assert.rejects(readPinned(), { status: 503 });
    release.resolve();
    await Promise.all([first, second]);
    beforeReceiptRead = undefined;
    unavailableReceipt = undefined;
    assert.equal(receiptReads.filter(hash => hash === settlementTransaction).length, 2);

    receiptReads.length = 0;
    assert.deepEqual((await readPinned()).evidence, result);
    assert.deepEqual(receiptReads, [settlementTransaction, reportTransaction]);
  });

  for (const transaction of [settlementTransaction, reportTransaction]) {
    for (const fault of [
      { fields: {}, replace: true }, { fields: { blockHash: null } }, { fields: { blockNumber: "0x" } },
      { fields: { logs: {} } }, { fields: { logs: [null] } },
    ]) {
      receiptOverride = { transaction, ...fault };
      overriddenReceiptReads.length = 0;
      assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), result);
      assert.deepEqual(overriddenReceiptReads, [true, false]);
    }
  }
  for (const fields of [
    { transactionHash: reportTransaction, blockHash: null },
    { status: "0x0", blockHash: null },
    { logs: [] },
  ]) {
    receiptOverride = { transaction: settlementTransaction, fields };
    overriddenReceiptReads.length = 0;
    await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 422 });
    assert.deepEqual(overriddenReceiptReads, [true]);
  }
  receiptOverride = { transaction: settlementTransaction, fields: { logs: [null] }, both: true };
  overriddenReceiptReads.length = 0;
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 503 });
  assert.deepEqual(overriddenReceiptReads, [true, false]);
  receiptOverride = undefined;

  const preferredReporterReads = (selector: string) => reporterReads
    .filter(read => read.selector === selector).map(read => read.preferred);
  const windowSelector = "0x310e8bae";
  for (const value of ["0x", "0x1234", 42]) {
    reporterFault = { selector: windowSelector, value };
    reporterReads.length = 0;
    assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), result);
    assert.deepEqual(preferredReporterReads(windowSelector), [true, false]);
  }
  reporterFault = { selector: windowSelector, value: "0x", both: true };
  reporterReads.length = 0;
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 503 });
  assert.deepEqual(preferredReporterReads(windowSelector), [true, false]);
  for (const index of windowWords.keys()) {
    reporterFault = { selector: windowSelector, value: encodeWords(...windowWords.map((word, position) =>
      index === position ? word + 1n : word)) };
    reporterReads.length = 0;
    await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 422 });
    assert.deepEqual(preferredReporterReads(reporterFault.selector), [true]);
  }
  reporterFault = undefined;
  reportQuestion = `0x${"e".repeat(64)}`;
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 422 });
  reportQuestion = question;
  reportBlock = "0x7d";
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), /payout does not match/);
  assert.equal(logReads, 0);

  reportBlock = "0xfd";
  for (const fault of ["report", "payout", "membership", "unfinalized-alternate"]) {
    receiptFault = fault;
    await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 503 });
  }
  receiptFault = "stale-canonical";
  assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), result);
  receiptFault = "outage";
  blockReads.length = 0;
  assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), result);
  assert.deepEqual(blockReads.sort(), ["0xfd", "0xfd", "0xfe", "0xfe"]);
  receiptFault = "";
  reportBlock = "0xfe";
  blockReads.length = 0;
  assert.deepEqual(await replayPolymarket(pair, settlementTransaction, reportTransaction), result);
  assert.deepEqual(blockReads, ["0xfe"]);

  state = "stale";
  reportBlock = "0xfd";
  alternateReads.length = 0;
  assert.deepEqual(await replayPolymarket(pair), result);
  assert(alternateReads.includes("eth_call"));
  assert(alternateReads.includes("eth_getBlockByNumber"));
  assert.equal(alternateReads.filter(method => method === "eth_getLogs").length, 3);
  state = "stale-range";
  assert.deepEqual(await replayPolymarket(pair), result);
  assert.deepEqual(payoutSearchBounds, ["0xfc", "0xfc", "0xff", "0xff"]);
  state = "pending";
  assert.equal(await replayPolymarket(pair), null);
  await assert.rejects(replayPolymarket(pair, settlementTransaction, reportTransaction), { status: 503 });
  state = "offline";
  await assert.rejects(replayPolymarket(pair), { status: 503 });
});
