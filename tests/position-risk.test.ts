import assert from "node:assert/strict";
import { test } from "node:test";
import {
  openSettlements, payoutRecord, possibleLoss, positionDollars, positionRisk, positionSummary, proofLegs, proofStatus,
  settledScenario, scenarioOutcome, worstCase, type Legs, type PositionAmounts, type PositionProof, type PositionSides,
  type Scenario, type Settlements, type Side,
} from "../lib/position-risk";

const sides: PositionSides[] = (["UP", "DOWN"] as Side[]).flatMap(primary =>
  (["UP", "DOWN"] as Side[]).map(polymarket => ({ primary, polymarket })));
const proofs: PositionProof[] = ["UP", "DOWN", "pending", "unavailable", "rejected"];
const downUp: PositionSides = { primary: "DOWN", polymarket: "UP" };
const names: Legs<string> = { primary: "Jupiter", polymarket: "Polymarket" };
const example: PositionAmounts = ["100", "55", "100", "47"];
const scenarios: Scenario[] = [0, 1, 2, 3];
const isVerified = (proof: PositionProof) => proof === "UP" || proof === "DOWN";
const status = (given: Legs<PositionProof>) => proofStatus(proofLegs(given).settled, proofLegs(given).open, names);

test("computes payouts and costs in exact microdollars for unequal positions", () => {
  const rows = positionRisk(["12.345678", "4.25", "6.5", ".000001"]);
  assert.deepEqual(rows?.map(({ payout, net }) => [positionDollars(payout), positionDollars(net, true)]), [
    ["$0.00", "−$4.250001"], ["$12.345678", "+$8.095677"],
    ["$6.50", "+$2.249999"], ["$18.845678", "+$14.595677"],
  ]);
  assert.equal(positionDollars(0n, true), "$0.00");
});

test("requires positive shares and accepts zero costs without rounding invalid inputs", () => {
  assert.equal(positionRisk(["1", "0", "1", "0"])?.[0].net, 0n);
  for (const invalid of ["", ".", "-1", "1e2", "1.0000001", "100000000"]) {
    assert.equal(positionRisk([invalid, "0", "1", "0"]), undefined);
    assert.equal(positionRisk(["1", invalid, "1", "0"]), undefined);
  }
  assert.equal(positionRisk(["0", "0", "1", "0"]), undefined);
});

test("selects the row that two settled outcomes give the selected sides, for every combination", () => {
  for (const selected of sides) for (const settled of sides) {
    // An oracle in dollars: each position pays its share count when its venue settled its side.
    const [primaryShares, , polymarketShares] = example;
    const expected = Number(settled.primary === selected.primary) * Number(primaryShares) +
      Number(settled.polymarket === selected.polymarket) * Number(polymarketShares);
    assert.equal(positionRisk(example)?.[settledScenario(selected, settled)].payout, BigInt(expected) * 1_000_000n);
  }
  assert.equal(settledScenario(downUp, { primary: "UP", polymarket: "DOWN" }), 0);
  assert.equal(settledScenario(downUp, { primary: "DOWN", polymarket: "UP" }), 3);
  assert.equal(settledScenario(downUp, { primary: "DOWN", polymarket: "DOWN" }), 1);
  assert.equal(settledScenario(downUp, { primary: "UP", polymarket: "UP" }), 2);
});

test("the worst case before the close is neither position paying, whatever the amounts", () => {
  assert.deepEqual(worstCase(example, downUp), { scenario: 0, payout: 0n, net: -102_000_000n });
  assert.equal(positionDollars(-worstCase(example, downUp)!.net), "$102.00");
  const amountsList: PositionAmounts[] = [
    ["100", "100", "100", "0"], ["1", "0", "99999999", "99999999.999999"], ["7", "1", "7", "1"],
    ["0.000001", "0.000001", "0.000001", "0.000001"], ["12345678", "87654321.123456", "87654321", "12345678.654321"],
  ];
  for (const amounts of amountsList) {
    const rows = positionRisk(amounts)!;
    for (const selected of sides) {
      const worst = worstCase(amounts, selected)!;
      assert.equal(worst.scenario, 0);
      assert.ok(rows.every(row => worst.net <= row.net), "no row has a lower net result");
      // Both choices risk the same until a payout is verified.
      assert.deepEqual(worstCase(amounts, { primary: "UP", polymarket: "DOWN" }), worst);
    }
  }
});

