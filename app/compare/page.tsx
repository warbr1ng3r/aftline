import { address } from "@solana/kit";
import type { Metadata } from "next";
import { unstable_cache } from "next/cache";
import Link from "next/link";
import { redirect } from "next/navigation";
import { importForecastPair, JupiterMarketUnavailable, parseForecastLink, PolymarketCatalogUnavailable, requireProof, resolvePolymarketIdLink, type ForecastPair } from "@/lib/forecast-market";
import { foreignExamples, replayJupiter, replayPinnedPolymarketForCompare, replayPolymarket, verifyPolymarketWindow } from "@/lib/forecast-receipt";
import { forecastReference, reverseForecastReference } from "@/lib/forecast-reference";
import { readSharedReceipt } from "@/lib/forecast-share";
import { retryMessage } from "@/lib/retry-after";
import { ReviewError } from "@/lib/review-error";
import { discoverWorldPair, worldComparisonPath } from "@/lib/world-market";
import december3 from "../evidence/btc-windows.json";
import december5 from "../evidence/btc-windows-2026-12-05.json";
import { journalReceiptHref, journalReceiptToken } from "../evidence/journal-receipt";
import { seriesFirstOpensAt, seriesLastOpensAt, seriesWindows } from "../evidence/jupiter-series-pause";
import { CopyLink } from "../receipts/_components/copy-link";
import { PositionCheck, type PositionProof, PositionProofForm, PositionProofLink } from "./position-check";
import { MarketImportForm } from "./market-import-form";
import { RetryImport } from "./retry-import";
import { AfterHydration, payoutPollingSeconds, WindowClock } from "./window-clock";

type CompareQuery = Awaited<Parameters<typeof ComparePage>[0]["searchParams"]>;
const journal = [...december3, ...december5];

function previewOpensAt(query: CompareQuery) {
  if (query.live !== undefined || query.jupiter !== undefined || query.polymarket !== undefined) return;
  if (query.market === undefined) {
    if (query.receipt !== undefined) return;
    if (query.example === undefined) return forecastReference.pair.opensAt;
    if (query.example === "reverse") return reverseForecastReference.pair.opensAt;
    return;
  }
  if (typeof query.market !== "string") return;
  let input: ReturnType<typeof parseForecastLink>;
  try {
    input = parseForecastLink(query.market.trim().slice(0, 360));
  } catch {
    return;
  }
  const entry = journal.find(row => "market" in input ? row.jupiter.market === input.market : row.opensAt === input.opensAt);
  if (!entry) return;
  if (query.receipt !== undefined && query.receipt !== journalReceiptToken(entry)) return;
  return entry.opensAt;
}

export async function generateMetadata({ searchParams }: Parameters<typeof ComparePage>[0]): Promise<Metadata> {
  const opensAt = previewOpensAt(await searchParams);
  const title = opensAt === undefined ? "Compare BTC settlements · Aftline" :
    `BTC settlements · ${new Date(opensAt * 1_000).toISOString().slice(0, 10)} ${time(opensAt)}–${time(opensAt + 900)} UTC · Aftline`;
  const description = "Match Jupiter Forecast and Polymarket by the exact BTC window, compare their rules, and verify finalized payouts.";
  return { title, description, openGraph: { title, description } };
}

type Evidence = NonNullable<Awaited<ReturnType<typeof replayJupiter>>>;
type Status = { evidence?: Evidence; message?: string; rejected?: boolean; retryAfter?: number };

function positionProof(status: Status): PositionProof {
  return status.evidence?.outcome ?? (status.rejected ? "rejected" : status.message ? "unavailable" : "pending");
}

// Keep a verified match across refreshes. Version 2 discards matches that could have come from the catalog alone.
const cachedForecastPair = unstable_cache(importForecastPair, ["forecast-pair-v2"], { revalidate: 3_600 });
const pendingForecastPairs = new Map<string, Promise<ForecastPair>>();
const liveRuleRetrySeconds = 60;

function readForecastPair(link: string) {
  const pending = pendingForecastPairs.get(link);
  if (pending) return pending;
  const pair = cachedForecastPair(link).finally(() => pendingForecastPairs.delete(link));
  pendingForecastPairs.set(link, pair);
  return pair;
}

function canonicalImportUrl(input: ReturnType<typeof parseForecastLink>) {
  return "market" in input
    ? `https://jup.ag/prediction/BISON-${input.market}`
    : `https://polymarket.com/event/btc-updown-15m-${input.opensAt}`;
}

const usdScale = 10n ** 18n;

// The exact value as a decimal string. It stays in the title attribute and keeps the receipt JSON's digits.
function exactUsd(amount: bigint) {
  const dollars = (amount / usdScale).toLocaleString("en-US");
  const fraction = (amount % usdScale).toString().padStart(18, "0").replace(/0+$/, "");
  return `$${dollars}${fraction ? `.${fraction}` : ""}`;
}

