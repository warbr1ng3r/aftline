import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  generateKeyPairSigner,
  getBase58Decoder,
  getSignatureFromTransaction,
  partiallySignTransactionWithSigners,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  unixTimestamp,
} from "@solana/kit";
import { getSysvarClockEncoder, SYSVAR_CLOCK_ADDRESS } from "@solana/sysvars";
import { GET as getMarket } from "../app/api/markets/[market]/route";
import { GET as getMarketReceipt } from "../app/api/markets/[market]/receipt/route";
import { GET as getCreationStatus } from "../app/api/markets/create/route";
import { POST as reviewMarket } from "../app/api/review/route";
import { GET as getPublicReceipt } from "../app/api/receipts/[signature]/route";
import { POST as submitMarket } from "../app/api/submit/route";
import idl from "../idl/pm_amm.json";
import { COLLATERAL_MINT, DEVNET_GENESIS, DEVNET_RPC_URL, MEMO_PROGRAM, PREDICT_PROGRAM, SYSTEM_PROGRAM } from "../lib/devnet";
import { auditMarket } from "../lib/market-audit";
import { readMarket } from "../lib/markets";
import { getMarketEncoder } from "../lib/predict-generated/accounts/market";
import { getResolveMarketInstructionDataEncoder } from "../lib/predict-generated/instructions/resolveMarket";
import { findMarketPda } from "../lib/predict-generated/pdas/market";
import { Side } from "../lib/predict-generated/types/side";
import { findMarketReceipt, getReceipt, PredictClaimReceiptError, reviewSettlement, submitSettlement } from "../lib/settlement";
import { buildSettlementTransaction, settlementInstructions, wireTransaction } from "../lib/transaction";
import { evidenceDigest, evidenceMemo, type BlockEvidence } from "../lib/evidence";

const marketId = 987_654_321n;
const endTime = 1_791_000_060;
const target = 1042;
const fixedHash = "11111111111111111111111111111111";
const unrelatedSignature = "1".repeat(64);
const context = { slot: 1_234 };
const snapshot: BlockEvidence = {
  witnessSlot: String(target), parentSlot: String(target - 1), blockhash: fixedHash, transactionCount: 9,
};

