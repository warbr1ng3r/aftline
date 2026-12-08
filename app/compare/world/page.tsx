import type { Metadata } from "next";
import { requireProof } from "@/lib/forecast-market";
import { centsUsd, exactUsd } from "@/lib/forecast-price";
import { replayPolymarket, verifyPolymarketWindow } from "@/lib/forecast-receipt";
import { ReviewError } from "@/lib/review-error";
import { parseWorldWindow, verifyWorldOpening, verifyWorldPayout, worldComparisonPath, worldPriceStep } from "@/lib/world-market";
import { CopyLink } from "../../receipts/_components/copy-link";
import { PositionCheck, type PositionProof } from "../position-check";
import { WindowClock } from "../window-clock";

export const metadata: Metadata = {
  title: "World and Polymarket BTC settlements · Aftline",
  description: "Compare the same BTC window on World and Polymarket and verify the payout ratios from Solana and Polygon.",
};

async function check<T>(read: () => Promise<T>) {
  try {
    return { value: await read() };
  } catch (error) {
    return { error: error instanceof ReviewError ? error : new ReviewError(503, "The chain records are temporarily unavailable.") };
  }
}

function proof(outcome: "UP" | "DOWN" | undefined, error?: ReviewError): PositionProof {
  return outcome ?? (error ? error.status < 500 ? "rejected" : "unavailable" : "pending");
}

// One string of a link parameter, or nothing: the card's input check has already refused a repeated one.
const single = (value: string | string[] | undefined) => typeof value === "string" ? value : undefined;

function EvidenceStatus({ error, closed }: { error?: ReviewError; closed: boolean }) {
  return error ? <p className="notice subtle" role="alert">{error.message}</p> : <p className="forecast-note">
    {closed ? "Waiting for a finalized payout transaction." : "Payout verification begins after the window closes."}
  </p>;
}

function BoundaryPrices({ open, close }: { open: bigint; close: bigint }) {
  return <dl className="facts proof-prices">
    <div><dt>Opening observation</dt><dd title={exactUsd(open)}>{centsUsd(open)}</dd></div>
    <div><dt>Closing observation</dt><dd title={exactUsd(close)}>{centsUsd(close)}</dd></div>
  </dl>;
}

