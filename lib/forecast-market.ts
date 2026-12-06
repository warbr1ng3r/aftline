import {
  address, createSolanaRpc, getBase58Decoder, isAddress, isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, type AccountInfoBase, type AccountInfoWithBase64EncodedData,
  type Address, type Base58EncodedBytes, type SolanaRpcResponse,
} from "@solana/kit";
import { rpcRequest } from "./devnet";
import { ReviewError } from "./review-error";
import { serviceRetryAfter } from "./retry-after";

export const forecastIssuer = address("2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3");
export const forecastConfig = "8LczfBkVZJhGnTYH8nQke2YC3b83GFZ8qZtfuMRe6AN6";
export const spotFeed = "00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8";
const discriminator = "dbbed53700e3c69a";
const closedMarketDiscriminator = "631933fea1b49493";
const base58 = getBase58Decoder();
const slugPattern = /^btc-updown-15m-(\d{10})$/;
const addressPattern = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const marketIdPattern = /^BISON-([1-9A-HJ-NP-Za-km-z]{32,44})(?:-(?:UP|DOWN))?$/;
const gammaOrigin = "https://gamma-api.polymarket.com";

const mainnetRpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
const publicNode = createSolanaRpc("https://solana-rpc.publicnode.com");
const alternateIndex = createSolanaRpc("https://api.mainnet.solana.com");
export const solanaRpcs = [publicNode, mainnetRpc];

export type ForecastPair = {
  opensAt: number;
  closesAt: number;
  jupiter: { market: Address; compacted?: never } | { market: Address; compacted: true; indexRetryAt?: number };
  polymarket: { condition: string; slug: string };
};

export class JupiterMarketUnavailable extends ReviewError {}

export class PolymarketCatalogUnavailable extends ReviewError {
  readonly condition?: string;
  readonly compacted?: true;

  constructor(public readonly opensAt: number, {
    condition, listingMissing = false, retryAfter, compacted,
  }: { condition?: string; listingMissing?: boolean; retryAfter?: number; compacted?: true } = {}) {
    super(listingMissing ? missingMarketStatus(opensAt) : 503, listingMissing
      ? "Polymarket has no BTC 15-minute market for this exact window yet."
      : "The Polymarket catalog is temporarily unavailable.", retryAfter);
    this.condition = condition;
    this.compacted = compacted;
  }
}

export const forecastExample = {
  opensAt: 1796314500,
  closesAt: 1796315400,
  jupiter: { market: address("Dh5J4WwvwoS9qDsG5Jed2stCPuffYccj3YjvLqSEgVcr") },
  polymarket: {
    condition: "0x01037bb9e4b933f33aae89a90b666711e9000000000000000000000000000000",
    slug: "btc-updown-15m-1796314500",
  },
} satisfies ForecastPair;

export function requireProof(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReviewError(422, message);
}

function missingMarketStatus(opensAt: number) {
  const now = Math.floor(Date.now() / 1_000);
  const stillPublishing = now >= opensAt - 300 && now < opensAt + 900 + 300;
  return stillPublishing ? 503 : 404;
}

function strongestRpcRetryAfter(current: number | undefined, error: unknown) {
  const hint = error instanceof ReviewError && error.status === 503 ? error.retryAfter :
    isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)
      ? serviceRetryAfter(error.context.statusCode, error.context.headers) : undefined;
  return hint === undefined ? current : Math.max(current ?? 0, hint);
}

// Healthy reads seen on 2026-12-05 from one development machine: Solana 77–397 ms, Polygon 81–210 ms. A public
// endpoint that accepts a connection and never answers would otherwise hold every read for its whole timeout, so a
// read still unanswered after this bound (over six times the largest healthy sample) starts the next RPC while the
// first keeps running. Solana reads are shared between callers, so the abandoned read is never aborted: its later
// answer or failure is ignored.
const rpcHedgeMs = 2_500;