async function setup(t: TestContext) {
  const payer = await generateKeyPairSigner();
  const [market] = await findMarketPda({ marketId });
  const state = {
    now: endTime + 22,
    resolved: false,
    winningSide: 0,
    count: 9,
    witnessAvailable: true,
    marketName: "SD2 SLOT 1042 TX >= 10",
    marketOwner: PREDICT_PROGRAM as string,
    marketThrottle: [] as string[],
    marketReadSlots: [] as (number | undefined)[],
    simulationThrottle: [] as string[],
    simulationCount: 0,
    candleResponse: undefined as (() => Response) | undefined,
    candleReads: 0,
    sendCount: 0,
    finalized: false,
    settlementSlot: context.slot,
    contextLag: false,
    accountContextSlot: context.slot,
    failed: false,
    sendResponseLost: false,
    sendFailure: undefined as "blockhash" | "transport" | undefined,
    blockhashValid: true,
    blockhashChecks: 0,
    finalizedHeight: 41,
    heightReads: 0,
    historyThrottle: [] as string[],
    historyReads: 0,
    auditTransactions: new Map<string, { signature?: string; slot?: number; side?: Side }>(),
    receiptRpcUnavailable: false,
    unavailableReceiptSignature: undefined as string | undefined,
    receiptRetryAfter: undefined as string | undefined,
    signatureStatusRetryAfter: undefined as string | undefined,
    signatureStatusReads: 0,
    signatureStatusOverrides: [] as (null | { err?: string | null } | "unavailable")[],
    receiptReads: [] as string[],
    beforeReceiptRead: undefined as ((signature: string) => Promise<void>) | undefined,
    signedTx: "",
    transactionId: "",
  };

  function account() {
    const name = Buffer.alloc(64);
    name.write(state.marketName);
    return {
      data: [Buffer.from(getMarketEncoder().encode({
        authority: payer.address,
        marketId,
        collateralMint: COLLATERAL_MINT,
        yesMint: SYSTEM_PROGRAM,
        noMint: SYSTEM_PROGRAM,
        vault: SYSTEM_PROGRAM,
        startTs: endTime - 420,
        endTs: endTime,
        lZero: 0,
        reserveYes: 0,
        reserveNo: 0,
        lastAccrualTs: endTime - 420,
        cumYesPerShare: 0,
        cumNoPerShare: 0,
        totalYesDistributed: 0,
        totalNoDistributed: 0,
        totalLpShares: 0,
        resolved: state.resolved,
        winningSide: state.winningSide,
        bump: 0,
        name,
        initialPriceBps: 5_000,
        group: SYSTEM_PROGRAM,
        unclaimedExcessYes: 0,
        unclaimedExcessNo: 0,
      })).toString("base64"), "base64"],
      executable: false,
      lamports: 10,
      owner: state.marketOwner,
      rentEpoch: 0,
      space: 429,
    };
  }

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "api.exchange.coinbase.com" && state.candleResponse) {
      assert.equal(url.pathname, "/products/SOL-USD/candles");
      assert.equal(url.searchParams.get("start"), new Date(endTime * 1_000).toISOString());
      state.candleReads += 1;
      return state.candleResponse();
    }
    assert.equal(url.hostname, new URL(process.env.PREDICT_DEVNET_RPC_URL || DEVNET_RPC_URL).hostname);
    const { id, method, params } = JSON.parse(String(init?.body));
    let result: unknown;
    switch (method) {
      case "getGenesisHash":
        result = DEVNET_GENESIS;
        break;
      case "getMultipleAccounts":
        assert.equal(params[0][1], SYSVAR_CLOCK_ADDRESS);
        state.marketReadSlots.push(params[1].minContextSlot);
        if (state.marketThrottle.length) {
          return new Response(null, { status: 429, headers: { "Retry-After": state.marketThrottle.shift()! } });
        }
        if (state.contextLag && params[1].minContextSlot) {
          return Response.json({ jsonrpc: "2.0", id, error: {
            code: -32_016, message: "Minimum context slot has not been reached", data: { contextSlot: context.slot - 1 },
          } });
        }
        result = { context: { slot: state.accountContextSlot }, value: [params[0][0] === market ? account() : null, {
          ...account(),
          data: [Buffer.from(getSysvarClockEncoder().encode({
            slot: 1_234n, epochStartTimestamp: unixTimestamp(0n), epoch: 0n, leaderScheduleEpoch: 0n, unixTimestamp: unixTimestamp(BigInt(state.now)),
          })).toString("base64"), "base64"],
        }] };
        break;
      case "getBlocksWithLimit":
        assert.equal(params[0], target);
        result = state.witnessAvailable ? [target] : [];
        break;
      case "getBlock":
        assert.equal(params[0], target);
        assert.equal(params[1].transactionDetails, "signatures");
        result = {
          blockhash: fixedHash,
          previousBlockhash: fixedHash,
          parentSlot: target - 1,
          blockTime: endTime - 80,
          signatures: new Array(state.count).fill("1".repeat(64)),
        };
        break;
      case "getLatestBlockhash":
        result = { context, value: { blockhash: fixedHash, lastValidBlockHeight: 40 } };
        break;
      case "simulateTransaction":
        state.simulationCount += 1;
        if (state.simulationThrottle.length) {
          return new Response(null, { status: 429, headers: { "Retry-After": state.simulationThrottle.shift()! } });
        }
        result = { context, value: { err: null } };
        break;
      case "sendTransaction":
        state.sendCount += 1;
        if (state.sendFailure === "blockhash") return Response.json({ jsonrpc: "2.0", id, error: {
          code: -32_002, message: "Transaction simulation failed: Blockhash not found", data: { err: "BlockhashNotFound" },
        } });
        if (state.sendFailure === "transport") return new Response(null, { status: 504 });
        state.signedTx = params[0];
        if (state.sendResponseLost) return new Response(null, { status: 504 });
        result = state.transactionId;
        break;
      case "isBlockhashValid":
        assert.equal(params[0], fixedHash);
        state.blockhashChecks += 1;
        result = { context, value: state.blockhashValid };
        break;
      case "getBlockHeight":
        assert.equal(params?.[0]?.commitment ?? "finalized", "finalized");
        state.heightReads += 1;
        result = state.finalizedHeight;
        break;
      case "getTransaction":
        if (params[1].encoding === "jsonParsed") {
          const override = state.auditTransactions.get(params[0]);
          if (params[0] === unrelatedSignature && !override) return new Response(null, { status: 503 });
          result = state.finalized ? {
            slot: override?.slot ?? state.settlementSlot,
            version: "legacy",
            meta: { err: null },
            transaction: { signatures: [override?.signature ?? params[0]], message: {
              accountKeys: [{ pubkey: payer.address, signer: true }],
              instructions: [
                { programId: PREDICT_PROGRAM, accounts: [payer.address, market], data: getBase58Decoder().decode(
                  getResolveMarketInstructionDataEncoder().encode({ winningSide: override?.side ?? Side.No }),
                ) },
                { programId: MEMO_PROGRAM, program: "spl-memo", parsed: evidenceMemo(snapshot) },
              ],
            } },
          } : null;
          break;
        }
        state.receiptReads.push(params[0]);
        if (state.beforeReceiptRead) await state.beforeReceiptRead(params[0]);
        if (state.receiptRetryAfter !== undefined) {
          return new Response(null, { status: 429, headers: { "Retry-After": state.receiptRetryAfter } });
        }
        if (state.receiptRpcUnavailable || state.unavailableReceiptSignature === params[0]) {
          return new Response(null, { status: 503 });
        }
        if (params[0] === unrelatedSignature) {
          assert.equal(params[1].maxSupportedTransactionVersion, 1);
          result = { slot: context.slot + 1, version: 1, meta: { err: null }, transaction: ["", "base64"] };
          break;
        }
        result = state.finalized ? {
          slot: state.settlementSlot,
          version: "legacy",
          blockTime: endTime + 22,
          meta: { err: state.failed ? "AccountNotFound" : null },
          transaction: [state.signedTx, "base64"],
        } : null;
        break;
      case "getSignaturesForAddress":
        assert.equal(params[0], market);
        assert.equal(params[1].limit, 20);
        assert.equal(params[1].commitment ?? "finalized", "finalized");
        state.historyReads += 1;
        if (state.historyThrottle.length) {
          return new Response(null, { status: 429, headers: { "Retry-After": state.historyThrottle.shift()! } });
        }
        result = [
          { signature: unrelatedSignature, slot: context.slot + 1, err: null, memo: null },
          { signature: state.transactionId, slot: state.settlementSlot, err: null, memo: null },
        ];
        break;
      case "getSignatureStatuses": {
        state.signatureStatusReads += 1;
        const status = state.signatureStatusOverrides.shift();
        if (status === "unavailable" || state.signatureStatusRetryAfter !== undefined) {
          return new Response(null, { status: 429, headers: { "Retry-After": state.signatureStatusRetryAfter ?? "67" } });
        }
        const known = state.failed ? { err: "AccountNotFound" } : state.signedTx ? { err: null } : null;
        result = { context, value: [status === undefined ? known : status] };
        break;
      }
      default:
        assert.fail(`Unexpected RPC method: ${method}`);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  async function signed(outcome: "YES" | "NO", evidence = snapshot) {
    const transaction = buildSettlementTransaction(market, payer.address, outcome, evidence, {
      blockhash: blockhash(fixedHash), lastValidBlockHeight: 40n,
    });
    const envelope = await partiallySignTransactionWithSigners([payer], transaction);
    state.transactionId = getSignatureFromTransaction(envelope);
    return wireTransaction(envelope);
  }

  return { market, payer, state, signed };
}

