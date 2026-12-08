import {
  address, createSolanaRpc, getAddressDecoder, getBase58Decoder, getBase58Encoder,
  isAddress, isSignature, type Address, type Signature, type Base58EncodedBytes,
} from "@solana/kit";
import { fromRpc, readPolymarket, requireProof, solanaRpcs } from "./forecast-market";
import { ReviewError } from "./review-error";

const program = address("prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM");
const operator = address("DDucv2DeUsTsg1rfAcWAnUSUVpqfdHEzxX66ARB2JYVg");
const eventAuthority = "3szuQmavzLtzPitk9LbuUtcRd6W3299f7zNGNKD5vK82";
const cash = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const initialize = "2323bdc19b30aacb";
const determineOutcome = "1871166631956d52";
const updateMetadata = "aab62bef614ee1ba";
const btcTwapFeed = Buffer.from("0002ee6757e8822c00d273bc340fc24c9cafe123a4ff2ea1dbdb31944bc7d95f", "hex");
// World records this feed with 11 decimals. The comparison represents prices with 18.
export const worldPriceStep = 10n ** 7n;
const duration = 900;
const base58 = getBase58Decoder();
const decodeInstruction = getBase58Encoder();
const decodeAddress = getAddressDecoder();
const indexes = [createSolanaRpc("https://api.mainnet-beta.solana.com"), createSolanaRpc("https://api.mainnet.solana.com")];
const rpcs = [indexes[0], solanaRpcs[0], indexes[1]];
const request = () => ({ abortSignal: AbortSignal.timeout(4_000) });
const memcmp = (offset: bigint, bytes: string) => ({ memcmp: { offset, bytes: bytes as Base58EncodedBytes, encoding: "base58" as const } });

export type WorldWindow = { market: Address; opening: Signature; opensAt: number; closesAt: number };

// The kit's `isSignature` throws on a letter outside base 58 instead of answering false; that library error would
// reach the page as a temporary outage with a retry that can never succeed.
function isWorldSignature(value: unknown): value is Signature {
  if (typeof value !== "string") return false;
  try {
    return isSignature(value);
  } catch {
    return false;
  }
}

// The records a card link pins. Each one is kept on its own, so that a link which pins one record stays the same card.
export type WorldPinnedRecords = { settlement?: string; report?: string; payout?: string };

export function worldComparisonPath(window: WorldWindow, condition: string, records?: WorldPinnedRecords) {
  const params = new URLSearchParams({ world: window.market, opening: window.opening, window: String(window.opensAt), condition });
  for (const name of ["settlement", "report", "payout"] as const) {
    if (records?.[name]) params.set(name, records[name]);
  }
  return `/compare/world?${params}`;
}

export function parseWorldWindow(market: unknown, opening: unknown, start: unknown): WorldWindow {
  requireProof(typeof market === "string" && isAddress(market) && isWorldSignature(opening) &&
    typeof start === "string" && /^\d{10}$/.test(start) && Number(start) % duration === 0, "The World market link is incomplete.");
  const opensAt = Number(start);
  return { market, opening, opensAt, closesAt: opensAt + duration };
}

function readTransaction(id: Signature) {
  return fromRpc(rpcs, async rpc => {
    const tx = await rpc.getTransaction(id, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }).send(request());
    if (tx && (tx.transaction?.signatures?.[0] !== id || !tx.meta || typeof tx.blockTime !== "bigint" ||
      typeof tx.slot !== "bigint" ||
      tx.meta.err === undefined || !Array.isArray(tx.transaction?.message?.instructions) ||
      !Array.isArray(tx.transaction?.message?.accountKeys))) {
      throw new ReviewError(503, "The finalized World transaction data is incomplete.");
    }
    return tx;
  }, "Solana", tx => tx === null, { hedgeMs: 800 });
}

type WorldTransaction = NonNullable<Awaited<ReturnType<typeof readTransaction>>>;

function callsFor(tx: WorldTransaction, tag: string) {
  return tx.transaction.message.instructions.flatMap((ix, index) => {
    if (ix.programId !== program || !("data" in ix) || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(ix.data)) return [];
    const data = Buffer.from(decodeInstruction.encode(ix.data));
    return data.subarray(0, 8).toString("hex") === tag ? [{ accounts: ix.accounts, data, index }] : [];
  });
}

