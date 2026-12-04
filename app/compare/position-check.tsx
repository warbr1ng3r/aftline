"use client";

import { useState } from "react";

type Side = "UP" | "DOWN";

export function PositionCheck({ outcomes }: { outcomes?: { jupiter: Side; polymarket: Side } }) {
  const [jupiter, setJupiter] = useState<Side>(outcomes && outcomes.jupiter !== outcomes.polymarket ? outcomes.polymarket : "DOWN");
  const [expanded, setExpanded] = useState(!outcomes);
  const polymarket = jupiter === "UP" ? "DOWN" : "UP";
  const wins = outcomes && Number(outcomes.jupiter === jupiter) + Number(outcomes.polymarket === polymarket);

  return <details className="position-check" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Check opposing positions</summary>
    <div className="choices" role="group" aria-label="Select your Jupiter Forecast side">
      {(["UP", "DOWN"] as const).map(side => <button key={side}
        type="button" className={side === jupiter ? "choice selected" : "choice"}
        aria-pressed={side === jupiter} onClick={() => setJupiter(side)}>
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