test("forwards the upstream retry delay when creation signature status is rate-limited", async t => {
  const { state } = await setup(t);
  state.signatureStatusRetryAfter = "10";
  const url = `http://localhost/api/markets/create?signature=${unrelatedSignature}`;
  const response = await getCreationStatus(new Request(url));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "10");
});

test("the public market import retries a short devnet throttle and preserves permanent errors", async t => {
  const { market, state } = await setup(t);
  const importMarket = (input: string) => getMarket(new Request(`http://localhost/api/markets/${input}`), {
    params: Promise.resolve({ market: input }),
  });

  state.marketThrottle = ["1"];
  const recovered = await importMarket(market);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).address, market);
  assert.deepEqual(state.marketReadSlots, [undefined, undefined]);

  assert.equal((await importMarket(SYSTEM_PROGRAM)).status, 404);
  state.marketOwner = SYSTEM_PROGRAM;
  assert.equal((await importMarket(market)).status, 422);
  assert.equal(state.marketReadSlots.length, 4);
});

test("market import and receipt discovery expose a devnet retry hint without waiting on long throttles", async t => {
  const { market, state } = await setup(t);
  state.marketThrottle = ["10", "45"];
  const options = { params: Promise.resolve({ market }) };
  const url = `http://localhost/api/markets/${market}`;

  const importResponse = await getMarket(new Request(url), options);
  assert.equal(importResponse.status, 503);
  assert.equal(importResponse.headers.get("Retry-After"), "10");
  assert.match((await importResponse.json()).error, /Try again in 10 seconds/);
  assert.equal(state.marketReadSlots.length, 1);

  const discoveryResponse = await getMarketReceipt(new Request(`${url}/receipt`), options);
  assert.equal(discoveryResponse.status, 503);
  assert.equal(discoveryResponse.headers.get("Retry-After"), "45");
  assert.match((await discoveryResponse.json()).error, /Try again in 45 seconds/);
  assert.equal(state.marketReadSlots.length, 2);
});

