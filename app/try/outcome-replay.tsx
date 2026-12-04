"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { Outcome } from "@/lib/evidence";

export type ReplayMarket = {
  name: string;
  rule: string;
  observed: string;
  outcome: Outcome;
  source: string;
  sourceUrl: string;
  receipt: string;
  rejectedOutcomeSimulated: boolean;
};

export function OutcomeReplay({ markets }: { markets: ReplayMarket[] }) {
  const [selected, setSelected] = useState(0);
  const [proposal, setProposal] = useState<Outcome | null>(null);
  const [ready, setReady] = useState(false);
  const decisionHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => setReady(true), []);
  useEffect(() => {
    const heading = decisionHeading.current;
    if (!heading) return;
    const { top, bottom } = heading.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) heading.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [proposal]);
  if (!ready) return null;

  const market = markets[selected];
  const blocked = proposal !== null && proposal !== market.outcome;

  return (
    <>
      <div className="replay-picker" role="group" aria-label="Choose a market">
        {markets.map((option, index) => (
          <button key={option.receipt} type="button" className={index === selected ? "choice selected" : "choice"}
            aria-pressed={index === selected} onClick={() => {
              if (index === selected) return;
              setSelected(index);
              setProposal(null);
            }}>
            {option.name}
          </button>
        ))}
      </div>
      <div className="review-grid">
        <section className="panel" aria-labelledby="replay-rule">
          <h2 id="replay-rule">Committed rule</h2>
          <p className="replay-rule">{market.rule}</p>
          <dl className="replay-observation">
            <dt>Recorded observation</dt>
            <dd>{market.observed}</dd>
          </dl>
          <a className="replay-source" href={market.sourceUrl} target="_blank" rel="noreferrer">Inspect the source on {market.source} ↗</a>
        </section>
        <section className="panel replay-proposals" aria-labelledby="replay-outcome">
          <div className="section-lead">
            <h2 id="replay-outcome">Propose an outcome</h2>
            <p>Choose the side a market operator would submit.</p>
          </div>
          <fieldset>
            <legend className="sr-only">Proposed outcome</legend>
            <div className="choices">
              {(["YES", "NO"] as const).map(side => (
                <button key={side} type="button" className={proposal === side ? "choice selected" : "choice"}
                  aria-pressed={proposal === side} onClick={() => setProposal(side)}>
                  {side}
                </button>
              ))}
            </div>
          </fieldset>
          <div aria-live="polite">
            {proposal && (
              <div className={blocked ? "decision blocked" : "decision approved"}>
                <h3 ref={decisionHeading}>{blocked ? "Blocked before signing" : "Matches the rule"}</h3>
                <p>The recorded evidence yields <strong>{market.outcome}</strong>.</p>
                {blocked && market.rejectedOutcomeSimulated && <p>In the original run, Solana simulation passed for {proposal}. The evidence check blocked signing.</p>}
              </div>
            )}
          </div>
          {proposal
            ? <Link className="primary action-link replay-proof" href={market.receipt}>Verify the finalized receipt ↗</Link>
            : <p className="replay-note">Compare both choices, then check the recorded result.</p>}
        </section>
      </div>
    </>
  );
}
