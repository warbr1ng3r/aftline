import assert from "node:assert/strict";
import { test } from "node:test";
import { address, getBase58Decoder, type Base58EncodedBytes, type CompiledTransactionMessage } from "@solana/kit";
import { GET as getPublicReceipt } from "../app/api/receipts/[signature]/route";
import fixture from "./fixtures/pyth-finalized-no.json";
import { PREDICT_PROGRAM } from "../lib/devnet";
import { getResolveBetVaultInstructionDataEncoder } from "../lib/predict-generated/instructions/resolveBetVault";
import { Side } from "../lib/predict-generated/types/side";
import { inspectPythResolution, pythExampleSignature, PYTH_RESOLVER_PROGRAM } from "../lib/pyth-receipt";
import { getReceipt } from "../lib/settlement";

function recordedResult(method: string, params: unknown) {
  const response = fixture.find(item => item.method === method && JSON.stringify(item.params) === JSON.stringify(params ?? []));
  assert(response, `Unexpected ${method}: ${JSON.stringify(params)}`);
  return response.result;
}

function recordedHistoricalTransaction(signature: string) {
  const result = recordedResult("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
  assert(result && typeof result === "object" && "transaction" in result && result.transaction && !Array.isArray(result.transaction));
  return { ...result, transaction: result.transaction };
}

test("verifies a finalized Pyth payout for overlapping readers with one resolving transaction read", async t => {
  // Recorded devnet responses for the actual NO receipt, without a second copy of the resolving transaction.
  const settlementReads: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "getTransaction" && params[0] === pythExampleSignature) {
      settlementReads.push(params[1].encoding);
      started.resolve();
      await release.promise;
    }
    return Response.json({ jsonrpc: "2.0", id, result: recordedResult(method, params) });
  });

  const first = getReceipt(pythExampleSignature);
  await started.promise;
  const second = getReceipt(pythExampleSignature);
  release.resolve();
  const [receipt, shared] = await Promise.all([first, second]);
  assert.equal(receipt?.kind, "pyth");
  assert.equal(receipt.outcome, "NO");
  assert.equal(receipt.closeUsd, "89.83391792");
  assert.equal(receipt.transactions.at(-1)?.signature, pythExampleSignature);
  assert.equal(receipt.transactions.at(-1)?.slot, "519688026");
  assert.deepEqual(shared, receipt);
  assert.deepEqual(settlementReads, ["base64"]);
});

