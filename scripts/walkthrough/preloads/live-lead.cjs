// live-lead.cjs — a server preload that lengthens the countdown of the fixture's live window. Not a command.
//
// A preload of the recording pipeline's own server, loaded after the repository's e2e fixture
// tests/browser/fixtures/pinned-catalog.cjs, which stays unchanged. capture.mjs loads it for a storyboard that names it
// under "preloads" (walkthrough.storyboard.json does), so the server runs:
//   node --require ./tests/browser/fixtures/pinned-catalog.cjs --require scripts/walkthrough/preloads/live-lead.cjs \
//        node_modules/next/dist/bin/next start <app> -H 127.0.0.1 -p <port>
// with AFTLINE_TEST_PINNED_CATALOG_MODE_FILE naming the mode file, as the fixture needs, and optionally
// AFTLINE_LIVE_LEAD_SECONDS (a whole number of at least 1, default 6; the storyboard sets 4).
//
// In its mode "captured-proof-manual-live" the repository's fixture answers every Date.now() with one second before
// the captured window closes, so the page starts at "Closes in 0:01". This preload keeps the fixture's clock and
// subtracts (AFTLINE_LIVE_LEAD_SECONDS - 1) seconds in that one mode: the page's server snapshot lies that many seconds
// before the close, and its countdown (measured from the snapshot, app/compare/window-clock.tsx) runs
// 0:06, 0:05, ... 0:01 before "Window closed". In every other mode the clock is the fixture's, unchanged.
// The repository's fixture file itself is not modified; nothing here runs in the browser.
const { readFileSync } = require("node:fs");

const modeFile = process.env.AFTLINE_TEST_PINNED_CATALOG_MODE_FILE;
const lead = Number(process.env.AFTLINE_LIVE_LEAD_SECONDS ?? "6");
if (!Number.isInteger(lead) || lead < 1) {
  throw new Error(`AFTLINE_LIVE_LEAD_SECONDS must be a whole number of at least 1, received "${process.env.AFTLINE_LIVE_LEAD_SECONDS}".`);
}
const fixtureClock = Date.now;
Date.now = () => {
  const manualLive = modeFile !== undefined && readFileSync(modeFile, "utf8") === "captured-proof-manual-live";
  return fixtureClock() - (manualLive ? (lead - 1) * 1_000 : 0);
};
