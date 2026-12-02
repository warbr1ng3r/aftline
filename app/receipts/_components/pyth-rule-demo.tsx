"use client";

import { useState } from "react";
import { evaluatePythObservation, type PythObservation, type PythPriceRule } from "@/lib/pyth-rule";

const cases = [
  { id: "recorded", label: "Actual update" },
  { id: "early", label: "One second early" },
  { id: "feed", label: "Different feed" },
] as const;

export function PythRuleDemo({ rule, observation }: { rule: PythPriceRule; observation: PythObservation }) {
  const [selected, setSelected] = useState<(typeof cases)[number]["id"]>("recorded");
  const input = { ...observation };
  if (selected === "early") input.publishedAt = rule.cutoff - 1;
  if (selected === "feed") input.feed = "0".repeat(64);
  const result = evaluatePythObservation(rule, input);
  const failed = "reason" in result;

  return <section className="panel pyth-rule-demo" aria-labelledby="pyth-rule-demo-title">
    <div className="section-lead">
      <h2 id="pyth-rule-demo-title">Test this rule</h2>
      <p>Compare the real Pyth update with simulated changes to its timestamp or feed.</p>
    </div>
    <div className="rule-demo-options" role="group" aria-label="Observation to check">
      {cases.map(({ id, label }) => <button key={id} type="button" className={`choice${id === selected ? " selected" : ""}`}
        aria-pressed={id === selected} onClick={() => setSelected(id)}>{label}</button>)}
    </div>
    <div className={`notice ${failed ? "error" : "success"}`} role="status">
      <span className="rule-demo-context">{selected === "recorded" ? "Recorded observation" : "Simulated observation"}</span>
      <strong>{failed ? "Rejected" : `Accepted · ${result.outcome}`}</strong>
      {failed && <p>{result.reason}</p>}
    </div>
  </section>;
}
