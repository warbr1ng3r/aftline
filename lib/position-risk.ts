export type PositionAmounts = [jupiterShares: string, jupiterCost: string, polymarketShares: string, polymarketCost: string];
export type Side = "UP" | "DOWN";
export type PositionProof = Side | "pending" | "unavailable" | "rejected";
/** One value for each of the two positions: `primary` is Jupiter Forecast or World, `polymarket` is Polymarket. */
export type Legs<T> = { primary: T; polymarket: T };
export type Leg = keyof Legs<unknown>;
/** The sides the reader holds. */
export type PositionSides = Legs<Side>;
/** What each venue settled, for each venue whose payout is verified. */
export type Settlements = Partial<Legs<Side>>;
/** Each venue whose payout is not verified, with the state of its proof. */
export type OpenProofs = Partial<Legs<Exclude<PositionProof, Side>>>;

const scale = 1_000_000n;

function microUnits(input: string) {
  const amount = /^(\d{0,8})(?:\.(\d{0,6}))?$/.exec(input);
  if (!amount || !(amount[1] || amount[2])) return;
  const [, whole, decimal = ""] = amount;
  return BigInt(whole || "0") * scale + BigInt(decimal.padEnd(6, "0"));
}

/** A row of the payout scenarios: neither pays, the primary venue only, Polymarket only, both. */
export type Scenario = 0 | 1 | 2 | 3;
export type ScenarioRow = { payout: bigint; net: bigint };

export function positionRisk(amounts: PositionAmounts): [ScenarioRow, ScenarioRow, ScenarioRow, ScenarioRow] | undefined {
  const [jupiterShares, jupiterCost, polymarketShares, polymarketCost] = amounts.map(microUnits);
  if (jupiterShares === undefined || jupiterShares === 0n || jupiterCost === undefined ||
    polymarketShares === undefined || polymarketShares === 0n || polymarketCost === undefined) return;

  const totalCost = jupiterCost + polymarketCost;
  // One winning share redeems for $1 on each of the two supported contracts.
  const row = (payout: bigint): ScenarioRow => ({ payout, net: payout - totalCost });
  return [row(0n), row(jupiterShares), row(polymarketShares), row(jupiterShares + polymarketShares)];
}

export function positionDollars(amount: bigint, showGain = false) {
  const sign = amount < 0n ? "−" : showGain && amount > 0n ? "+" : "";
  const absolute = amount < 0n ? -amount : amount;
  const whole = (absolute / scale).toLocaleString("en-US");
  const fraction = (absolute % scale).toString().padStart(6, "0").replace(/0{1,4}$/, "");
  return `${sign}$${whole}.${fraction}`;
}

export const positionLegs = ["primary", "polymarket"] as const;

const isSide = (proof: PositionProof | undefined): proof is Side => proof === "UP" || proof === "DOWN";
const other = (side: Side): Side => side === "UP" ? "DOWN" : "UP";
// Row 1 pays on the primary venue alone, row 2 on Polymarket alone.
const pays = (scenario: number, leg: Leg) => Boolean(scenario & (leg === "primary" ? 1 : 2));

/** The row that two settled outcomes give the selected sides: a position pays when its venue settled its side. */
export function settledScenario(selected: PositionSides, settled: Legs<Side>): Scenario {
  return (Number(settled.primary === selected.primary) + 2 * Number(settled.polymarket === selected.polymarket)) as Scenario;
}

// The row with the lowest net result before fees, the first of equal ones. A settlement that is verified already
// leaves only the rows that agree with it: a confirmed payout can no longer be lost, and a confirmed zero not be won.
export function worstCase(amounts: PositionAmounts, selected: PositionSides, settled: Settlements = {}) {
  const rows = positionRisk(amounts);
  if (!rows) return;
  let worst: Scenario | undefined;
  for (const scenario of [0, 1, 2, 3] as const) {
    const possible = positionLegs.every(leg => settled[leg] === undefined || pays(scenario, leg) === (settled[leg] === selected[leg]));
    if (possible && (worst === undefined || rows[scenario].net < rows[worst].net)) worst = scenario;
  }
  return worst === undefined ? undefined : { scenario: worst, ...rows[worst] };
}

