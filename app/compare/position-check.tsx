"use client";

import { useEffect, useRef, useState } from "react";
import { CopyLink } from "../receipts/_components/copy-link";

type Side = "UP" | "DOWN";

export function PositionCheck({ market, outcomes, sharedSide, comparisonPath }: {
  market: string;
  outcomes?: { jupiter: Side; polymarket: Side };
  sharedSide?: Side;
  comparisonPath?: string;
}) {
  const storageKey = `aftline:forecast-side:${market}`;
  const defaultSide = outcomes && outcomes.jupiter !== outcomes.polymarket ? outcomes.polymarket : "DOWN";
  const [jupiter, setJupiter] = useState<Side>(sharedSide ?? defaultSide);
  const [expanded, setExpanded] = useState(Boolean(sharedSide) || !outcomes);
  const [ready, setReady] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    setExpanded(Boolean(sharedSide) || (details.current?.open ?? false));
    setReady(true);
    if (sharedSide) {
      setJupiter(sharedSide);
      return;
    }
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved === "UP" || saved === "DOWN") {
        setJupiter(saved);
        setExpanded(true);
      }
    } catch {
      // The comparison remains available when the browser blocks storage.
    }
  }, [sharedSide, storageKey]);

  function choose(side: Side) {
    setJupiter(side);
    try {
      sessionStorage.setItem(storageKey, side);
    } catch {
      // Keep the choice on the current page.
    }
  }

  const polymarket = jupiter === "UP" ? "DOWN" : "UP";
  const wins = outcomes && Number(outcomes.jupiter === jupiter) + Number(outcomes.polymarket === polymarket);
  const sharePath = comparisonPath && `${comparisonPath}${comparisonPath.includes("?") ? "&" : "?"}side=${jupiter}`;

  return <details ref={details} className="position-check" open={expanded} suppressHydrationWarning
    onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Check opposing positions</summary>
    <div className="choices" role="group" aria-label="Select your Jupiter Forecast side">
      {(["UP", "DOWN"] as const).map(side => <button key={side}
        type="button" className={side === jupiter ? "choice selected" : "choice"} disabled={!ready}
        aria-pressed={side === jupiter} onClick={() => choose(side)}>
        Jupiter {side}
      </button>)}
    </div>
    <div aria-live="polite">
      <p>Your other position is <strong>Polymarket {polymarket}</strong>.</p>
      <p>Both pay zero if Jupiter settles <strong>{polymarket}</strong> and Polymarket settles <strong>{jupiter}</strong>.</p>
      {outcomes && <p className="position-result"><strong>{wins} of 2 positions pay out</strong> in the verified result.</p>}
    </div>
    {sharePath && ready && <div className="receipt-share">
      <CopyLink key={sharePath} path={sharePath} subject="comparison" />
    </div>}
  </details>;
}
