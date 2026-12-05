// capture-windows-2026-12-05.ts — writes the journal of the five BTC 15-minute windows that Jupiter Forecast published
// last before its series paused, each row through the application's own verification code.
//
//   fnm exec --using 26.14.0 -- pnpm exec tsx scripts/evidence/capture-windows-2026-12-05.ts [--out <file>]
//
// The sample is every scheduled window from 2026-12-05 05:30:00 UTC to 06:45:00 UTC inclusive, fixed by the lead at
// 11:00:54 UTC before any row was read. One window at a time, the script does what /compare does for the Polymarket
// link of a window outside the first journal (app/compare/page.tsx): importForecastPair() finds the window's finalized
// Jupiter market account and its Polymarket listing, then replayJupiter() and replayPolymarket() recalculate both
// payouts from finalized Solana and Polygon records. A row is complete only after both passed, and the file is written
// in the row format of app/evidence/btc-windows.json only when all five rows are. A window whose reads are refused
// (503) is read once more after ten seconds or the endpoint's Retry-After, whichever is longer, and its row then says
// retried; nothing is read a third time. A window that fails twice or is rejected (4xx) ends the run with its reason.
//
// The read log on stderr names every request the application made: UTC time, host, JSON-RPC method or path, HTTP
// status and duration. The default output is app/evidence/btc-windows-2026-12-05.json in the repository.

import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { importForecastPair } from "../../lib/forecast-market";
import { replayJupiter, replayPolymarket } from "../../lib/forecast-receipt";
import { ReviewError } from "../../lib/review-error";

type JournalRow = {
  opensAt: number;
  retried: boolean;
  jupiter: { outcome: string; market: string; openingTransaction: string; settlementTransaction: string };
  polymarket: { condition: string; outcome: string; reportTransaction: string; settlementTransaction: string };
};

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const outFlag = args.indexOf("--out");
if ((outFlag < 0 && args.length) || (outFlag >= 0 && (args.length !== 2 || outFlag !== 0))) {
  console.error("Usage: tsx scripts/evidence/capture-windows-2026-12-05.ts [--out <file>]");
  process.exit(2);
}
const output = resolve(root, outFlag < 0 ? "app/evidence/btc-windows-2026-12-05.json" : args[1]!);

const startsAt = Date.parse("2026-12-05T05:30:00Z") / 1_000;
const sample = Array.from({ length: 5 }, (_, index) => startsAt + index * 900);
// The public Solana RPC refuses a burst of identical reads. The application sequences the reads inside each of its
// steps; the capture keeps those steps apart. The same account is read by the import and again by the Jupiter replay.
const importPauseMs = 2_000;
const windowPauseMs = 3_000;
const refusedPauseSeconds = 10;

const clock = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 16);
const note = (message: string) => console.error(`${new Date().toISOString()} ${message}`);

// Every request of the application passes the global fetch, which the Solana RPC transport looks up at call time.
const nativeFetch = globalThis.fetch;
// What a JSON-RPC answer holds, in one word: a refused read's error, or the size of an answer.
async function digest(response: Response, method: string) {
  if (!response.headers.get("content-type")?.includes("json")) return "";
  try {
    const body = JSON.parse(await response.clone().text()) as { error?: { code?: unknown; message?: unknown }; result?: unknown };
    if (body.error) return ` error ${String(body.error.code ?? "")} ${String(body.error.message ?? "").slice(0, 90)}`;
    if (method === "getProgramAccounts") return ` accounts=${Array.isArray(body.result) ? body.result.length : "null"}`;
    if (method === "getSignaturesForAddress") return ` rows=${Array.isArray(body.result) ? body.result.length : "null"}`;
    if (method === "getTransaction") return ` slot=${(body.result as { slot?: number } | null)?.slot ?? "null"}`;
  } catch { /* the body is not JSON */ }
  return "";
}
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  let method = url.pathname;
  try {
    const body = JSON.parse(String(init?.body)) as { method?: unknown };
    if (typeof body.method === "string") method = body.method;
  } catch { /* a read of an HTTP API is named by its path */ }
  const startedAt = Date.now();
  try {
    const response = await nativeFetch(input, init);
    const retryAfter = response.headers.get("retry-after");
    note(`${url.host} ${method} ${response.status} ${Date.now() - startedAt} ms${retryAfter ? ` Retry-After ${retryAfter}` : ""}${await digest(response, method)}`);
    return response;
  } catch (error) {
    // A read the application cut off at its budget rejects with the abort's reason, which need not be an Error.
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : `a rejection ${JSON.stringify(error)}`;
    note(`${url.host} ${method} failed after ${Date.now() - startedAt} ms: ${reason.slice(0, 200)}`);
    throw error;
  }
};

