"use client";

import { useEffect, useState } from "react";
import { positionDollars, positionRisk, type PositionAmounts } from "@/lib/position-risk";

const example: PositionAmounts = ["100", "55", "100", "47"];

export function PositionRisk({ market, primary, verified, exampleAmounts, readOnly }: {
  market: string;
  primary: "Jupiter" | "World";
  verified?: number;
  exampleAmounts?: boolean;
  readOnly: boolean;
}) {
  const key = `aftline:position-risk:${market}`;
  const fields = [`${primary} shares`, `${primary} cost (USD)`, "Polymarket shares", "Polymarket cost (USD)"];
  const outcomes = ["Neither pays", `${primary} only`, "Polymarket only", "Both pay"];
  const [amounts, setAmounts] = useState<PositionAmounts>(exampleAmounts ? example : ["", "", "", ""]);
  useEffect(() => {
    if (exampleAmounts) return;
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (Array.isArray(saved) && saved.length === 4 && saved.every(value => typeof value === "string")) {
        setAmounts([saved[0], saved[1], saved[2], saved[3]]);
      }
    } catch {
      // The calculator also works with storage disabled.
    }
  }, [key, exampleAmounts]);

  function update(next: PositionAmounts) {
    setAmounts(next);
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // The amounts remain available in the current view.
    }
  }

  const scenarios = positionRisk(amounts);
  return <section id="position-risk" tabIndex={-1} className="position-risk" aria-label="Position risk">
    <h3>How much is at risk?</h3>
    <p>Enter shares and total entry costs before fees. Amounts stay in this tab.</p>
    {!readOnly && <button className="text-button" type="button" onClick={() => update(example)}>Try example amounts</button>}
    <div className="risk-fields">
      {fields.map((label, index) => <label key={label}>
        {label}
        <input type="text" inputMode="decimal" value={amounts[index]} maxLength={15} readOnly={readOnly}
          autoComplete="off" onChange={event => {
            const next: PositionAmounts = [...amounts];
            next[index] = event.currentTarget.value.replace(",", ".");
            update(next);
          }} />
      </label>)}
    </div>
    {scenarios ? <table className="risk-scenarios" aria-label="Payout and net result before fees">
      <thead><tr><th scope="col">Pays out</th><th scope="col">Payout</th><th scope="col">Net</th></tr></thead>
      <tbody>{scenarios.map(({ payout, net }, index) => <tr key={outcomes[index]} className={index === verified ? "risk-verified" : undefined}>
        <th scope="row">{outcomes[index]}{index === verified && <span className="risk-proof">Verified outcome</span>}</th>
        <td>{positionDollars(payout)}</td><td>{positionDollars(net, true)}</td>
      </tr>)}</tbody>
    </table> : amounts.some(value => value !== "") && <p role="status">Enter positive share counts and both costs, with up to six decimal places.</p>}
  </section>;
}
