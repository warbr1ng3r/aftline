// cross-check-windows-2026-12-05.mjs — two reads that do not go through the application's code.
//
//   fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-windows-2026-12-05.mjs rows [--journal <file>] [--out <file>]
//   fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-windows-2026-12-05.mjs list [--out <file>]
//
// rows: every row of the second journal (default app/evidence/btc-windows-2026-12-05.json) is read again from the
// chains with plain JSON-RPC requests and the decoders written here (base58, Keccak-256, the observed account, event
// and report layouts). Nothing is imported from lib/. Jupiter: the finalized market account (owner, window, feed, payout
// direction in basis points, settlement slot) and the two transactions, each read with getTransaction on
// api.mainnet-beta.solana.com: the issuer's instruction (its Anchor tag, the market account, the input it hands to the
// Chainlink verifier), the verifier's nested instruction, its Program return with the two prices, and the event the
// settlement instruction records. Polymarket: the receipts of the two transactions through the application's Polygon
// endpoints (lib/forecast-receipt.ts), the condition's report by the Chainlink reporter and its resolution by the binary
// module, the question ID recomputed for the window, the reporter's record of the window, the canonical blocks of both
// receipts, the finalized head, the binary module's answer for the condition, and the catalog listing. Every comparison
// is listed with its result; the exit status is 1 when one fails. The facts read are written as JSON with --out.
//
// list: one listing read of the issuer program's 676-byte accounts on api.mainnet-beta.solana.com (filters: data size
// 676 and the market discriminator at offset 0; data slice bytes 0–64), grouped by the feed at bytes 22–54 and by the
// unit of the opening time at bytes 9–17 (seconds; units of 10⁻⁴ s), and one query of Jupiter's live event catalog.
// The time of the listing read is in the output. It is one read on purpose: a second run is a second snapshot.
//
// A Solana read waits 2.5 s after the previous one. A refused read (HTTP 429 or 5xx, a transport failure, a JSON-RPC
// error) is repeated once after ten seconds or the endpoint's Retry-After, whichever is longer; a Polygon read then
// moves to the second endpoint, a Solana read ends the run. The read log is on stderr.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "../walkthrough/lib/args.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
// Protocol constants, the same the application names in lib/forecast-market.ts and lib/forecast-receipt.ts.
const ISSUER = "2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3";
const MARKET_DISCRIMINATOR = "dbbed53700e3c69a";
const BTC_USD_FEED = "00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8";
const CHAINLINK_VERIFIER = "Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c";
const POLYGON_RPCS = ["https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"];
const CHAINLINK_REPORTER = "0xc12ec12e0000326890ca5560def5eb5c22b16814";
const BINARY_MODULE = "0x1000008dd9001b968442c1000017eae6e0da00ba";
const REPORT_TOPIC = "0xdc53ded0d26e27b31f5cf0e3d4c9c4bbf186d45abf6b5f88af0b1534bfbe677f";
const RESOLUTION_TOPIC = "0xe560c1a2847d4cf2e66de11fe592605556989449f38cc3ab96e2e287daa68caa";
const REPORTER_ASSET = "4254435f5553445f545741505f36300000000000000000000000000000000000";
const CATALOG_URL = "https://lite-api.jup.ag/prediction/v1/events?provider=bisonfi&category=crypto&tag=15m&includeMarkets=true&filter=live&sortBy=beginAt&sortDirection=desc&start=0&end=15";
const SOLANA_PAUSE_MS = 2_500;
const POLYGON_PAUSE_MS = 500;
const REFUSED_PAUSE_SECONDS = 10;
const SHARE = 1_000_000n;

const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(text) {
  let value = 0n;
  for (const character of text) {
    const digit = ALPHA.indexOf(character);
    if (digit < 0) throw new Error(`Not base58: ${character}`);
    value = value * 58n + BigInt(digit);
  }
  let digits = value.toString(16);
  if (digits === "0") digits = "";
  if (digits.length % 2) digits = `0${digits}`;
  let leading = 0;
  while (leading < text.length && text[leading] === "1") leading++;
  return Buffer.concat([Buffer.alloc(leading), Buffer.from(digits, "hex")]);
}
export function base58Encode(bytes) {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let text = "";
  while (value > 0n) { text = ALPHA[Number(value % 58n)] + text; value /= 58n; }
  let leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) leading++;
  return "1".repeat(leading) + text;
}

// Keccak-f[1600] with the Keccak-256 padding (0x01), Ethereum's keccak256. The state holds 25 lanes of 64 bits, A[x + 5y].
const LANE_MASK = (1n << 64n) - 1n;
const ROUND_CONSTANTS = [0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn,
  0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n,
  0x000000008000000an, 0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n,
  0x8000000000000080n, 0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n,
  0x8000000080008008n];