test("zero cost: the worst case is $0 and nothing negative is shown", () => {
  const free: PositionAmounts[] = [["1", "0", "1", "0"], ["100", "0", "100", "0"], ["0.000001", "0", "1", "0"]];
  for (const amounts of free) {
    const worst = worstCase(amounts, downUp)!;
    assert.equal(worst.net, 0n);
    assert.equal(positionDollars(worst.net), "$0.00");
    assert.equal(positionDollars(worst.net, true), "$0.00");
    assert.ok(positionRisk(amounts)!.every(row => !positionDollars(row.net, true).startsWith("−")));
  }
});

test("keeps exact microdollars at the largest values and at six decimal places", () => {
  const largest = worstCase(["99999999", "99999999.999999", "99999999", "99999999.999999"], downUp)!;
  assert.equal(largest.net, -199_999_999_999_998n);
  assert.equal(positionDollars(-largest.net), "$199,999,999.999998");
  const micro = worstCase(["0.000002", "0.000001", "0.000001", "0.000001"], downUp)!;
  assert.equal(micro.net, -2n);
  assert.equal(positionDollars(-micro.net), "$0.000002");
  // A cost above what the shares can ever pay loses in every row, by exact microdollars.
  const above = worstCase(["1", "1.000001", "1", "1.000001"], downUp)!;
  assert.equal(above.net, -2_000_002n);
  assert.equal(positionRisk(["1", "1.000001", "1", "1.000001"])?.[3].net, -2n);
});

test("a verified payout can no longer be lost and a verified zero no longer won", () => {
  // Polymarket settled the reader's side: the worst that remains is the primary venue paying nothing.
  const polymarketPays: Settlements = { polymarket: "UP" };
  assert.equal(worstCase(example, downUp, polymarketPays)?.scenario, 2);
  assert.equal(worstCase(example, downUp, polymarketPays)?.net, -2_000_000n);
  // Where the confirmed share count exceeds both costs, nothing can be lost.
  const safe = worstCase(["1", "10", "100", "47"], downUp, polymarketPays)!;
  assert.equal(safe.scenario, 2);
  assert.equal(safe.net, 43_000_000n);
  // The primary venue paid the reader's side and Polymarket is still open.
  assert.deepEqual(worstCase(example, downUp, { primary: "DOWN" }), { scenario: 1, payout: 100_000_000n, net: -2_000_000n });
  // A verified zero on either side leaves both paying nothing as the worst case.
  assert.equal(worstCase(example, downUp, { polymarket: "DOWN" })?.scenario, 0);
  assert.equal(worstCase(example, downUp, { primary: "UP" })?.scenario, 0);
  // Equal share counts tie the two single-venue rows; the verified one is chosen, not the first.
  assert.equal(positionRisk(example)?.[1].net, positionRisk(example)?.[2].net);
  assert.equal(worstCase(example, downUp, { polymarket: "UP" })?.scenario, 2);
  assert.equal(worstCase(example, downUp, { primary: "DOWN" })?.scenario, 1);
});

test("with both payouts verified the only possible row is the one that happened, even where another pays less", () => {
  for (const selected of sides) for (const settled of sides) {
    const expected = settledScenario(selected, settled);
    const worst = worstCase(example, selected, settled)!;
    assert.equal(worst.scenario, expected);
    assert.deepEqual(worst, { scenario: expected, ...positionRisk(example)![expected] });
  }
  // The reader lost both positions although each venue paid its other side: row 0, not a row that pays more.
  assert.equal(worstCase(example, downUp, { primary: "UP", polymarket: "DOWN" })?.scenario, 0);
});

test("the worst case is never above a row that is still possible", () => {
  const amountsList: PositionAmounts[] = [example, ["1", "0", "1", "0"], ["3", "7.000001", "9.999999", "0.5"]];
  for (const amounts of amountsList) {
    const rows = positionRisk(amounts)!;
    for (const selected of sides) {
      for (const primary of [undefined, "UP", "DOWN"] as const) for (const polymarket of [undefined, "UP", "DOWN"] as const) {
        const settled: Settlements = { ...(primary && { primary }), ...(polymarket && { polymarket }) };
        const worst = worstCase(amounts, selected, settled)!;
        const possible = scenarios.filter(scenario =>
          (primary === undefined || Boolean(scenario & 1) === (primary === selected.primary)) &&
          (polymarket === undefined || Boolean(scenario & 2) === (polymarket === selected.polymarket)));
        assert.ok(possible.includes(worst.scenario), "the worst case is a possible settlement");
        assert.ok(possible.every(scenario => worst.net <= rows[scenario].net), "no possible row loses more");
      }
    }
  }
});