test("the public Pyth receipt can recover from incomplete finalized evidence", async t => {
  // Expire the verified proof from the overlapping-read case before injecting an RPC failure.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_001 });
  const config = "2aNAZHshF4wFLx13q1EVHw4RNWVSnRv5CbWE6cf3sXX3";
  const price = "EB3n63CCtgyETv3gQHESZXFj9mFvAJfxbvSpJju1kb4H";
  let fault: "missing-rule" | "failed-updates" | "missing-config" | "missing-price" | "stale-snapshot" |
    "wrong-owner" | "wrong-layout" | undefined;
  const historyReads: string[] = [];
  const transactionReads: string[] = [];
  const historicalOverrides = new Map<string, object>();
  let snapshotReads = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const recorded = recordedResult(method, params);
    let result: unknown = recorded;
    if (method === "getSignaturesForAddress") {
      assert(Array.isArray(recorded));
      historyReads.push(params[0]);
      if (fault === "missing-rule" && params[0] === config) result = [];
      if (fault === "failed-updates" && params[0] === price) {
        result = recorded.map(record => ({ ...record, err: "AccountNotFound" }));
      }
    } else if (method === "getTransaction") {
      transactionReads.push(params[0]);
      result = historicalOverrides.get(params[0]) ?? recorded;
    } else if (method === "getMultipleAccounts" && params[0][0] === config) {
      snapshotReads += 1;
      assert(typeof recorded === "object" && recorded && !Array.isArray(recorded) && "value" in recorded);
      assert(Array.isArray(recorded.value));
      const [configuration, update] = recorded.value;
      if (fault === "missing-config") result = { ...recorded, value: [null, update] };
      if (fault === "missing-price") result = { ...recorded, value: [configuration, null] };
      if (fault === "stale-snapshot" || fault === undefined) {
        const slot = params[1].minContextSlot - (fault === "stale-snapshot" ? 1 : 0);
        result = { ...recorded, context: { ...recorded.context, slot } };
      }
      if (fault === "wrong-owner") result = { ...recorded, value: [{ ...configuration, owner: PREDICT_PROGRAM }, update] };
      if (fault === "wrong-layout") {
        result = { ...recorded, value: [configuration, { ...update, data: ["AA==", "base64"] }] };
      }
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const read = () => getPublicReceipt(new Request(`http://localhost/api/receipts/${pythExampleSignature}`), {
    params: Promise.resolve({ signature: pythExampleSignature }),
  });

  for (const missing of ["missing-rule", "failed-updates"] as const) {
    fault = missing;
    historyReads.length = 0;
    transactionReads.length = 0;
    const response = await read();
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /rule or observation.*could not find/);
    assert.deepEqual(historyReads, [config, price]);
    assert.deepEqual(transactionReads, [pythExampleSignature]);
  }

  fault = "wrong-owner";
  const conflict = await read();
  assert.equal(conflict.status, 422);
  assert.match((await conflict.json()).error, /unexpected owner/);

  fault = "wrong-layout";
  const invalidLayout = await read();
  assert.equal(invalidLayout.status, 422);
  assert.match((await invalidLayout.json()).error, /missing a fully verified Pyth price update/);

  for (const unavailable of ["missing-config", "missing-price", "stale-snapshot"] as const) {
    await t.test(unavailable, async () => {
      fault = unavailable;
      snapshotReads = 0;
      transactionReads.length = 0;
      const response = await read();
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, /account snapshot is temporarily unavailable/);
      assert.equal(snapshotReads, 1);
      assert.deepEqual(transactionReads, [pythExampleSignature]);
    });
  }

  fault = undefined;
  const ruleSignature = "2HJ9MLfpGo78WGvMHKyikqbTBpDrKpEs6VDeiaVh77hDn5hynzBa8VFBfMxfvVzdNXg5kGvNnDaUjDTmtFKqjywQ";
  const priceSignature = "2nQsQ7Wd517bewro6tnGgZY71wU5z8bqNwrzu7TDUzfYhTVHAeMHrbPwhppQa5Jwksqbiw3yCoPVqruoijJBZsN5";
  const ruleRecord = recordedHistoricalTransaction(ruleSignature);
  const priceRecord = recordedHistoricalTransaction(priceSignature);
  for (const [label, signature, result, status, message] of [
    ["missing rule metadata", ruleSignature, { ...ruleRecord, meta: null }, 503, /historical devnet transaction is unavailable/],
    ["missing rule status", ruleSignature, { ...ruleRecord, meta: {} }, 503, /historical devnet transaction is unavailable/],
    ["missing publish time", priceSignature, { ...priceRecord, blockTime: null }, 503, /historical devnet transaction is unavailable/],
    ["missing historical signature", ruleSignature, { ...ruleRecord, transaction: { ...ruleRecord.transaction, signatures: [] } },
      503, /historical devnet transaction is unavailable/],
    ["missing historical message", priceSignature, { ...priceRecord, transaction: { signatures: [priceSignature] } },
      503, /historical devnet transaction is unavailable/],
    ["failed rule transaction", ruleSignature, { ...ruleRecord, meta: { err: "AccountNotFound" } }, 422, /eligible finalized record/],
    ["wrong publish signature", priceSignature, { ...priceRecord, transaction: { ...priceRecord.transaction, signatures: [ruleSignature] } },
      422, /eligible finalized record/],
    ["rule timestamp after cutoff", ruleSignature, { ...ruleRecord, blockTime: 1794061226 }, 422, /recorded market timeline/],
  ] as const) {
    await t.test(label, async () => {
      historicalOverrides.set(signature, result);
      historyReads.length = 0;
      transactionReads.length = 0;
      try {
        const response = await read();
        assert.equal(response.status, status);
        assert.match((await response.json()).error, message);
        assert.deepEqual(historyReads, [config, price]);
        assert.deepEqual(transactionReads, [pythExampleSignature, ruleSignature, priceSignature]);
      } finally {
        historicalOverrides.clear();
      }
    });
  }

  const recovered = await read();
  assert.equal(recovered.status, 200);
  const proof = await recovered.json();
  assert.equal(proof.kind, "pyth");
  assert.equal(proof.outcome, "NO");
  assert.equal(proof.postedAt, 1794061221);
  assert.deepEqual(proof.transactions.map(({ signature }: { signature: string }) => signature),
    [ruleSignature, priceSignature, pythExampleSignature]);
  assert.equal(proof.transactions.at(-1)?.slot, "519688026");
});