const ROTATIONS = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
export function keccak256(input) {
  const rotate = (lane, bits) => bits === 0 ? lane : ((lane << BigInt(bits)) | (lane >> BigInt(64 - bits))) & LANE_MASK;
  const rate = 136;
  const padded = Buffer.alloc(Math.ceil((input.length + 1) / rate) * rate);
  padded.set(input);
  padded[input.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const lanes = new Array(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let index = 0; index < rate / 8; index++) lanes[index] ^= padded.readBigUInt64LE(offset + 8 * index);
    for (const constant of ROUND_CONSTANTS) {
      const columns = Array.from({ length: 5 }, (_, x) => lanes[x] ^ lanes[x + 5] ^ lanes[x + 10] ^ lanes[x + 15] ^ lanes[x + 20]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        lanes[x + 5 * y] ^= columns[(x + 4) % 5] ^ rotate(columns[(x + 1) % 5], 1);
      }
      const moved = new Array(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) moved[y + 5 * ((2 * x + 3 * y) % 5)] = rotate(lanes[x + 5 * y], ROTATIONS[x][y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        lanes[x + 5 * y] = moved[x + 5 * y] ^ (~moved[(x + 1) % 5 + 5 * y] & moved[(x + 2) % 5 + 5 * y]);
      }
      lanes[0] ^= constant;
    }
  }
  const digest = Buffer.alloc(32);
  for (let index = 0; index < 4; index++) digest.writeBigUInt64LE(lanes[index], 8 * index);
  return digest;
}
const sha256 = bytes => createHash("sha256").update(bytes).digest();
const anchorTag = name => sha256(Buffer.from(name)).subarray(0, 8);

function words(data) {
  if (typeof data !== "string" || data.length < 66 || (data.length - 2) % 64 !== 0 || !/^0x[0-9a-fA-F]*$/.test(data)) {
    throw new Error(`Not ABI words: ${String(data).slice(0, 40)}`);
  }
  return Array.from({ length: (data.length - 2) / 64 }, (_, index) => BigInt(`0x${data.slice(2 + 64 * index, 66 + 64 * index)}`));
}
const word = (bytes, index) => BigInt(`0x${bytes.subarray(32 * index, 32 * index + 32).toString("hex")}`);
const signed = value => BigInt.asIntN(256, value);
const usd = price => `${price / 10n ** 18n}.${(price % 10n ** 18n).toString().padStart(18, "0").slice(0, 2)}`;
const iso = seconds => new Date(Number(seconds) * 1_000).toISOString();
const note = message => console.error(`${new Date().toISOString()} ${message}`);
const toJson = value => `${JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item, 2)}\n`;

class Refused extends Error {
  constructor(message, retryAfter) { super(message); this.retryAfter = retryAfter; }
}
// One request, and after a refusal one more, ten seconds or the Retry-After later.
async function send(url, method, params) {
  const label = `${new URL(url).host} ${method}`;
  const request = async () => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) })
      .catch(error => { throw new Refused(`transport failure (${error.message})`); });
    if (!response.ok) throw new Refused(`HTTP ${response.status}`, Number(response.headers.get("retry-after")) || 0);
    const body = await response.json();
    if (body.error) throw new Refused(`error ${body.error.code} ${body.error.message}`);
    note(`${label} ${response.status}`);
    return body.result;
  };
  try {
    return await request();
  } catch (refusal) {
    const wait = Math.max(REFUSED_PAUSE_SECONDS, refusal.retryAfter ?? 0);
    note(`${label} refused: ${refusal.message} Reading it once more in ${wait} s.`);
    await delay(wait * 1_000);
    return request();
  }
}
// The endpoints in order; each is asked once, and once more after a refusal.
async function rpc(urls, method, params) {
  let refusal;
  for (const url of urls) {
    try {
      return await send(url, method, params);
    } catch (error) {
      refusal = error;
      note(`${new URL(url).host} ${method}: ${error.message}`);
    }
  }
  throw new Error(`${method} was refused by ${urls.length} endpoint(s): ${refusal.message}`);
}
let lastSolanaRead = 0;
async function solana(method, params) {
  await delay(Math.max(0, lastSolanaRead + SOLANA_PAUSE_MS - Date.now()));
  lastSolanaRead = Date.now();
  return rpc([SOLANA_RPC], method, params);
}
let lastPolygonRead = 0;
async function polygon(method, params) {
  await delay(Math.max(0, lastPolygonRead + POLYGON_PAUSE_MS - Date.now()));
  lastPolygonRead = Date.now();
  return rpc(POLYGON_RPCS, method, params);
}
async function http(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) })
    .catch(error => { throw new Error(`${new URL(url).host} transport failure (${error.message})`); });
  note(`${new URL(url).host}${new URL(url).pathname} ${response.status}`);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

