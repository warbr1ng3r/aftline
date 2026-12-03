import type { Metadata } from "next";
import Link from "next/link";
import windows from "./btc-windows.json";

export const metadata: Metadata = {
  title: "BTC settlement evidence · Aftline",
  description: "Original Solana and Polygon transactions for 24 consecutive BTC 15-minute windows.",
};

const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const first = windows[0].opensAt;
const end = windows[windows.length - 1].opensAt + 900;
const date = new Date(first * 1_000).toISOString().slice(0, 10);
const divergent = windows.filter(({ jupiter, polymarket }) => jupiter.outcome !== polymarket.outcome).length;
const retried = windows.filter(window => window.retried).length;

export default function BtcSettlementEvidence() {
  return <main className="shell">
    <header className="intro">
      <h1>BTC settlement evidence</h1>
      <p>{date} · {utcTime(first)}–{utcTime(end)} UTC · Jupiter Forecast and Polymarket</p>
    </header>
    <p>{windows.length} consecutive windows with both payouts verified. {divergent} had opposite outcomes.
      {" "}{retried} windows completed after a retry following a Solana RPC read failure.</p>
    <p>Each row links to the original opening, report, and settlement transactions. This sample covers a fixed six-hour interval.</p>
    <div className="home-actions">
      <Link className="primary action-link" href="/compare" prefetch={false}>Open BTC comparison</Link>
      <Link className="secondary action-link" href="/walkthrough?v=live-solana">Watch the walkthrough</Link>
    </div>
    <table className="evidence-table" aria-label="Verified BTC settlement windows">
      <thead>
        <tr><th scope="col">Window · UTC</th><th scope="col">Jupiter · Solana</th><th scope="col">Polymarket · Polygon</th></tr>
      </thead>
      <tbody>
        {windows.map(({ opensAt, jupiter, polymarket }) => {
          const market = `https://polymarket.com/event/btc-updown-15m-${opensAt}`;
          const different = jupiter.outcome !== polymarket.outcome;
          return <tr key={opensAt} className={different ? "different-outcomes" : undefined}>
            <th scope="row">
              <span className="evidence-time">{utcTime(opensAt)}–{utcTime(opensAt + 900)}</span>
              {different && <span className="evidence-divergence">Outcomes differ</span>}
              <Link href={`/compare?${new URLSearchParams({ market })}`} prefetch={false}>Recheck ↗</Link>
            </th>
            <td>
              <span className={`outcome outcome-${jupiter.outcome.toLowerCase()}`}>{jupiter.outcome}</span>
              <a href={`https://explorer.solana.com/tx/${jupiter.openingTransaction}`}>Opening tx ↗</a>
              <a href={`https://explorer.solana.com/tx/${jupiter.settlementTransaction}`}>Settlement tx ↗</a>
              <a href={`https://explorer.solana.com/address/${jupiter.market}`}>Market account ↗</a>
            </td>
            <td>
              <span className={`outcome outcome-${polymarket.outcome.toLowerCase()}`}>{polymarket.outcome}</span>
              <a href={`https://polygonscan.com/tx/${polymarket.reportTransaction}`}>Price report tx ↗</a>
              <a href={`https://polygonscan.com/tx/${polymarket.settlementTransaction}`}>Payout tx ↗</a>
            </td>
          </tr>;
        })}
      </tbody>
    </table>
  </main>;
}
