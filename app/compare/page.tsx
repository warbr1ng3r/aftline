import type { Metadata } from "next";
import Link from "next/link";
import { forecastExample, replayJupiter, replayPolymarket } from "@/lib/forecast-receipt";
import { ReviewError } from "@/lib/review-error";
import { CopyLink } from "../receipts/_components/copy-link";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Verify BTC settlements · Settlement Check",
  description: "Recalculate one BTC window on Jupiter Forecast and Polymarket from finalized Solana and Polygon records.",
};

type Evidence = Awaited<ReturnType<typeof replayJupiter>>;

function usd(amount: bigint) {
  const scale = 10n ** 18n;
  const dollars = (amount / scale).toLocaleString("en-US");
  const fraction = (amount % scale).toString().padStart(18, "0").replace(/0+$/, "");
  return `$${dollars}${fraction ? `.${fraction}` : ""}`;
}

async function check(read: () => Promise<Evidence>) {
  try {
    return { evidence: await read() };
  } catch (error) {
    return {
      message: error instanceof ReviewError ? error.message : "The chain evidence could not be read. Try again shortly.",
      rejected: error instanceof ReviewError && error.status < 500,
    };
  }
}

function VenueCard({ name, chain, source, details, result }: {
  name: string;
  chain: string;
  source: string;
  details: string;
  result: Awaited<ReturnType<typeof check>>;
}) {
  const evidence = result.evidence;
  return <section className="panel forecast-venue" aria-label={name}>
    <div className="forecast-venue-heading">
      <div>
        <span className="tag">{chain}</span>
        <h2>{name}</h2>
      </div>
      {evidence && <div className="verdict">
        <span>Recorded winner</span>
        <strong>{evidence.outcome}</strong>
      </div>}
    </div>
    <p>{source}</p>
    {evidence ? <>
      <dl className="facts">
        <div><dt>Opening observation</dt><dd>{usd(evidence.open)}</dd></div>
        <div><dt>Closing observation</dt><dd>{usd(evidence.close)}</dd></div>
        <div><dt>Recalculated outcome</dt><dd>{evidence.outcome}</dd></div>
      </dl>
      <p className="notice success">Recalculated outcome matches the finalized record</p>
      <p className="forecast-note">{details}</p>
      <ul className="forecast-records">
        {evidence.records.map(record => <li key={record.url}>
          <a href={record.url} target="_blank" rel="noreferrer">{record.label} ↗</a>
        </li>)}
      </ul>
    </> : <div className={`notice ${result.rejected ? "error" : "subtle"}`} role="alert">
      <strong>{result.rejected ? "Transaction rejected" : "Proof unavailable"}</strong>
      <div>{result.message}</div>
    </div>}
  </section>;
}

export default async function ComparePage({ searchParams }: {
  searchParams: Promise<{ jupiter?: string | string[]; polymarket?: string | string[] }>;
}) {
  const query = await searchParams;
  const jupiter = typeof query.jupiter === "string" ? query.jupiter.trim().slice(0, 100) : undefined;
  const polymarket = typeof query.polymarket === "string" ? query.polymarket.trim().slice(0, 80) : undefined;
  const [sol, poly] = await Promise.all([
    check(() => replayJupiter(Array.isArray(query.jupiter) ? "" : jupiter)),
    check(() => replayPolymarket(Array.isArray(query.polymarket) ? "" : polymarket)),
  ]);
  const different = sol.evidence && poly.evidence && sol.evidence.outcome !== poly.evidence.outcome;
  const date = new Date(forecastExample.opensAt * 1_000).toISOString().slice(0, 10);
  const time = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);

  return <main className="shell receipt-shell">
    <div className="intro">
      <h1>How two BTC markets settled</h1>
      <p>Recalculate Jupiter Forecast and Polymarket from finalized mainnet records. No wallet required.</p>
    </div>
    <section className="panel receipt-summary forecast-summary" aria-labelledby="forecast-window">
      <div>
        <h2 id="forecast-window">BTC Up or Down</h2>
        <p>{date} · {time(forecastExample.opensAt)}–{time(forecastExample.closesAt)} UTC</p>
        <p>Each contract pays UP when its closing observation is at or above its opening observation.</p>
        {query.jupiter === undefined && query.polymarket === undefined &&
          <div className="receipt-share"><CopyLink /></div>}
      </div>
      {different && <div className="verdict">
        <span>Finalized records</span>
        <strong>Different outcomes</strong>
      </div>}
    </section>
    <div className="review-grid">
      <VenueCard name="Jupiter Forecast" chain="Solana mainnet" source="Chainlink BTC/USD spot"
        details="The market program successfully called the Chainlink verifier at both boundaries. The opening and closing values match the finalized market account."
        result={sol} />
      <VenueCard name="Polymarket" chain="Polygon mainnet" source="Chainlink BTC/USD · 60-second TWAP"
        details="The Polygon reporter publishes both input values for this condition. The BinaryModule records the payout. These records attest to the reporter’s inputs."
        result={poly} />
    </div>
    {different && <p className="notice subtle" data-testid="combined-payout">
      A Jupiter {sol.evidence?.outcome === "UP" ? "DOWN" : "UP"} contract and a Polymarket {poly.evidence?.outcome === "UP" ? "DOWN" : "UP"} contract
      would have returned <strong>$0 + $0</strong> in this window.
    </p>}
    <section className="panel" aria-labelledby="check-foreign-transaction">
      <div className="section-lead">
        <h2 id="check-foreign-transaction">Check a settlement transaction</h2>
        <p>The check keeps the market and time window fixed while testing the transaction you supply.</p>
      </div>
      <form className="forecast-check-form" action="/compare">
        <label htmlFor="forecast-jupiter">Jupiter settlement signature</label>
        <input id="forecast-jupiter" name="jupiter" defaultValue={jupiter} maxLength={100} required />
        <button type="submit" className="secondary">Check Jupiter transaction</button>
      </form>
      <form className="forecast-check-form" action="/compare">
        <label htmlFor="forecast-polymarket">Polymarket payout hash</label>
        <input id="forecast-polymarket" name="polymarket" defaultValue={polymarket} maxLength={80} required />
        <button type="submit" className="secondary">Check Polymarket transaction</button>
      </form>
      <div className="audit-examples">
        <Link prefetch={false} href={`/compare?jupiter=${forecastExample.jupiter.otherSettlement}`}>Try a different Jupiter market</Link>
        <Link prefetch={false} href={`/compare?polymarket=${forecastExample.polymarket.otherPayout}`}>Try a different Polymarket condition</Link>
        {(query.jupiter !== undefined || query.polymarket !== undefined) &&
          <Link prefetch={false} href="/compare">Restore the reference transactions</Link>}
      </div>
    </section>
  </main>;
}
