import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Video walkthrough · Aftline",
  description: "Verify why Jupiter Forecast settled UP and Polymarket settled DOWN in the same 15-minute Bitcoin window.",
};

const settlementSignature = "33txPZLbz2oF33WB8Nn4LW7rsaRTpPM1VZvF2buYTM8QTJpE9VkGZxt2L8RWyc3Gxyiz4JYZbM9qtaCttThGyAze";
const tradeSignature = "5j2yDSN99amTMZ83C5CtF1UsVRbsFUMhFFbXr4mavmooRwbMEQTYFTxW62omdGuBtr4TLM7Hes476UVabLDxXacR";
const payoutSignature = "Ws2TciA6YCyJPqG539tME2pJG4oaLxmdS7uHQp3akt4V3vUPm33k9mNVYSyvfzeWvTxFBcUZXBzzEgiFmarK1Lz";
const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;

export default function WalkthroughPage() {
  return (
    <main className="shell receipt-shell">
      <div className="intro">
        <h1>One BTC window, opposite payouts</h1>
        <p>Jupiter Forecast settled UP and Polymarket settled DOWN on December 3, 2026, from 16:15 to 16:30 UTC.</p>
      </div>
      <video
        className="walkthrough-video"
        aria-label="Aftline product walkthrough"
        controls
        playsInline
        preload="metadata"
        poster="/walkthrough.jpg"
      >
        <source src="/walkthrough.mp4" type="video/mp4" />
        <track kind="captions" src="/walkthrough.en.vtt" srcLang="en" label="English" default />
        <a href="/walkthrough.mp4">Open the walkthrough video</a>
      </video>
      <div className="home-actions">
        <Link className="primary action-link" href="/compare">Open the BTC receipt</Link>
        <Link className="secondary action-link" href="/try">Try the PREDICT devnet workflow</Link>
      </div>
      <section id="payout-proof" className="panel" aria-labelledby="payout-heading">
        <h2 id="payout-heading">Devnet trade and payout</h2>
        <dl className="facts">
          <div><dt>Trade</dt><dd>1 mUSDC for 1.839660 NO tokens</dd></div>
          <div><dt>Finalized PREDICT outcome</dt><dd>NO</dd></div>
          <div><dt>Claim balance increase</dt><dd><strong>1.839660 mUSDC</strong></dd></div>
        </dl>
        <div className="audit-examples">
          <a href={explorer(tradeSignature)} target="_blank" rel="noreferrer">PREDICT trade ↗</a>
          <Link href={`/receipts/${settlementSignature}`}>Settlement receipt ↗</Link>
          <a href={explorer(payoutSignature)} target="_blank" rel="noreferrer">PREDICT payout ↗</a>
        </div>
      </section>
    </main>
  );
}