test("direct review and slot-bound receipt account reads fail fast on devnet throttling", async t => {
  const { market, payer, state } = await setup(t);
  state.marketThrottle = ["0", "0"];
  const throttled = { status: 503, retryAfter: 1 };

  await assert.rejects(reviewSettlement(market, "NO", payer.address), throttled);
  assert.deepEqual(state.marketReadSlots, [undefined]);

  await assert.rejects(readMarket(market, BigInt(context.slot)), throttled);
  assert.deepEqual(state.marketReadSlots, [undefined, context.slot]);
  assert.equal(state.sendCount, 0);
});

test("refuses a wrong side even when simulation passes and refuses signing with the wrong wallet", async t => {
  const { market, payer, state } = await setup(t);
  state.now = endTime - 1;
  await assert.rejects(reviewSettlement(market, "YES", payer.address), /still open/);
  state.now = endTime + 4;
  state.witnessAvailable = false;
  await assert.rejects(reviewSettlement(market, "YES", payer.address), /waiting for a finalized block/i);
  state.witnessAvailable = true;
  const wrong = await reviewSettlement(market, "YES", payer.address);
  assert.equal(wrong.decision, "blocked");
  assert.equal(wrong.simulation, "passed");
  assert.equal(wrong.transaction, undefined);
  const noAuthority = await reviewSettlement(market, "NO", SYSTEM_PROGRAM);
  assert.equal(noAuthority.decision, "needs-authority");
  assert.equal(noAuthority.transaction, undefined);
  const correct = await reviewSettlement(market, "NO", payer.address);
  assert.equal(correct.decision, "ready");
  assert.equal(typeof correct.transaction, "string");
});

test("rechecks a throttled simulation before offering a transaction to sign", async t => {
  const { market, payer, state } = await setup(t);
  state.simulationThrottle = ["0"];
  assert.equal((await reviewSettlement(market, "NO", payer.address)).decision, "ready");
  state.simulationThrottle = ["45"];
  await assert.rejects(reviewSettlement(market, "NO", payer.address), /Try again in 45 seconds/);
  assert.equal(state.sendCount, 0);
});

test("pre-sign review exposes Coinbase Retry-After and withholds the transaction until recovery", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: (endTime + 65) * 1_000 });
  const { market, payer, state } = await setup(t);
  state.marketName = "SD3 CB SOL-USD > 99";
  const review = () => reviewMarket(new Request("http://localhost/api/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ market, candidate: "YES", wallet: payer.address }),
  }));

  for (const status of [429, 503]) {
    state.candleResponse = () => new Response(null, { status, headers: { "Retry-After": "45" } });
    const blocked = await review();
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get("Retry-After"), "45", `Coinbase ${status}`);
    const unavailable = await blocked.json();
    assert.match(unavailable.error, /Coinbase.*Try again in 45 seconds/);
    assert.equal(unavailable.transaction, undefined);
  }
  assert.equal(state.candleReads, 2);
  assert.equal(state.simulationCount, 0);

  state.candleResponse = () => Response.json([[endTime, 98, 102, 99, 101, 1000]]);
  const restored = await review();
  assert.equal(restored.status, 200);
  const ready = await restored.json();
  assert.equal(ready.decision, "ready");
  assert.equal(ready.observation.outcome, "YES");
  assert.equal(typeof ready.transaction, "string");
  assert.equal(ready.lastValidBlockHeight, "40");
  assert.equal(state.candleReads, 3);
  assert.equal(state.simulationCount, 1);
  assert.equal(state.sendCount, 0);
});

test("rejects a signed wrong outcome and snapshots that differ from the live source", async t => {
  const { signed, state } = await setup(t);
  await assert.rejects(submitSettlement(await signed("YES")), /outcome conflicts/);
  const valid = await signed("NO");
  const corrupted = Buffer.from(valid, "base64");
  corrupted[1] ^= 0x01;
  await assert.rejects(submitSettlement(corrupted.toString("base64")), /valid signature/);
  state.count = 8;
  await assert.rejects(submitSettlement(valid), /witness differs from the finalized chain/i);
  assert.equal(state.sendCount, 0);
});

