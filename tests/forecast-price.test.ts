import assert from "node:assert/strict";
import test from "node:test";
import { centsUsd } from "../lib/forecast-price";

const scale = (decimal: string) => {
  const [dollars, fraction = ""] = decimal.split(".");
  return BigInt(dollars) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
};

test("a price shows whole cents, half a cent rounded up by integer arithmetic", () => {
  // A float reads 0.145 as 0.1449999… and rounds it down.
  assert.equal(Math.round(0.145 * 100), 14);
  assert.equal(centsUsd(scale("0.145")), "$0.15");
  assert.equal(centsUsd(scale("0.144999999999999999")), "$0.14");
  assert.equal(centsUsd(scale("0.135")), "$0.14");
  assert.equal(centsUsd(scale("0.125")), "$0.13");
  // Rounding carries into the dollars.
  assert.equal(centsUsd(scale("9.995")), "$10.00");
  assert.equal(centsUsd(scale("999.995")), "$1,000.00");
  assert.equal(centsUsd(scale("0")), "$0.00");
  // The four observations of the saved 16:15–16:30 UTC receipt.
  assert.equal(centsUsd(scale("54313.63128375207")), "$54,313.63");
  assert.equal(centsUsd(scale("54329.1258367423825")), "$54,329.13");
  assert.equal(centsUsd(scale("54325.502759525960122368")), "$54,325.50");
  assert.equal(centsUsd(scale("54311.925493825970110464")), "$54,311.93");
  assert.equal(centsUsd(scale("13.577265699990011904")), "$13.58");
});
