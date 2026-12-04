"use client";

import { useEffect, useRef, useState } from "react";

type Side = "UP" | "DOWN";

export function PositionCheck({ market, outcomes }: { market: string; outcomes?: { jupiter: Side; polymarket: Side } }) {
  const storageKey = `aftline:forecast-side:${market}`;
  const [jupiter, setJupiter] = useState<Side>(outcomes && outcomes.jupiter !== outcomes.polymarket ? outcomes.polymarket : "DOWN");
  const [expanded, setExpanded] = useState(!outcomes);
  const [ready, setReady] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    setExpanded(details.current?.open ?? false);
    setReady(true);
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved === "UP" || saved === "DOWN") {
        setJupiter(saved);
        setExpanded(true);
      }
    } catch {
      // The comparison remains available when the browser blocks storage.
    }
  }, [storageKey]);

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
  </details>;
}
