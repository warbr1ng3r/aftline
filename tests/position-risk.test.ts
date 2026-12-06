import assert from "node:assert/strict";
import { test } from "node:test";
import { positionDollars, positionRisk } from "../lib/position-risk";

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
