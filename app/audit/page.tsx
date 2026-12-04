import type { Address } from "@solana/kit";
import type { Metadata } from "next";
import Link from "next/link";
import { auditMarket } from "@/lib/market-audit";
import { explorerUrl } from "@/lib/devnet";
import { marketAddress } from "@/lib/markets";
import { retryMessage } from "@/lib/retry-after";
import { ReviewError } from "@/lib/review-error";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Audit a PREDICT market · Aftline",
  description: "Compare a finalized PREDICT outcome with the market’s published rule and the evidence recorded on Solana.",
};

const autocallExample = "D1sEa1H52ctzSsuzzJs4agnmWJFMnnH7hwxrkhLrxP9p";
const verifiedExample = "GLWqVSfoehLezSmHDL3Ah1cSWcuD6qESn28cbukqwtBq";
const mismatchExample = "123TEzCivYhQo7yjdRbijB2Jk1ZMsaxbNsm3TUeJthAg";

async function loadAudit(search: string) {
  let requestedMarket: Address | undefined;
  try {
    requestedMarket = await marketAddress(search);
    return { result: await auditMarket(requestedMarket), error: null };
  } catch (error) {
    const knownError = error instanceof ReviewError;
    return {
      result: null,
      error: knownError ? error.message : "Could not read the market from Solana. Try again shortly.",
      retryMarket: !knownError || error.status >= 500 ? requestedMarket : undefined,
    };
  }
}

export default async function MarketAuditPage({ searchParams }: {
  searchParams: Promise<{ market?: string | string[] }>;
}) {
  const { market: value } = await searchParams;
  const search = typeof value === "string" ? value.trim().slice(0, 240) : "";
  const loaded = search ? await loadAudit(search) : undefined;
  const market = loaded?.result?.market;
  const audit = loaded?.result?.audit;
  const canRecheck = audit?.source.status === "unavailable" || audit?.transaction.status === "unavailable";
  const retryMarket = loaded?.retryMarket ?? (canRecheck ? market?.address : undefined);

  return (
    <main className="shell receipt-shell">
      <div className="intro">
        <h1>Audit a settled market</h1>
        <p>Check what PREDICT recorded, what the source says, and what the settlement transaction contains. No wallet required.</p>
      </div>
      <section className="panel" aria-labelledby="audit-lookup">
        <div className="section-lead">
          <h2 id="audit-lookup">Find a market</h2>
        </div>
        <form className="input-row" action="/audit">
          <label className="sr-only" htmlFor="audit-market">PREDICT market address or link</label>
          <input id="audit-market" name="market" defaultValue={search} placeholder="Market address, ID, or devnet link" maxLength={240} required />
          <button type="submit" className="primary">Audit market</button>
        </form>
        <div className="audit-examples">
          <Link href={`/audit?market=${verifiedExample}`} prefetch={false}>Example with recorded evidence</Link>
          <Link href={`/audit?market=${mismatchExample}`} prefetch={false}>Deliberate mismatch on devnet</Link>
          <Link href={`/audit?market=${autocallExample}`} prefetch={false}>AutoCall example</Link>
        </div>
        {loaded?.error && <p className="notice error" role="alert">{loaded.error}</p>}
      </section>
      {market && (
        <section className="panel audit-summary receipt-summary" aria-labelledby="audited-market">
          <div>
            <span className={audit ? "tag success" : "tag"}>{audit ? "Finalized account on Solana" : "Awaiting a finalized outcome"}</span>
            <h2 id="audited-market">{market.name || "Untitled market"}</h2>
            <p>{market.ruleDescription ?? "The account uses a rule format this audit does not support."}</p>
            <a href={explorerUrl("address", market.address)} target="_blank" rel="noreferrer">View market in Solana Explorer ↗</a>
          </div>
          <div className="verdict">
            <span>PREDICT outcome</span>
            <strong>{market.winningSide ?? "—"}</strong>
          </div>
        </section>
      )}
      {market && !audit && <p><Link href={`/?market=${market.address}`}>Open in the review workspace ↗</Link></p>}
      {audit && (
        <div className="review-grid">
          <section className="panel" aria-labelledby="audit-source">
            <h2 id="audit-source">Independent source check</h2>
            {"outcome" in audit.source ? (
              <>
                <p className={audit.source.status === "matches" ? "notice success" : "notice error"}>
                  {audit.source.status === "matches" ? "Outcome matches the source" : "Outcome conflicts with the source"}
                </p>
                <dl className="facts">
                  <div><dt>Observed result</dt><dd>{audit.source.description}</dd></div>
                  <div><dt>Outcome from the rule</dt><dd><strong>{audit.source.outcome}</strong></dd></div>
                </dl>
                <a href={audit.source.url} target="_blank" rel="noreferrer">Inspect the source ↗</a>
              </>
            ) : (
              <p className="notice subtle">{audit.source.status === "unsupported"
                ? "This market’s rule cannot be recalculated here."
                : retryMessage("Source data is temporarily unavailable.", audit.source.retryAfter)}</p>
            )}
          </section>
          <section className="panel" aria-labelledby="audit-transaction">
            <h2 id="audit-transaction">Evidence in the transaction</h2>
            {audit.transaction.status === "found" ? (
              <>
                <EvidenceSummary evidence={audit.transaction.transaction.evidence}
                  digest={"digest" in audit.source ? audit.source.digest : null}
                  sourceUnsupported={audit.source.status === "unsupported"}
                  recordedSide={market?.winningSide ?? null} />
                <p><a href={`/receipts/${audit.transaction.transaction.signature}`}>Open settlement receipt ↗</a></p>
                <a href={audit.transaction.transaction.url} target="_blank" rel="noreferrer">View the resolve transaction ↗</a>
              </>
            ) : audit.transaction.status === "unavailable" ? (
              <p className="notice subtle">{retryMessage("Resolve transaction data is temporarily unavailable.", audit.transaction.retryAfter)}</p>
            ) : (
              <>
                <p className="notice subtle">No matching resolve transaction was found in the recent market history.</p>
                <a href="/#open-receipt">Open a receipt with its signature or devnet link ↗</a>
              </>
            )}
          </section>
        </div>
      )}
      {retryMarket && <p><a className="secondary action-link" href={`/audit?market=${retryMarket}`}>Recheck this market ↗</a></p>}
    </main>
  );
}

function EvidenceSummary({ evidence, digest, sourceUnsupported, recordedSide }: {
  evidence: { status: "attached"; digest: string; outcome: string } | { status: "absent" | "unrecognized" };
  digest: string | null;
  sourceUnsupported: boolean;
  recordedSide: string | null;
}) {
  if ("digest" in evidence) {
    const conflicts = evidence.outcome !== recordedSide || (digest !== null && digest !== evidence.digest);
    return <p className={`notice ${conflicts ? "error" : digest ? "success" : "subtle"}`}>
      {conflicts ? "The recorded snapshot conflicts with the outcome or the source."
        : digest ? "The recorded snapshot matches the source."
        : sourceUnsupported ? "A recorded snapshot was found. Independent source verification is unsupported for this rule."
        : "A recorded snapshot was found. Source data is temporarily unavailable."}
    </p>;
  }
  return <p className="notice subtle">{evidence.status === "absent"
    ? "No evidence memo in this transaction."
    : "This transaction contains a memo in an unrecognized evidence format."}</p>;
}
