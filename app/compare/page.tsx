import { address } from "@solana/kit";
import type { Metadata } from "next";
import { unstable_cache } from "next/cache";
import Link from "next/link";
import { redirect } from "next/navigation";
import { importForecastPair, parseForecastLink, PolymarketCatalogUnavailable, requireProof, resolvePolymarketIdLink, type ForecastPair } from "@/lib/forecast-market";
import { foreignExamples, replayJupiter, replayPinnedPolymarketForCompare, replayPolymarket, verifyPolymarketWindow } from "@/lib/forecast-receipt";
import { forecastReference, reverseForecastReference } from "@/lib/forecast-reference";
import { readSharedReceipt } from "@/lib/forecast-share";
import { retryMessage } from "@/lib/retry-after";
import { ReviewError } from "@/lib/review-error";
import journal from "../evidence/btc-windows.json";
import { CopyLink } from "../receipts/_components/copy-link";
import { PositionCheck, type PositionProof, PositionProofForm, PositionProofLink } from "./position-check";
import { RetryImport } from "./retry-import";
import { WindowClock } from "./window-clock";

type CompareQuery = Awaited<Parameters<typeof ComparePage>[0]["searchParams"]>;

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
  if (query.receipt !== undefined && query.receipt !== [
    entry.jupiter.openingTransaction, entry.jupiter.settlementTransaction,
    entry.polymarket.reportTransaction, entry.polymarket.settlementTransaction,
  ].join(",")) return;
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

// Keep a verified match across refreshes. Prices and payouts still come from live chain reads.
const cachedForecastPair = unstable_cache(importForecastPair, ["forecast-pair-v1"], { revalidate: 3_600 });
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

function usd(amount: bigint) {
  const scale = 10n ** 18n;
  const dollars = (amount / scale).toLocaleString("en-US");
  const fraction = (amount % scale).toString().padStart(18, "0").replace(/0+$/, "");
  return `$${dollars}${fraction ? `.${fraction}` : ""}`;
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

function signedUsd(amount: bigint) {
  if (amount < 0n) return `−${usd(-amount)}`;
  return `${amount > 0n ? "+" : ""}${usd(amount)}`;
}

function VenueCard({ id, name, chain, marketUrl, result, closed, catalogRetryAfter }: {
  id: string;
  name: string;
  chain: string;
  marketUrl: string;
  result: Status;
  closed: boolean;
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
        <div><dt>Opening observation</dt><dd>{usd(evidence.open)}</dd></div>
        <div><dt>Closing observation</dt><dd>{usd(evidence.close)}</dd></div>
        <div><dt>Price change</dt><dd>{signedUsd(evidence.close - evidence.open)}</dd></div>
        <div><dt>Recalculated outcome</dt><dd><strong>{evidence.outcome}</strong></dd></div>
      </dl>
      <p className="proof-confirmed">Matches finalized payout</p>
      <ul className="forecast-records">
        {evidence.records.map(record => <li key={record.url}>
          <a href={record.url} target="_blank" rel="noreferrer">{record.label} ↗</a>
        </li>)}
      </ul>
    </> : result.message ? <div className={`notice ${result.rejected ? "error" : "subtle"}`} role="alert">
      <strong>{result.rejected ? "Transaction rejected" : "Proof temporarily unavailable"}</strong>
      <div>{retryMessage(result.message, retryAfter)}</div>
    </div> : <p className="forecast-note">{closed ? "Waiting for a finalized payout." : "Payout verification begins after the window closes."}</p>}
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
  jupiter?: string;
  polymarket?: string;
  receipt?: string;
  side?: "UP" | "DOWN";
} = {}) {
  const params = new URLSearchParams();
  if (link) params.set("market", link);
  if (options.reverse) params.set("example", "reverse");
  if (options.recheck) params.set("recheck", "1");
  if (options.jupiter !== undefined) params.set("jupiter", options.jupiter);
  if (options.polymarket !== undefined) params.set("polymarket", options.polymarket);
  if (options.receipt) params.set("receipt", options.receipt);
  if (options.side) params.set("side", options.side);
  return params.size ? `/compare?${params}` : "/compare";
}