test("splits proofs into the settlements they verified and the proofs still open", () => {
  assert.deepEqual(proofLegs(), { settled: {}, open: {} });
  assert.deepEqual(proofLegs({ primary: "UP", polymarket: "rejected" }), { settled: { primary: "UP" }, open: { polymarket: "rejected" } });
  assert.deepEqual(proofLegs({ primary: "pending", polymarket: "unavailable" }),
    { settled: {}, open: { primary: "pending", polymarket: "unavailable" } });
});

test("the summary is incomplete without all four amounts, whatever the proofs", () => {
  const both: Legs<PositionProof> = { primary: "UP", polymarket: "DOWN" };
  const incomplete: PositionAmounts[] = [["", "", "", ""], ["100", "55", "100", ""], ["0", "55", "100", "47"], ["100", "-1", "100", "47"],
    ["100", "55", "100", "1.0000001"], ["abc", "55", "100", "47"]];
  for (const amounts of incomplete) {
    assert.deepEqual(positionSummary(amounts, downUp), { state: "incomplete" });
    assert.deepEqual(positionSummary(amounts, downUp, both), { state: "incomplete" });
  }
});

test("before the close the summary is only a possible outcome", () => {
  assert.deepEqual(positionSummary(example, downUp), {
    state: "possible", scenario: 0, payout: 0n, net: -102_000_000n, settled: {}, open: {},
  });
});

test("the actual result exists only where both proofs settled a side", () => {
  let actual = 0;
  for (const primary of proofs) for (const polymarket of proofs) {
    const summary = positionSummary(example, downUp, { primary, polymarket });
    if (isVerified(primary) && isVerified(polymarket)) {
      actual++;
      const scenario = settledScenario(downUp, { primary, polymarket });
      assert.deepEqual(summary, { state: "actual", scenario, ...positionRisk(example)![scenario] });
    } else assert.equal(summary.state, "possible", `${primary} + ${polymarket} is not a result`);
  }
  assert.equal(actual, 4);
  // One verified payout and one still open: the verified settlement narrows the worst case.
  assert.deepEqual(positionSummary(example, downUp, { primary: "pending", polymarket: "UP" }), {
    state: "possible", scenario: 2, payout: 100_000_000n, net: -2_000_000n, settled: { polymarket: "UP" }, open: { primary: "pending" },
  });
  assert.deepEqual(positionSummary(example, downUp, { primary: "rejected", polymarket: "pending" }), {
    state: "possible", scenario: 0, payout: 0n, net: -102_000_000n, settled: {}, open: { primary: "rejected", polymarket: "pending" },
  });
});

test("says plainly why a result is not final, naming the venue whose payout is open", () => {
  assert.equal(status({ primary: "pending", polymarket: "UP" }),
    "Polymarket settled UP. The Jupiter payout is not confirmed yet, so your result is not final.");
  assert.equal(status({ primary: "DOWN", polymarket: "pending" }),
    "Jupiter settled DOWN. The Polymarket payout is not confirmed yet, so your result is not final.");
  assert.equal(status({ primary: "pending", polymarket: "pending" }), "Neither payout is confirmed yet, so your result is not final.");
  assert.equal(status({ primary: "unavailable", polymarket: "unavailable" }), "The payout proof is temporarily unavailable.");
  assert.equal(status({ primary: "DOWN", polymarket: "unavailable" }),
    "Jupiter settled DOWN. The Polymarket payout proof is temporarily unavailable.");
  assert.equal(status({ primary: "rejected", polymarket: "rejected" }), "Not verified: a transaction failed its check.");
  assert.equal(status({ primary: "rejected", polymarket: "UP" }), "Polymarket settled UP. Not verified: a Jupiter transaction failed its check.");
  assert.equal(status({ primary: "rejected", polymarket: "pending" }), "Not verified: a transaction failed its check.");
  // A failed check outranks an unavailable proof, which outranks a pending one.
  assert.equal(status({ primary: "unavailable", polymarket: "rejected" }), "Not verified: a transaction failed its check.");
  assert.equal(status({ primary: "pending", polymarket: "unavailable" }), "The payout proof is temporarily unavailable.");
  assert.equal(status({ primary: "UP", polymarket: "unavailable" }),
    "Jupiter settled UP. The Polymarket payout proof is temporarily unavailable.");
});

test("a result that is final, or a window that is still open, has no status to state", () => {
  assert.equal(status({ primary: "UP", polymarket: "DOWN" }), undefined);
  assert.equal(status({ primary: "DOWN", polymarket: "DOWN" }), undefined);
  assert.equal(proofStatus({}, {}, names), undefined);
});