test("binds otherwise unavailable blockhash evidence to the exact signature and finalized height", async t => {
  const { signed, state } = await setup(t);
  const transaction = await signed("NO");
  const submit = () => submitMarket(new Request("http://localhost/api/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transaction }),
  }));
  state.sendFailure = "blockhash";
  state.blockhashValid = false;

  const unavailable = await submit();
  assert.equal(unavailable.status, 409);
  assert.deepEqual(await unavailable.json(), {
    error: "Solana could not validate the transaction blockhash. Check this signature before retrying.",
    code: "SETTLEMENT_BLOCKHASH_UNAVAILABLE",
    signature: state.transactionId,
    finalizedBlockHeight: "41",
  });
  assert.equal(state.signatureStatusReads, 2);
  assert.equal(state.blockhashChecks, 1);
  assert.equal(state.heightReads, 1);

  state.blockhashValid = true;
  const stillValid = await submit();
  assert.equal(stillValid.status, 503);
  assert.equal((await stillValid.json()).code, undefined);
  assert.equal(state.heightReads, 1);
  state.blockhashValid = false;

  state.signatureStatusOverrides = ["unavailable"];
  const initialStatusUnavailable = await submit();
  assert.equal(initialStatusUnavailable.status, 503);
  assert.equal(initialStatusUnavailable.headers.get("Retry-After"), "67");
  assert.equal((await initialStatusUnavailable.json()).code, undefined);
  assert.equal(state.blockhashChecks, 2);

  state.signatureStatusOverrides = [null, "unavailable"];
  const finalStatusUnavailable = await submit();
  assert.equal(finalStatusUnavailable.status, 503);
  assert.equal(finalStatusUnavailable.headers.get("Retry-After"), "67");
  assert.equal((await finalStatusUnavailable.json()).code, undefined);

  for (const statuses of [[{}], [null, {}]]) {
    state.signatureStatusOverrides = statuses;
    const incomplete = await submit();
    assert.equal(incomplete.status, 503);
    assert.equal((await incomplete.json()).code, undefined);
  }

  state.signatureStatusOverrides = [null, { err: null }];
  const accepted = await submit();
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { signature: state.transactionId });

  state.signatureStatusOverrides = [null, { err: "AccountNotFound" }];
  const failed = await submit();
  assert.equal(failed.status, 409);
  assert.deepEqual(await failed.json(), { error: "Devnet rejected the transaction. Review the market state before retrying." });

  state.sendFailure = "transport";
  const blockhashChecksBeforeTransport = state.blockhashChecks;
  const ambiguous = await submit();
  assert.equal(ambiguous.status, 503);
  assert.equal((await ambiguous.json()).code, undefined);
  assert.equal(state.blockhashChecks, blockhashChecksBeforeTransport);

  state.sendFailure = undefined;
  const statusReadsBeforeHealthySend = state.signatureStatusReads;
  const blockhashChecksBeforeHealthySend = state.blockhashChecks;
  assert.equal((await submit()).status, 200);
  assert.equal(state.signatureStatusReads, statusReadsBeforeHealthySend);
  assert.equal(state.blockhashChecks, blockhashChecksBeforeHealthySend);
});

test("recovers a lost send response and verifies the finalized receipt on repeat", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { market, signed, state } = await setup(t);
  const valid = await signed("NO");
  assert.equal(await getReceipt(state.transactionId), null);
  state.sendResponseLost = true;
  assert.equal(await submitSettlement(valid), state.transactionId);
  assert.equal(state.sendCount, 1);
  assert.equal(await getReceipt(state.transactionId), null);
  state.finalized = true;
  state.contextLag = true;
  assert.equal(await getReceipt(state.transactionId), null);
  state.contextLag = false;
  state.resolved = true;
  state.winningSide = 2;
  state.signatureStatusOverrides = [{}];
  await assert.rejects(submitSettlement(valid), { status: 503 });
  state.accountContextSlot = context.slot - 1;
  await assert.rejects(getReceipt(state.transactionId), { status: 503, message: /market snapshot.*settlement slot/i });
  state.accountContextSlot = context.slot;
  assert.equal(await submitSettlement(valid), state.transactionId);
  assert.equal(state.sendCount, 1);
  const receipt = await getReceipt(state.transactionId);
  assert.equal(receipt?.kind, "block");
  assert.equal(receipt.market.address, market);
  assert.equal(receipt.observation.outcome, "NO");
  assert.equal(receipt.sourceCheck, "matches");
  t.mock.timers.tick(60_001);
  state.count = 8;
  await assert.rejects(getReceipt(state.transactionId), /witness conflicts with the finalized chain/i);
  state.witnessAvailable = false;
  const unverified = await getReceipt(state.transactionId);
  assert.equal(unverified?.kind, "block");
  assert.equal(unverified.sourceCheck, "unavailable");
  state.winningSide = 1;
  await assert.rejects(getReceipt(state.transactionId), /does not record this outcome/);
});

