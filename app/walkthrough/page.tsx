import type { Metadata } from "next";
import Link from "next/link";
import { forecastReference } from "@/lib/forecast-reference";
import { forecastRiskExamplePath, polygonTransactionExplorer } from "@/lib/forecast-share";

export const metadata: Metadata = {
  title: "From live window to verified payout · Aftline",
  description: "Follow a live Bitcoin window from position selection to finalized payouts, then verify why two opposing positions could both pay zero.",
};

const recordedProof = {
  market: "https://jup.ag/prediction/BISON-A1s9ib9feNF1F1uGwE8621UeUGSMC53vVw5uujRBkSV1",
  jupiterOpening: "31EMppEfVajefR1Zor4KeMie3dQGRNPZUuP2ysHYSYrm5DM52TF7RDWfVPjbPJo7Jdgy6xnrtBkBR3xGxPyieYiA",
  jupiterClosing: "SoTzMZD34XDnAQjc55BBnvXrZT5ASFWkoBzvzigtvZEDx5MB3ik2QiFRBm7w223GUwcdDKUFw27XqgfKu1LBXh1",
  polymarketReport: "0x235c0947e9c911b19c88b6e2fe7273d6a83d7f8b5bc58c7f9880a998d7e85cd2",
  polymarketPayout: "0x76a11231c85e132ec60183d9fa0e94d6f3e0b99d25ee878a0d7b1ed6632a136f",
};
const recordedReceipt = [recordedProof.jupiterOpening, recordedProof.jupiterClosing, recordedProof.polymarketReport,
  recordedProof.polymarketPayout].join(",");
const recordedWindow = `/compare?${new URLSearchParams({
  market: recordedProof.market,
  receipt: recordedReceipt,
  side: "DOWN",
})}`;
const referenceMarket = `https://jup.ag/prediction/BISON-${forecastReference.pair.jupiter.market}`;
const referenceReceipt = [...forecastReference.jupiter.records.slice(0, 2), ...forecastReference.polymarket.records.slice(0, 2)]
  .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
const receiptJson = (market: string, receipt: string) => `/api/forecast/receipt?${new URLSearchParams({ market, receipt })}`;
const settlementSignature = "33txPZLbz2oF33WB8Nn4LW7rsaRTpPM1VZvF2buYTM8QTJpE9VkGZxt2L8RWyc3Gxyiz4JYZbM9qtaCttThGyAze";
const tradeSignature = "5j2yDSN99amTMZ83C5CtF1UsVRbsFUMhFFbXr4mavmooRwbMEQTYFTxW62omdGuBtr4TLM7Hes476UVabLDxXacR";
const payoutSignature = "Ws2TciA6YCyJPqG539tME2pJG4oaLxmdS7uHQp3akt4V3vUPm33k9mNVYSyvfzeWvTxFBcUZXBzzEgiFmarK1Lz";
const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;

export default async function WalkthroughPage({ searchParams }: { searchParams: Promise<{ v?: string | string[] }> }) {
  const pitch = (await searchParams).v === "102-example";
  const media = pitch ? "/pitch-102" : "/walkthrough";
  const player = <video
    className={pitch ? "walkthrough-video pitch-video" : "walkthrough-video"}
    aria-label={pitch ? "Aftline $102 pitch" : "Aftline product walkthrough"}
    controls
    playsInline
    preload="metadata"
    poster={`${media}.jpg`}
  >
    <source src={`${media}.mp4`} type="video/mp4" />
    <track kind="captions" src={`${media}.en.vtt`} srcLang="en" label="English" default />
    <a href={`${media}.mp4`}>{pitch ? "Open the pitch video" : "Open the walkthrough video"}</a>
  </video>;
  return (
    <main className="shell receipt-shell">
      <div className="intro">
        <h1>{pitch ? "The $102 hedge example" : "From live window to verified payout"}</h1>
        <p>{pitch ? "See how two opposing BTC positions could both pay $0 and how Aftline verifies Jupiter on Solana."
          : "Follow a live BTC window through finalization or open a verified receipt where both opposing positions would pay $0."}</p>
      </div>
      {pitch && player}
      <div className="home-actions">
        {pitch && <a className="primary action-link" href={forecastRiskExamplePath}>Try the $102 example</a>}
        <a className={`${pitch ? "secondary" : "primary"} action-link`} href="/compare?live=1">Open live BTC window</a>
        {!pitch && <Link className="secondary action-link" href={`/compare?side=${forecastReference.polymarket.outcome}#opposing-positions`}>
          Open the $0 + $0 receipt
        </Link>}
        <Link className="secondary action-link" href={recordedWindow}>Open the recorded live window</Link>
        <Link className="secondary action-link" href="/try">Replay the PREDICT pre-sign check</Link>
      </div>
      {!pitch && player}
      <div className="home-actions">
        <Link className="secondary action-link" href="/evidence">Open all 48 verified windows</Link>
      </div>
      <section id="recorded-window" className="panel walkthrough-proof" aria-labelledby="recorded-heading">
        <h2 id="recorded-heading">Recorded live window</h2>
        <p>December 3, 2026, 20:30–20:45 UTC. Both markets settled DOWN. The selected Jupiter DOWN and Polymarket UP positions would have paid out on Jupiter only.</p>
        <div className="audit-examples">
          <a href={`https://explorer.solana.com/tx/${recordedProof.jupiterClosing}`} target="_blank" rel="noreferrer">Jupiter closing transaction ↗</a>
          <a href={polygonTransactionExplorer + recordedProof.polymarketPayout} target="_blank" rel="noreferrer">Polymarket payout transaction ↗</a>
          <a href={receiptJson(recordedProof.market, recordedReceipt)}>Open recorded window receipt JSON</a>
        </div>
      </section>
      <section id="solana-proof" className="panel walkthrough-proof" aria-labelledby="solana-heading">
        <h2 id="solana-heading">How Aftline verifies Jupiter on Solana</h2>
        <p>Evidence from the December 3, 16:15–16:30 UTC reference window.</p>
        <ol>
          <li>Read the finalized opening and closing transactions and match the Jupiter instructions to the market account.</li>
          <li>Check the successful Chainlink verifier call, the BTC/USD feed, and the time boundary in both reports.</li>
          <li>Recalculate the outcome and check the recorded payout in the finalized market account or the issuer’s settlement event after the account is compacted.</li>
        </ol>
        <div className="audit-examples">
          {forecastReference.jupiter.records.map(record => <a key={record.url} href={record.url} target="_blank" rel="noreferrer">{record.label} ↗</a>)}
          <Link href="/compare?recheck=1">Recheck the receipt ↗</Link>
          <a href={receiptJson(referenceMarket, referenceReceipt)}>Open $0 + $0 receipt JSON</a>
        </div>
      </section>
      <section id="payout-proof" className="panel walkthrough-proof" aria-labelledby="payout-heading">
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
