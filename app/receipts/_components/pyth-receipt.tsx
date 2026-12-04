import Link from "next/link";
import { explorerUrl } from "@/lib/devnet";
import type { readPythReceipt } from "@/lib/pyth-receipt";
import { CopyLink } from "./copy-link";
import { PythRuleDemo } from "./pyth-rule-demo";

const formatTime = (seconds: number) => new Date(seconds * 1_000).toISOString().replace("T", " ").slice(0, 19) + " UTC";

export function PythReceipt({ receipt }: { receipt: Awaited<ReturnType<typeof readPythReceipt>> }) {
  const final = receipt.transactions[2];
  return <main className="shell receipt-shell">
    <div className="intro">
      <p className="eyebrow">HISTORICAL PREDICT MARKET</p>
      <h1>Settlement confirmed</h1>
      <p>An independent check of a decision already made by an external PREDICT resolver.</p>
    </div>
    <section className="panel receipt-summary" aria-labelledby="receipt-name">
      <div>
        <span className="tag success">✓ Finalized on Solana</span>
        <h2 id="receipt-name">{receipt.market.name}</h2>
        <p>YES if the verified Pyth SOL/USD price is above ${receipt.strikeUsd}.</p>
        <div className="receipt-share"><CopyLink path={`/receipts/${final.signature}`} nativeFallback /></div>
      </div>
      <div className="verdict">
        <span>Recorded outcome</span>
        <strong>{receipt.outcome}</strong>
      </div>
    </section>
    <div className="review-grid">
      <section className="panel">
        <h2>Rule and observation</h2>
        <dl className="facts">
          <div><dt>Source</dt><dd>{receipt.source}</dd></div>
          <div><dt>Rule cutoff</dt><dd>{formatTime(receipt.cutoff)}</dd></div>
          <div><dt>Maximum delay</dt><dd>{receipt.priceRule.maxDelaySeconds} s after cutoff</dd></div>
          <div><dt>Oracle publish time</dt><dd>{formatTime(receipt.publishedAt)}</dd></div>
          <div><dt>Posted on Solana</dt><dd>{formatTime(receipt.postedAt)}</dd></div>
          <div><dt>Outcome recorded</dt><dd>{formatTime(receipt.settledAt)}</dd></div>
          <div><dt>Observed price</dt><dd>${receipt.closeUsd}</dd></div>
          <div><dt>Confidence interval</dt><dd>±${receipt.confidenceUsd}</dd></div>
          <div><dt>Recalculated outcome</dt><dd><strong>{receipt.outcome}</strong></dd></div>
        </dl>
        <p className="notice success">The Pyth update meets the recorded rule. The recalculated outcome matches PREDICT.</p>
      </section>
      <section className="panel">
        <h2>Solana proof</h2>
        <dl className="facts stacked">
          <div><dt>Market account</dt><dd className="mono"><a href={explorerUrl("address", receipt.market.address)} target="_blank" rel="noreferrer">{receipt.market.address} ↗</a></dd></div>
          {receipt.transactions.map(transaction => <div key={transaction.signature}>
            <dt>{transaction.label}</dt>
            <dd><a href={transaction.url} target="_blank" rel="noreferrer">Slot {transaction.slot} ↗</a></dd>
          </div>)}
        </dl>
        <a href={`/api/receipts/${final.signature}`}>Open machine-readable receipt ↗</a>
      </section>
    </div>
    <PythRuleDemo rule={receipt.priceRule} observation={receipt.oracleObservation} />
    <details className="panel snapshot">
      <summary>View oracle details</summary>
      <p>Feed <code className="full-key">{receipt.feed}</code></p>
      <p>Checks the receiver’s fully verified update and the historical transaction that attached it to this market.</p>
      <Link href="/">Review a different market ↗</Link>
    </details>
  </main>;
}
