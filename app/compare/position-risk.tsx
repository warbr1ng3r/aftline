"use client";

import { Fragment, useEffect, useState } from "react";
import {
  openSettlements, positionDollars, positionLegs, positionRisk, positionSummary, possibleLoss, proofStatus,
  scenarioOutcome, settledScenario, type Legs, type PositionAmounts, type PositionProof, type PositionSides, type RiskSummary,
  type ScenarioRow,
} from "@/lib/position-risk";

const example: PositionAmounts = ["100", "55", "100", "47"];

// A link to the transaction that recorded a venue's payout, as that venue's own card lists it.
export type PayoutLink = { name: string; label: string; url: string };

function Agreement({ scenarios, selected }: {
  scenarios: [ScenarioRow, ScenarioRow, ScenarioRow, ScenarioRow];
  selected: PositionSides;
}) {
  const up = scenarios[settledScenario(selected, { primary: "UP", polymarket: "UP" })];
  const down = scenarios[settledScenario(selected, { primary: "DOWN", polymarket: "DOWN" })];
  const result = ({ payout, net }: ScenarioRow) => <>payout <strong>{positionDollars(payout)}</strong>, net <strong>{positionDollars(net, true)}</strong></>;
  return <p data-testid="risk-agreement">
    {up.payout === down.payout ? <>If both settle the same way, {result(up)} before fees.</>
      : <>If both settle UP, {result(up)}. If both settle DOWN, {result(down)}. Both estimates exclude fees.</>}
  </p>;
}

// The verdict above the table, in the words of the selected sides. Before both payouts are verified it is a possible
// outcome: what could be lost and under which settlements. Once both are verified it is the result that happened.
function RiskVerdict({ summary, selected, names, links }: {
  summary: Exclude<RiskSummary, { state: "incomplete" }>;
  selected: PositionSides;
  names: Legs<string>;
  links?: Partial<Legs<PayoutLink>>;
}) {
  const outcome = scenarioOutcome(summary.scenario, selected, names, summary.state === "possible");
  if (summary.state === "actual") {
    const confirmed = positionLegs.flatMap(leg => links?.[leg] ? [{ leg, link: links[leg]! }] : []);
    return <div className="risk-summary risk-actual" data-testid="risk-summary" data-state="actual">
      <p data-testid="risk-actual">
        <strong>Actual result before fees:</strong> <span data-testid="risk-scenario">{outcome[0].toUpperCase()}{outcome.slice(1)}.</span>{" "}
        Payout <strong className="risk-amount" data-testid="risk-payout">{positionDollars(summary.payout)}</strong>, net{" "}
        <strong className={`risk-amount${summary.net < 0n ? " risk-negative" : summary.net > 0n ? " risk-gain" : ""}`} data-testid="risk-net">{positionDollars(summary.net, true)}</strong>.
      </p>
      {confirmed.length > 0 && <p className="risk-records" data-testid="risk-records">Confirmed records: {confirmed.map(({ leg, link }, index) => <Fragment key={link.url}>
        {index > 0 && " · "}<a className="risk-record" data-leg={leg} href={link.url} target="_blank" rel="noreferrer" title={link.label}>{link.name} ↗</a>
      </Fragment>)}</p>}
    </div>;
  }
  const status = proofStatus(summary.settled, summary.open, names);
  // The settlements still open that bring the worst case about: a venue settles against the reader, or pays them.
  const needed = openSettlements(summary.scenario, selected, summary.settled);
  const loss = possibleLoss(summary);
  return <div className="risk-summary risk-possible" data-testid="risk-summary" data-state="possible">
    {status && <p className="risk-status" data-testid="risk-status">{status}</p>}
    <p data-testid="risk-possible">
      {loss.kind === "loss" ? <>Possible loss <strong className={loss.loss > 0n ? "risk-amount risk-negative" : "risk-amount"} data-testid="risk-loss">{positionDollars(loss.loss)}</strong> before fees if </> : <>No loss before fees: even if </>}
      <span data-testid="risk-condition">{positionLegs.filter(leg => needed[leg] !== undefined).map((leg, index) => <Fragment key={leg}>
        {index > 0 && " and "}{names[leg]} settles <strong>{needed[leg]}</strong>
      </Fragment>)}</span>
      {loss.kind === "loss" ? ": " : ", "}
      {outcome}{loss.kind === "none" && <>, net <strong className={`risk-amount${loss.net > 0n ? " risk-gain" : ""}`} data-testid="risk-net">{positionDollars(loss.net, true)}</strong></>}.
    </p>
  </div>;
}

export function PositionRisk({ market, primary, selected, proofs, links, exampleAmounts, readOnly }: {
  market: string;
  primary: "Jupiter" | "World";
  // The sides the reader holds.
  selected: PositionSides;
  // Each venue's payout proof once the window closed; nothing before the close.
  proofs?: Legs<PositionProof>;
  // The transactions that recorded the payouts, for the links beside an actual result.
  links?: Partial<Legs<PayoutLink>>;
  exampleAmounts?: boolean;
  readOnly: boolean;
}) {
  const key = `aftline:position-risk:${market}${exampleAmounts ? ":example" : ""}`;
  const names = { primary, polymarket: "Polymarket" };
  const fields = [`${primary} shares`, `${primary} cost (USD)`, "Polymarket shares", "Polymarket cost (USD)"];
  const outcomes = ["Neither pays", `${primary} only`, "Polymarket only", "Both pay"];
  const [amounts, setAmounts] = useState<PositionAmounts>(exampleAmounts ? example : ["", "", "", ""]);
  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (Array.isArray(saved) && saved.length === 4 && saved.every(value => typeof value === "string")) {
        setAmounts([saved[0], saved[1], saved[2], saved[3]]);
      }
    } catch {
      // The calculator also works with storage disabled.
    }
  }, [key]);

  function update(next: PositionAmounts) {
    setAmounts(next);
    try {
      sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // The amounts remain available in the current view.
    }
  }

  const scenarios = positionRisk(amounts);
  const summary = positionSummary(amounts, selected, proofs);
  // A row counts as the verified outcome only where both payouts settled a side.
  const verified = summary.state === "actual" ? summary.scenario : undefined;
  return <section id="position-risk" tabIndex={-1} className="position-risk" aria-label="Position risk">
    <h3>How much is at risk?</h3>
    <p>{exampleAmounts ? "Shares and entry costs are prefilled for this example. Results exclude fees." : "Enter shares and total entry costs before fees."} Amounts stay in this tab.</p>
    {exampleAmounts && primary === "World" && <p>The live BTC series publish the same 60-second Chainlink price rule. These amounts show what each combination of recorded payouts would mean.</p>}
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
    {!proofs && primary === "World" && scenarios && <Agreement scenarios={scenarios} selected={selected} />}
    {scenarios && summary.state !== "incomplete" && <RiskVerdict summary={summary} selected={selected} names={names} links={links} />}
    {scenarios ? <table className="risk-scenarios" aria-label="Payout and net result before fees">
      <thead><tr><th scope="col">Pays out</th><th scope="col">Payout</th><th scope="col">Net</th></tr></thead>
      <tbody>{scenarios.map(({ payout, net }, index) => <tr key={outcomes[index]} className={index === verified ? "risk-verified" : undefined}>
        <th scope="row">{outcomes[index]}{index === verified && <span className="risk-proof">Verified outcome</span>}</th>
        <td>{positionDollars(payout)}</td><td>{positionDollars(net, true)}</td>
      </tr>)}</tbody>
    </table> : amounts.some(value => value !== "") && <p role="status">Enter positive share counts and both costs, with up to six decimal places.</p>}
  </section>;
}