// Whole cents, half a cent rounded up, by integer arithmetic on the 18-decimal value: a float would turn an exact
// half such as 0.145 into 0.1449999… and round it down.
export function centsUsd(amount: bigint) {
  const cents = (amount + usdScale / 200n) / (usdScale / 100n);
  return `$${(cents / 100n).toLocaleString("en-US")}.${(cents % 100n).toString().padStart(2, "0")}`;
}

function Price({ amount }: { amount: bigint }) {
  return <dd title={exactUsd(amount)}>{centsUsd(amount)}</dd>;
}

function PriceChange({ amount }: { amount: bigint }) {
  const sign = amount < 0n ? "−" : amount > 0n ? "+" : "";
  const value = amount < 0n ? -amount : amount;
  return <dd title={`${sign}${exactUsd(value)}`}>{`${sign}${centsUsd(value)}`}</dd>;
}

async function check(read: () => Promise<Evidence | null>): Promise<Status> {
  try {
    return { evidence: (await read()) ?? undefined };
  } catch (error) {
    return {
      message: error instanceof ReviewError ? error.message : "The chain evidence could not be read. Try again shortly.",
      rejected: error instanceof ReviewError && error.status < 500,
      retryAfter: error instanceof ReviewError ? error.retryAfter : undefined,
    };
  }
}

async function verifyCompactedImport(pair: ForecastPair, pins: ReturnType<typeof readSharedReceipt>) {
  try {
    const evidence = await replayJupiter(pair, undefined, pins?.jupiter);
    if (!evidence) throw new ReviewError(503, "The original Jupiter Forecast transactions are temporarily unavailable.");
    return evidence;
  } catch (failure) {
    if (!(failure instanceof ReviewError) || failure.status < 500) throw failure;
    const indexRetryAt = pair.jupiter.compacted ? pair.jupiter.indexRetryAt : undefined;
    if (indexRetryAt === undefined) throw failure;
    const indexWait = Math.ceil((indexRetryAt - Date.now()) / 1_000);
    if (indexWait <= (failure.retryAfter ?? 0)) throw failure;
    throw new ReviewError(failure.status, failure.message, indexWait);
  }
}

function VenueCard({ id, name, chain, marketUrl, result, closed, checked, catalogRetryAfter }: {
  id: string;
  name: string;
  chain: string;
  marketUrl: string;
  result: Status;
  closed: boolean;
  // False when the pair itself failed verification, so that its payouts were never read.
  checked: boolean;
  catalogRetryAfter: number;
}) {
  const { evidence } = result;
  const retryAfter = result.rejected ? result.retryAfter : Math.max(result.retryAfter ?? 0, catalogRetryAfter);
  return <section id={id} className="panel forecast-venue" tabIndex={-1} aria-label={name}>
    <div className="forecast-venue-heading">
      <div>
        <span className="venue-chain">{chain}</span>
        <h2>{name}</h2>
      </div>
      {evidence && <span className={`outcome outcome-${evidence.outcome.toLowerCase()}`}>{evidence.outcome}</span>}
    </div>
    {evidence ? <>
      <dl className="facts proof-prices">
        <div><dt>Opening observation</dt><Price amount={evidence.open} /></div>
        <div><dt>Closing observation</dt><Price amount={evidence.close} /></div>
        <div><dt>Price change</dt><PriceChange amount={evidence.close - evidence.open} /></div>
        <div><dt>Recalculated outcome</dt><dd><strong>{evidence.outcome}</strong></dd></div>
      </dl>
      <p className="proof-confirmed">Matches the payout recorded on-chain</p>
      <ul className="forecast-records">
        {evidence.records.map(record => <li key={record.url}>
          <a href={record.url} target="_blank" rel="noreferrer">{record.label} ↗</a>
        </li>)}
      </ul>
    </> : result.message ? <div className={`notice ${result.rejected ? "error" : "subtle"}`} role="alert">
      <strong>{result.rejected ? "Transaction rejected" : "Proof temporarily unavailable"}</strong>
      <div>{retryMessage(result.message, retryAfter)}</div>
    </div> : <p className="forecast-note">{!closed ? "Payout verification begins after the window closes."
      : checked ? `No final payout from ${name} is visible on-chain yet. Refresh to check again.`
      : "The payout was not checked because this pair could not be verified."}</p>}
    <a className="venue-link" href={marketUrl} target="_blank" rel="noreferrer" aria-label={`Open market on ${name}`}>
      Open market ↗
    </a>
  </section>;
}