function makeChecks() {
  const checks = [];
  return {
    checks,
    add(name, ok, detail = "") { checks.push({ name, ok: Boolean(ok), detail: String(detail) }); return Boolean(ok); },
    get failed() { return checks.filter(({ ok }) => !ok).length; },
  };
}

// What one price transaction holds. The issuer's instruction data is 8 bytes of Anchor tag, a u32 length and the
// input it passes to the Chainlink verifier. That verifier's instruction, nested under the issuer's, carries the same
// bytes after its own tag, and its Program return is the 288-byte report of nine 32-byte words the verifier decoded:
// the feed ID, the time the report is valid from, the time of its observation, three words, the price, and two more.
// The settlement instruction nests one more call, the issuer's Anchor self-call that records the MarketResolved event:
// its data is the event's discriminators, a version byte, the market, its opening time, the payout direction in basis
// points, the slot and the time of the resolution, 139 bytes in all.
function issuerCall(transaction, instruction, market, boundary) {
  const { message } = transaction.transaction;
  const { meta } = transaction;
  const logs = meta.logMessages ?? [];
  const calls = message.instructions.filter(entry => entry.programId === ISSUER);
  const call = calls[0];
  const data = call ? base58Decode(call.data) : Buffer.alloc(0);
  const nestedGroups = call ? (meta.innerInstructions ?? []).filter(group => group.index === message.instructions.indexOf(call)) : [];
  const nested = nestedGroups.flatMap(group => group.instructions.filter(entry => entry.programId === CHAINLINK_VERIFIER));
  const selfCalls = nestedGroups.flatMap(group => group.instructions.filter(entry => entry.programId === ISSUER));
  const event = selfCalls[0] ? base58Decode(selfCalls[0].data) : Buffer.alloc(0);
  const verified = nested[0] ? base58Decode(nested[0].data) : Buffer.alloc(0);
  const prefix = `Program return: ${CHAINLINK_VERIFIER} `;
  const returns = logs.filter(line => line.startsWith(prefix));
  const returned = returns[0] ? Buffer.from(returns[0].slice(prefix.length), "base64") : Buffer.alloc(0);
  const issuerReturns = logs.filter(line => line.startsWith(`Program return: ${ISSUER} `));
  const returnedByIssuer = issuerReturns[0] ? Buffer.from(issuerReturns[0].slice(`Program return: ${ISSUER} `.length), "base64") : Buffer.alloc(0);
  // The transaction's own return data is what the last program set: here the verifier's report.
  const returnData = meta.returnData?.programId === CHAINLINK_VERIFIER ? Buffer.from(meta.returnData.data[0], "base64") : Buffer.alloc(0);
  const observedAt = word(returned, 2);
  return {
    oneCall: calls.length === 1,
    tag: data.subarray(0, 8).equals(anchorTag(instruction)),
    instructionNames: logs.filter(line => line.startsWith("Program log: Instruction: ")).map(line => line.slice("Program log: Instruction: ".length)),
    accounts: call?.accounts.slice(0, 4) ?? [],
    marketIsSecondAccount: call?.accounts[1] === market,
    inputLength: data.length >= 12 ? data.readUInt32LE(8) : NaN,
    inputBytes: Math.max(0, data.length - 12),
    inputHoldsTheFeed: data.subarray(12).includes(Buffer.from(BTC_USD_FEED, "hex")),
    oneVerifierCall: nested.length === 1,
    verifyTag: verified.subarray(0, 8).equals(anchorTag("global:verify")),
    verifierReceivedTheInput: verified.length === data.length && verified.subarray(8).equals(data.subarray(8)),
    verifierSucceeded: logs.includes(`Program ${CHAINLINK_VERIFIER} success`),
    oneReturn: returns.length === 1,
    returned,
    oneIssuerReturn: issuerReturns.length === 1,
    issuerReturnedTheReport: returnedByIssuer.length > 0 && returnedByIssuer.equals(returned),
    returnDataIsTheReport: returnData.length > 0 && returnData.equals(returned),
    selfCalls: selfCalls.length,
    eventIsMarketResolved: event.subarray(8, 16).equals(anchorTag("event:MarketResolved")),
    event: event.length === 139 && event[16] === 1 ? {
      market: base58Encode(event.subarray(17, 49)), opensAt: event.readBigUInt64LE(49), upBps: event.readUInt16LE(57),
      slot: event.readBigUInt64LE(59), resolvedAt: event.readBigUInt64LE(67),
    } : undefined,
    feed: returned.subarray(0, 32).toString("hex"),
    validFrom: word(returned, 1),
    observedAt,
    coversBoundary: word(returned, 1) <= BigInt(boundary) && BigInt(boundary) <= observedAt && observedAt <= BigInt(transaction.blockTime),
    price: signed(word(returned, 6)),
    otherWords: [3, 4, 5, 7, 8].map(index => word(returned, index).toString()),
  };
}