// `hedgeMs` is that bound. `hedge: false` keeps the former order for one read: the next RPC is asked only once the
// previous one has answered or failed, so the first RPC still decides between two providers that disagree.
export async function fromRpc<Rpc, Result>(rpcs: Rpc[], read: (rpc: Rpc) => Promise<Result>, network: string,
  isPending?: (result: Result) => boolean, { hedgeMs = rpcHedgeMs, hedge = true }: {
    hedgeMs?: number; hedge?: boolean;
  } = {}): Promise<Result> {
  type Answer = { rpc: number } & ({ result: Result } | { pending: Result } | { error: unknown });
  const answers: Answer[] = [];
  let running = 0;
  let next = 0;
  let latestAnswered = true;
  let expired = false;
  let startedAt = 0;
  let pending: { rpc: number; result: Result } | undefined;
  let retryAfter: number | undefined;
  let wake = Promise.withResolvers<void>();
  const start = () => {
    const rpc = next++;
    running++;
    startedAt = performance.now();
    latestAnswered = false;
    const outcome = (async (): Promise<Answer> => {
      const result = await read(rpcs[rpc]);
      return isPending?.(result) ? { rpc, pending: result } : { rpc, result };
    })().catch((error: unknown): Answer => ({ rpc, error }));
    void outcome.then(answer => { answers.push(answer); wake.resolve(); });
  };
  for (;;) {
    // A pending or failed answer moves to the next RPC at once, as before the hedge...
    if (next < rpcs.length && (latestAnswered || expired)) {
      expired = false;
      start();
    }
    const answer = answers.shift();
    if (answer) {
      running--;
      if (answer.rpc === next - 1) latestAnswered = true;
      if ("error" in answer) {
        if (answer.error instanceof ReviewError && answer.error.status < 500) throw answer.error;
        retryAfter = strongestRpcRetryAfter(retryAfter, answer.error);
      } else if ("pending" in answer) {
        if (!pending || answer.rpc < pending.rpc) pending = { rpc: answer.rpc, result: answer.pending };
      } else return answer.result;
      continue;
    }
    if (running === 0) break;
    wake = Promise.withResolvers<void>();
    // ...or once the latest RPC has neither answered nor failed within the bound.
    if (latestAnswered || next === rpcs.length || !hedge) {
      await wake.promise;
      continue;
    }
    const timer = setTimeout(() => { expired = true; wake.resolve(); }, startedAt + hedgeMs - performance.now());
    try {
      await wake.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  if (pending) return pending.result;
  const hint = retryAfter ? ` Try again in ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"}.` : "";
  throw new ReviewError(503, `${network} evidence is temporarily unavailable from the public RPC endpoints.${hint}`, retryAfter);
}

function polymarketOpensAt(slug?: string) {
  const match = slug?.match(slugPattern);
  if (!match) throw new ReviewError(422, "This Polymarket link is outside the BTC 15-minute series.");
  const opensAt = Number(match[1]);
  requireProof(opensAt % 900 === 0, "The Polymarket link does not start on a UTC quarter hour.");
  return opensAt;
}

export function parseForecastLink(input: string): { market: Address } | { opensAt: number } {
  const invalid = "Paste a Jupiter Forecast market link or an international Polymarket BTC 15-minute link.";
  let link: URL;
  try {
    link = new URL(input);
  } catch {
    throw new ReviewError(400, invalid);
  }
  if (link.protocol !== "https:" || link.username || link.password || link.port) throw new ReviewError(400, invalid);
  const path = link.pathname.split("/").filter(Boolean);
  if (["polymarket.com", "www.polymarket.com", "gamma-api.polymarket.com"].includes(link.hostname)) {
    const slugs = new Set(path.filter((segment, index) =>
      slugPattern.test(segment) && ["event", "market", "slug"].includes(path[index - 1])));
    requireProof(slugs.size <= 1, "This Polymarket link identifies more than one BTC 15-minute window.");
    const [slug] = slugs;
    return { opensAt: polymarketOpensAt(slug) };
  }

  let candidate: string | undefined;
  if (["jup.ag", "www.jup.ag", "api.jup.ag", "lite-api.jup.ag"].includes(link.hostname) &&
    path.some(segment => ["predict", "prediction", "forecast"].includes(segment))) {
    const references = [...path, ...["marketId", "eventId", "market", "event", "id"].flatMap(key => link.searchParams.getAll(key))];
    const addresses = new Set(references.flatMap(value => {
      const match = marketIdPattern.exec(value);
      return match ? [match[1]] : addressPattern.test(value) ? [value] : [];
    }));
    if (addresses.size === 1) candidate = [...addresses][0];
  } else if (link.hostname === "explorer.solana.com" && path.length === 2 && path[0] === "address" &&
    ["mainnet-beta", null].includes(link.searchParams.get("cluster"))) {
    candidate = path[1];
  }
  if (candidate) {
    try {
      return { market: address(candidate) };
    } catch {
      throw new ReviewError(400, "The Jupiter Forecast link contains an invalid Solana market address.");
    }
  }
  throw new ReviewError(400, invalid);
}

function readBigIntLE(bytes: Buffer) {
  return BigInt.asIntN(bytes.length * 8, BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`));
}

type JupiterMarketSnapshot = { market: Address; contextSlot: bigint | undefined; opensAt: number; closesAt: number } & (
  { open: bigint; close: bigint; settledSlot: bigint; upBps: number; settlementRetryAfter?: number } |
  { contextSlot: bigint; compactedSlot: bigint; compactedAt: bigint; settledSlot?: never }
);

// The comparison page and receipt API can request the same raw account from separate bundles.
type JupiterAccountRead = Promise<SolanaRpcResponse<(AccountInfoBase & AccountInfoWithBase64EncodedData) | null>>;
const globalJupiterAccountReads = globalThis as typeof globalThis & {
  aftlineInFlightJupiterAccountReads?: Map<string, JupiterAccountRead>;
};
const inFlightJupiterAccountReads = globalJupiterAccountReads.aftlineInFlightJupiterAccountReads ??=
  new Map<string, JupiterAccountRead>();

function isQuarterHour(opensAt: number) {
  return Number.isSafeInteger(opensAt) && opensAt >= 1_700_000_000 &&
    opensAt <= 4_102_444_800 && opensAt % 900 === 0;
}

export async function readJupiterMarket(market: Address, {
  minContextSlot, preferSettled = false, onSettledFromReserve,
}: {
  minContextSlot?: bigint;
  preferSettled?: boolean;
  onSettledFromReserve?: () => void;
} = {}) {
  let retryAfter: number | undefined;
  const snapshot = await fromRpc(solanaRpcs, async (rpc): Promise<JupiterMarketSnapshot> => {
    const key = `${solanaRpcs.indexOf(rpc)}:${market}:${minContextSlot ?? ""}`;
    let read = inFlightJupiterAccountReads.get(key);
    if (!read) {
      read = rpc.getAccountInfo(market, {
        commitment: "finalized", encoding: "base64", minContextSlot,
      }).send(rpcRequest()).finally(() => { inFlightJupiterAccountReads.delete(key); });
      inFlightJupiterAccountReads.set(key, read);
    }
    const { value: account, context } = await read.catch(error => {
      if (preferSettled) retryAfter = strongestRpcRetryAfter(retryAfter, error);
      throw error;
    });
    if (!account || (minContextSlot !== undefined && (typeof context?.slot !== "bigint" || context.slot < minContextSlot))) {
      throw new ReviewError(503, "The market is not available at finalized commitment.");
    }
    const { owner, executable } = account;
    const readableOwner = typeof owner === "string" && isAddress(owner);
    requireProof((!readableOwner || owner === forecastIssuer) && executable !== true,
      "The address is not a Jupiter Forecast market.");
    const encoded = Array.isArray(account.data) && account.data[1] === "base64" ? account.data[0] : undefined;
    const data = typeof encoded === "string" ? Buffer.from(encoded, "base64") : undefined;
    if (!data || data.toString("base64") !== encoded) {
      throw new ReviewError(503, "The finalized Jupiter account data could not be read.");
    }

    const layout = data.subarray(0, 8).toString("hex");
    const opensAt = data.length >= 17 ? Number(data.readBigUInt64LE(9)) : undefined;
    if (layout === closedMarketDiscriminator || (data.length < 8 && account.space === 35n)) {
      // The issuer's CloseMarket2 keeps the opening time and compaction coordinates.
      const compactedSlot = data.length >= 25 ? data.readBigUInt64LE(17) : undefined;
      const compactedAt = data.length >= 33 ? data.readBigUInt64LE(25) : undefined;
      requireProof((typeof account.space !== "bigint" || account.space === 35n) && data.length <= 35 &&
        (data.length < 9 || data[8] === 1) && (opensAt === undefined || isQuarterHour(opensAt)) &&
        (compactedSlot === undefined || compactedSlot > 0n) &&
        (compactedAt === undefined || opensAt !== undefined && compactedAt >= BigInt(opensAt + 900)),
      "The closed Jupiter Forecast market has an unexpected layout or timeline.");
      if (!readableOwner || executable !== false || account.space !== 35n || data.length !== 35 || opensAt === undefined ||
          compactedSlot === undefined || compactedAt === undefined || typeof context?.slot !== "bigint" || context.slot < compactedSlot) {
        throw new ReviewError(503, "The finalized closed Jupiter market data is incomplete.");
      }
      return { market, contextSlot: context.slot, opensAt, closesAt: opensAt + 900, compactedSlot, compactedAt };
    }

    // shortcut: the observed 676-byte Forecast account layout, until the issuer publishes a versioned IDL.
    const layoutSize = 676;
    const matchesDiscriminator = layout === discriminator;
    const declaredLayoutSize = account.space === BigInt(layoutSize);
    const incomplete = data.length < layoutSize && (data.length < 8
      ? declaredLayoutSize
      : matchesDiscriminator && (declaredLayoutSize || account.space === undefined));
    requireProof((data.length === layoutSize || incomplete) && (data.length < 8 || matchesDiscriminator) &&
      (data.length < 9 || data[8] === 1) && (data.length < 54 || data.subarray(22, 54).toString("hex") === spotFeed),
    "This Jupiter Forecast market does not use the supported BTC/USD spot feed.");
    const closesAt = data.length >= 70 ? Number(data.readBigUInt64LE(62)) : undefined;
    requireProof(
      (opensAt === undefined || isQuarterHour(opensAt)) &&
      (closesAt === undefined || opensAt !== undefined && Number.isSafeInteger(closesAt) && closesAt === opensAt + 900),
    "This Jupiter Forecast market does not use an exact BTC 15-minute window.");
    if (!readableOwner || executable !== false || incomplete || opensAt === undefined || closesAt === undefined) {
      throw new ReviewError(503, "The finalized Jupiter account data is incomplete.");
    }
    const settledSlot = data.readBigUInt64LE(594);
    if (rpc === mainnetRpc && settledSlot !== 0n && typeof context?.slot === "bigint" && context.slot >= settledSlot) {
      onSettledFromReserve?.();
    }
    return {
      market, contextSlot: context?.slot, opensAt, closesAt,
      open: readBigIntLE(data.subarray(70, 86)),
      close: readBigIntLE(data.subarray(86, 102)),
      settledSlot,
      upBps: data.readUInt16LE(592),
    };
  }, "Solana", account => preferSettled && account.settledSlot === 0n);
  return snapshot.settledSlot === 0n && retryAfter !== undefined
    ? { ...snapshot, settlementRetryAfter: retryAfter } : snapshot;
}

// Healthy latency seen on 2026-12-04 from one development machine, 24 samples each: public Solana index 113–216 ms (median 125),
// Jupiter catalog 204–535 ms (median 316). A source that exceeds its budget is cut off and counted as failed, so the margins
// (about 2.3x and 3.7x the observed maximum) are deliberately wide.
const indexBudgetMs = 500;
const catalogBudgetMs = 2_000;

// A caller that gives up on a discovery request aborts it early; the request's own timeout stays the outer bound.
function withCaller(timeout: AbortSignal, caller?: AbortSignal) {
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

// A source still unanswered when its budget expires is aborted and settles as failed, exactly as when its own
// timeout fires: within the budget nothing changes, and every outcome is one the loop already produces for a
// source failing at that moment. The timer's expiry is the single boundary.
async function withinBudget<T>(budgetMs: number | undefined, read: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (budgetMs === undefined) return read();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    return await read(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function catalogCandidates(opensAt: number, upcoming: boolean, signal?: AbortSignal): Promise<Address[]> {
  const query = new URLSearchParams({
    provider: "bisonfi", category: "crypto", tag: "15m", includeMarkets: "true", sortBy: "beginAt",
    filter: upcoming ? "upcoming" : "live", sortDirection: upcoming ? "asc" : "desc", start: "0", end: "15",
  });
  const response = await fetch(`https://lite-api.jup.ag/prediction/v1/events?${query}`, {
    cache: "no-store", signal: withCaller(AbortSignal.timeout(4_000), signal),
  });
  if (!response.ok) {
    const retryAfter = serviceRetryAfter(response.status, response.headers);
    throw new ReviewError(503, "The Jupiter Forecast catalog is temporarily unavailable.", retryAfter);
  }
  const body = await response.json() as { data?: { markets?: { provider?: string; marketPda?: string; openTime?: number; closeTime?: number }[] }[] } | null;
  if (!Array.isArray(body?.data)) throw new ReviewError(503, "The Jupiter Forecast catalog could not be read.");
  return body.data.flatMap(event => Array.isArray(event?.markets) ? event.markets : []).flatMap(market =>
    market?.provider === "bisonfi" && market.openTime === opensAt && market.closeTime === opensAt + 900 &&
    typeof market.marketPda === "string" && isAddress(market.marketPda) ? [market.marketPda] : []);
}

// What the issuer published last, for a window that has none, is read at most once per process in thirty seconds:
// the public index refuses a burst of identical reads, and every load of such a window repeats this lookup otherwise.
// Only a completed read is kept, a finding or a completed "nothing", with the time of that read; one that failed or
// was cut is not, so the next load reads again at once, and callers that arrive while a read runs share it. So for at
// most thirty seconds after Jupiter publishes a new market, a window that has none may still be told the previous
// "since" window; a window that has a market is found by the exact search, whatever is kept here. Kept on globalThis,
// like the in-flight account reads above, so that bundles loaded separately in one process share it.
const publishedMemoMs = 30_000;
type Published = { at: number; latest: number | undefined };
const globalPublished = globalThis as typeof globalThis & {
  aftlinePublishedJupiterMarkets?: { kept?: Published; reading?: Promise<Published> };
};
const publishedMarkets = globalPublished.aftlinePublishedJupiterMarkets ??= {};

async function findJupiterMarket(opensAt: number): Promise<ForecastPair["jupiter"]> {
  const time = Buffer.alloc(8);
  time.writeBigUInt64LE(BigInt(opensAt));
  const filter = (offset: bigint, bytes: Buffer) => ({
    memcmp: { offset, bytes: base58.decode(bytes) as Base58EncodedBytes, encoding: "base58" as const },
  });
  const search = async (rpc: typeof mainnetRpc, compacted = false, signal?: AbortSignal) => (await rpc.getProgramAccounts(forecastIssuer, {
    commitment: "finalized", encoding: "base64", withContext: false, dataSlice: { offset: 0, length: 0 },
    filters: [
      { dataSize: compacted ? 35n : 676n },
      filter(0n, Buffer.from(compacted ? closedMarketDiscriminator : discriminator, "hex")),
      filter(9n, time),
      ...(compacted ? [] : [filter(22n, Buffer.from(spotFeed, "hex"))]),
    ],
  }).send({ abortSignal: withCaller(rpcRequest().abortSignal, signal) })).map(({ pubkey }) => pubkey);

  const now = Math.floor(Date.now() / 1_000);
  const closed = now >= opensAt + 900;
  const sources: { read: (signal?: AbortSignal) => Promise<Address[]>; budgetMs?: number; catalog?: true }[] = [
    { read: signal => search(mainnetRpc, false, signal), budgetMs: indexBudgetMs },
  ];
  if (now >= opensAt - 300 && !closed) {
    sources.push({ read: signal => catalogCandidates(opensAt, now < opensAt, signal), budgetMs: catalogBudgetMs, catalog: true });
  }
  // Nothing is left to fall back to, so the last source is never cut off.
  sources.push({ read: () => search(alternateIndex) });
  let completed = 0;
  let retryAfter: number | undefined;
  let observedMarket: Address | undefined;
  let catalogHint: Address | undefined;
  const eligibleCompacted = new Set<Address>();
  const ambiguous = "Several Jupiter markets match this window. Import the intended Jupiter market link.";
  function observeMarket(market: Address) {
    requireProof(observedMarket === undefined || observedMarket === market, ambiguous);
    observedMarket = market;
  }
  for (const { read, budgetMs, catalog } of sources) {
    try {
      const addresses = [...new Set(await withinBudget(budgetMs, read))];
      let incomplete = false;
      // Reuse the validated account only if the exact index also lists it.
      let market = catalogHint && addresses.includes(catalogHint) ? catalogHint : undefined;
      const candidates = await Promise.all(addresses.filter(address => address !== catalogHint).map(market => readJupiterMarket(market)
        .then(account => account.opensAt === opensAt ? account : null)
        .catch(error => {
          if (error instanceof ReviewError && error.status === 422) return null;
          if (error instanceof ReviewError && error.status < 500) throw error;
          incomplete = true;
          retryAfter = strongestRpcRetryAfter(retryAfter, error);
          return null;
        })));
      // Each validated account can establish a conflict. Only a complete exact lookup can confirm a match.
      for (const account of candidates) {
        if (!account) continue;
        if ("compactedSlot" in account) {
          if (!closed) continue;
          if (!incomplete) eligibleCompacted.add(account.market);
        } else {
          market = account.market;
        }
        observeMarket(account.market);
      }
      if (incomplete) continue;
      if (catalog) catalogHint = market;
      else if (market !== undefined && !eligibleCompacted.has(market)) return { market };
      completed++;
    } catch (error) {
      if (error instanceof ReviewError && error.status < 500) throw error;
      retryAfter = strongestRpcRetryAfter(retryAfter, error);
    }
  }
  let unavailable = completed < sources.length || catalogHint !== undefined;
  if (closed) {
    const results = await Promise.allSettled([search(mainnetRpc, true), search(alternateIndex, true)]);
    const compactedCandidates = new Set(eligibleCompacted);
    for (const result of results) {
      if (result.status === "fulfilled") {
        result.value.forEach(market => compactedCandidates.add(market));
      } else {
        unavailable = true;
        retryAfter = strongestRpcRetryAfter(retryAfter, result.reason);
      }
    }
    requireProof(compactedCandidates.size <= 1, ambiguous);
    const [market] = compactedCandidates;
    if (market !== undefined) {
      try {
        if (!eligibleCompacted.has(market)) {
          const account = await readJupiterMarket(market);
          requireProof("compactedSlot" in account && account.opensAt === opensAt,
            "The closed Jupiter Forecast candidate does not match this window. Import the intended Jupiter market link.");
        }
        observeMarket(market);
        return { market, compacted: true, ...(retryAfter === undefined ? {} : { indexRetryAt: Date.now() + retryAfter * 1_000 }) };
      } catch (error) {
        if (error instanceof ReviewError && error.status < 500) throw error;
        unavailable = true;
        retryAfter = strongestRpcRetryAfter(retryAfter, error);
      }
    }
  }
  if (unavailable) {
    const guidance = completed === 0 && closed
      ? " Paste the Jupiter Forecast market link for the same window." : "";
    throw new JupiterMarketUnavailable(503, `Jupiter Forecast market lookup is temporarily unavailable.${guidance}`, retryAfter);
  }
  // What the issuer published last, for a window that has none. Measured on 2026-12-05: 345–357 open BTC/USD accounts
  // answer in 69–143 ms. A closed market is compacted about 24 hours after its opening, so a market of the last day is
  // in the open listing; an older one there may be a market the issuer never compacted. Without one, the compacted
  // accounts are read slice by slice of the opening time: its bits 16–31, the two bytes at offset 11, name a slice of
  // 65,536 seconds (18.2 hours), and one slice answers in 72–227 ms with 274–9,593 bytes, against about 61,800
  // accounts and 14.8 MB for the whole compacted listing. The walk starts at the slice of the check and goes back to
  // the first one that holds a valid row, at most eight. That needs no assumption about compaction: a newer BTC
  // 15-minute market is either not yet compacted, so the open listing holds it, or in a newer slice, which the walk
  // reads first. A 35-byte account has neither feed nor closing time, so a 15-minute market of another feed would be
  // named as well. A read that fails, is cut off at its budget or yields nothing valid leaves no finding.
  const publishedBudgetMs = 3_000;
  const publishedWalkMs = 5_000;
  const publishedSlices = 8;
  // One read of the listings; it fails when one of its reads fails or is cut off.
  async function readPublishedOpensAt(at: number): Promise<number | undefined> {
    // The valid opening times among the accounts of one read: the open accounts of the feed, or the compacted accounts
    // of one slice of the opening time.
    const times = async (compacted: boolean, slice: number | undefined, signal?: AbortSignal) => {
      // Bytes 8–70 of the 676-byte layout: version, opening time and closing time. A 35-byte account ends at 35.
      const length = compacted ? 9 : 62;
      const accounts = await mainnetRpc.getProgramAccounts(forecastIssuer, {
        commitment: "finalized", encoding: "base64", withContext: false, dataSlice: { offset: 8, length },
        filters: [
          { dataSize: compacted ? 35n : 676n },
          filter(0n, Buffer.from(compacted ? closedMarketDiscriminator : discriminator, "hex")),
          ...(compacted
            ? slice === undefined ? [] : [filter(11n, Buffer.from([slice & 0xff, (slice >> 8) & 0xff]))]
            : [filter(22n, Buffer.from(spotFeed, "hex"))]),
        ],
      }).send({ abortSignal: withCaller(rpcRequest().abortSignal, signal) });
      return accounts.flatMap(({ account }) => {
        const data = Buffer.from(account.data[0], "base64");
        const time = data.length === length && data[0] === 1 ? Number(data.readBigUInt64LE(1)) : NaN;
        // The BTC 5-minute series shares this layout and stores its open time in units of 10^-4 s.
        return isQuarterHour(time) && time <= at && (compacted || Number(data.readBigUInt64LE(54)) === time + 900)
          ? [time] : [];
      });
    };
    const open = await withinBudget(publishedBudgetMs, signal => times(false, undefined, signal));
    const latestOpen = open.length ? Math.max(...open) : undefined;
    if (latestOpen !== undefined && at - latestOpen <= 86_400) return latestOpen;
    // One budget for the whole walk, so no page waits eight times a single read's budget.
    const latestClosed = await withinBudget(publishedWalkMs, async signal => {
      for (let slice = at >> 16, read = 0; read < publishedSlices; read++, slice--) {
        const closed = await times(true, slice, signal);
        if (closed.length) return Math.max(...closed);
      }
      return undefined;
    });
    return latestClosed === undefined ? undefined : Math.max(latestOpen ?? 0, latestClosed);
  }
  // The result kept from the last thirty seconds, or else one read that every caller arriving meanwhile shares.
  async function latestPublishedOpensAt(at: number): Promise<Published | undefined> {
    if (publishedMarkets.kept && Date.now() - publishedMarkets.kept.at < publishedMemoMs) return publishedMarkets.kept;
    if (!publishedMarkets.reading) {
      const readAt = Date.now();
      publishedMarkets.reading = readPublishedOpensAt(at)
        .then(latest => (publishedMarkets.kept = { at: readAt, latest }))
        .finally(() => { publishedMarkets.reading = undefined; });
    }
    try {
      return await publishedMarkets.reading;
    } catch {
      return undefined;
    }
  }
  const checkedAt = Math.floor(Date.now() / 1_000);
  const published = checkedAt < opensAt ? undefined : await latestPublishedOpensAt(checkedAt);
  // A market can arrive a little after its window opens, and one window without a market is no pause yet: the
  // requested window and the one before it must both have none. A later market means the series publishes again.
  if (published === undefined || published.latest === undefined || published.latest > opensAt - 1_800) {
    throw new JupiterMarketUnavailable(missingMarketStatus(opensAt), "Jupiter Forecast has no finalized BTC 15-minute market for this window yet.");
  }
  const latest = published.latest;
  const clock = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
  const day = (seconds: number) => new Date(seconds * 1_000)
    .toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric" });
  // The check is the read that produced the finding, never a later moment; its day is named, so that a reader can tell
  // how fresh the finding is when a pause lasts over midnight.
  const checked = Math.floor(published.at / 1_000);
  throw new JupiterMarketUnavailable(missingMarketStatus(opensAt), `Jupiter Forecast has published no BTC 15-minute market since the ` +
    `window that opened at ${clock(latest)} UTC on ${day(latest)} (checked at ${clock(checked)} UTC on ${day(checked)}).`,
  undefined, latest);
}

type PolymarketListing = {
  id?: unknown;
  slug?: unknown;
  conditionId?: unknown;
  eventStartTime?: unknown;
  endDate?: unknown;
  resolutionSource?: unknown;
  outcomes?: unknown;
};

async function readPolymarketListing(response: Response): Promise<PolymarketListing> {
  return (await response.json().catch(() => null) as PolymarketListing | null) ?? {};
}

function validatePolymarketListing(listing: PolymarketListing, opensAt: number, compacted?: true) {
  const slug = `btc-updown-15m-${opensAt}`;
  const { slug: catalogSlug, conditionId, eventStartTime, endDate, resolutionSource, outcomes } = listing;
  const condition = typeof conditionId === "string" ? conditionId : undefined;
  const readableOutcomes = Array.isArray(outcomes) || typeof outcomes === "string";
  let outcomeOrder: unknown = outcomes;
  if (typeof outcomes === "string") {
    try { outcomeOrder = JSON.parse(outcomes); }
    catch { outcomeOrder = undefined; }
  }
  const exactOutcomes = Array.isArray(outcomeOrder) && outcomeOrder.length === 2 &&
    outcomeOrder[0] === "Up" && outcomeOrder[1] === "Down";
  const checks = [
    [catalogSlug, catalogSlug === slug],
    [condition, condition !== undefined && /^0x[0-9a-f]{64}$/.test(condition)],
    [eventStartTime, typeof eventStartTime === "string" && Date.parse(eventStartTime) === opensAt * 1_000],
    [endDate, typeof endDate === "string" && Date.parse(endDate) === (opensAt + 900) * 1_000],
    [resolutionSource, resolutionSource === "https://data.chain.link/streams/btc-usd-twap-60s-streams"],
  ] as const;
  // A partial response can still contradict the requested market.
  requireProof(checks.every(([value, matches]) => typeof value !== "string" || matches) && (!readableOutcomes || exactOutcomes),
  "The Polymarket contract could not be matched by exact window, outcome order, and published BTC TWAP rule.");
  if (condition === undefined || !exactOutcomes || checks.some(([value]) => typeof value !== "string")) {
    throw new PolymarketCatalogUnavailable(opensAt, { condition, compacted });
  }
  return { condition, slug };
}

type PolymarketCatalogRead = { listing: PolymarketListing } | { listingMissing: boolean; retryAfter?: number };
const pendingPolymarketListings = new Map<number, Promise<PolymarketCatalogRead>>();

async function fetchPolymarketListing(opensAt: number): Promise<PolymarketCatalogRead> {
  const response = await fetch(`${gammaOrigin}/markets/slug/btc-updown-15m-${opensAt}`, {
    cache: "no-store", signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!response?.ok) {
    return { listingMissing: response?.status === 404, retryAfter: serviceRetryAfter(response?.status, response?.headers) };
  }
  return { listing: await readPolymarketListing(response) };
}

export async function readPolymarket(opensAt: number, compacted?: true) {
  let pending = pendingPolymarketListings.get(opensAt);
  if (!pending) {
    pending = fetchPolymarketListing(opensAt).finally(() => pendingPolymarketListings.delete(opensAt));
    pendingPolymarketListings.set(opensAt, pending);
  }
  const result = await pending;
  if ("listing" in result) return validatePolymarketListing(result.listing, opensAt, compacted);
  throw new PolymarketCatalogUnavailable(opensAt, { ...result, compacted });
}

export async function resolvePolymarketIdLink(input: string) {
  const url = URL.parse(input);
  if (!url || url.origin !== gammaOrigin || url.username || url.password) return;
  const id = /^\/markets\/([1-9]\d*)$/.exec(url.pathname)?.[1];
  if (!id) return;

  const response = await fetch(`${gammaOrigin}/markets/${id}`, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (response?.status === 404) throw new ReviewError(404, "This Polymarket market ID was not found.");
  if (!response?.ok) throw new ReviewError(503, "The Polymarket catalog is temporarily unavailable.",
    serviceRetryAfter(response?.status, response?.headers));

  const listing = await readPolymarketListing(response);
  if (typeof listing.id !== "string" || typeof listing.slug !== "string") {
    throw new ReviewError(503, "The Polymarket catalog could not be read.");
  }
  requireProof(listing.id === id, "This Polymarket ID does not match the catalog listing.");
  const opensAt = polymarketOpensAt(listing.slug);
  const { condition } = validatePolymarketListing(listing, opensAt);
  return { opensAt, condition };
}

export async function importForecastPair(link: string): Promise<ForecastPair> {
  const input = parseForecastLink(link);
  if ("market" in input) {
    const account = await readJupiterMarket(input.market);
    const { opensAt, closesAt } = account;
    const jupiter: ForecastPair["jupiter"] = "compactedSlot" in account
      ? { market: input.market, compacted: true } : { market: input.market };
    return { opensAt, closesAt, jupiter, polymarket: await readPolymarket(opensAt, jupiter.compacted) };
  }
  const { opensAt } = input;
  let unavailable: ReviewError | undefined;
  function recordUnavailable(error: unknown) {
    if (!(error instanceof ReviewError) || error.status !== 503) throw error;
    if (!unavailable || (error.retryAfter ?? -1) > (unavailable.retryAfter ?? -1)) unavailable = error;
    return null;
  }
  const [jupiter, polymarket] = await Promise.all([
    findJupiterMarket(opensAt).catch(recordUnavailable),
    readPolymarket(opensAt).catch(recordUnavailable),
  ]);
  if (!jupiter || !polymarket) throw unavailable;
  return { opensAt, closesAt: opensAt + 900, jupiter, polymarket };
}