function Rules({ ruleSource }: { ruleSource: string }) {
  return <section className="panel rule-panel" aria-labelledby="rule-comparison">
    <div className="proof-heading">
      <h2 id="rule-comparison">Settlement rules</h2>
      <span className="tag rule-tag">Different price inputs</span>
    </div>
    <div className="rule-rows">
      <div className="rule-row rule-labels" aria-hidden="true"><span>Market</span><span>Price input</span><span>At each boundary</span></div>
      <div className="rule-row">
        <strong><a href="https://developers.jup.ag/docs/prediction/forecast#markets" target="_blank" rel="noreferrer">Jupiter Forecast rules ↗</a></strong>
        <span>Chainlink BTC/USD spot</span>
        <span><i className="rule-symbol point" aria-hidden="true" />Spot price</span>
      </div>
      <div className="rule-row">
        <strong><a href="https://docs.polymarket.com/market-data/realtime-data#twap-prices" target="_blank" rel="noreferrer">Polymarket TWAP docs ↗</a></strong>
        <span>Chainlink BTC/USD TWAP</span>
        <span><i className="rule-symbol band" aria-hidden="true" />Trailing 60-second average</span>
      </div>
    </div>
    <p className="rule-note">Both contracts pay <b>UP</b> when close ≥ open. The two feeds can move in opposite directions over the same window.</p>
    <p className="rule-source" aria-live="polite">{ruleSource}</p>
  </section>;
}

function shareUrl(link?: string, options: {
  reverse?: boolean;
  recheck?: boolean;
  live?: boolean;
  jupiter?: string;
  polymarket?: string;
  receipt?: string;
  side?: "UP" | "DOWN";
  exampleAmounts?: boolean;
} = {}) {
  const params = new URLSearchParams();
  if (link) params.set("market", link);
  if (options.reverse) params.set("example", "reverse");
  if (options.recheck) params.set("recheck", "1");
  if (options.live) params.set("live", "1");
  if (options.jupiter !== undefined) params.set("jupiter", options.jupiter);
  if (options.polymarket !== undefined) params.set("polymarket", options.polymarket);
  if (options.receipt) params.set("receipt", options.receipt);
  if (options.side) params.set("side", options.side);
  if (options.exampleAmounts) params.set("amounts", "example");
  return params.size ? `/compare?${params}` : "/compare";
}

function pinVerifiedReceipt(jupiter: Evidence, polymarket: Evidence) {
  // Both replayers list their price observation transaction before their payout transaction.
  return [...jupiter.records.slice(0, 2), ...polymarket.records.slice(0, 2)]
    .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
}

const time = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
// The day as the sentence of a paused series writes it ("December 5"), for the link that stands beside that sentence.
const day = (seconds: number) => new Date(seconds * 1_000)
  .toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric" });
// The day with its year, for the run of a series that began months before.
const dayWithYear = (seconds: number) => new Date(seconds * 1_000)
  .toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });

// What each share link contains, in one line that reads the same with and without JavaScript.
function linkGuide(subject: "receipt" | "proof" | "market", comparison: "none" | "comparison" | "recheck") {
  return {
    own: {
      receipt: "Receipt link: the verified result of this window only.",
      proof: "Proof link: this window while its payout proof is still pending.",
      market: "Market link: this market pair only, without a pinned result.",
    }[subject],
    other: {
      none: "",
      comparison: " Comparison link: the same page with your chosen positions.",
      recheck: " Recheck link: the same market pair with your chosen positions, verified again when it opens.",
    }[comparison],
  };
}