const explorer = "https://explorer.solana.com/tx/";
const time = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const ratio = (bps: number) => `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
const roundWorldPrice = (amount: bigint) => (amount + worldPriceStep / 2n) / worldPriceStep * worldPriceStep;

export default async function WorldCompare({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const header = <header className="terminal-intro compare-intro">
    <div><p className="eyebrow">MARKET COMPARISON</p><h1>World and Polymarket</h1>
      <p className="forecast-note">Hypothetical positions. Compare payouts without a wallet.</p></div>
    <a className="secondary action-link" href="/compare?live=1">Open current BTC window ↗</a>
  </header>;
  const input = await check(async () => {
    const window = parseWorldWindow(query.world, query.opening, query.window);
    const condition = query.condition;
    requireProof(typeof condition === "string" && /^0x[0-9a-f]{64}$/.test(condition), "The Polymarket condition is invalid.");
    for (const key of ["settlement", "payout", "report"] as const) {
      requireProof(query[key] === undefined || typeof query[key] === "string", "Use one proof transaction per field.");
    }
    return { window, condition, identity: await verifyWorldOpening(window) };
  });
  if (!input.value) return <main className="shell terminal compare-shell">{header}
    <p className="notice error" role="alert">{input.error?.message}</p>
    <a href="/compare">Open the saved Jupiter comparison ↗</a>
  </main>;
  const { window, condition, identity } = input.value;
  const now = Math.floor(Date.now() / 1_000);
  const closed = now >= window.closesAt;
  const pair = { opensAt: window.opensAt, closesAt: window.closesAt,
    polymarket: { condition, slug: `btc-updown-15m-${window.opensAt}` } };
  const [world, polygon] = await Promise.all([
    check(() => closed ? verifyWorldPayout(window, identity.slot, query.settlement as string | undefined) : Promise.resolve(null)),
    check(async () => {
      const evidence = closed ? await replayPolymarket(pair, query.payout as string | undefined, query.report as string | undefined) : null;
      if (!evidence) await verifyPolymarketWindow(pair);
      return evidence;
    }),
  ]);
  const verified = Boolean(world.value && polygon.value);
  const rejected = Boolean((world.error?.status ?? 503) < 500 || (polygon.error?.status ?? 503) < 500);
  const partial = world.value != null && world.value.outcome === undefined;
  const prices = world.value?.prices;
  const mode = verified ? "Payouts verified" : rejected ? "Proof rejected" : closed ? "Awaiting proof"
    : polygon.error ? "Checking the pair" : now < window.opensAt ? "Scheduled" : "Live window";
  // While the card waits, a link that already pins records keeps them, so the page's own refresh form — also the one a
  // browser without JavaScript submits — asks for the same card and not for the live link.
  const path = worldComparisonPath(window, condition, world.value && polygon.value ? {
    settlement: world.value.signature, report: polygon.value.records[0].url.split("/").at(-1)!,
    payout: polygon.value.records[1].url.split("/").at(-1)!,
  } : { settlement: single(query.settlement), report: single(query.report), payout: single(query.payout) });
  const side = query.side === "UP" || query.side === "DOWN" ? query.side : undefined;
  const exampleAmounts = query.amounts === "example";
  const comparisonPath = exampleAmounts ? `${path}&amounts=example` : path;
  const liveExamplePath = mode === "Live window" && !exampleAmounts
    ? `${path}&amounts=example&side=${side ?? "DOWN"}#position-risk` : undefined;

  return <main className="shell terminal compare-shell">{header}
    <section className="panel market-strip" aria-label="Matched UTC window">
      <div className="market-identity"><span className="btc-mark" aria-hidden="true">₿</span><div><h2>BTC / USD</h2><span>Up or Down · 15 minutes</span></div></div>
      <div className="strip-data"><span>Window · UTC</span><strong data-testid="window-time">{new Date(window.opensAt * 1_000).toISOString().slice(0, 10)} · {time(window.opensAt)}–{time(window.closesAt)}</strong></div>
      <div className="strip-data"><span>Settlement status</span><strong role="status" className={verified || mode === "Live window" ? "live-status" : "pending-status"}>{mode}</strong></div>
      {world.value && polygon.value && <div className="strip-verdict">
        <p className="outcome-sentence">World settled {world.value.outcome ?? "with a split payout"} and Polymarket settled {polygon.value.outcome}.</p>
        <p className="forecast-note">The payout ratios were checked against finalized Solana and Polygon transactions.</p>
        {prices && <p className="forecast-note">
          The two recorded price pairs {prices.open === roundWorldPrice(polygon.value.open) && prices.close === roundWorldPrice(polygon.value.close)
            ? "match to 11 decimal places." : "differ at 11 decimal places."}
        </p>}
      </div>}
      <div className="strip-tools">
        {liveExamplePath && <a className="secondary action-link" href={liveExamplePath}>Try $102 in this window</a>}
        <WindowClock opensAt={window.opensAt} closesAt={window.closesAt} serverTime={now}
        waiting={!verified && !rejected} retryAfter={Math.max(world.error?.retryAfter ?? 0, polygon.error?.retryAfter ?? 0)}
        ruleRetryAfter={!closed && polygon.error ? 30 : undefined} manualRetryHref={!verified && !rejected ? comparisonPath : undefined} />
        <CopyLink path={path} subject={verified ? "receipt" : "market"} nativeFallback />
      </div>
    </section>
    <div className="terminal-rules">
      <section className="panel rule-panel" aria-labelledby="rule-comparison">
        <h2 id="rule-comparison">Settlement rules</h2>
        <p className="rule-note">World’s BTC contract pays Up if the price closes at or above its opening price. Aftline checks the payout ratio signed by World’s resolver on Solana.</p>
        <p className="rule-note">Polymarket compares Chainlink’s trailing 60-second BTC/USD average at both boundaries. Aftline checks the price report and payout on Polygon.</p>
        {!closed && <p className="rule-note">
          The <a href="https://world.xyz/event/WXBTC15M" target="_blank" rel="noreferrer">current World series rules ↗</a> name the same Chainlink average. Aftline checks each venue’s payout independently.
        </p>}
      </section>
      {partial ? <section className="panel implication">
        <h2>World split payout</h2>
        <p className="rule-note">The recorded World payout was split across both sides. See the verified ratios in the World evidence below.</p>
      </section> : (closed || !polygon.error) && <section className="panel implication">
        <h2>Position comparison</h2>
        <PositionCheck market={window.market} venue="World" sharedSide={side} comparisonPath={comparisonPath} exampleAmounts={exampleAmounts}
          proofs={closed ? { jupiter: proof(world.value?.outcome, world.error), polymarket: proof(polygon.value?.outcome, polygon.error) } : undefined}
          records={{ primary: world.value ? [{ label: "World settlement transaction", url: explorer + world.value.signature }] : undefined,
            polymarket: polygon.value?.records }} />
      </section>}
    </div>
    <div className="review-grid venue-grid">
      <section id="world-proof" className="panel forecast-venue" aria-label="World">
        <span className="venue-chain">SOLANA MAINNET</span><h2>World</h2>
        {prices && <BoundaryPrices open={prices.open} close={prices.close} />}
        {world.value ? <p className="proof-confirmed">Recorded payout ratios · Up {ratio(world.value.upBps)} · Down {ratio(10_000 - world.value.upBps)}</p>
          : <EvidenceStatus error={world.error} closed={closed} />}
        {prices && <p className="forecast-note">Prices recorded by World’s resolver imply <strong>{prices.outcome}</strong>.
          {world.value?.outcome && (world.value.outcome === prices.outcome
            ? " The signed payout matches that direction." : " The signed payout differs from that direction.")}</p>}
        <ul className="forecast-records"><li><a href={explorer + window.opening} target="_blank" rel="noreferrer">Market creation transaction ↗</a></li>
          <li><a href={`https://m.world.xyz/${identity.yesMint}`} target="_blank" rel="noreferrer">World’s published rule for this window ↗</a></li>
          {world.value && <li><a href={explorer + world.value.signature} target="_blank" rel="noreferrer">World settlement transaction ↗</a></li>}
        </ul>
      </section>
      <section id="polymarket-proof" className="panel forecast-venue" aria-label="Polymarket">
        <span className="venue-chain">POLYGON MAINNET</span><h2>Polymarket</h2>
        {polygon.value ? <><BoundaryPrices open={polygon.value.open} close={polygon.value.close} />
          <p className="proof-confirmed">Recorded payout ratios · {polygon.value.outcome} 100%</p>
          <ul className="forecast-records">{polygon.value.records.map(record => <li key={record.url}><a href={record.url} target="_blank" rel="noreferrer">{record.label} ↗</a></li>)}</ul></>
          : <EvidenceStatus error={polygon.error} closed={closed} />}
        <a className="venue-link" href={`https://polymarket.com/event/${pair.polymarket.slug}`} target="_blank" rel="noreferrer">Open Polymarket ↗</a>
      </section>
    </div>
    <p className="reference-note"><a href="/compare">Open the saved Jupiter comparison ↗</a></p>
  </main>;
}