/** Each venue's proof as what it settled, when it is verified, or as an open proof. */
export function proofLegs(proofs?: Legs<PositionProof>): { settled: Settlements; open: OpenProofs } {
  const settled: Settlements = {};
  const open: OpenProofs = {};
  for (const leg of positionLegs) {
    const proof = proofs?.[leg];
    if (isSide(proof)) settled[leg] = proof;
    else if (proof) open[leg] = proof;
  }
  return { settled, open };
}

export type RiskSummary =
  | { state: "incomplete" }
  | { state: "actual"; scenario: Scenario; payout: bigint; net: bigint }
  | { state: "possible"; scenario: Scenario; payout: bigint; net: bigint; settled: Settlements; open: OpenProofs };

// What the four scenarios amount to for the entered positions. Without both verified payouts every number stays a
// possible one; the actual result exists only where both proofs settled a side.
export function positionSummary(amounts: PositionAmounts, selected: PositionSides, proofs?: Legs<PositionProof>): RiskSummary {
  const { settled, open } = proofLegs(proofs);
  const worst = worstCase(amounts, selected, settled);
  if (!worst) return { state: "incomplete" };
  if (proofs && positionLegs.every(leg => isSide(proofs[leg]))) {
    return { state: "actual", scenario: settledScenario(selected, settled as Legs<Side>), payout: worst.payout, net: worst.net };
  }
  return { state: "possible", ...worst, settled, open };
}

const severity = { pending: 0, unavailable: 1, rejected: 2 } as const;

// What the card says while the result is not final: each settlement that is verified, then why the others are open.
// The most severe open proof stands for all of them; a single one names its venue.
export function proofStatus(settled: Settlements, open: OpenProofs, names: Legs<string>) {
  const waiting = positionLegs.filter(leg => open[leg] !== undefined);
  if (!waiting.length) return;
  const failure = waiting.map(leg => open[leg]!).reduce((first, second) => severity[first] < severity[second] ? second : first);
  const every = waiting.length === positionLegs.length;
  const venue = every ? "" : names[waiting[0]];
  const reason = {
    pending: every ? "Neither payout is confirmed yet, so your result is not final."
      : `The ${venue} payout is not confirmed yet, so your result is not final.`,
    unavailable: every ? "The payout proof is temporarily unavailable." : `The ${venue} payout proof is temporarily unavailable.`,
    rejected: every ? "Not verified: a transaction failed its check." : `Not verified: a ${venue} transaction failed its check.`,
  }[failure];
  return [...positionLegs.filter(leg => settled[leg] !== undefined).map(leg => `${names[leg]} settled ${settled[leg]}.`), reason].join(" ");
}

// The settlements still open that bring a scenario about: each venue settles the reader's side, or the other one.
export function openSettlements(scenario: Scenario, selected: PositionSides, settled: Settlements): Partial<Legs<Side>> {
  return Object.fromEntries(positionLegs.filter(leg => settled[leg] === undefined)
    .map(leg => [leg, pays(scenario, leg) ? selected[leg] : other(selected[leg])]));
}

// How the worst case reads: a possible loss of a given amount or, once a payout is confirmed and covers both costs,
// nothing left to lose before fees.
export function possibleLoss(worst: { scenario: Scenario; net: bigint }): { kind: "loss"; loss: bigint } | { kind: "none"; net: bigint } {
  return worst.net < 0n || worst.scenario === 0
    ? { kind: "loss", loss: worst.net < 0n ? -worst.net : 0n }
    : { kind: "none", net: worst.net };
}

// What a scenario means for the selected positions: what they would pay if it came about, or what they did pay.
export function scenarioOutcome(scenario: Scenario, selected: PositionSides, names: Legs<string>, possible: boolean) {
  const only = (leg: Leg) => `only your ${names[leg]} ${selected[leg]} ${possible ? "would pay" : "pays"} out`;
  return [
    possible ? "both of your positions would pay $0" : "neither of your positions pays out",
    only("primary"),
    only("polymarket"),
    `both of your positions ${possible ? "would pay" : "pay"} out`,
  ][scenario];
}

// A link to the transaction that recorded a venue's payout: the last transaction among the venue's records, the link
// its own card shows. Both replayers list the price observations first, and Jupiter's records end with its market
// account, which is no transaction.
export function payoutRecord(name: string, records?: readonly { label: string; url: string }[]) {
  const record = records?.filter(item => item.url.includes("/tx/")).at(-1);
  return record && { name: `${name} payout record`, label: record.label, url: record.url };
}