export default async function ComparePage({ searchParams }: {
  searchParams: Promise<{
    market?: string | string[];
    jupiter?: string | string[];
    polymarket?: string | string[];
    recheck?: string | string[];
    example?: string | string[];
    live?: string | string[];
    side?: string | string[];
    receipt?: string | string[];
    amounts?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const importStartedAt = Math.floor(Date.now() / 1_000);
  const live = query.live === "1";
  if (live) {
    const currentMarket = canonicalImportUrl({ opensAt: importStartedAt - importStartedAt % 900 });
    if (query.market !== currentMarket) redirect(shareUrl(currentMarket, { live }));
  }
  const link = typeof query.market === "string" ? query.market.trim().slice(0, 360) : undefined;
  const reverse = query.market === undefined && query.example === "reverse";
  const reference = reverse ? reverseForecastReference : forecastReference;
  const side = query.side === "UP" || query.side === "DOWN" ? query.side : undefined;
  const jupiter = Array.isArray(query.jupiter) ? "" : query.jupiter?.trim().slice(0, 100);
  const polymarket = Array.isArray(query.polymarket) ? "" : query.polymarket?.trim().slice(0, 80);
  const recheck = query.recheck === "1";
  let importUrl: string | undefined;
  let canonicalIdLink: string | undefined;
  let pair: ForecastPair | undefined;
  let recoveredJupiter: Evidence | undefined;
  let recoveredPolymarket: Status | undefined;
  let sharedReceipt: ReturnType<typeof readSharedReceipt>;
  let journalEntry: typeof journal[number] | undefined;
  let error: string | undefined;
  let latestOpensAt: number | undefined;
  let canRetry = false;
  let importRetryAfter: number | undefined;
  let catalogRetryAfter = 0;
  let receiptRecoveryMarket: string | undefined;
  let liveWindow: number | undefined;
  let worldPath: string | undefined;
  try {
    if (Array.isArray(query.market)) throw new ReviewError(400, "Import one market link at a time.");
    sharedReceipt = readSharedReceipt(query.receipt);
    if (sharedReceipt && !link) throw new ReviewError(400, "Shared receipt rejected. Its market link is missing.");
    const marketById = link === undefined ? undefined : await resolvePolymarketIdLink(link);
    const input = marketById ?? (link === undefined ? { market: reference.pair.jupiter.market } : parseForecastLink(link));
    if ("opensAt" in input && !marketById && !recheck && !sharedReceipt && jupiter === undefined && polymarket === undefined &&
      input.opensAt <= importStartedAt && importStartedAt < input.opensAt + 900) liveWindow = input.opensAt;
    importUrl = link === undefined ? undefined : canonicalImportUrl(input);
    journalEntry = journal.find(entry => (recheck || link === undefined || importStartedAt >= entry.opensAt + 900) &&
      ("market" in input ? entry.jupiter.market === input.market : entry.opensAt === input.opensAt));
    const candidate: ForecastPair = importUrl === undefined ? reference.pair : journalEntry ? {
      opensAt: journalEntry.opensAt,
      closesAt: journalEntry.opensAt + 900,
      jupiter: { market: address(journalEntry.jupiter.market) },
      polymarket: { condition: journalEntry.polymarket.condition, slug: `btc-updown-15m-${journalEntry.opensAt}` },
    } : await readForecastPair(importUrl).catch(async (failure: unknown) => {
      if (!(failure instanceof PolymarketCatalogUnavailable) || !sharedReceipt || !("market" in input) ||
          link !== `https://jup.ag/prediction/BISON-${input.market}`) throw failure;
      const { opensAt } = failure;
      const closesAt = opensAt + 900;
      if (importStartedAt < closesAt) throw failure;
      // A retry reads both the catalog and the original Polygon proof again.
      catalogRetryAfter = failure.retryAfter ?? 0;
      const { polymarket, evidence, retryAfter } = await replayPinnedPolymarketForCompare(
        { opensAt, closesAt }, sharedReceipt.payout, sharedReceipt.report);
      requireProof(failure.condition === undefined || failure.condition === polymarket.condition,
        "This transaction belongs to a different Polymarket condition.");
      if (query.polymarket === undefined) recoveredPolymarket = evidence ? { evidence } :
        { message: "The finalized Polymarket payout is temporarily unavailable.", retryAfter };
      const jupiter: ForecastPair["jupiter"] = failure.compacted ? { market: input.market, compacted: true,
        ...(failure.retryAfter === undefined ? {} : { indexRetryAt: Date.now() + failure.retryAfter * 1_000 }),
      } : { market: input.market };
      return { opensAt, closesAt, jupiter, polymarket };
    });
    requireProof(!marketById || marketById.condition === candidate.polymarket.condition,
      "This Polymarket ID does not match the condition listed for this BTC window.");
    if (candidate.jupiter.compacted) recoveredJupiter = await verifyCompactedImport(candidate, sharedReceipt);
    pair = candidate;
    if (marketById) canonicalIdLink = importUrl;
  } catch (failure) {
    error = failure instanceof ReviewError ? failure.message : "The market pair could not be loaded. Try again shortly.";
    latestOpensAt = failure instanceof ReviewError ? failure.latestOpensAt : undefined;
    if (failure instanceof JupiterMarketUnavailable && liveWindow !== undefined) {
      const alternate = await discoverWorldPair(liveWindow).catch(() => undefined);
      if (alternate) {
        const path = worldComparisonPath(alternate.window, alternate.polymarket.condition);
        worldPath = side ? `${path}&side=${side}` : path;
      }
    }
    canRetry = !(failure instanceof ReviewError) || failure.status >= 500;
    const retryAfter = failure instanceof ReviewError ? failure.retryAfter : undefined;
    importRetryAfter = canRetry ? Math.max(catalogRetryAfter, retryAfter ?? 0) : retryAfter;
    if (failure instanceof ReviewError && failure.status === 400 &&
        link && side && query.receipt !== undefined && sharedReceipt === undefined) {
      try {
        receiptRecoveryMarket = canonicalImportUrl(parseForecastLink(link));
      } catch {
        // A recovery link must identify the original market unambiguously.
      }
    }
  }
  if (worldPath) redirect(worldPath);
  if (canonicalIdLink) redirect(shareUrl(canonicalIdLink, { recheck, jupiter, polymarket, receipt: sharedReceipt?.token, side }));
  // Once matched, keep this window's address through payout refreshes, even after the clock rolls over.
  if (pair && live) redirect(shareUrl(importUrl, { recheck, jupiter, polymarket, receipt: sharedReceipt?.token, side }));
  const scope = pair;
  const testing = query.jupiter !== undefined || query.polymarket !== undefined;
  const knownPayout = sharedReceipt?.payout ?? (link === undefined ? reference.polygonPayout : journalEntry?.polymarket.settlementTransaction);
  const polygonProof = polymarket ?? knownPayout;
  const isReference = link === undefined && !testing;
  const liveRuleCheck = scope && Date.now() < scope.closesAt * 1_000
    ? verifyPolymarketWindow(scope)
      .then(() => ({ source: "Both windows confirmed on-chain. Polymarket publishes the TWAP rule for this condition." }))
      .catch(error => error instanceof ReviewError && error.status < 500
        ? { source: error.message, conflict: true }
        : { source: "Jupiter window confirmed on Solana. Polymarket rule shown from the market listing.",
          retryAfter: (error instanceof ReviewError ? error.retryAfter : undefined) ?? liveRuleRetrySeconds })
    : undefined;
  const readJupiter = scope && (() => recoveredJupiter && query.jupiter === undefined ? { evidence: recoveredJupiter } :
    check(() => replayJupiter(scope, jupiter, sharedReceipt?.jupiter ?? journalEntry?.jupiter)));
  const readPolymarket = scope && (() => recoveredPolymarket ??
    check(() => replayPolymarket(scope, polygonProof, sharedReceipt?.report ?? journalEntry?.polymarket.reportTransaction)));
  const liveRule: { source: string; conflict?: boolean; retryAfter?: number } | undefined = await liveRuleCheck;
  const now = Math.floor(Date.now() / 1_000);
  const closed = scope !== undefined && now >= scope.closesAt;
  const ruleRetryAfter = scope && now >= scope.opensAt && !closed ? liveRule?.retryAfter : undefined;
  const shouldVerifyPayouts = closed && !liveRule?.conflict;
  const showingReference = shouldVerifyPayouts && isReference && !recheck;
  const [sol, poly]: [Status, Status] = showingReference ? [
    { evidence: reference.jupiter }, { evidence: reference.polymarket },
  ] : await Promise.all([
    (shouldVerifyPayouts ? readJupiter?.() : undefined) ?? {},
    (shouldVerifyPayouts ? readPolymarket?.() : undefined) ?? {},
  ]);
  const rule = shouldVerifyPayouts
    ? { source: showingReference ? "Saved receipt from finalized mainnet records." : "Settlement evidence for each venue is shown below." }
    : liveRule ?? { source: "" };
  const outcomes = shouldVerifyPayouts && sol.evidence && poly.evidence
    ? { jupiter: sol.evidence.outcome, polymarket: poly.evidence.outcome } : undefined;
  const different = outcomes && outcomes.jupiter !== outcomes.polymarket;
  const exampleAmounts = query.amounts === "example" && !testing && !rule.conflict &&
    (importUrl !== undefined || Boolean(showingReference && different && side === outcomes.polymarket));
  const examplePath = showingReference && different && !exampleAmounts
    ? `${shareUrl(undefined, { reverse, side: outcomes.polymarket, exampleAmounts: true })}#position-risk` : undefined;
  const mode = !scope ? "Pair unavailable" : rule.conflict ? "Pair contested" : outcomes ? "Payouts verified" :
    sol.rejected || poly.rejected ? "Proof rejected" : closed ? "Awaiting proof" :
    now < scope.opensAt ? "Scheduled" : "Live window";
  const cleanLink = shareUrl(link, { reverse });
  const recheckLink = shareUrl(link, { reverse, recheck: true });
  const retryReceipt = testing || !(sol.rejected || poly.rejected) ? sharedReceipt?.token : undefined;
  const retryLink = shareUrl(link, { reverse, recheck, receipt: retryReceipt, exampleAmounts });
  const retryImportLink = shareUrl(link, { reverse, recheck, live, jupiter, polymarket, receipt: sharedReceipt?.token, exampleAmounts });
  const retryImportAction = side ? retryImportLink.replace("/compare", "/compare/refresh") : retryImportLink;
  const windowRefreshLink = closed ? retryLink : retryImportLink;
  const waiting = !outcomes && (!closed || !testing) && !rule.conflict && !sol.rejected && !poly.rejected;
  const verifiedReceipt = closed && !testing && sol.evidence && poly.evidence
    ? pinVerifiedReceipt(sol.evidence, poly.evidence) : undefined;
  const canonicalMarket = scope ? `https://jup.ag/prediction/BISON-${scope.jupiter.market}` : undefined;
  const receiptJsonHref = canonicalMarket && verifiedReceipt
    ? `/api/forecast/receipt?${new URLSearchParams({ market: canonicalMarket, receipt: verifiedReceipt })}` : undefined;
  const pendingReceipt = closed && waiting ? sharedReceipt?.token : undefined;
  const importedReceipt = scope && importUrl ? verifiedReceipt ?? pendingReceipt : undefined;
  const importedMarket = scope && importUrl ? (importedReceipt ? canonicalMarket : importUrl) : undefined;
  const copySubject = outcomes && !testing ? "receipt" : pendingReceipt ? "proof" : "market";
  const copyPath = shareUrl(importedMarket, { reverse, recheck, receipt: importedReceipt });
  const comparisonPath = testing || !scope ? undefined : shareUrl(
    importedMarket,
    { reverse, recheck: link !== undefined && recheck, receipt: importedReceipt, exampleAmounts: exampleAmounts && importUrl !== undefined },
  );
  const liveExamplePath = mode === "Live window" && comparisonPath && !exampleAmounts
    ? `${shareUrl(importUrl, { side: side ?? "DOWN", exampleAmounts: true })}#position-risk` : undefined;
  // A result on screen comes first: a looked-up market, a shared receipt, a live window and the saved examples of
  // /compare. The evidence follows and the import form comes last, in the DOM and so in the focus order. Without a
  // result, for example after a failed import, the form comes first.
  const resultFirst = scope !== undefined;
  const autoRefresh = waiting && scope !== undefined && now < scope.closesAt + payoutPollingSeconds;
  const guide = linkGuide(copySubject, comparisonPath === undefined ? "none"
    : sharedReceipt !== undefined && retryReceipt === undefined ? "recheck" : "comparison");
  // The verdict states only what the records proved. A window without both verified payouts names the true state
  // or, while it is still running, says nothing about a settlement.
  const verdict = outcomes ? <div className="strip-verdict">
    <p className="outcome-sentence" data-testid="outcome-sentence">
      Jupiter Forecast settled {outcomes.jupiter} and Polymarket settled {outcomes.polymarket}.
    </p>
    {different ? <div className="combined-payout" data-testid="combined-payout">
      {/* The pair is named before its amount, so that the number is not read as the payout of the rows beside it.
          A shared link with a side knows the reader's choice and says whether the zero pair is that choice. */}
      <p className="payout-caption forecast-note" data-testid="payout-caption">
        {side !== undefined && side !== outcomes.polymarket ? "The other choice, " : side === outcomes.polymarket ? "Your choice, " : ""}
        Jupiter {outcomes.polymarket} + Polymarket {outcomes.jupiter}{side !== undefined ? "," : ""} would both pay:
      </p>
      <strong className="combined-amount">$0 + $0</strong>
      {showingReference && !side && <p className="payout-caption forecast-note">
        Example net <strong>−$102</strong> before fees
      </p>}
    </div> : null}
    {/* What "verified" checked, named in the first words; a narrow screen drops the detail in between. */}
    <p className="strip-note forecast-note" data-testid="verified-gloss">{!different && "The outcomes agree in this window. The price inputs differ. "}
      Both <span className="verdict-detail">venue </span>payouts were recalculated from <span className="verdict-detail">the opening and closing prices in </span>finalized Solana and Polygon records
      <span className="verdict-detail"> and match each venue’s recorded payout ratio</span>.</p>
  </div> : mode === "Awaiting proof" || mode === "Proof rejected" ? <div className="strip-verdict">
    <p className="strip-note forecast-note" data-testid="status-gloss">{mode === "Proof rejected"
      ? "The pair is not verified: a transaction failed its check. The reason is on the venue card below."
      : <>At least one payout is not confirmed from final chain records yet.{autoRefresh
        ? <><AfterHydration> This page checks again on its own.</AfterHydration>
          <noscript> Use “Refresh finalized proofs ↗” to check again.</noscript></>
        : " Use “Refresh finalized proofs ↗” to check again."}</>}</p>
  </div> : null;
  const summary = scope && <>
      <section className="panel market-strip" aria-label="Matched UTC window">
        <div className="market-identity"><span className="btc-mark" aria-hidden="true">₿</span><div><h2>BTC / USD</h2>
          <span>Up or Down · 15 minutes</span></div></div>
        <div className="strip-data"><span>Window · UTC</span>
          <strong data-testid="window-time">{new Date(scope.opensAt * 1_000).toISOString().slice(0, 10)} ·{" "}
            <span className="window-time">{time(scope.opensAt)}–{time(scope.closesAt)}</span></strong></div>
        <div className="strip-data"><span>Settlement status</span>
          <strong role="status" data-testid="settlement-status" className={["Payouts verified", "Live window"].includes(mode) ? "live-status" : "pending-status"}>{mode}</strong></div>
        {verdict}
        <div className="strip-tools">
          {liveExamplePath && <a className="secondary action-link" href={liveExamplePath}>Try $102 in this window</a>}
          <WindowClock opensAt={scope.opensAt} closesAt={scope.closesAt} serverTime={now}
            waiting={waiting} retryAfter={Math.max(sol.retryAfter ?? 0, poly.retryAfter ?? 0, catalogRetryAfter)}
            ruleRetryAfter={ruleRetryAfter} manualRetryHref={waiting ? windowRefreshLink : undefined} />
          <CopyLink path={copyPath} subject={copySubject} nativeFallback />
          {receiptJsonHref && <a className="text-button" href={receiptJsonHref} target="_blank" rel="noreferrer">Open receipt JSON ↗</a>}
        </div>
        <p className="strip-note forecast-note link-guide" data-testid="link-guide">{guide.own}
          {guide.other && (side ? guide.other : <AfterHydration>{guide.other}</AfterHydration>)}
          {/* The import form sits below the evidence; this link keeps it one step away from the result. */}
          {" · "}<a className="text-button" href="#import-market">Compare another market ↘</a></p>
      </section>
      {showingReference && <p className="reference-note">
        Saved mainnet receipt · <PositionProofLink href={recheckLink}>Recheck on-chain evidence ↗</PositionProofLink>
        {" · "}<Link href={shareUrl(undefined, { reverse: !reverse })} prefetch={false}>Other $0 + $0 case ↗</Link>
      </p>}
      {isReference && recheck && <p className="reference-note"><PositionProofLink href={cleanLink}>Open saved receipt ↗</PositionProofLink></p>}
      {rule.conflict && <p className="notice error" role="alert">
        {rule.source} This pair could not be verified.{" "}
        <PositionProofLink href={retryLink}>Recheck market pair ↗</PositionProofLink>
      </p>}
    </>;
  // The evidence of each venue: rules, the reader's positions, prices, records and the manual checks.
  const details = scope && <>
      {!rule.conflict && <div className="terminal-rules">
        <Rules ruleSource={retryMessage(rule.source, ruleRetryAfter)} />
        <section className="panel implication">
          <h2>Position comparison</h2>
          <PositionCheck key={scope.jupiter.market} market={scope.jupiter.market}
            proofs={closed ? { jupiter: positionProof(sol), polymarket: positionProof(poly) } : undefined}
            records={{ primary: sol.evidence?.records, polymarket: poly.evidence?.records }}
            sharedSide={side} comparisonPath={comparisonPath} exampleAmounts={exampleAmounts}
            recheckSharedPositions={sharedReceipt !== undefined && retryReceipt === undefined} />
        </section>
      </div>}
      <div className="review-grid venue-grid">
        <VenueCard id="jupiter-proof" name="Jupiter Forecast" chain="SOLANA MAINNET" result={sol} closed={closed}
          checked={shouldVerifyPayouts} catalogRetryAfter={catalogRetryAfter}
          marketUrl={`https://jup.ag/prediction/BISON-${scope.jupiter.market}`} />
        <VenueCard id="polymarket-proof" name="Polymarket" chain="POLYGON MAINNET" result={poly} closed={closed}
          checked={shouldVerifyPayouts} catalogRetryAfter={catalogRetryAfter}
          marketUrl={`https://polymarket.com/event/${scope.polymarket.slug}`} />
      </div>
      {!outcomes && closed && !waiting && !rule.conflict && <PositionProofForm refreshHref={retryLink} method="get">
        <p className="refresh-proofs"><button type="submit" className="text-button">Refresh finalized proofs ↗</button></p>
      </PositionProofForm>}
    </>;

  // The manual checks of a settlement transaction come after the import form.
  const checks = scope && closed && <section className="panel terminal-advanced" aria-labelledby="check-foreign-transaction">
      <h2 id="check-foreign-transaction">Check a settlement transaction</h2>
      <div className="transaction-grid">
        <PositionProofForm className="forecast-check-form" action="/compare#jupiter-proof">
          {link && <input type="hidden" name="market" value={link} />}
          {reverse && <input type="hidden" name="example" value="reverse" />}
          {recheck && <input type="hidden" name="recheck" value="1" />}
          {retryReceipt && <input type="hidden" name="receipt" value={retryReceipt} />}
          <label htmlFor="forecast-jupiter">Jupiter settlement signature</label>
          <input id="forecast-jupiter" name="jupiter" defaultValue={jupiter} maxLength={100} required />
          <button type="submit" className="secondary">Check Jupiter transaction</button>
        </PositionProofForm>
        <PositionProofForm className="forecast-check-form" action="/compare#polymarket-proof">
          {link && <input type="hidden" name="market" value={link} />}
          {reverse && <input type="hidden" name="example" value="reverse" />}
          {recheck && <input type="hidden" name="recheck" value="1" />}
          {retryReceipt && <input type="hidden" name="receipt" value={retryReceipt} />}
          <label htmlFor="forecast-polymarket">Polymarket payout hash</label>
          <input id="forecast-polymarket" name="polymarket" defaultValue={polymarket} maxLength={80} required />
          <button type="submit" className="secondary">Check Polymarket transaction</button>
        </PositionProofForm>
      </div>
      <div className="audit-examples">
        {!link && <PositionProofLink href={shareUrl(link, { reverse, recheck, jupiter: foreignExamples.jupiter })}>Try a different Jupiter market</PositionProofLink>}
        {!link && <PositionProofLink href={shareUrl(link, { reverse, recheck, polymarket: foreignExamples.polymarket })}>Try a different Polymarket condition</PositionProofLink>}
        {testing && <PositionProofLink href={retryLink}>Restore the reference transactions</PositionProofLink>}
      </div>
    </section>;

  const latestJournalEntry = latestOpensAt === undefined ? undefined : journal.find(row => row.opensAt === latestOpensAt);
  const importSection = <section id="import-market" className="panel terminal-import" aria-label="Import a market pair">
    <MarketImportForm link={link} hasComparison={Boolean(scope)} comparisonAbove={resultFirst}>
      {error && <div className="notice error" role="alert">
        {retryMessage(error, importRetryAfter)}{" "}
        {latestOpensAt !== undefined && <>
          <Link prefetch={false} href={latestJournalEntry ? journalReceiptHref(latestJournalEntry) : shareUrl(canonicalImportUrl({ opensAt: latestOpensAt }))}>
            Open the latest comparison, {time(latestOpensAt)}–{time(latestOpensAt + 900)} UTC on {day(latestOpensAt)} ↗</Link>{" · "}
          <a className="text-button" href="/compare?live=1">Check for a new market</a>{" · "}
        </>}{canRetry && latestOpensAt === undefined && <>
          <RetryImport href={retryImportAction} retryAfter={importRetryAfter} />{" · "}
        </>}{receiptRecoveryMarket && <>
          <PositionProofLink href={shareUrl(receiptRecoveryMarket)}>Open this market ↗</PositionProofLink>{" · "}
        </>}<Link href="/compare">Open verified example ↗</Link>
      </div>}
    </MarketImportForm>
    {/* Under the alert of a paused series: why there is no comparison and how Aftline knows, and, for the pause the evidence
        page records, where the series stopped and a recorded window to watch; last, what happens when the venue publishes
        again. The alert's links stay the first thing on the screen, and the note's own links stand above its last sentence,
        so that they stay inside a phone's first screen. */}
    {latestOpensAt !== undefined && <div className="notice subtle" data-testid="series-pause-note">
      <strong>A comparison needs a market from both venues, Jupiter Forecast and Polymarket, for the same window.</strong>
      {` Aftline read Jupiter Forecast's issuer program on Solana: its latest BTC 15-minute market is the window named above` +
        (latestOpensAt === seriesLastOpensAt
          ? `, where a series that had run without a gap from ${dayWithYear(seriesFirstOpensAt)} to ${dayWithYear(seriesLastOpensAt)} — ` +
            `${seriesWindows.toLocaleString("en-US")} windows — stopped for the first time. `
          : ". ")}
      {latestOpensAt === seriesLastOpensAt && <>
        <Link prefetch={false} href="/evidence#last-windows-before-the-pause">Where the series stopped, on the evidence page ↗</Link>
        {" · "}<Link prefetch={false} href="/walkthrough">Watch the video: a recorded window from close to verified payouts ↗</Link>{" "}
      </>}
      The live comparison is available when both venues list a market for the current window.
    </div>}
  </section>;

  return <main className="shell terminal compare-shell">
    <header className="terminal-intro compare-intro">
      <div className="compare-heading">
        <p className="eyebrow">MARKET COMPARISON</p>
        <h1>BTC settlement terminal</h1>
        <p className="forecast-note hypothetical-note" data-testid="hypothetical-note">
          Hypothetical positions: nothing is traded and no wallet is connected.
        </p>
      </div>
      <div className="home-actions">
        {examplePath && <a href={examplePath} className="primary action-link">Try $102 example</a>}
        <a href="/compare?live=1" className="secondary action-link">Open live window ↗</a>
      </div>
    </header>
    {resultFirst && summary}
    {!resultFirst && importSection}
    {details}
    {resultFirst && importSection}
    {checks}
  </main>;
}