function pinVerifiedReceipt(jupiter: Evidence, polymarket: Evidence) {
  // Both replayers list their price observation transaction before their payout transaction.
  return [...jupiter.records.slice(0, 2), ...polymarket.records.slice(0, 2)]
    .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
}

const time = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);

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
  }>;
}) {
  const query = await searchParams;
  const importStartedAt = Math.floor(Date.now() / 1_000);
  if (query.live === "1") {
    redirect(shareUrl(`https://polymarket.com/event/btc-updown-15m-${importStartedAt - importStartedAt % 900}`));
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
  let canRetry = false;
  let importRetryAfter: number | undefined;
  let catalogRetryAfter = 0;
  let receiptRecoveryMarket: string | undefined;
  try {
    if (Array.isArray(query.market)) throw new ReviewError(400, "Import one market link at a time.");
    sharedReceipt = readSharedReceipt(query.receipt);
    if (sharedReceipt && !link) throw new ReviewError(400, "Shared receipt rejected. Its market link is missing.");
    const marketById = link === undefined ? undefined : await resolvePolymarketIdLink(link);
    const input = marketById ?? (link === undefined ? { market: reference.pair.jupiter.market } : parseForecastLink(link));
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
  if (canonicalIdLink) redirect(shareUrl(canonicalIdLink, { recheck, jupiter, polymarket, receipt: sharedReceipt?.token, side }));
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
  const mode = !scope ? "Pair unavailable" : rule.conflict ? "Pair contested" : outcomes ? "Payouts verified" :
    sol.rejected || poly.rejected ? "Proof rejected" : closed ? "Awaiting proof" :
    now < scope.opensAt ? "Scheduled" : "Live window";
  const cleanLink = shareUrl(link, { reverse });
  const recheckLink = shareUrl(link, { reverse, recheck: true });
  const retryReceipt = testing || !(sol.rejected || poly.rejected) ? sharedReceipt?.token : undefined;
  const retryLink = shareUrl(link, { reverse, recheck, receipt: retryReceipt });
  const retryImportLink = shareUrl(link, { reverse, recheck, jupiter, polymarket, receipt: sharedReceipt?.token });
  const retryImportAction = side && sharedReceipt ? retryImportLink.replace("/compare", "/compare/refresh") : retryImportLink;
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
    { reverse, recheck: link !== undefined && recheck, receipt: importedReceipt },
  );

  return <main className="shell terminal">
    <header className="terminal-intro">
      <div><p className="eyebrow">MARKET COMPARISON</p><h1>BTC settlement terminal</h1></div>
      <a href="/compare?live=1" className="secondary action-link">Open live window ↗</a>
    </header>
    <section className="panel terminal-import" aria-label="Import a market pair">
      <form className="input-row" action="/compare">
        <div className="terminal-field">
          <label htmlFor="forecast-link">Market link</label>
          <input type="url" id="forecast-link" name="market" maxLength={360} defaultValue={link}
            placeholder="Paste a Jupiter Forecast or Polymarket link" required />
        </div>
        <button className="primary" type="submit">Find matching market</button>
      </form>
      {error && <div className="notice error" role="alert">
        {retryMessage(error, importRetryAfter)}{" "}{canRetry && <>
          <RetryImport href={retryImportAction} retryAfter={importRetryAfter} />{" · "}
        </>}{receiptRecoveryMarket && <>
          <PositionProofLink href={shareUrl(receiptRecoveryMarket)}>Open this market ↗</PositionProofLink>{" · "}
        </>}<Link href="/compare">Open verified example ↗</Link>
      </div>}
    </section>
    {scope && <>
      <section className="panel market-strip" aria-label="Matched UTC window">
        <div className="market-identity"><span className="btc-mark" aria-hidden="true">₿</span><div><h2>BTC / USD</h2>
          <span>Up or Down · 15 minutes</span></div></div>
        <div className="strip-data"><span>Window · UTC</span>
          <strong>{new Date(scope.opensAt * 1_000).toISOString().slice(0, 10)} · {time(scope.opensAt)}–{time(scope.closesAt)}</strong></div>
        <div className="strip-data"><span>Settlement</span>
          <strong role="status" className={["Payouts verified", "Live window"].includes(mode) ? "live-status" : "pending-status"}>{mode}</strong></div>
        <div className="strip-tools">
          <WindowClock opensAt={scope.opensAt} closesAt={scope.closesAt} serverTime={now}
            waiting={waiting} retryAfter={Math.max(sol.retryAfter ?? 0, poly.retryAfter ?? 0, catalogRetryAfter)}
            ruleRetryAfter={ruleRetryAfter} manualRetryHref={waiting ? windowRefreshLink : undefined} />
          <CopyLink path={copyPath} subject={copySubject} nativeFallback />
          {receiptJsonHref && <a className="text-button" href={receiptJsonHref}>Open receipt JSON ↗</a>}
        </div>
      </section>
      {showingReference && <p className="reference-note">
        Saved mainnet receipt · <PositionProofLink href={recheckLink}>Recheck on-chain evidence ↗</PositionProofLink>
        {" · "}<Link href={shareUrl(undefined, { reverse: !reverse })} prefetch={false}>Other $0 + $0 case ↗</Link>
      </p>}
      {isReference && recheck && <p className="reference-note"><PositionProofLink href={cleanLink}>Open saved receipt ↗</PositionProofLink></p>}
      {rule.conflict ? <p className="notice error" role="alert">
        {rule.source} This pair could not be verified.{" "}
        <PositionProofLink href={retryLink}>Recheck market pair ↗</PositionProofLink>
      </p> : <div className="terminal-rules">
        <Rules ruleSource={retryMessage(rule.source, ruleRetryAfter)} />
        <section className="panel implication">
          <h2>{outcomes ? "Contract payouts" : "Position comparison"}</h2>
          {different ? <div data-testid="combined-payout">
            <strong className="combined-amount">$0 + $0</strong>
            <p>Jupiter {outcomes.polymarket} and Polymarket {outcomes.jupiter} would both pay zero in this window.</p>
          </div> : outcomes ? <div>
            <strong className="combined-amount">{outcomes.jupiter} / {outcomes.polymarket}</strong>
            <p>The outcomes agree in this window. The price inputs differ.</p>
          </div> : null}
          <PositionCheck key={scope.jupiter.market} market={scope.jupiter.market}
            proofs={closed ? { jupiter: positionProof(sol), polymarket: positionProof(poly) } : undefined}
            sharedSide={side} comparisonPath={comparisonPath}
            recheckSharedPositions={sharedReceipt !== undefined && retryReceipt === undefined} />
        </section>
      </div>}
      <div className="review-grid venue-grid">
        <VenueCard id="jupiter-proof" name="Jupiter Forecast" chain="SOLANA MAINNET" result={sol} closed={closed} catalogRetryAfter={catalogRetryAfter}
          marketUrl={`https://jup.ag/prediction/BISON-${scope.jupiter.market}`} />
        <VenueCard id="polymarket-proof" name="Polymarket" chain="POLYGON MAINNET" result={poly} closed={closed} catalogRetryAfter={catalogRetryAfter}
          marketUrl={`https://polymarket.com/event/${scope.polymarket.slug}`} />
      </div>
      {!outcomes && closed && !waiting && !rule.conflict && <PositionProofForm refreshHref={retryLink} method="get">
        <p className="refresh-proofs"><button type="submit" className="text-button">Refresh finalized proofs ↗</button></p>
      </PositionProofForm>}
      {closed && <section className="panel terminal-advanced" aria-labelledby="check-foreign-transaction">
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
      </section>}
    </>}
  </main>;
}