async function verify(opensAt: number): Promise<JournalRow> {
  const pair = await importForecastPair(`https://polymarket.com/event/btc-updown-15m-${opensAt}`);
  if (pair.opensAt !== opensAt || pair.closesAt !== opensAt + 900 || pair.polymarket.slug !== `btc-updown-15m-${opensAt}` ||
      pair.jupiter.compacted) throw new Error("The imported pair is not the open Jupiter market of this exact window.");
  await delay(importPauseMs);
  const [jupiter, polymarket] = await Promise.all([replayJupiter(pair), replayPolymarket(pair)]);
  if (!jupiter || !polymarket) throw new Error("A venue has no finalized payout for this window yet.");
  const transaction = (records: { label: string; url: string }[], label: string) => {
    const record = records.find(({ label: name }) => name === label);
    if (!record) throw new Error(`The verification returned no "${label}".`);
    return new URL(record.url).pathname.split("/").at(-1)!;
  };
  const row: JournalRow = {
    opensAt,
    retried: false,
    jupiter: {
      outcome: jupiter.outcome, market: pair.jupiter.market,
      openingTransaction: transaction(jupiter.records, "Opening price transaction"),
      settlementTransaction: transaction(jupiter.records, "Closing price and outcome transaction"),
    },
    polymarket: {
      condition: pair.polymarket.condition, outcome: polymarket.outcome,
      reportTransaction: transaction(polymarket.records, "Price report transaction").toLowerCase(),
      settlementTransaction: transaction(polymarket.records, "Payout transaction").toLowerCase(),
    },
  };
  note(`window ${clock(opensAt)}–${clock(opensAt + 900)}: Jupiter ${row.jupiter.outcome} (${jupiter.open.toString()} → ${jupiter.close.toString()}), ` +
    `Polymarket ${row.polymarket.outcome} (${polymarket.open.toString()} → ${polymarket.close.toString()})`);
  return row;
}

async function capture(opensAt: number) {
  let retried = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return { row: await verify(opensAt), retried };
    } catch (error) {
      const refused = error instanceof ReviewError && error.status >= 500;
      if (!refused || attempt > 1) throw error;
      const wait = Math.max(refusedPauseSeconds, (error as ReviewError).retryAfter ?? 0);
      note(`window ${clock(opensAt)}–${clock(opensAt + 900)} refused: ${error instanceof Error ? error.message : String(error)} ` +
        `Reading it once more in ${wait} s.`);
      await delay(wait * 1_000);
      retried = true;
    }
  }
}

try {
  const rows: JournalRow[] = [];
  for (const [index, opensAt] of sample.entries()) {
    if (index) await delay(windowPauseMs);
    const { row, retried } = await capture(opensAt);
    rows.push({ ...row, retried });
  }
  const transactions = rows.flatMap(({ jupiter, polymarket }) => [
    jupiter.market, jupiter.openingTransaction, jupiter.settlementTransaction,
    polymarket.condition, polymarket.reportTransaction, polymarket.settlementTransaction,
  ]);
  if (new Set(transactions).size !== 30 || rows.some(({ jupiter, polymarket }) =>
    !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(jupiter.market) ||
    ![jupiter.openingTransaction, jupiter.settlementTransaction].every(value => /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value)) ||
    !/^0x[0-9a-f]{64}$/.test(polymarket.condition) ||
    ![polymarket.reportTransaction, polymarket.settlementTransaction].every(value => /^0x[0-9a-f]{64}$/.test(value)) ||
    ![jupiter.outcome, polymarket.outcome].every(outcome => outcome === "UP" || outcome === "DOWN"))) {
    throw new Error("The rows do not have the shape of the first journal, or a transaction repeats.");
  }
  await writeFile(output, `${JSON.stringify(rows, null, 2)}\n`);
  for (const { opensAt, retried, jupiter, polymarket } of rows) {
    console.log(`${clock(opensAt)}–${clock(opensAt + 900)}${retried ? " (retried)" : ""} Jupiter ${jupiter.outcome} Polymarket ${polymarket.outcome}`);
  }
  note(`wrote ${rows.length} rows to ${output}`);
  process.exit(0);
} catch (error) {
  note(`failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
