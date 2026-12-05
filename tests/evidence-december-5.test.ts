import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import windows from "../app/evidence/btc-windows.json";
import paused from "../app/evidence/btc-windows-2026-12-05.json";
import { accountsReadAt, seriesFirstOpensAt, seriesLastOpensAt, seriesReadAt, seriesWindows } from "../app/evidence/jupiter-series-pause";

const file = (path: string) => readFileSync(new URL(path, import.meta.url));
const utcTime = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
// A Solana address is 32 bytes and a signature 64 bytes in base58; a condition and a transaction hash are 32 bytes in hex.
const address = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;
const signature = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/;
const hash = /^0x[0-9a-f]{64}$/;

test("the first journal is unchanged", () => {
  assert.equal(createHash("sha256").update(file("../app/evidence/btc-windows.json")).digest("hex"),
    "7283c6a9a5feb9ea007b9a185c150d1f0a85cf0d556a562f62ffa84ed7871322");
  assert.equal(windows.length, 48);
});

test("the December 5 journal holds exactly the five windows fixed before any row was read", () => {
  const startsAt = Date.parse("2026-12-05T05:30:00Z") / 1_000;
  assert.equal(startsAt, 1_796_448_600);
  assert.deepEqual(paused.map(row => row.opensAt), Array.from({ length: 5 }, (_, index) => startsAt + index * 900));
  assert.equal(paused.at(-1)!.opensAt, 1_796_452_200);
  for (const row of paused) {
    assert.deepEqual(Object.keys(row), ["opensAt", "retried", "jupiter", "polymarket"]);
    assert.deepEqual(Object.keys(row.jupiter), ["outcome", "market", "openingTransaction", "settlementTransaction"]);
    assert.deepEqual(Object.keys(row.polymarket), ["condition", "outcome", "reportTransaction", "settlementTransaction"]);
    assert.equal(typeof row.retried, "boolean");
    assert.ok(row.jupiter.outcome === "UP" || row.jupiter.outcome === "DOWN", "Jupiter's outcome is UP or DOWN");
    assert.ok(row.polymarket.outcome === "UP" || row.polymarket.outcome === "DOWN", "Polymarket's outcome is UP or DOWN");
    assert.match(row.jupiter.market, address);
    assert.match(row.jupiter.openingTransaction, signature);
    assert.match(row.jupiter.settlementTransaction, signature);
    assert.match(row.polymarket.condition, hash);
    assert.match(row.polymarket.reportTransaction, hash);
    assert.match(row.polymarket.settlementTransaction, hash);
  }
  const transactions = paused.flatMap(({ jupiter, polymarket }) => [
    jupiter.openingTransaction, jupiter.settlementTransaction, polymarket.reportTransaction, polymarket.settlementTransaction,
  ]);
  assert.equal(new Set(transactions).size, 20);
  assert.equal(new Set(paused.map(({ jupiter }) => jupiter.market)).size, 5);
  assert.equal(new Set(paused.map(({ polymarket }) => polymarket.condition)).size, 5);
});

test("the research note states the journal's rows and the minute of the read the page names", () => {
  const note = file("../research/jupiter-series-pause-2026-12-05.md").toString("utf8");
  const lines = note.split("\n");
  const identifiers = (text: string) => new Set(text.match(/[1-9A-HJ-NP-Za-km-z]{43,88}|0x[0-9a-f]{64}/g));
  for (const row of paused) {
    const window = `${utcTime(row.opensAt)}–${utcTime(row.opensAt + 900)}`;
    // One line of the note's table of rows starts with the window's two times and nothing else.
    const found = lines.filter(line => line.startsWith(`| ${window} |`));
    assert.equal(found.length, 1, `${window} has one line`);
    const [, , jupiter, polymarket] = found[0].split("|").map(cell => cell.trim());
    assert.deepEqual(identifiers(jupiter), new Set([row.jupiter.market, row.jupiter.openingTransaction, row.jupiter.settlementTransaction]), `${window}, Jupiter`);
    assert.deepEqual(identifiers(polymarket), new Set([row.polymarket.condition, row.polymarket.reportTransaction,
      row.polymarket.settlementTransaction]), `${window}, Polymarket`);
    assert.ok(jupiter.includes(`[${row.jupiter.outcome}]`), `${window}: Jupiter ${row.jupiter.outcome}`);
    assert.ok(polymarket.includes(`[${row.polymarket.outcome}]`), `${window}: Polymarket ${row.polymarket.outcome}`);
  }
  assert.ok(note.includes(`opensAt ${paused[0].opensAt}`) && note.includes(`opensAt ${paused.at(-1)!.opensAt}`), "the boundary's two opening times");
  const readAt = Date.parse(accountsReadAt);
  assert.equal(new Date(readAt).toISOString().slice(0, 10), "2026-12-05", "the accounts were read on December 5");
  assert.ok(note.includes(`read at ${utcTime(readAt / 1_000)} UTC on December 5`), "the note states the minute of the listing read");
});

test("the run before the pause runs from its first window to the last window of the journal without a missing one, and the note states it", () => {
  const last = seriesLastOpensAt;
  assert.equal(last, paused.at(-1)!.opensAt, "the run stops at the last window of the journal");
  assert.equal(new Date(seriesFirstOpensAt * 1_000).toISOString().slice(0, 19), "2026-07-22T08:30:00", "the run's first window");
  assert.equal((last - seriesFirstOpensAt) / 900 + 1, seriesWindows, "one window every 900 seconds from the first to the last, both counted");
  const readAt = Date.parse(seriesReadAt);
  assert.equal(new Date(readAt).toISOString().slice(0, 10), "2026-12-05", "the two listings of the run were read on December 5");
  assert.ok(readAt > Date.parse(accountsReadAt), "they were read after the listing the first sentence names");
  const note = file("../research/jupiter-series-pause-2026-12-05.md").toString("utf8");
  for (const text of [`opensAt ${seriesFirstOpensAt}`, `opensAt ${last}`, `${seriesWindows.toLocaleString("en-US")} windows`,
    `read at ${utcTime(readAt / 1_000)} UTC on December 5`]) {
    assert.ok(note.includes(text), `the note states "${text}"`);
  }
});