function operatorSigned(tx: WorldTransaction) {
  return tx.transaction.message.accountKeys.some(key => key.pubkey === operator && key.signer);
}

// The operator's metadata update immediately precedes the payout in the same finalized transaction.
function recordedPrices(tx: WorldTransaction, payout: ReturnType<typeof callsFor>[number], window: WorldWindow) {
  const [record, duplicate] = callsFor(tx, updateMetadata).filter(call => call.accounts[1] === window.market);
  if (!record || duplicate || record.index !== payout.index - 1 || record.accounts.length !== payout.accounts.length ||
    record.accounts.some((account, index) => account !== payout.accounts[index])) return;

  const { data } = record;
  if (data.length !== 104 || data.readUInt16LE(8) !== 1 || !data.subarray(10, 42).equals(btcTwapFeed) ||
    data.readBigUInt64LE(42) !== BigInt(window.opensAt) * 1_000n || data.readBigUInt64LE(50) !== BigInt(window.closesAt) * 1_000n ||
    data[58] !== 1 || data[67] !== 1 || data.subarray(76).some(byte => byte !== 0)) return;

  const open = data.readBigInt64LE(59);
  const close = data.readBigInt64LE(68);
  if (open <= 0n || close <= 0n) return;
  return { open: open * worldPriceStep, close: close * worldPriceStep, outcome: close >= open ? "UP" as const : "DOWN" as const };
}

export async function verifyWorldOpening(window: WorldWindow) {
  const tx = await readTransaction(window.opening);
  if (!tx) throw new ReviewError(503, "The finalized World market creation is temporarily unavailable.");
  const calls = callsFor(tx, initialize).filter(call => call.accounts[2] === window.market);
  const call = calls[0];
  requireProof(tx.meta?.err === null && tx.blockTime! < BigInt(window.closesAt) && operatorSigned(tx) && calls.length === 1 &&
    call.accounts.length === 11 && call.accounts[0] === operator && call.accounts[1] === cash &&
    call.accounts[7] === token2022 && call.accounts[8] === token2022 && call.accounts[9] === eventAuthority && call.accounts[10] === program,
  "This transaction did not create the specified World market.");
  // The live BTC initializer binds the exact UTC window and both outcome mints. The account itself can close after payout.
  const { data } = call;
  requireProof(data.length >= 112 && data.readBigUInt64LE(50) === BigInt(window.opensAt) * 1_000n &&
    data.readBigUInt64LE(58) === BigInt(window.closesAt) * 1_000n, "The World market does not match this BTC window.");
  let offset = 112;
  for (const expected of ["BTC Up", "BTC-UP", `https://m.world.xyz/${call.accounts[3]}`,
    "BTC Down", "BTC-DN", `https://m.world.xyz/${call.accounts[4]}`]) {
    const bytes = Buffer.from(expected);
    requireProof(offset + 4 + bytes.length <= data.length && data.readUInt32LE(offset) === bytes.length &&
      data.subarray(offset + 4, offset + 4 + bytes.length).equals(bytes), "The World initializer does not identify the two BTC outcomes.");
    offset += 4 + bytes.length;
  }
  return { slot: tx.slot, yesMint: call.accounts[3], noMint: call.accounts[4] };
}

function history(market: Address, before?: Signature) {
  return fromRpc(rpcs, rpc => rpc.getSignaturesForAddress(market,
    { commitment: "finalized", limit: 1_000, before }).send(request()), "Solana", rows => rows.length === 0, { hedgeMs: 800 });
}

