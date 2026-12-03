import { createHash } from "node:crypto";
import { address, createSolanaRpc, getBase58Encoder, isSignature, signature } from "@solana/kit";
import { rpcRequest } from "./devnet";
import { ReviewError } from "./review-error";

export const forecastExample = {
  opensAt: 1796314500,
  closesAt: 1796315400,
  jupiter: {
    market: address("Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YjvLqSEgVcr"),
    opening: signature("3Lv6baa9yqRGufiuUUaAq5FMSA769vUMK2counBPUXhNx1jW81u4AHjiLfaAQVfywqaDGc239qjPD9EHKgfXxtyr"),
    settlement: signature("2ocDJbT2cEWkTUPHEtk5pdguY6yPF3zM3mHXeXXKBMg7uxuyEiaQuBFA47fvbHcXFAaxR9b3aaE9TjZNPrExtj2R"),
    otherSettlement: "qnB7o5479UkwTkX9zT44J5QJtPoVpKHeT5vcyuWH9WfXxo12S2LU7YSBFRW3gSMgQmLiWYVwcygYxpRfKnLydZo",
  },
  polymarket: {
    condition: "0x01037bb9e4b933f33aae89a90b666711e9000000000000000000000000000000",
    question: "0x4534691ad72f061377e176a4d867f796251a40cfebd968af2a329d85705f627c",
    report: "0x5ee361e979ac85932b1258633ad5583939c820126f53e0f743e7d42864a41c94",
    payout: "0x0e6972e14fa2e4858e4bc11bfc1c5a9da8d9ecac6c4884a970d5f671288f9ac5",
    otherPayout: "0xee5766e51c8d0a83d4511285bff7a9a2abd16e36ba7bbcc978769fbc63245cc1",
  },
};

const issuer = "2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3";
const config = "8LczfBkVZJhGnTYH8nQke2YC3b83GFZ8qZtfuMRe6AN6";
const verifier = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";
const spotFeed = "00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8";
const polygonReporter = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
const polygonBinary = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const reportTopic = "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f";
const payoutTopic = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";
const polygonAsset = "4254435f5553445f545741505f36300000000000000000000000000000000000";
const solanaRpcs = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"].map(url => createSolanaRpc(url));
const polygonRpcs = ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"];
const base58 = getBase58Encoder();
const anchorTag = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);

function requireProof(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReviewError(422, message);
}

async function fromRpc<Rpc, Result>(rpcs: Rpc[], read: (rpc: Rpc) => Promise<Result>, network: string): Promise<Result> {
  for (const rpc of rpcs) {
    try {
      return await read(rpc);
    } catch (error) {
      if (error instanceof ReviewError && error.status < 500) throw error;
    }
  }
  throw new ReviewError(503, `${network} evidence is temporarily unavailable from the public RPC endpoints.`);
}

function marketOutcome(open: bigint, close: bigint) {
  return close >= open ? "UP" as const : "DOWN" as const;
}

