import type { Metadata } from "next";
import Link from "next/link";
import windows from "./btc-windows.json";
import paused from "./btc-windows-2026-12-05.json";
import { accountsReadAt, seriesFirstOpensAt, seriesReadAt, seriesWindows } from "./jupiter-series-pause";

export const metadata: Metadata = {
  title: "BTC settlement evidence · Aftline",
  description: "Original Solana and Polygon transactions for 48 consecutive BTC 15-minute windows and for the last five before Jupiter's series paused on December 5.",
};

type JournalRow = (typeof windows)[number];
const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const utcDate = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);
const day = (seconds: number, withYear = false) => new Date(seconds * 1_000)
  .toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
const first = windows[0].opensAt;
const end = windows[windows.length - 1].opensAt + 900;
const date = utcDate(first);
const divergent = windows.filter(({ jupiter, polymarket }) => jupiter.outcome !== polymarket.outcome);
const jupiterUp = divergent.filter(({ jupiter }) => jupiter.outcome === "UP").length;
const retried = windows.filter(window => window.retried).length;
const jupiterVenue = "Jupiter · Solana";
const polymarketVenue = "Polymarket · Polygon";

// The pause of Jupiter's series: the windows of the second journal, the latest of them, and the minute its accounts were read.
const pauseFirst = paused[0].opensAt;
const pauseLast = paused[paused.length - 1].opensAt;
const pauseReadAt = Date.parse(accountsReadAt) / 1_000;
const seriesReadMinute = Date.parse(seriesReadAt) / 1_000;

// Every row repeats the same six link texts. An aria-label replaces the text for assistive technology, and one
// source for both keeps the visible words first in each name, which then names the venue and the window.
const journalLink = (text: string, opensAt: number, venue?: string) => ({
  "aria-label": `${text}, ${venue ? `${venue}, ` : ""}${utcDate(opensAt)} ${utcTime(opensAt)}–${utcTime(opensAt + 900)} UTC`,
  children: `${text} ↗`,
});

function JournalTable({ label, rows }: { label: string; rows: JournalRow[] }) {
  return <table className="evidence-table" role="table" aria-label={label}>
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
  </table>;
}

export default async function BtcSettlementEvidence({ searchParams }: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  // The block of the pause stands below both views. The name of its download does not contain the first journal's, so that
  // name stays unique on the page.
  const oppositeOnly = (await searchParams).view === "opposite";
  const rows = oppositeOnly ? divergent : windows;
  // The journal keeps its own container, which names its tables, and the block below has the same named container, so
  // both tables stack alike on a narrow screen.
  return <main className="shell">
    <div className="evidence-journal">
      <header className="intro">
        <h1>BTC settlement evidence</h1>
        <p>{date} · {utcTime(first)}–{utcTime(end)} UTC · Jupiter Forecast and Polymarket</p>
      </header>
      <p>{windows.length} consecutive windows with both payouts verified. {divergent.length} had opposite outcomes.
        {" "}{jupiterUp} settled Jupiter UP and Polymarket DOWN. {divergent.length - jupiterUp} settled Jupiter DOWN and Polymarket UP.</p>
      <p>Each row links to the original records from this fixed twelve-hour sample: on Solana the market&apos;s account and the
        transactions that opened and settled it; on Polygon the price report and the payout.
        {" "}In {retried} windows a Solana RPC read failed during Aftline&apos;s verification and the window was verified after a retry.</p>
      <p className="evidence-links"><a href="/api/evidence/btc-windows" download="aftline-btc-windows.json">Download journal JSON</a>
        {" · "}<a href="#last-windows-before-the-pause">A second block below holds the last five windows before Jupiter's series paused on December 5.</a></p>
      <h2>Open a window where both positions would pay $0</h2>
      <div className="home-actions">
        <Link className="secondary action-link" href="/compare?side=DOWN#opposing-positions" prefetch={false}>Jupiter DOWN + Polymarket UP</Link>
        <Link className="secondary action-link" href="/compare?example=reverse&side=UP#opposing-positions" prefetch={false}>Jupiter UP + Polymarket DOWN</Link>
      </div>
      <nav className="home-actions" aria-label="Journal views">
        <span className="evidence-views">Show</span>
        <Link href="/evidence" className={`${oppositeOnly ? "secondary" : "primary"} action-link`}
          aria-current={oppositeOnly ? undefined : "page"}>All {windows.length} windows</Link>
        <Link href="/evidence?view=opposite" className={`${oppositeOnly ? "primary" : "secondary"} action-link`}
          aria-current={oppositeOnly ? "page" : undefined}>{divergent.length} opposite outcomes</Link>
      </nav>
      <JournalTable label="Verified BTC settlement windows" rows={rows} />
    </div>
    <section id="last-windows-before-the-pause" className="evidence-pause" aria-label="Last windows before Jupiter's series paused">
      <h2>Last windows before Jupiter's series paused</h2>
      <p>{day(pauseFirst, true)} · {utcTime(pauseFirst)}–{utcTime(pauseLast + 900)} UTC · {paused.length} consecutive windows with both payouts verified.
        {" "}Jupiter Forecast's issuer program has created no BTC 15-minute market since the window that opened at {utcTime(pauseLast)} UTC on {day(pauseLast)} (its accounts were read at {utcTime(pauseReadAt)} UTC on {day(pauseReadAt)}).</p>
      <p>Until that window the series had no gap: the issuer's accounts hold a BTC 15-minute market for each of the
        {" "}{seriesWindows.toLocaleString("en-US")} windows that opened from {utcTime(seriesFirstOpensAt)} UTC on {day(seriesFirstOpensAt, true)} to
        {" "}{utcTime(pauseLast)} UTC on {day(pauseLast, true)} (read at {utcTime(seriesReadMinute)} UTC on {day(seriesReadMinute)}).</p>
      <p><Link href={`/compare?market=${encodeURIComponent(`https://polymarket.com/event/btc-updown-15m-${pauseLast}`)}`} prefetch={false}>
          Open the {utcTime(pauseLast)}–{utcTime(pauseLast + 900)} UTC comparison ↗
        </Link>
        {" · "}<a href="/api/evidence/btc-windows-2026-12-05" download="aftline-btc-windows-2026-12-05.json">Download the December 5 journal JSON</a>
      </p>
      <JournalTable label="BTC settlement windows before Jupiter's series paused" rows={paused} />
    </section>
  </main>;
}