test("binds the Pyth CPI to its resolver and resolves writable and readonly lookup-table addresses", () => {
  const payer = address("4E4gA7dobgKvneKRiTYJE2WobiLAQENxhZLr3qPMUTdA");
  const resolverAuthority = address("CibgVoLCMECGhb9EkXJatvWyDk3GH5p9ofHuixQkkFfQ");
  const configuration = address("2aNAZHshF4wFLx13q1EVHw4RNWVSnRv5CbWE6cf3sXX3");
  const vault = address("8NDyB9WUWgaFKBPFJ5gvK64PaeYsW9JKtd24upRKGZ2x");
  const marketAddress = address("Ftwpwa1xswwq6prPpsqAtrL68qLoHXND7xoWYXt6ZSVL");
  const priceAccount = address("EB3n63CCtgyETv3gQHESZXFj9mFvAJfxbvSpJju1kb4H");
  const lookup = address("11111111111111111111111111111111");
  const compiled: CompiledTransactionMessage = {
    version: 0,
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 3 },
    staticAccounts: [payer, address("ComputeBudget111111111111111111111111111111"), PYTH_RESOLVER_PROGRAM, resolverAuthority],
    addressTableLookups: [{ lookupTableAddress: lookup, writableIndexes: [0, 1, 2], readonlyIndexes: [3, 4] }],
    instructions: [
      { programAddressIndex: 1, data: Uint8Array.of(2, 64, 13, 3, 0) },
      { programAddressIndex: 2, accountIndices: [4, 5, 6, 7, 3, 8], data: Uint8Array.of(1, Side.No) },
    ],
  };
  const cpiData = getResolveBetVaultInstructionDataEncoder().encode({ winningSide: Side.No });
  const meta = {
    loadedAddresses: { writable: [configuration, vault, marketAddress], readonly: [priceAccount, PREDICT_PROGRAM] },
    innerInstructions: [{ index: 1, instructions: [{ programIdIndex: 8, accounts: [3, 5, 6], stackHeight: 2,
      data: getBase58Decoder().decode(cpiData) as Base58EncodedBytes }] }],
  };

  assert.deepEqual(inspectPythResolution(compiled, meta), {
    configuration, vault, marketAddress, priceAccount, side: Side.No, cpiData: Buffer.from(cpiData),
  });
  assert.throws(() => inspectPythResolution(compiled, {
    ...meta, loadedAddresses: { ...meta.loadedAddresses, writable: [configuration, vault] },
  }), /missing its address lookup table accounts/);
  assert.throws(() => inspectPythResolution(compiled, {
    ...meta, innerInstructions: [{ ...meta.innerInstructions[0], index: 0 }],
  }), /required historical instruction/);
  assert.throws(() => inspectPythResolution(compiled, {
    ...meta,
    innerInstructions: [{ index: 1, instructions: [{ ...meta.innerInstructions[0].instructions[0], accounts: [3, 6, 5] }] }],
  }), /did not settle the expected PREDICT market/);
});