function readBigIntLE(bytes: Buffer) {
  return BigInt.asIntN(bytes.length * 8, BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`));
}

async function solanaTransaction(id: string) {
  requireProof(isSignature(id), "Enter a valid Solana transaction signature.");
  const tx = await fromRpc(solanaRpcs, async rpc => {
    const value = await rpc.getTransaction(signature(id), {
      commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
    }).send(rpcRequest());
    if (!value) throw new ReviewError(503, "The transaction is not available at finalized commitment.");
    return value;
  }, "Solana");
  requireProof(tx.meta && tx.meta.err === null && tx.transaction.signatures[0] === id,
    "The Solana transaction did not finalize successfully.");
  return { ...tx, meta: tx.meta };
}

function oraclePrice(tx: Awaited<ReturnType<typeof solanaTransaction>>, boundary: number, instruction: string) {
  const calls = tx.transaction.message.instructions;
  const issuerCalls = calls.filter(ix => ix.programId === issuer && "data" in ix);
  const call = issuerCalls[0];
  requireProof(issuerCalls.length === 1 && "data" in call &&
    Buffer.from(base58.encode(call.data)).subarray(0, 8).equals(anchorTag(instruction)),
  "The transaction does not contain the expected Jupiter Forecast instruction.");
  requireProof(call.accounts[1] === forecastExample.jupiter.market,
    "This transaction belongs to a different Jupiter Forecast market.");
  const groups = tx.meta.innerInstructions ?? [];
  const oracleCalls = groups.flatMap(group => group.instructions
    .filter(ix => ix.programId === verifier)
    .map(() => group.index));
  const logs = tx.meta.logMessages ?? [];
  const prefix = `Program return: ${verifier} `;
  const reports = logs.filter(line => line.startsWith(prefix));
  requireProof(call.accounts[2] === config && call.accounts[3] === verifier &&
    oracleCalls.length === 1 && oracleCalls[0] === calls.indexOf(call) &&
    reports.length === 1 && logs.includes(`Program ${verifier} success`),
  "A unique successful Chainlink verification was not found inside the market instruction.");
  const report = Buffer.from(reports[0].slice(prefix.length), "base64");
  requireProof(report.length === 288 && report.subarray(0, 32).toString("hex") === spotFeed &&
    tx.blockTime != null, "The Chainlink report does not contain the expected BTC/USD feed.");
  const [validFrom, observedAt] = [32, 64].map(offset =>
    BigInt(`0x${report.subarray(offset, offset + 32).toString("hex")}`));
  requireProof(validFrom <= BigInt(boundary) && BigInt(boundary) <= observedAt && observedAt <= tx.blockTime,
    "The Chainlink report does not cover this market’s observation boundary.");
  const price = BigInt.asIntN(256, BigInt(`0x${report.subarray(192, 224).toString("hex")}`));
  requireProof(price > 0n && price < (1n << 191n), "The verified report contains an invalid BTC price.");
  return price;
}

export async function replayJupiter(settlement: string = forecastExample.jupiter.settlement) {
  const { jupiter, opensAt, closesAt } = forecastExample;
  const closeTx = await solanaTransaction(settlement);
  const close = oraclePrice(closeTx, closesAt, "global:resolve_market_with_chainlink");
  const [openTx, market] = await Promise.all([
    solanaTransaction(jupiter.opening),
    fromRpc(solanaRpcs, rpc => rpc.getAccountInfo(jupiter.market, {
      commitment: "finalized", encoding: "base64", minContextSlot: closeTx.slot,
    }).send(rpcRequest()), "Solana"),
  ]);
  const open = oraclePrice(openTx, opensAt, "global:update_market_with_chainlink");
  const outcome = marketOutcome(open, close);
  const account = market.value;
  requireProof(account?.owner === issuer && !account.executable, "The market account has an unexpected owner.");
  const data = Buffer.from(account.data[0], "base64");
  // shortcut: the observed 676-byte Forecast account layout, until the issuer publishes a versioned IDL.
  requireProof(data.length === 676 && data.subarray(0, 8).equals(anchorTag("account:Market")) && data[8] === 1 &&
    data.readBigUInt64LE(9) === BigInt(opensAt) && data.readBigUInt64LE(62) === BigInt(closesAt) &&
    data.subarray(22, 54).toString("hex") === spotFeed && openTx.slot < closeTx.slot &&
    readBigIntLE(data.subarray(70, 86)) === open && readBigIntLE(data.subarray(86, 102)) === close &&
    data.readBigUInt64LE(594) === closeTx.slot && data.readUInt16LE(592) === (outcome === "UP" ? 10_000 : 0),
  "The recorded Jupiter Forecast settlement does not match these observations.");
  return {
    outcome, open, close,
    records: [
      { label: "Opening price transaction", url: `https://explorer.solana.com/tx/${jupiter.opening}` },
      { label: "Closing price and outcome transaction", url: `https://explorer.solana.com/tx/${settlement}` },
      { label: "Finalized market account", url: `https://explorer.solana.com/address/${jupiter.market}` },
    ],
  };
}

