import Link from "next/link";
import { explorerUrl } from "@/lib/devnet";
import { retryMessage } from "@/lib/retry-after";
import { ReviewError } from "@/lib/review-error";
import { getReceipt, PredictClaimReceiptError } from "@/lib/settlement";
import { CopyLink } from "../_components/copy-link";
import { PythReceipt } from "../_components/pyth-receipt";
import { ReceiptAutoRefresh } from "../_components/receipt-auto-refresh";

export const dynamic = "force-dynamic";

const formatTime = (seconds: number) => new Date(seconds * 1_000).toISOString().replace("T", " ").slice(0, 19) + " UTC";

export default async function PublicReceipt({ params }: { params: Promise<{ signature: string }> }) {
  const { signature } = await params;
  const retryLink = <p><a href={`/receipts/${encodeURIComponent(signature)}`}>Retry this receipt ↗</a></p>;
  const explorerLink = <a href={explorerUrl("tx", signature)} target="_blank" rel="noreferrer">Check transaction on Solana Explorer ↗</a>;
  let receipt;
  try {
    receipt = await getReceipt(signature);
  } catch (error) {
    const canRetry = !(error instanceof ReviewError) || error.status >= 500;
    const retryAfter = error instanceof ReviewError ? error.retryAfter : undefined;
    return <main className="shell receipt-shell">
      {canRetry && <ReceiptAutoRefresh signature={signature} retryAfter={retryAfter} />}
      <section className="panel" aria-labelledby="receipt-error">
        <h1 id="receipt-error">Receipt unavailable</h1>
        <p className="notice error">{error instanceof ReviewError ? error.message : "Could not read the finalized transaction. Try again shortly."}</p>
        {canRetry && <>{retryLink}{explorerLink}</>}
        {error instanceof PredictClaimReceiptError && <p><a href={`/audit?market=${error.market}`}>Audit this PREDICT market ↗</a></p>}
        <p><Link href="/#open-receipt">Open another receipt ↗</Link></p>
      </section>
    </main>;
  }

  if (!receipt) {
    return <main className="shell receipt-shell">
      <ReceiptAutoRefresh signature={signature} />
      <section className="panel" aria-labelledby="receipt-pending">
        <span className="tag">Waiting for finalization</span>
        <h1 id="receipt-pending">Receipt pending</h1>
        <p>Solana has not returned a finalized transaction for this signature.</p>
        <p className="mono full-key">{signature}</p>
        {retryLink}
        {explorerLink}
        <p><Link href="/#open-receipt">Open another receipt ↗</Link></p>
      </section>
    </main>;
  }

  if (receipt.kind === "pyth") return <PythReceipt receipt={receipt} />;

  const { market, rule, observation } = receipt;
  const { evidence } = observation;
  const sourceLabel = receipt.sourceCheck === "matches"
    ? receipt.kind === "price" ? "Closing price matches the published Coinbase candle" : "Block witness verified on Solana"
    : retryMessage("The signed evidence is available. Waiting for the source to return data for a fresh check.", receipt.sourceRetryAfter);

  return <main className="shell receipt-shell">
    {receipt.sourceCheck === "unavailable" && <ReceiptAutoRefresh signature={signature} retryAfter={receipt.sourceRetryAfter} />}
    <div className="intro">
      <p className="eyebrow">PUBLIC SETTLEMENT RECEIPT</p>
      <h1>Settlement confirmed</h1>
      <p>Recalculate the outcome from the published rule and the snapshot recorded on devnet.</p>
    </div>
    <section className="panel receipt-summary" aria-labelledby="receipt-name">
      <div>
        <span className="tag success">✓ Finalized on Solana</span>
        <h2 id="receipt-name">{market.name}</h2>
        <p>{market.ruleDescription}</p>
        <div className="receipt-share"><CopyLink path={`/receipts/${receipt.signature}`} nativeFallback /></div>
      </div>
      <div className="verdict">
        <span>Recorded outcome</span>
        <strong>{observation.outcome}</strong>
      </div>
    </section>
    <div className="review-grid">
      <section className="panel">
        <h2>Rule and observation</h2>
        <dl className="facts">
          <div><dt>Source</dt><dd>{rule.source}</dd></div>
          {"targetSlot" in rule && <div><dt>Target slot</dt><dd>{rule.targetSlot}</dd></div>}
          <div><dt>Market closes</dt><dd>{formatTime(rule.endsAt)}</dd></div>
          {"witnessSlot" in evidence && <div><dt>Witness slot</dt><dd>{evidence.witnessSlot}</dd></div>}
          {"parentTime" in evidence && <div><dt>Witness time</dt><dd>{formatTime(evidence.blockTime)}</dd></div>}
          {"candleStart" in evidence && <div><dt>Coinbase minute</dt><dd>{formatTime(evidence.candleStart)}</dd></div>}
          <div><dt>Observed result</dt><dd>{observation.description}</dd></div>
          <div><dt>Recalculated outcome</dt><dd><strong>{observation.outcome}</strong></dd></div>
        </dl>
        <p className={receipt.sourceCheck === "matches" ? "notice success" : "notice subtle"}>{sourceLabel}</p>
        {receipt.sourceCheck === "unavailable" && retryLink}
        <a href={observation.sourceUrl} target="_blank" rel="noreferrer">Inspect the published source ↗</a>
      </section>
      <section className="panel">
        <h2>Solana proof</h2>
        <dl className="facts stacked">
          <div><dt>Market account</dt><dd className="mono"><a href={explorerUrl("address", market.address)} target="_blank" rel="noreferrer">{market.address} ↗</a></dd></div>
          <div><dt>Authority</dt><dd className="mono">{market.authority}</dd></div>
          <div><dt>Finalized slot</dt><dd>{receipt.slot}</dd></div>
          {receipt.blockTime !== null && <div><dt>Block time</dt><dd>{formatTime(receipt.blockTime)}</dd></div>}
          <div><dt>Transaction signature</dt><dd className="mono"><a href={receipt.chainUrl} target="_blank" rel="noreferrer">{receipt.signature} ↗</a></dd></div>
        </dl>
        <a href={`/api/receipts/${receipt.signature}`}>Open machine-readable receipt ↗</a>
      </section>
    </div>
    <details className="panel snapshot">
      <summary>View signed evidence snapshot</summary>
      <p className="mono full-key">{JSON.stringify(observation.evidence)}</p>
      <p>SHA-256 <span className="mono full-key">{observation.digest}</span></p>
      <p>{receipt.kind === "price" ? "The transaction records the candle minute and closing price. Coinbase supplies the market data over HTTPS."
        : "The transaction records a finalized block witness with its parent slot and block hash. For transaction-count rules, the count includes every transaction recorded in that slot."}</p>
    </details>
  </main>;
}
