import type { Metadata } from "next";
import Link from "next/link";
import windows from "./btc-windows.json";

export const metadata: Metadata = {
  title: "BTC settlement evidence · Aftline",
  description: "Original Solana and Polygon transactions for 48 consecutive BTC 15-minute windows.",
};

const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const utcDate = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);
const first = windows[0].opensAt;
const end = windows[windows.length - 1].opensAt + 900;
const date = utcDate(first);
const divergent = windows.filter(({ jupiter, polymarket }) => jupiter.outcome !== polymarket.outcome);
const jupiterUp = divergent.filter(({ jupiter }) => jupiter.outcome === "UP").length;
const retried = windows.filter(window => window.retried).length;
const jupiterVenue = "Jupiter · Solana";
const polymarketVenue = "Polymarket · Polygon";

// Every row repeats the same six link texts. An aria-label replaces the text for assistive technology, and one
// source for both keeps the visible words first in each name, which then names the venue and the window.
const journalLink = (text: string, opensAt: number, venue?: string) => ({
  "aria-label": `${text}, ${venue ? `${venue}, ` : ""}${utcDate(opensAt)} ${utcTime(opensAt)}–${utcTime(opensAt + 900)} UTC`,
  children: `${text} ↗`,
});

export default async function BtcSettlementEvidence({ searchParams }: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const oppositeOnly = (await searchParams).view === "opposite";
  const rows = oppositeOnly ? divergent : windows;
  return <main className="shell evidence-journal">
    <header className="intro">
      <h1>BTC settlement evidence</h1>
      <p>{date} · {utcTime(first)}–{utcTime(end)} UTC · Jupiter Forecast and Polymarket</p>
    </header>
    <p>{windows.length} consecutive windows with both payouts verified. {divergent.length} had opposite outcomes.
      {" "}{jupiterUp} settled Jupiter UP and Polymarket DOWN. {divergent.length - jupiterUp} settled Jupiter DOWN and Polymarket UP.</p>
    <p>Each row links to original price and settlement transactions from this fixed twelve-hour sample.
      {" "}{retried} windows completed after a retry following a Solana RPC read failure.
      {" "}<a href="/api/evidence/btc-windows" download="aftline-btc-windows.json">Download journal JSON</a>
    </p>
    <h2>$0 payouts on both positions</h2>
    <div className="home-actions">
      <Link className="secondary action-link" href="/compare?side=DOWN#opposing-positions" prefetch={false}>Jupiter DOWN + Polymarket UP</Link>
      <Link className="secondary action-link" href="/compare?example=reverse&side=UP#opposing-positions" prefetch={false}>Jupiter UP + Polymarket DOWN</Link>
    </div>
    <nav className="home-actions" aria-label="Journal views">
      <Link href="/evidence" className={`${oppositeOnly ? "secondary" : "primary"} action-link`}
        aria-current={oppositeOnly ? undefined : "page"}>All {windows.length} windows</Link>
      <Link href="/evidence?view=opposite" className={`${oppositeOnly ? "primary" : "secondary"} action-link`}
        aria-current={oppositeOnly ? "page" : undefined}>{divergent.length} opposite outcomes</Link>
    </nav>
    <table className="evidence-table" role="table" aria-label="Verified BTC settlement windows">
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader">Window · UTC</th>
          <th scope="col" role="columnheader">{jupiterVenue}</th>
          <th scope="col" role="columnheader">{polymarketVenue}</th>
        </tr>
      </thead>
      <tbody role="rowgroup">
        {rows.map(({ opensAt, jupiter, polymarket }) => {
          const different = jupiter.outcome !== polymarket.outcome;
          const recheck = new URLSearchParams({
            market: `https://jup.ag/prediction/BISON-${jupiter.market}`,
            recheck: "1",
            receipt: [jupiter.openingTransaction, jupiter.settlementTransaction,
              polymarket.reportTransaction, polymarket.settlementTransaction].join(","),
          });
          if (different) recheck.set("side", polymarket.outcome);
          return <tr key={opensAt} role="row" className={different ? "different-outcomes" : undefined}>
            <th scope="row" role="rowheader">
              <span className="evidence-time">{utcTime(opensAt)}–{utcTime(opensAt + 900)}</span>
              {different && <span className="evidence-divergence">Outcomes differ</span>}
              <Link href={`/compare?${recheck}`} prefetch={false} {...journalLink("Recheck", opensAt)} />
            </th>
            <td role="cell">
              <span className="evidence-venue" aria-hidden="true">{jupiterVenue}</span>
              <span className={`outcome outcome-${jupiter.outcome.toLowerCase()}`}>{jupiter.outcome}</span>
              <a href={`https://explorer.solana.com/tx/${jupiter.openingTransaction}`} {...journalLink("Opening tx", opensAt, "Jupiter Forecast")} />
              <a href={`https://explorer.solana.com/tx/${jupiter.settlementTransaction}`} {...journalLink("Settlement tx", opensAt, "Jupiter Forecast")} />
              <a href={`https://explorer.solana.com/address/${jupiter.market}`} {...journalLink("Market account", opensAt, "Jupiter Forecast")} />
            </td>
            <td role="cell">
              <span className="evidence-venue" aria-hidden="true">{polymarketVenue}</span>
              <span className={`outcome outcome-${polymarket.outcome.toLowerCase()}`}>{polymarket.outcome}</span>
              <a href={`https://polygonscan.com/tx/${polymarket.reportTransaction}`} {...journalLink("Price report tx", opensAt, "Polymarket")} />
              <a href={`https://polygonscan.com/tx/${polymarket.settlementTransaction}`} {...journalLink("Payout tx", opensAt, "Polymarket")} />
            </td>
          </tr>;
        })}
      </tbody>
    </table>
  </main>;
}