type PolygonLog = { address: string; topics: string[]; data: string; removed?: boolean };
type PolygonReceipt = { transactionHash: string; status: string; blockNumber: string; logs: PolygonLog[] };

function polygonRpc<T>(method: string, params: unknown[]) {
  return fromRpc(polygonRpcs, async url => {
    const response = await fetch(url, {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(8_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok) throw new Error("Polygon RPC refused the request.");
    const { result } = await response.json() as { result?: T };
    if (result == null) throw new Error("Polygon RPC did not return finalized evidence.");
    return result;
  }, "Polygon");
}

async function polygonReceipt(id: string) {
  const receipt = await polygonRpc<PolygonReceipt>("eth_getTransactionReceipt", [id]);
  requireProof(receipt.transactionHash === id && receipt.status === "0x1",
    "The Polygon transaction did not succeed.");
  return receipt;
}

function polygonEvent(receipt: PolygonReceipt, contract: string, event: string) {
  const logs = receipt.logs.filter(log => log.address.toLowerCase() === contract && log.topics[0] === event && !log.removed);
  const matches = logs.filter(log => log.topics[1] === forecastExample.polymarket.condition);
  requireProof(matches.length > 0, logs.length ? "This transaction belongs to a different Polymarket condition." :
    "The transaction does not contain the expected Polymarket event.");
  requireProof(matches.length === 1, "The Polymarket event could not be identified unambiguously.");
  return matches[0];
}

function words(data: string, length: number) {
  requireProof(new RegExp(`^0x[0-9a-f]{${64 * length}}$`, "i").test(data), "The Polygon record has an unexpected ABI layout.");
  return Array.from({ length }, (_, index) => BigInt(`0x${data.slice(2 + 64 * index, 66 + 64 * index)}`));
}

export async function replayPolymarket(transaction: string = forecastExample.polymarket.payout) {
  requireProof(/^0x[0-9a-f]{64}$/i.test(transaction), "Enter a valid Polygon transaction hash.");
  const id = transaction.toLowerCase();
  const { polymarket, opensAt, closesAt } = forecastExample;
  const payout = await polygonReceipt(id);
  const payoutLog = polygonEvent(payout, polygonBinary, payoutTopic);
  const [report, head, window] = await Promise.all([
    polygonReceipt(polymarket.report),
    polygonRpc<{ number: string }>("eth_getBlockByNumber", ["finalized", false]),
    polygonRpc<string>("eth_call", [
      { to: polygonReporter, data: `0x310e8bae${polymarket.condition.slice(2)}` }, "finalized",
    ]),
  ]);
  const source = polygonEvent(report, polygonReporter, reportTopic);
  const [asset, duration, start, end] = words(window, 4);
  requireProof(asset === BigInt(`0x${polygonAsset}`) && duration === BigInt(closesAt - opensAt) &&
    start === BigInt(opensAt) && end === BigInt(closesAt) && source.topics[2] === polymarket.question,
  "The Polygon reporter is not bound to this BTC window and calculation.");
  const [open, close, reportedPayout] = words(source.data, 3);
  const outcome = marketOutcome(open, close);
  const up = outcome === "UP" ? 1_000_000n : 0n;
  const [offset, count, actualUp, actualDown] = words(payoutLog.data, 4);
  requireProof(BigInt(report.blockNumber) <= BigInt(payout.blockNumber) &&
    BigInt(payout.blockNumber) <= BigInt(head.number) && open > 0n && close > 0n &&
    open < (1n << 191n) && close < (1n << 191n) && reportedPayout === up &&
    offset === 32n && count === 2n && actualUp === up && actualDown === 1_000_000n - up,
  "The finalized Polymarket payout does not match the reporter observations.");
  return {
    outcome, open, close,
    records: [
      { label: "Price report transaction", url: `https://polygonscan.com/tx/${polymarket.report}` },
      { label: "Payout transaction", url: `https://polygonscan.com/tx/${id}` },
    ],
  };
}