test("names the settlements still open that would bring a scenario about", () => {
  assert.deepEqual(openSettlements(0, downUp, {}), { primary: "UP", polymarket: "DOWN" });
  assert.deepEqual(openSettlements(0, { primary: "UP", polymarket: "DOWN" }, {}), { primary: "DOWN", polymarket: "UP" });
  // A venue that already settled against the reader needs no condition: its position pays nothing either way.
  assert.deepEqual(openSettlements(0, downUp, { polymarket: "DOWN" }), { primary: "UP" });
  assert.deepEqual(openSettlements(0, downUp, { primary: "UP" }), { polymarket: "DOWN" });
  // A venue that already paid the reader: the worst case needs the other one to settle against the reader.
  assert.deepEqual(openSettlements(2, downUp, { polymarket: "UP" }), { primary: "UP" });
  assert.deepEqual(openSettlements(1, downUp, { primary: "DOWN" }), { polymarket: "DOWN" });
  assert.deepEqual(openSettlements(3, downUp, { polymarket: "UP" }), { primary: "DOWN" });
  assert.deepEqual(openSettlements(3, downUp, { primary: "DOWN", polymarket: "UP" }), {});
});

test("reads the worst case as a possible loss, or as nothing left to lose once a payout covers the costs", () => {
  assert.deepEqual(possibleLoss({ scenario: 0, net: -102_000_000n }), { kind: "loss", loss: 102_000_000n });
  // Nothing paid for the positions: the loss is $0.00, never a negative number.
  assert.deepEqual(possibleLoss({ scenario: 0, net: 0n }), { kind: "loss", loss: 0n });
  // Only once a payout is confirmed can the worst case keep a net result of zero or more.
  assert.deepEqual(possibleLoss({ scenario: 2, net: 0n }), { kind: "none", net: 0n });
  assert.deepEqual(possibleLoss({ scenario: 1, net: 43_000_000n }), { kind: "none", net: 43_000_000n });
  assert.deepEqual(possibleLoss({ scenario: 2, net: -1n }), { kind: "loss", loss: 1n });
  const zero = possibleLoss({ scenario: 0, net: 0n });
  assert.ok(zero.kind === "loss");
  assert.equal(positionDollars(zero.loss), "$0.00");
});

test("describes each scenario for the selected positions, as possible or as actual", () => {
  assert.deepEqual(scenarios.map(scenario => scenarioOutcome(scenario, downUp, names, true)), [
    "both of your positions would pay $0", "only your Jupiter DOWN would pay out",
    "only your Polymarket UP would pay out", "both of your positions would pay out",
  ]);
  assert.deepEqual(scenarios.map(scenario => scenarioOutcome(scenario, downUp, names, false)), [
    "neither of your positions pays out", "only your Jupiter DOWN pays out",
    "only your Polymarket UP pays out", "both of your positions pay out",
  ]);
  assert.equal(scenarioOutcome(1, { primary: "UP", polymarket: "DOWN" }, { primary: "World", polymarket: "Polymarket" }, false),
    "only your World UP pays out");
  // The wording never claims the old count of a retired sentence.
  for (const scenario of scenarios) for (const possible of [true, false]) {
    assert.ok(!/of 2 positions pay out/.test(scenarioOutcome(scenario, downUp, names, possible)));
  }
});

test("links the transaction that recorded each payout: the last transaction among the venue's records", () => {
  const jupiter = [
    { label: "Opening price transaction", url: "https://explorer.solana.com/tx/opening" },
    { label: "Closing price and outcome transaction", url: "https://explorer.solana.com/tx/closing" },
    { label: "Finalized market account", url: "https://explorer.solana.com/address/market" },
  ];
  assert.deepEqual(payoutRecord("Jupiter Forecast", jupiter),
    { name: "Jupiter Forecast payout record", label: "Closing price and outcome transaction", url: "https://explorer.solana.com/tx/closing" });
  const polymarket = [
    { label: "Price report transaction", url: "https://polygonscan.com/tx/0xreport" },
    { label: "Payout transaction", url: "https://polygonscan.com/tx/0xpayout" },
  ];
  assert.deepEqual(payoutRecord("Polymarket", polymarket),
    { name: "Polymarket payout record", label: "Payout transaction", url: "https://polygonscan.com/tx/0xpayout" });
  assert.deepEqual(payoutRecord("World", [{ label: "World settlement transaction", url: "https://explorer.solana.com/tx/settlement" }]),
    { name: "World payout record", label: "World settlement transaction", url: "https://explorer.solana.com/tx/settlement" });
  // Nothing verified, or a record that is not a transaction, gives no link.
  for (const records of [undefined, [], [{ label: "Finalized market account", url: "https://explorer.solana.com/address/market" }]]) {
    assert.equal(payoutRecord("Jupiter Forecast", records), undefined);
  }
});