test("refuses a failed transaction in the receipt route", async t => {
  const { signed, state } = await setup(t);
  await signed("NO");
  state.failed = true;
  await assert.rejects(getReceipt(state.transactionId), /transaction failed/i);
});

test("rejects a PREDICT winnings claim with guidance to open the market resolution", async t => {
  const { market, payer, signed, state } = await setup(t);
  await signed("NO");
  const otherSignature = state.transactionId;
  const claimDefinition = idl.instructions.find(instruction => instruction.name === "claim_winnings");
  assert(claimDefinition);
  const computeBudget = { programAddress: address("ComputeBudget111111111111111111111111111111"),
    data: new Uint8Array([2, 192, 92, 21, 0]) };
  const ata = { programAddress: address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL") };
  const [resolve] = settlementInstructions(market, payer.address, "NO", snapshot);
  const claim = {
    programAddress: PREDICT_PROGRAM,
    data: Uint8Array.from([...claimDefinition.discriminator, 1, 0, 0, 0, 0, 0, 0, 0]),
    accounts: claimDefinition.accounts.map((account, index) => ({
      address: account.name === "signer" ? payer.address : account.name === "market" ? market :
        "address" in account && account.address ? address(account.address) : getAddressDecoder().decode(new Uint8Array(32).fill(index)),
      role: account.signer ? AccountRole.WRITABLE_SIGNER : account.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
  };

  type Instructions = Parameters<typeof appendTransactionMessageInstructions>[0];
  async function check(instructions: Instructions, expected: RegExp, options: { requestedSignature?: string; claimMarket?: Address } = {}) {
    const message = setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(fixedHash), lastValidBlockHeight: 40n },
      setTransactionMessageFeePayer(payer.address, createTransactionMessage({ version: "legacy" })));
    const transaction = compileTransaction(appendTransactionMessageInstructions(instructions, message));
    const envelope = await partiallySignTransactionWithSigners([payer], transaction);
    state.signedTx = wireTransaction(envelope);
    const signature = options.requestedSignature ?? getSignatureFromTransaction(envelope);
    const before = state.receiptReads.length;
    const [response] = await Promise.all([
      getPublicReceipt(new Request(`http://localhost/api/receipts/${signature}`), { params: Promise.resolve({ signature }) }),
      assert.rejects(getReceipt(signature), (error: unknown) => {
        const claimMarket = error instanceof PredictClaimReceiptError ? error.market : undefined;
        assert.equal(claimMarket, options.claimMarket);
        return true;
      }),
    ]);
    assert.equal(state.receiptReads.length, before + 1);
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.match(body.error, expected);
  }

  state.finalized = true;
  const guidance = /winnings claim.*Resolve Market/;
  const generic = /unexpected programs, accounts, or authority/;
  await check([computeBudget, claim], guidance, { claimMarket: market });
  await check([computeBudget, ata, claim], guidance, { claimMarket: market });
  await check([computeBudget, { ...claim, programAddress: SYSTEM_PROGRAM }], generic);
  await check([computeBudget, { ...claim, data: claim.data.slice(0, 8) }], generic);
  await check([computeBudget, { ...claim, data: claim.data.with(0, 0) }], generic);
  await check([computeBudget, { ...claim, accounts: claim.accounts.slice(0, 9) }], generic);
  await check([computeBudget, { ...claim, accounts: [...claim.accounts.slice(0, 9),
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY }] }], generic);
  await check([computeBudget, { ...claim, accounts: [claim.accounts[1], claim.accounts[0], ...claim.accounts.slice(2)] }], generic);
  await check([computeBudget, { ...claim, accounts: [claim.accounts[0], claim.accounts[0], ...claim.accounts.slice(2)] }], guidance);
  await check([computeBudget, { ...ata, accounts: [{ address: market, role: AccountRole.WRITABLE }] }, claim], guidance);
  await check([computeBudget, { ...claim, accounts: [claim.accounts[0], claim.accounts[2], ...claim.accounts.slice(2)] }], guidance);
  await check([claim, resolve], generic);
  await check([claim, { programAddress: SYSTEM_PROGRAM }], generic);
  await check([computeBudget, claim], /does not match the requested signature/, { requestedSignature: otherSignature });
  state.failed = true;
  await check([computeBudget, claim], /transaction failed on Solana/);
  assert.deepEqual(state.marketReadSlots, []);
  assert.equal(state.sendCount, 0);
});

test("audits a finalized resolver even when another market transaction is unavailable", async t => {
  const { market, signed, state } = await setup(t);
  await signed("NO");
  state.resolved = true;
  state.winningSide = 2;
  state.finalized = true;

  const { audit } = await auditMarket(market);
  assert.equal(audit?.source.status, "matches");
  assert.equal(audit?.transaction.status, "found");
  assert.equal(audit.transaction.transaction.signature, state.transactionId);
  assert.deepEqual(audit.transaction.transaction.evidence, {
    status: "attached", outcome: "NO", digest: evidenceDigest(snapshot),
  });

  state.finalized = false;
  assert.deepEqual((await auditMarket(market)).audit?.transaction, { status: "unavailable" });
});

test("audits only the resolver with the exact signature from market history", async t => {
  const { market, signed, state } = await setup(t);
  await signed("NO");
  state.resolved = true;
  state.winningSide = 2;
  state.finalized = true;
  state.auditTransactions.set(unrelatedSignature, { signature: state.transactionId, slot: context.slot + 1 });

  const { audit } = await auditMarket(market);
  assert.equal(audit?.source.status, "matches");
  assert.equal(audit.transaction.status, "found");
  assert.equal(audit.transaction.transaction.signature, state.transactionId);
  assert.equal(audit.transaction.transaction.url, `https://explorer.solana.com/tx/${state.transactionId}?cluster=devnet`);

  state.auditTransactions.set(state.transactionId, { side: Side.Yes });
  assert.deepEqual((await auditMarket(market)).audit?.transaction, { status: "unavailable" });
});

test("treats a wrong resolver slot as unavailable and a genuine different outcome as no match", async t => {
  const { market, signed, state } = await setup(t);
  await signed("NO");
  state.resolved = true;
  state.winningSide = 2;
  state.finalized = true;
  state.auditTransactions.set(unrelatedSignature, { slot: context.slot + 1, side: Side.Yes });
  state.auditTransactions.set(state.transactionId, { slot: state.settlementSlot - 1 });

  const { audit } = await auditMarket(market);
  assert.equal(audit?.source.status, "matches");
  assert.deepEqual(audit.transaction, { status: "unavailable" });

  state.auditTransactions.set(state.transactionId, { side: Side.Yes });
  assert.deepEqual((await auditMarket(market)).audit?.transaction, { status: "not-found" });
});

test("serves a verified receipt to another reader during a temporary RPC outage", async t => {
  const { signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  const receipt = await getReceipt(state.transactionId);
  assert.equal(receipt?.kind, "block");
  assert.equal(receipt.sourceCheck, "matches");
  state.receiptRpcUnavailable = true;
  assert.deepEqual(await getReceipt(state.transactionId), receipt);
});

test("shares an unfinished receipt verification only between requests for the same signature", async t => {
  const { signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.beforeReceiptRead = async id => {
    if (id !== state.transactionId) return;
    started.resolve();
    await release.promise;
  };

  const first = getReceipt(state.transactionId);
  // Start the competing reads after Kit's same-microtask coalescing window has closed.
  await started.promise;
  const second = getReceipt(state.transactionId);
  const other = getReceipt(unrelatedSignature);
  const replies = Promise.allSettled([first, second, other]);
  await setImmediate();
  const readsWhileWaiting = [...state.receiptReads];
  release.resolve();

  const [receipt, shared, separate] = await replies;
  assert.deepEqual(readsWhileWaiting, [state.transactionId, unrelatedSignature]);
  assert.equal(separate.status, "rejected");
  assert.match(separate.reason.message, /transaction version/);
  assert.equal(receipt.status, "fulfilled");
  assert.equal(receipt.value?.kind, "block");
  assert.equal(receipt.value.sourceCheck, "matches");
  assert.deepEqual(shared, receipt);
  assert.deepEqual(state.receiptReads, [state.transactionId, unrelatedSignature]);
  assert.equal(state.sendCount, 0);
});

test("retries a receipt after a shared failure or pending result", async t => {
  const { signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.receiptRetryAfter = "10";
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.beforeReceiptRead = async () => {
    started.resolve();
    await release.promise;
  };

  const failure = { status: 503, retryAfter: 10 };
  const first = assert.rejects(getReceipt(state.transactionId), failure);
  await started.promise;
  const second = assert.rejects(getReceipt(state.transactionId), failure);
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(state.receiptReads, [state.transactionId]);

  state.receiptRetryAfter = undefined;
  assert.equal(await getReceipt(state.transactionId), null);
  assert.equal(state.receiptReads.length, 2);

  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.witnessAvailable = false;
  const unverified = await getReceipt(state.transactionId);
  assert.equal(unverified?.kind, "block");
  assert.equal(unverified.sourceCheck, "unavailable");
  assert.equal(state.receiptReads.length, 3);

  state.witnessAvailable = true;
  const receipt = await getReceipt(state.transactionId);
  assert.equal(receipt?.kind, "block");
  assert.equal(receipt.sourceCheck, "matches");
  assert.equal(state.receiptReads.length, 4);
  assert.equal(state.sendCount, 0);
});

test("refuses a settlement receipt whose evidence is from the settlement slot or later", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.settlementSlot = target + 1;
  assert.equal((await getReceipt(state.transactionId))?.kind, "block");
  t.mock.timers.tick(60_001);
  state.settlementSlot = target;
  await assert.rejects(getReceipt(state.transactionId), /block witness must precede/);
  state.settlementSlot = target - 1;
  await assert.rejects(getReceipt(state.transactionId), /block witness must precede/);
});

test("finds the settlement in market history after a newer version 1 transaction", async t => {
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  assert.equal(await findMarketReceipt(market), state.transactionId);
});

test("receipt discovery retries briefly throttled finalized devnet history", async t => {
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.historyThrottle = ["1"];

  const response = await getMarketReceipt(new Request(`http://localhost/api/markets/${market}/receipt`), {
    params: Promise.resolve({ market }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { signature: state.transactionId });
  assert.equal(state.historyReads, 2);
  assert.deepEqual(state.receiptReads, [unrelatedSignature, state.transactionId]);
});

test("receipt discovery exposes long history Retry-After and starts no transaction scans", async t => {
  const { market, state } = await setup(t);
  state.resolved = true;
  state.historyThrottle = ["10"];

  const response = await getMarketReceipt(new Request(`http://localhost/api/markets/${market}/receipt`), {
    params: Promise.resolve({ market }),
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "10");
  assert.match((await response.json()).error, /Try again in 10 seconds/);
  assert.equal(state.historyReads, 1);
  assert.deepEqual(state.receiptReads, []);
});

test("finds a verified older receipt when a newer transaction cannot be read", async t => {
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.unavailableReceiptSignature = unrelatedSignature;

  assert.equal(await findMarketReceipt(market), state.transactionId);
  assert.deepEqual(state.receiptReads, [unrelatedSignature, state.transactionId]);
});

test("reports incomplete receipt history when no candidate can be verified", async t => {
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.resolved = true;
  state.winningSide = 2;
  state.unavailableReceiptSignature = unrelatedSignature;

  await assert.rejects(findMarketReceipt(market), { status: 503 });
  assert.deepEqual(state.receiptReads, [unrelatedSignature, state.transactionId]);

  state.unavailableReceiptSignature = undefined;
  await assert.rejects(findMarketReceipt(market), { status: 503 });

  state.finalized = true;
  state.witnessAvailable = false;
  assert.equal(await findMarketReceipt(market), state.transactionId);
  const signedReceipt = await getReceipt(state.transactionId);
  assert.equal(signedReceipt?.kind, "block");
  assert.equal(signedReceipt.sourceCheck, "unavailable");

  state.witnessAvailable = true;
  state.winningSide = 1;
  assert.equal(await findMarketReceipt(market), null);
  await assert.rejects(getReceipt(state.transactionId), /does not record this outcome/);
});

test("preserves Retry-After without reading another candidate on the throttled devnet RPC", async t => {
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.receiptRetryAfter = "10";

  await assert.rejects(findMarketReceipt(market), { status: 503, retryAfter: 10 });
  assert.deepEqual(state.receiptReads, [unrelatedSignature]);
});

test("stops starting receipt reads after a slow RPC exhausts the search budget", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { market, signed, state } = await setup(t);
  state.signedTx = await signed("NO");
  state.finalized = true;
  state.resolved = true;
  state.winningSide = 2;
  state.beforeReceiptRead = async id => {
    if (id !== unrelatedSignature) return;
    t.mock.timers.tick(10_000);
    throw new DOMException("The operation timed out", "TimeoutError");
  };

  await assert.rejects(findMarketReceipt(market), { status: 503 });
  assert.deepEqual(state.receiptReads, [unrelatedSignature]);
});