async function checkJupiter(row, checks) {
  const { opensAt, jupiter } = row;
  const closesAt = opensAt + 900;
  const info = await solana("getAccountInfo", [jupiter.market, { commitment: "finalized", encoding: "base64" }]);
  const account = {};
  const transactions = {};
  if (!checks.add("the market account exists", info?.value, "getAccountInfo returned null")) return { account, transactions };
  const data = Buffer.from(info.value.data[0], "base64");
  Object.assign(account, {
    readSlot: info.context.slot, owner: info.value.owner, space: info.value.space, dataLength: data.length,
    discriminator: data.subarray(0, 8).toString("hex"), version: data[8],
    opensAt: data.readBigUInt64LE(9), closesAt: data.readBigUInt64LE(62), feed: data.subarray(22, 54).toString("hex"),
    open: signed(BigInt(`0x${data.subarray(70, 86).reverse().toString("hex")}`)),
    close: signed(BigInt(`0x${data.subarray(86, 102).reverse().toString("hex")}`)),
    upBps: data.readUInt16LE(592), settledSlot: data.readBigUInt64LE(594),
  });
  checks.add("owned by the issuer program", account.owner === ISSUER, account.owner);
  checks.add("676 bytes of the market layout, version 1", account.space === 676 && data.length === 676 && account.discriminator === MARKET_DISCRIMINATOR && data[8] === 1,
    `${account.space} / ${data.length} / ${account.discriminator} / ${data[8]}`);
  checks.add("the account's window is the row's", account.opensAt === BigInt(opensAt) && account.closesAt === BigInt(closesAt), `${account.opensAt} / ${account.closesAt}`);
  checks.add("the account's feed is Chainlink BTC/USD spot", account.feed === BTC_USD_FEED, account.feed);
  checks.add("settled in a slot that the read's slot follows", account.settledSlot > 0n && BigInt(account.readSlot) >= account.settledSlot,
    `${account.settledSlot} in read slot ${account.readSlot}`);
  checks.add("the account's payout direction is the row's outcome", account.upBps === (jupiter.outcome === "UP" ? 10_000 : 0), `${account.upBps} bps for ${jupiter.outcome}`);
  for (const [kind, signature, instruction, boundary] of [
    ["opening", jupiter.openingTransaction, "global:update_market_with_chainlink", opensAt],
    ["settlement", jupiter.settlementTransaction, "global:resolve_market_with_chainlink", closesAt],
  ]) {
    const transaction = await solana("getTransaction", [signature, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
    if (!checks.add(`the ${kind} transaction exists`, transaction, "getTransaction returned null")) continue;
    const facts = transactions[kind] = { slot: transaction.slot, blockTime: transaction.blockTime, blockTimeIso: iso(transaction.blockTime), err: transaction.meta.err };
    checks.add(`the ${kind} transaction succeeded and carries its signature`, transaction.meta.err === null && transaction.transaction.signatures[0] === signature, `${transaction.meta.err}`);
    checks.add(kind === "opening" ? "the opening transaction ran inside the window" : "the settlement transaction ran at or after the close",
      kind === "opening" ? transaction.blockTime >= opensAt && transaction.blockTime <= closesAt : transaction.blockTime >= closesAt, iso(transaction.blockTime));
    checks.add(kind === "settlement" ? "the settlement transaction is the account's settlement slot" : "the opening transaction precedes the settlement slot",
      kind === "settlement" ? BigInt(transaction.slot) === account.settledSlot : BigInt(transaction.slot) < account.settledSlot, `${transaction.slot}`);
    const call = issuerCall(transaction, instruction, jupiter.market, boundary);
    Object.assign(facts, { instructionNames: call.instructionNames, accounts: call.accounts, inputBytes: call.inputBytes, inputHoldsTheFeed: call.inputHoldsTheFeed,
      reportLength: call.returned.length, feed: call.feed, validFrom: call.validFrom, validFromIso: iso(call.validFrom), observedAt: call.observedAt,
      observedAtIso: iso(call.observedAt), price: call.price, priceUsd: usd(call.price), reportWords: [3, 4, 5, 7, 8].map((index, position) => [index, call.otherWords[position]]) });
    checks.add(`one issuer instruction, the ${kind} one, for this market`, call.oneCall && call.tag && call.marketIsSecondAccount,
      `${call.instructionNames} ${call.accounts.slice(0, 2).join(" ")}`);
    checks.add("the instruction carries its verifier input whole", call.inputLength === call.inputBytes, `${call.inputLength} of ${call.inputBytes} bytes`);
    checks.add("the Chainlink verifier received that input, succeeded and returned one 288-byte report",
      call.oneVerifierCall && call.verifyTag && call.verifierReceivedTheInput && call.verifierSucceeded && call.oneReturn && call.returned.length === 288 && call.inputHoldsTheFeed,
      `${call.verifyTag} ${call.verifierReceivedTheInput} ${call.instructionNames}`);
    Object.assign(facts, { issuerReturn: call.issuerReturnedTheReport, returnData: call.returnDataIsTheReport, selfCalls: call.selfCalls,
      event: call.event ? { ...call.event, resolvedAtIso: iso(call.event.resolvedAt) } : undefined });
    if (kind === "opening") {
      checks.add("the issuer program returned the same report, which is the transaction's return data",
        call.oneIssuerReturn && call.issuerReturnedTheReport && call.returnDataIsTheReport, `${call.returned.length} bytes`);
    } else {
      checks.add("the issuer's self-call inside the settlement instruction records this market, its window and the row's payout direction",
        call.selfCalls === 1 && call.eventIsMarketResolved && call.event?.market === jupiter.market && call.event.opensAt === BigInt(opensAt) &&
        call.event.upBps === (jupiter.outcome === "UP" ? 10_000 : 0) && call.event.slot === BigInt(transaction.slot),
        call.event ? `${call.event.market} ${call.event.opensAt} ${call.event.upBps} bps in slot ${call.event.slot} at ${iso(call.event.resolvedAt)}` : "no event");
    }
    checks.add(`the report is BTC/USD and covers the ${kind} boundary`, call.feed === BTC_USD_FEED && call.coversBoundary, `${call.validFromIso} / ${call.observedAtIso}`);
    checks.add("the price is between $1,000 and $10,000,000", call.price > 1_000n * 10n ** 18n && call.price < 10_000_000n * 10n ** 18n, usd(call.price));
    checks.add(`the account's ${kind} price is the report's`, (kind === "opening" ? account.open : account.close) === call.price, usd(call.price));
  }
  if (transactions.opening?.price !== undefined && transactions.settlement?.price !== undefined) {
    const outcome = transactions.settlement.price >= transactions.opening.price ? "UP" : "DOWN";
    checks.add("the two reports' prices give the row's outcome", outcome === jupiter.outcome, `${usd(transactions.opening.price)} → ${usd(transactions.settlement.price)} = ${outcome}`);
  }
  return { account, transactions };
}

// ChainlinkReporterModule.computeQuestionId: keccak256 of abi.encode("CHAINLINK_CANDLE", asset, 900 seconds, opening time).
export function questionId(opensAt) {
  const input = Buffer.alloc(128);
  input.write("CHAINLINK_CANDLE");
  input.write(REPORTER_ASSET, 32, "hex");
  input.writeBigUInt64BE(900n, 88);
  input.writeBigUInt64BE(BigInt(opensAt), 120);
  return `0x${keccak256(input).toString("hex")}`;
}

const outcomeOf = up => up === SHARE ? "UP" : up === 0n ? "DOWN" : `unknown (${up})`;
const logsFrom = (receipt, address, topic) => receipt.logs.filter(log => !log.removed && log.address.toLowerCase() === address && log.topics[0] === topic);

async function checkPolymarket(row, checks) {
  const { opensAt, polymarket } = row;
  const facts = { receipts: {} };
  const receipts = {};
  for (const [kind, hash] of [["report", polymarket.reportTransaction], ["payout", polymarket.settlementTransaction]]) {
    const receipt = await polygon("eth_getTransactionReceipt", [hash]);
    if (!checks.add(`the ${kind} transaction exists`, receipt, "eth_getTransactionReceipt returned null")) continue;
    receipts[kind] = receipt;
    facts.receipts[kind] = { hash, status: receipt.status, blockNumber: BigInt(receipt.blockNumber), blockHash: receipt.blockHash, logs: receipt.logs.length, from: receipt.from, to: receipt.to };
    checks.add(`the ${kind} transaction succeeded and carries its hash`, receipt.status === "0x1" && receipt.transactionHash.toLowerCase() === hash, `status ${receipt.status}`);
  }
  const { report, payout } = receipts;
  if (!report || !payout) return facts;

  // The condition's report by the Chainlink reporter, and its resolution by the binary module.
  const reports = logsFrom(report, CHAINLINK_REPORTER, REPORT_TOPIC);
  const resolutions = logsFrom(payout, BINARY_MODULE, RESOLUTION_TOPIC);
  const matching = reports.filter(log => log.topics[1] === polymarket.condition);
  const resolving = resolutions.filter(log => log.topics[1] === polymarket.condition);
  checks.add("one report of this condition by the Chainlink reporter", matching.length === 1, `${matching.length} of ${reports.length} reports in the transaction`);
  checks.add("one resolution of this condition by the binary module", resolving.length === 1, `${resolving.length} of ${resolutions.length} resolutions in the transaction`);
  if (!matching[0] || !resolving[0]) return facts;
  const [reportOpen, reportClose, reportUp] = words(matching[0].data);
  const [offset, count, up, down] = words(resolving[0].data);
  const question = questionId(opensAt);
  Object.assign(facts, {
    question, loggedQuestion: matching[0].topics[2],
    reportLogIndex: BigInt(matching[0].logIndex), resolutionLogIndex: BigInt(resolving[0].logIndex),
    reportOpen, reportClose, reportOpenUsd: usd(reportOpen), reportCloseUsd: usd(reportClose), reportUp, reportDown: SHARE - reportUp,
    resolutionOffset: offset, resolutionCount: count, up, down,
    fromReportPrices: reportClose >= reportOpen ? "UP" : "DOWN", fromReportPayout: outcomeOf(reportUp), fromResolution: outcomeOf(up),
  });
  checks.add("the report's question ID is the one derived for this window", facts.loggedQuestion === question, `${facts.loggedQuestion} / ${question}`);
  checks.add("the report's two prices give the row's outcome", facts.fromReportPrices === polymarket.outcome, `${facts.reportOpenUsd} → ${facts.reportCloseUsd} = ${facts.fromReportPrices}`);
  checks.add("the report's payout vector gives the row's outcome", facts.fromReportPayout === polymarket.outcome, `UP ${reportUp} / DOWN ${facts.reportDown}`);
  checks.add("the resolution is a two-outcome payout vector that gives the row's outcome",
    offset === 32n && count === 2n && up + down === SHARE && facts.fromResolution === polymarket.outcome, `UP ${up} / DOWN ${down}`);
  checks.add("the resolution pays what the report said", up === reportUp && down === SHARE - reportUp, `${up} / ${down}`);
  checks.add("the payout follows the report within 128 blocks",
    facts.receipts.report.blockNumber <= facts.receipts.payout.blockNumber && facts.receipts.payout.blockNumber - facts.receipts.report.blockNumber <= 128n,
    `${facts.receipts.report.blockNumber} → ${facts.receipts.payout.blockNumber}`);

  // The reporter's own record of the condition: asset, duration, start and end.
  const record = words(await polygon("eth_call", [{ to: CHAINLINK_REPORTER, data: `0x310e8bae${polymarket.condition.slice(2)}` }, "finalized"]));
  facts.reporterRecord = record;
  checks.add("the reporter's record of the condition is this window of 900 seconds", record.length === 4 && record[0] === BigInt(`0x${REPORTER_ASSET}`) &&
    record[1] === 900n && record[2] === BigInt(opensAt) && record[3] === BigInt(opensAt + 900), record.join(" "));

  // Both receipts sit in canonical blocks at or below the finalized head.
  for (const kind of ["report", "payout"]) {
    const { blockNumber, blockHash, hash } = facts.receipts[kind];
    const block = await polygon("eth_getBlockByNumber", [`0x${blockNumber.toString(16)}`, false]);
    checks.add(`the ${kind} receipt's block is canonical and holds the transaction`,
      block !== null && block.hash.toLowerCase() === blockHash.toLowerCase() && block.transactions.some(transaction => transaction.toLowerCase() === hash),
      `${blockNumber} ${block?.hash}`);
  }
  const finalized = await polygon("eth_getBlockByNumber", ["finalized", false]);
  facts.finalizedHead = BigInt(finalized.number);
  checks.add("both blocks are at or below the finalized head",
    facts.finalizedHead >= facts.receipts.report.blockNumber && facts.finalizedHead >= facts.receipts.payout.blockNumber, `${facts.finalizedHead}`);

  // The binary module's answer for the condition, and the catalog listing.
  facts.binaryModuleAnswer = await polygon("eth_call", [{ to: BINARY_MODULE, data: `0x8b005065${polymarket.condition.slice(2)}` }, "finalized"]);
  const listing = await http(`https://gamma-api.polymarket.com/markets/slug/btc-updown-15m-${opensAt}`);
  const listed = field => { try { return typeof field === "string" ? JSON.parse(field) : field; } catch { return undefined; } };
  const prices = listed(listing?.outcomePrices);
  const named = listed(listing?.outcomes);
  const winner = Array.isArray(prices) && Array.isArray(named) && prices.length === 2 && named.length === 2 ? named[prices.indexOf("1")] : undefined;
  facts.catalog = { conditionId: listing?.conditionId, eventStartTime: listing?.eventStartTime, endDate: listing?.endDate, outcomes: named, outcomePrices: prices, resolvedBy: listing?.resolvedBy };
  checks.add("the catalog lists this condition for the window", listing?.conditionId === polymarket.condition &&
    Date.parse(listing?.eventStartTime) === opensAt * 1_000 && Date.parse(listing?.endDate) === (opensAt + 900) * 1_000,
    `${listing?.conditionId} ${listing?.eventStartTime} ${listing?.endDate}`);
  checks.add("the catalog's outcome prices name the row's outcome", typeof winner === "string" && winner.toUpperCase() === polymarket.outcome, `${named} ${prices}`);
  return facts;
}

export async function checkRow(row) {
  const checks = makeChecks();
  const clock = seconds => new Date(seconds * 1_000).toISOString().slice(11, 16);
  const window = `${clock(row.opensAt)}–${clock(row.opensAt + 900)}`;
  note(`window ${window} UTC`);
  const jupiter = await checkJupiter(row, checks);
  const polymarket = await checkPolymarket(row, checks);
  return { window, opensAt: row.opensAt, retried: row.retried, journal: { jupiter: row.jupiter.outcome, polymarket: row.polymarket.outcome },
    jupiter, polymarket, failed: checks.failed, checks: checks.checks };
}

// The accounts of the listing, each known by its first 64 bytes, in groups of one market family. A market of a Chainlink
// stream names the stream in bytes 22–54 and keeps its opening time at bytes 9–17: in seconds for the 15-minute rounds,
// in units of 10⁻⁴ s for the 5-minute ones. The other family on the listing keeps an 8-byte key at 22–30, and its
// opening and closing times in seconds at 30 and 38; its number at 9–17 is not a Unix time.
export function summarizeListing(value) {
  const groups = new Map();
  for (const { pubkey, account } of value) {
    const data = Buffer.from(account.data[0], "base64");
    const stream = data[22] === 0;
    const key = data.subarray(22, stream ? 54 : 30).toString("hex");
    const raw = data.readBigUInt64LE(9);
    // A Unix time in seconds is below 10¹² today; the same time in units of 10⁻⁴ s is above it.
    const unit = !stream ? "seconds" : raw >= 10n ** 12n ? "0.0001 s" : "s";
    const id = `${key}|${unit}`;
    if (!groups.has(id)) groups.set(id, { key, family: stream ? "stream" : "key", unit, accounts: [], spaces: new Set(), owners: new Set(), versions: new Set() });
    const group = groups.get(id);
    group.accounts.push({ pubkey, raw, opened: stream ? raw : data.readBigUInt64LE(30), closed: stream ? undefined : data.readBigUInt64LE(38) });
    group.spaces.add(account.space);
    group.owners.add(account.owner);
    group.versions.add(data[8]);
  }
  // The opening time as a UTC instant; a time in units of 10⁻⁴ s keeps its fraction of a second.
  const describe = ({ pubkey, raw, opened }, unit) => {
    const [seconds, fraction] = unit === "0.0001 s" ? [opened / 10_000n, opened % 10_000n] : [opened, 0n];
    const digits = fraction.toString().padStart(4, "0").replace(/0+$/, "");
    return { account: pubkey, numberAtBytes9To17: raw.toString(),
      openedAt: `${iso(seconds).replace(".000Z", "")}${digits ? `.${digits}` : ""}Z` };
  };
  return [...groups.values()].map(group => {
    const sorted = [...group.accounts].sort((first, second) => first.opened < second.opened ? -1 : first.opened > second.opened ? 1 : 0);
    // Whether the whole seconds of the opening times fall on the grid of a 15-minute or of a 5-minute series.
    const secondsOf = entry => group.unit === "0.0001 s" ? entry.opened / 10_000n : entry.opened;
    const step = group.unit === "s" ? 900n : 300n;
    return {
      key: group.key, family: group.family, unit: group.unit, accounts: sorted.length,
      spaces: [...group.spaces], owners: [...group.owners], versions: [...group.versions],
      newest: describe(sorted.at(-1), group.unit), oldest: describe(sorted[0], group.unit),
      onTheSeriesGrid: sorted.filter(entry => secondsOf(entry) % step === 0n).length,
      distinctOpeningTimes: new Set(sorted.map(entry => entry.opened)).size,
      fractionsOfASecond: [...new Set(sorted.filter(() => group.unit === "0.0001 s").map(entry => (entry.opened % 10_000n).toString()))],
      durations: [...new Set(sorted.map(entry => entry.closed === undefined ? null : (entry.closed - entry.opened).toString()))],
    };
  });
}

async function main() {
  const { positional, values } = parseArgs(process.argv.slice(2), { value: ["--journal", "--out"] });
  const [mode] = positional;
  if (!["rows", "list"].includes(mode) || positional.length !== 1 || (mode === "list" && values["--journal"])) {
    console.error("Usage: node scripts/evidence/cross-check-windows-2026-12-05.mjs <rows|list> [--journal <file>] [--out <file>]");
    process.exit(2);
  }
  const out = values["--out"] ? resolve(values["--out"]) : undefined;
  const startedAt = new Date();
  if (mode === "rows") {
    const journal = JSON.parse(await readFile(resolve(root, values["--journal"] ?? "app/evidence/btc-windows-2026-12-05.json"), "utf8"));
    const results = [];
    for (const row of journal) results.push(await checkRow(row));
    for (const { window, journal: outcomes, failed, checks, jupiter, polymarket } of results) {
      console.log(`\n${window} UTC · Jupiter ${outcomes.jupiter} · Polymarket ${outcomes.polymarket} · ${checks.length - failed} of ${checks.length} comparisons hold`);
      const { account, transactions } = jupiter;
      const time = seconds => seconds === undefined ? "?" : iso(seconds).slice(11, 19);
      console.log(`  Jupiter: account ${account.upBps ?? "?"} bps for UP, settled in slot ${account.settledSlot ?? "?"}; ` +
        `opening ${transactions.opening?.priceUsd ?? "?"} in slot ${transactions.opening?.slot ?? "?"} at ${time(transactions.opening?.blockTime)}, ` +
        `settlement ${transactions.settlement?.priceUsd ?? "?"} in slot ${transactions.settlement?.slot ?? "?"} at ${time(transactions.settlement?.blockTime)}`);
      console.log(`  Polymarket: report ${polymarket.reportOpenUsd ?? "?"} → ${polymarket.reportCloseUsd ?? "?"}, UP ${polymarket.reportUp ?? "?"} / DOWN ${polymarket.reportDown ?? "?"} ` +
        `in block ${polymarket.receipts.report?.blockNumber ?? "?"}; resolution UP ${polymarket.up ?? "?"} / DOWN ${polymarket.down ?? "?"} in block ${polymarket.receipts.payout?.blockNumber ?? "?"}; ` +
        `finalized head ${polymarket.finalizedHead ?? "?"}; the catalog's prices ${JSON.stringify(polymarket.catalog?.outcomePrices)}`);
      for (const { name, detail } of checks.filter(({ ok }) => !ok)) console.log(`  FAILED ${name}: ${detail}`);
    }
    const failed = results.reduce((sum, { failed }) => sum + failed, 0);
    const comparisons = results.reduce((sum, { checks }) => sum + checks.length, 0);
    console.log(`\n${results.length} rows, ${comparisons} comparisons, ${failed} failed. Read from ${startedAt.toISOString()} to ${new Date().toISOString()}.`);
    if (out) await writeFile(out, toJson({ readAt: startedAt.toISOString(), results }));
    process.exit(failed ? 1 : 0);
  }
  // One listing read. Its time is taken when the request leaves.
  const readAt = new Date();
  const listing = await solana("getProgramAccounts", [ISSUER, { commitment: "finalized", encoding: "base64", withContext: true,
    dataSlice: { offset: 0, length: 64 }, filters: [{ dataSize: 676 }, { memcmp: { offset: 0, bytes: base58Encode(Buffer.from(MARKET_DISCRIMINATOR, "hex")), encoding: "base58" } }] }]);
  const groups = summarizeListing(listing.value);
  const catalog = await http(CATALOG_URL);
  const summary = { readAt: readAt.toISOString(), answeredAt: new Date().toISOString(), contextSlot: listing.context.slot, accountCount: listing.value.length, groups,
    // Every account with its feed and opening time, so the read can be analysed later without another one.
    accounts: listing.value.map(({ pubkey, account }) => {
      const data = Buffer.from(account.data[0], "base64");
      return { account: pubkey, bytes22To54: data.subarray(22, 54).toString("hex"), numberAtBytes9To17: data.readBigUInt64LE(9).toString() };
    }),
    catalog: { url: CATALOG_URL, events: Array.isArray(catalog?.data) ? catalog.data.length : null, body: catalog } };
  for (const group of groups) {
    console.log(`${group.family === "stream" ? "stream" : "key"} ${group.key}: ${group.accounts} accounts, opening times in ${group.unit}, ` +
      `newest ${group.newest.openedAt} (${group.newest.account}), oldest ${group.oldest.openedAt}, ${group.onTheSeriesGrid} of ${group.accounts} on a ` +
      `${group.unit === "s" ? 900 : 300}-second grid, ${group.distinctOpeningTimes} distinct opening times` +
      `${group.durations.length ? `, durations ${group.durations.join(" and ")} s` : ""}; versions ${group.versions}, spaces ${group.spaces}, owners ${group.owners}`);
  }
  console.log(`\nread at ${summary.readAt}, answered at ${summary.answeredAt}, finalized slot ${summary.contextSlot}, ${summary.accountCount} accounts; Jupiter's live catalog lists ${summary.catalog.events} events`);
  if (out) await writeFile(out, toJson(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`${new Date().toISOString()} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); process.exit(1); });
}