export async function discoverWorldPair(opensAt: number) {
  const closesAt = opensAt + duration;
  const times = Buffer.alloc(16);
  times.writeBigUInt64LE(BigInt(opensAt) * 1_000n);
  times.writeBigUInt64LE(BigInt(closesAt) * 1_000n, 8);
  const accounts = await fromRpc(indexes, rpc => rpc.getProgramAccounts(program, {
    commitment: "finalized", encoding: "base64", dataSlice: { offset: 72, length: 64 },
    filters: [ { dataSize: 320n }, memcmp(0n, base58.decode(Buffer.from("dbbed53700e3c69a", "hex"))),
      memcmp(8n, operator), memcmp(40n, cash), memcmp(258n, base58.decode(times)) ],
  }).send(request()), "Solana", rows => rows.length === 0, { hedgeMs: 800 });
  if (!accounts.length) return;
  requireProof(accounts.length <= 16, "The World market listing is ambiguous for this window.");
  const candidates = accounts.map(({ account, pubkey }) => {
    const data = Buffer.from(account.data[0], "base64");
    requireProof(account.owner === program && data.length === 64, "The World market listing did not include complete market accounts.");
    return { market: pubkey, yes: decodeAddress.decode(data, 0), no: decodeAddress.decode(data, 32) };
  });
  const mints = await fromRpc(rpcs, rpc => rpc.getMultipleAccounts(candidates.map(candidate => candidate.yes),
    { commitment: "finalized", encoding: "jsonParsed" }).send(request()), "Solana",
  value => value.value.length !== candidates.length || value.value.some(mint => !mint), { hedgeMs: 800 });
  const btc = candidates.filter((candidate, index) => {
    const mint = mints.value[index];
    if (mint?.owner !== token2022 || !("parsed" in mint.data)) throw new ReviewError(503, "The World outcome mints are temporarily unavailable.");
    const info = mint.data.parsed.info as { mintAuthority?: string; decimals?: bigint | number;
      extensions?: { extension: string; state: { symbol?: string; mint?: string; updateAuthority?: string } }[] };
    const metadata = info.extensions?.find(extension => extension.extension === "tokenMetadata")?.state;
    requireProof(info.mintAuthority === candidate.market && Number(info.decimals) === 6 && typeof metadata?.symbol === "string" &&
      metadata.mint === candidate.yes && metadata.updateAuthority === candidate.market, "The World outcome mint could not be tied to its market.");
    return metadata.symbol === "BTC-UP";
  });
  requireProof(btc.length <= 1, "More than one World BTC market matches this window.");
  const selected = btc[0];
  if (!selected) return;
  let rows = await history(selected.market);
  if (rows.length === 1_000) rows = await history(selected.market, rows.at(-1)?.signature);
  const first = rows.at(-1);
  if (!first || rows.length === 1_000 || first.err !== null) return;
  const window = { market: selected.market, opening: first.signature, opensAt, closesAt };
  const [identity, polymarket] = await Promise.all([verifyWorldOpening(window), readPolymarket(opensAt)]);
  requireProof(identity.yesMint === selected.yes && identity.noMint === selected.no, "The World mint pair disagrees with its creation transaction.");
  return { window, polymarket };
}

export async function verifyWorldPayout(window: WorldWindow, openingSlot: bigint, pinned?: string) {
  async function check(id: Signature) {
    const tx = await readTransaction(id);
    if (!tx) throw new ReviewError(503, "The finalized World settlement transaction is temporarily unavailable.");
    const calls = callsFor(tx, determineOutcome).filter(call => call.accounts[1] === window.market);
    if (!calls.length && pinned === undefined) return null;
    const call = calls[0];
    requireProof(calls.length === 1 && tx.meta?.err === null && tx.slot > openingSlot && tx.blockTime! >= BigInt(window.closesAt) &&
      operatorSigned(tx) && call.accounts.length === 4 && call.accounts[0] === operator && call.accounts[2] === eventAuthority &&
      call.accounts[3] === program && call.data.length === 10, "This transaction is not the finalized settlement for this World market.");
    const upBps = call.data.readUInt16LE(8);
    requireProof(upBps <= 10_000, "The World settlement has an invalid payout ratio.");
    const outcome = upBps === 10_000 ? "UP" as const : upBps === 0 ? "DOWN" as const : undefined;
    const prices = recordedPrices(tx, call, window);
    return { signature: id, upBps, outcome, ...(prices && { prices }) };
  }

  if (pinned !== undefined) {
    requireProof(isWorldSignature(pinned), "Enter a valid World settlement transaction signature.");
    return check(pinned);
  }
  const rows = await history(window.market);
  const candidates = rows.filter(row => row.err === null && row.blockTime != null && row.blockTime >= BigInt(window.closesAt)).reverse();
  let failure: unknown;
  for (let index = 0; index < Math.min(candidates.length, 32); index += 4) {
    const batch = await Promise.allSettled(candidates.slice(index, index + 4).map(candidate => check(candidate.signature)));
    for (const result of batch) {
      if (result.status === "fulfilled" && result.value) return result.value;
      if (result.status === "rejected") failure = result.reason;
    }
  }
  if (failure) throw failure;
  if (candidates.length > 32 || rows.length === 1_000) throw new ReviewError(503, "The World payout could not be located in the recent market history.");
  return null;
}
