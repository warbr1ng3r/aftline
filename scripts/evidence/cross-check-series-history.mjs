// cross-check-series-history.mjs — two listings of the issuer program's market accounts and an exact search for a sample of the
// windows between them, read from Solana mainnet with plain JSON-RPC requests and the decoders written here.
//
//   fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-series-history.mjs <report.json>
//
// The claim under test: the issuer program 2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3 holds, at finalized commitment, a BTC
// 15-minute market for every 15-minute window from the one opening at 1784709000 (2026-07-22 08:30:00 UTC) to the one opening at
// 1796452200 (2026-12-05 06:30:00 UTC), 13,049 windows, and no market of that series that opened later. Nothing is imported from
// lib/, nothing is written to the chain and no key is read: public reads of api.mainnet-beta.solana.com only.
//
// A market is one account in one of two layouts. The open one is Anchor's Market, 676 bytes; the one the issuer writes about a day
// after the market opened is ClosedMarket, 35 bytes. Both begin with eight bytes of discriminator, a version byte at 8 and the
// opening time, a u64 in little-endian, at 9–17; only the open one names the Chainlink feed, at 22–54. A number at 9–17 below 10¹²
// is a time in seconds; the BTC 5-minute series keeps its opening time there in units of 10⁻⁴ s, about 1.8 × 10¹³. The slices read
// are long enough to check every filter again in the bytes returned: 70 bytes of the open layout, 17 of the compacted one. The run
// reads the two u64 that follow the feed of the open layout, at 54–62 and at 62–70, and reports which of them is the closing time.
//
// What the run does, in order:
//   1. The base58 encoder and decoder against values computed by hand and published ones, and against each other on byte strings
//      and texts from the seeded generator; the two discriminators against Anchor's rule (the first eight bytes of SHA-256 of
//      "account:" and the type's name); the issuer address against the chain; the range against the times and the count named.
//   2. Two listings at finalized commitment: the open layout for the BTC/USD feed, read first; then the compacted layout. Each read's
//      time is this machine's clock's; the context slot and that slot's time on the chain are recorded.
//   3. The two listings together, the state at the first read: the windows of the range held, those missing, the opening times held
//      by two different accounts, every opening time on the grid after the last window, and the accounts of other series.
//   4. Sixty windows of the range drawn with the seeded generator, each searched for exactly (data size, discriminator and opening
//      time; for the open layout the feed too) in both layouts: one account in one layout, the one the listings held.
//   5. The twelve windows after the last, which must be held by no account, and the last window itself, which must be held by one.
//
// The facts read are written as JSON to <report.json>, the accounts of the two listings last. The exit status is 0 only when every
// comparison holds, otherwise 1 with the comparisons that failed on stdout. A duplicate is an opening time held by two different
// accounts: an account that is open in the first listing and compacted in the second was compacted between the two reads, is counted
// once and is listed on its own. A compacted account names neither a feed nor a closing time: it is taken to be the series' when its
// opening time is a time in seconds on the grid of 900 s inside the range, which is the weaker half of this method.
//
// A read starts 1.3 s after the previous one ended. A refused read (HTTP 429 or 5xx, a transport failure, a JSON-RPC error) is
// repeated once after twelve seconds or the endpoint's Retry-After, whichever is longer: a listing refused twice ends the run, a
// search refused twice is recorded and fails its comparison. The read log is on stderr and in the report.

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const ISSUER = "2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3";
const OPEN = { name: "open", anchorName: "account:Market", space: 676, discriminator: "dbbed53700e3c69a", slice: { offset: 0, length: 70 } };
const COMPACTED = { name: "compacted", anchorName: "account:ClosedMarket", space: 35, discriminator: "631933fea1b49493", slice: { offset: 0, length: 17 } };
const BTC_USD_FEED = "00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8";
const FIRST = 1_784_709_000n;
const LAST = 1_796_452_200n;
const STEP = 900n;
const NAMED_WINDOWS = 13_049;
const SAMPLE_SIZE = 60;
const SAMPLE_SEED = "aftline/iter8-series-check";
const FOLLOWING = 12;
const CONTROL_PREFIX = "7JEvK54y";
const PAUSE_MS = 1_300;
const REFUSED_PAUSE_MS = 12_000;
const LIST_TIMEOUT_MS = 90_000;
const MAX_LISTED = 200;
const MAX_KEPT = 5_000;
// Where a number read at 9–17 sits.
const IN_RANGE = "seconds, on the grid, in the range";
const AFTER_LAST = "seconds, on the grid, after the last";
const BEFORE_FIRST = "seconds, on the grid, before the first";
const OFF_GRID = "seconds, off the grid";
const NOT_A_TIME = "under 10⁹: not a time in seconds";
const TEN_THOUSANDTHS = "units of 10⁻⁴ s";
const UNREADABLE = "unreadable";
const ORDER = [IN_RANGE, AFTER_LAST, BEFORE_FIRST, OFF_GRID, NOT_A_TIME, TEN_THOUSANDTHS, UNREADABLE];
const EVERY_WINDOW = `every one of the ${NAMED_WINDOWS.toLocaleString("en-US")} windows is held by at least one account`;
const NO_DUPLICATE = "no window is held by two different accounts";
const NO_LATER = "no account in either layout has an opening time on the grid after the last window";
const SAMPLED = `each of the ${SAMPLE_SIZE} windows drawn is held by exactly one account, the one the listings held`;
const FOLLOWING_NONE = `each of the ${FOLLOWING} windows after the last is held by no account`;
const CONTROL = "the last window is held by exactly one account";

const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const sha256 = bytes => createHash("sha256").update(bytes).digest();
const le = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };
const count = value => value.toLocaleString("en-US");
const note = message => console.error(`${new Date().toISOString()} ${message}`);
const toJson = value => `${JSON.stringify(value, (_, item) => typeof item === "bigint" ? item.toString() : item, 2)}\n`;
const day = instant => instant.slice(0, 19).replace("T", " ");
const minute = instant => instant.slice(0, 16).replace("T", " ");
// The UTC instant of a time in seconds; a time in units of 10⁻⁴ s keeps its fraction of a second.
const clock = (seconds, fraction = 0n) => {
  const digits = fraction.toString().padStart(4, "0").replace(/0+$/, "");
  return `${new Date(Number(seconds) * 1_000).toISOString().slice(0, 19)}${digits ? `.${digits}` : ""}Z`;
};

// The bytes as one big-endian number, divided by 58 as often as it takes; a leading zero byte is a leading "1".
export function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const rest = [...bytes.subarray(zeros)];
  const digits = [];
  while (rest.length) {
    let carry = 0;
    for (let index = 0; index < rest.length; index++) {
      const value = rest[index] + carry * 256;
      rest[index] = Math.floor(value / 58);
      carry = value % 58;
    }
    digits.push(ALPHA[carry]);
    if (rest[0] === 0) rest.shift();
  }
  return "1".repeat(zeros) + digits.reverse().join("");
}
// The number the text names, as bytes big-endian, read one character at a time: each multiplies what is read so far by 58 and adds
// the character's value. A leading "1" is a leading zero byte.
export function base58Decode(text) {
  const digits = [...text].map(character => {
    const digit = ALPHA.indexOf(character);
    if (digit < 0) throw new Error(`Not base58: ${character}`);
    return digit;
  });
  let ones = 0;
  while (ones < digits.length && digits[ones] === 0) ones++;
  const bytes = [];
  for (const digit of digits) {
    let carry = digit;
    for (let index = bytes.length - 1; index >= 0; index--) {
      const value = bytes[index] * 58 + carry;
      bytes[index] = value % 256;
      carry = Math.floor(value / 256);
    }
    while (carry > 0) { bytes.unshift(carry % 256); carry = Math.floor(carry / 256); }
  }
  return Buffer.concat([Buffer.alloc(ones), Buffer.from(bytes)]);
}

// `size` distinct windows of the range, each as likely as any other: the i-th draw is the first four bytes, big-endian, of SHA-256
// of `${seed}:${i}`; a draw at or above the largest multiple of the number of windows is discarded (no remainder bias) and a window
// already drawn is drawn again. The windows come back in order of opening.
export function drawWindows(size, seed) {
  const total = Number((LAST - FIRST) / STEP) + 1;
  const limit = Math.floor(2 ** 32 / total) * total;
  const drawn = new Set();
  for (let index = 0; drawn.size < size; index++) {
    const draw = sha256(Buffer.from(`${seed}:${index}`, "utf8")).readUInt32BE(0);
    if (draw < limit) drawn.add(draw % total);
  }
  return [...drawn].sort((first, second) => first - second).map(index => FIRST + BigInt(index) * STEP);
}

// A time in seconds is below 10¹² today; the same time in units of 10⁻⁴ s is above it. A time in seconds is placed on the grid of
// 900 s by the range of the claim.
export function place(raw) {
  if (raw >= 10n ** 12n) return TEN_THOUSANDTHS;
  if (raw < 1_000_000_000n) return NOT_A_TIME;
  if (raw % STEP !== 0n) return OFF_GRID;
  return raw < FIRST ? BEFORE_FIRST : raw > LAST ? AFTER_LAST : IN_RANGE;
}
const isTime = raw => raw >= 1_000_000_000n && raw < 10n ** 12n;
const categoryOf = facts => facts.opensAt === null ? UNREADABLE : place(facts.opensAt);
// The opening time as a UTC instant, or null for a number that is no time.
const openedAtOf = facts => facts.opensAt === null ? null
  : categoryOf(facts) === TEN_THOUSANDTHS ? clock(facts.opensAt / 10_000n, facts.opensAt % 10_000n) : isTime(facts.opensAt) ? clock(facts.opensAt) : null;
const byNumber = (first, second) => first < second ? -1 : first > second ? 1 : 0;
// At most MAX_LISTED values on one line; then how many there are in all.
const listed = (values, show) => values.length <= MAX_LISTED ? values.map(show).join(", ") : `${values.slice(0, MAX_LISTED).map(show).join(", ")}, … (${values.length} in all)`;
// How many accounts give each value of a function of the account, least value first.
const tally = (accounts, value) => Object.entries(accounts.reduce((counts, facts) => { counts[value(facts)] = (counts[value(facts)] ?? 0) + 1; return counts; }, {}))
  .sort(([first], [second]) => Number(first) - Number(second));

function makeChecks() {
  const checks = [];
  return {
    checks,
    add(name, ok, detail = "") { checks.push({ name, ok: Boolean(ok), detail: String(detail) }); return Boolean(ok); },
    get failed() { return checks.filter(({ ok }) => !ok).length; },
  };
}

class Refused extends Error {}
const readLog = [];
let freeAt = 0;
// One read, and after a refusal one more. Every time is this machine's clock's.
async function read(method, params, timeoutMs = 30_000) {
  const entry = { method, attempts: [] };
  readLog.push(entry);
  for (let attempt = 1; ; attempt++) {
    await delay(Math.max(0, freeAt - Date.now()));
    const outcome = { sentAt: new Date().toISOString(), answeredAt: null, ms: null, httpStatus: null, refusal: null };
    entry.attempts.push(outcome);
    const started = performance.now();
    // The read is over, answered or not: the next one starts PAUSE_MS later.
    const settled = () => { outcome.answeredAt = new Date().toISOString(); outcome.ms = Math.round(performance.now() - started); freeAt = Date.now() + PAUSE_MS; };
    let body = null;
    let retryAfter = 0;
    try {
      const response = await fetch(SOLANA_RPC, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) })
        .catch(error => { throw new Refused(`transport failure (${error.message})`); });
      outcome.httpStatus = response.status;
      retryAfter = Number(response.headers.get("retry-after")) || 0;
      if (!response.ok) throw new Refused(`HTTP ${response.status}`);
      body = await response.json().catch(error => { throw new Refused(`the body is not JSON (${error.message})`); });
      if (body.error) throw new Refused(`JSON-RPC error ${body.error.code}: ${body.error.message}`);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      outcome.refusal = error.message;
    }
    settled();
    if (!outcome.refusal) {
      note(`${method} ${outcome.httpStatus} in ${outcome.ms} ms`);
      return { result: body.result, entry };
    }
    note(`${method} refused on attempt ${attempt}: ${outcome.refusal}`);
    if (attempt === 2) throw new Refused(`${method} was refused twice, the last time with: ${outcome.refusal}`);
    const wait = Math.max(REFUSED_PAUSE_MS, retryAfter * 1_000);
    console.log(`  ${method} was refused (${outcome.refusal}); reading it once more in ${wait / 1000} s.`);
    await delay(wait);
  }
}

// What one account of a listing holds, and whether it is what its filters say: the bytes are as long as the slice, the discriminator
// is the layout's, the version is 1, the owner is the issuer, the data size is the layout's and, for the open layout, the feed is
// the BTC/USD one.
function factsOf(layout, { pubkey, account }) {
  const data = Buffer.from(account.data[0], "base64");
  const whole = data.length === layout.slice.length;
  const facts = { account: pubkey, owner: account.owner, space: account.space, discriminator: data.subarray(0, 8).toString("hex"), version: data[8],
    opensAt: whole ? data.readBigUInt64LE(9) : null };
  if (layout === OPEN && whole) Object.assign(facts, { feed: data.subarray(22, 54).toString("hex"), at54: data.readBigUInt64LE(54), at62: data.readBigUInt64LE(62) });
  facts.wellFormed = whole && facts.discriminator === layout.discriminator && facts.version === 1 && account.owner === ISSUER && account.space === layout.space &&
    (layout === COMPACTED || facts.feed === BTC_USD_FEED);
  return facts;
}

// The accounts of one layout by data size and the layout's discriminator at 0; with a feed, also by the feed at 22; with an opening
// time, also by the opening time at 9. A filter's bytes are the base58 of the raw bytes.
async function accountsOf(layout, { feed, opensAt } = {}) {
  const filters = [{ dataSize: layout.space }, { memcmp: { offset: 0, bytes: base58Encode(Buffer.from(layout.discriminator, "hex")) } }];
  if (feed) filters.push({ memcmp: { offset: 22, bytes: base58Encode(Buffer.from(feed, "hex")) } });
  if (opensAt !== undefined) filters.push({ memcmp: { offset: 9, bytes: base58Encode(le(opensAt)) } });
  const { result, entry } = await read("getProgramAccounts", [ISSUER, { commitment: "finalized", encoding: "base64", withContext: true, dataSlice: layout.slice, filters }],
    layout.slice.length > 20 ? LIST_TIMEOUT_MS : 30_000);
  const { attempts } = entry;
  return { slot: result.context.slot, accounts: (result.value ?? []).map(value => factsOf(layout, value)), attempts,
    sentAt: attempts[0].sentAt, answeredAt: attempts.at(-1).answeredAt, ms: attempts.reduce((sum, attempt) => sum + attempt.ms, 0),
    refused: attempts.filter(attempt => attempt.refusal).length };
}

// One window searched for exactly in both layouts: the accounts that hold it, every filter checked again in the bytes returned.
async function searchWindow(opensAt, closingOffset) {
  const found = [];
  const problems = [];
  const slots = {};
  for (const [layout, feed] of [[COMPACTED, undefined], [OPEN, BTC_USD_FEED]]) {
    const listing = await accountsOf(layout, { feed, opensAt });
    slots[layout.name] = listing.slot;
    for (const facts of listing.accounts) {
      const closesOnTime = layout === COMPACTED || facts[`at${closingOffset}`] - opensAt === STEP;
      if (!facts.wellFormed || facts.opensAt !== opensAt || !closesOnTime) problems.push(`${layout.name} ${facts.account} does not hold the window as its filters say`);
      found.push({ layout: layout.name, account: facts.account });
    }
  }
  return { found, problems, slots };
}
const perLayout = found => ({ compacted: found.filter(entry => entry.layout === COMPACTED.name).length, open: found.filter(entry => entry.layout === OPEN.name).length });

// The chain's own time of a slot, for the record: null when the endpoint does not give it.
async function chainTime(slot) {
  try {
    return (await read("getBlockTime", [slot])).result;
  } catch (error) {
    console.log(`  the chain's time of slot ${slot} was not read (${error.message}); this machine's clock alone places the read.`);
    return null;
  }
}

async function checkHelpers({ checks }) {
  const published = { hex: "00f54a5851e9372b87810a8e60cdd2e7cfd80b6e31c7f18fe8", text: "1PMycacnJaSqwwJqjawXBErnLsZ7RkXUAs",
    source: "the worked example of a version 1 address on the Bitcoin Wiki" };
  const publishedBytes = Buffer.from(published.hex, "hex");
  // The example's last four bytes are the checksum of its first 21: computed here, so that the vector is known whole.
  published.checksumHolds = sha256(sha256(publishedBytes.subarray(0, 21))).subarray(0, 4).equals(publishedBytes.subarray(21));
  const vectors = [
    ...[[[], ""], [[0x00], "1"], [[0x00, 0x00], "11"], [[0x01], "2"], [[0x00, 0x01], "12"], [[0xff], "5Q"], [[0x61], "2g"], [[0x01, 0x00], "5R"]]
      .map(([values, text]) => ({ hex: Buffer.from(values).toString("hex"), text, source: "computed by hand" })),
    { hex: "00".repeat(32), text: "1".repeat(32), source: "the system program's address, 32 zero bytes" },
    { hex: "00".repeat(8), text: "1".repeat(8), source: "a u64 of zero in little-endian" },
    published,
  ];
  for (const vector of vectors) {
    const expected = Buffer.from(vector.hex, "hex");
    vector.encoded = base58Encode(expected);
    vector.decoded = base58Decode(vector.text).toString("hex");
    vector.holds = vector.encoded === vector.text && base58Decode(vector.text).equals(expected);
  }
  // Byte strings and texts from the seeded generator, the byte strings with up to four leading zero bytes.
  const roundTrips = { strings: 256, texts: 64, stringsHeld: 0, textsHeld: 0 };
  for (let index = 0; index < roundTrips.strings; index++) {
    const zeros = Math.min(index % 5, index % 45);
    const random = sha256(Buffer.from(`base58 round trip ${index}`));
    const expected = Buffer.concat([Buffer.alloc(zeros), random, random]).subarray(0, index % 45);
    const text = base58Encode(expected);
    if (base58Decode(text).equals(expected) && text.startsWith("1".repeat(zeros)) && text[zeros] !== "1") roundTrips.stringsHeld++;
  }
  for (let index = 0; index < roundTrips.texts; index++) {
    const text = Array.from({ length: 44 }, (_, position) => ALPHA[sha256(Buffer.from(`base58 text ${index}:${position}`))[0] % 58]).join("");
    if (base58Encode(base58Decode(text)) === text) roundTrips.textsHeld++;
  }
  const issuer = { address: ISSUER, bytes: base58Decode(ISSUER).length, encodesTo: base58Encode(base58Decode(ISSUER)) };
  const info = (await read("getAccountInfo", [ISSUER, { commitment: "finalized", encoding: "base64" }])).result;
  issuer.onChain = info ? { executable: info.value.executable, owner: info.value.owner, slot: info.context.slot } : null;
  const discriminators = [OPEN, COMPACTED].map(layout => ({ layout: layout.name, anchorName: layout.anchorName,
    anchor: sha256(Buffer.from(layout.anchorName)).subarray(0, 8).toString("hex"), given: layout.discriminator }));
  const range = { first: FIRST, last: LAST, step: STEP, windows: Number((LAST - FIRST) / STEP) + 1, firstIso: clock(FIRST), lastIso: clock(LAST) };
  range.holds = range.windows === NAMED_WINDOWS && FIRST % STEP === 0n && LAST % STEP === 0n && range.firstIso === "2026-07-22T08:30:00Z" && range.lastIso === "2026-12-05T06:30:00Z";

  console.log("\n1 The decoders and the claim's own numbers");
  checks.add(`the base58 encoder and decoder agree with ${vectors.length} known byte strings: computed by hand, Solana's and Bitcoin's published ones`,
    vectors.every(vector => vector.holds), vectors.filter(vector => !vector.holds).map(vector => `${vector.hex} → ${vector.encoded}, not ${vector.text}`).join("; "));
  checks.add(`the base58 encoder and decoder are each other's inverse on ${roundTrips.strings} byte strings and ${roundTrips.texts} texts from the seeded generator`,
    roundTrips.stringsHeld === roundTrips.strings && roundTrips.textsHeld === roundTrips.texts, `${roundTrips.stringsHeld} and ${roundTrips.textsHeld} hold`);
  checks.add("the issuer address decodes to 32 bytes and encodes back to itself", issuer.bytes === 32 && issuer.encodesTo === ISSUER, `${issuer.bytes} bytes`);
  checks.add("the issuer address names an executable program on chain", issuer.onChain?.executable === true, issuer.onChain ? `owned by ${issuer.onChain.owner}` : "no account");
  checks.add("the two discriminators are Anchor's for Market and for ClosedMarket", discriminators.every(({ anchor, given }) => anchor === given),
    discriminators.map(({ anchor, given }) => `${anchor} against ${given}`).join("; "));
  checks.add(`the range's ends are on the grid, ${count(NAMED_WINDOWS)} windows apart, and are the times the claim names`, range.holds,
    `${FIRST} ${range.firstIso} to ${LAST} ${range.lastIso}: ${range.windows} windows`);
  console.log(`  base58: ${vectors.filter(vector => vector.holds).length} of ${vectors.length} known byte strings encode to the known text and decode back ` +
    `(the published example's checksum ${published.checksumHolds ? "holds" : "does not hold"}); ${roundTrips.stringsHeld} of ${roundTrips.strings} byte strings and ` +
    `${roundTrips.textsHeld} of ${roundTrips.texts} texts from the seeded generator round-trip`);
  console.log(`  the issuer address decodes to ${issuer.bytes} bytes and encodes back to itself; on chain, in slot ${issuer.onChain?.slot}, it is ` +
    `${issuer.onChain?.executable ? "an executable program" : "not an executable program"} owned by ${issuer.onChain?.owner}`);
  console.log(`  the discriminators are Anchor's: ${discriminators.map(({ anchorName, anchor }) => `${anchorName} → ${anchor}`).join(", ")}`);
  console.log(`  the range: ${FIRST} (${range.firstIso}) to ${LAST} (${range.lastIso}), both on the grid, ${count(range.windows)} windows`);
  return { base58: { vectors, roundTrips }, issuer, discriminators, range };
}

// The accounts of a listing by where the number at 9–17 sits.
function groupsOf(accounts) {
  const groups = new Map();
  for (const facts of accounts) {
    const category = categoryOf(facts);
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(facts);
  }
  return groups;
}
const describeGroups = groups => ORDER.filter(name => groups.has(name)).map(name => `${count(groups.get(name).length)} ${name}`).join("; ") || "none";
// The accounts whose opening time is in units of 10⁻⁴ s: whether their whole seconds sit on the grids of 300 s and of 900 s, and
// their oldest and newest opening time.
function describeTenThousandths(accounts) {
  if (!accounts.length) return null;
  const seconds = facts => facts.opensAt / 10_000n;
  const newest = accounts.reduce((top, facts) => facts.opensAt > top.opensAt ? facts : top);
  const oldest = accounts.reduce((low, facts) => facts.opensAt < low.opensAt ? facts : low);
  const onTheGrid = period => accounts.filter(facts => seconds(facts) % period === 0n).length;
  return { accounts: accounts.length, distinct: new Set(accounts.map(facts => facts.opensAt)).size, wholeSecondsOnTheGridOf300: onTheGrid(300n),
    wholeSecondsOnTheGridOf900: onTheGrid(900n),
    newest: { raw: newest.opensAt, openedAt: openedAtOf(newest), account: newest.account }, oldest: { raw: oldest.opensAt, openedAt: openedAtOf(oldest) } };
}
// The distinct opening times of the categories outside the range, earliest first.
function outsideTheRange(groups) {
  return [BEFORE_FIRST, OFF_GRID, NOT_A_TIME].flatMap(category => {
    const values = [...new Set((groups.get(category) ?? []).map(facts => facts.opensAt))].sort(byNumber);
    if (!values.length) return [];
    const slots = category === BEFORE_FIRST ? Number((values.at(-1) - values[0]) / STEP) + 1 : null;
    return [{ category, accounts: groups.get(category).length, distinct: values.length, first: values[0], last: values.at(-1),
      // On the grid before the first: how many of the windows from the earliest to the latest are not there.
      gaps: slots === null ? null : slots - values.length, values: values.slice(0, MAX_KEPT).map(value => value.toString()), truncated: values.length > MAX_KEPT }];
  });
}

async function readListings({ checks }) {
  // The open layout first: an account only moves from open to compacted, so the two listings together are the state at the first read.
  const open = await accountsOf(OPEN, { feed: BTC_USD_FEED });
  const compacted = await accountsOf(COMPACTED);
  for (const listing of [open, compacted]) listing.chainTime = await chainTime(listing.slot);

  console.log("\n2 The two listings at finalized commitment, the open layout first");
  for (const [layout, listing] of [[OPEN, open], [COMPACTED, compacted]]) {
    console.log(`  ${layout.name} layout (${layout.space} bytes, discriminator ${layout.discriminator}, Anchor's ${layout.anchorName.slice(8)}` +
      `${layout === OPEN ? ", the BTC/USD feed at 22–54" : ""}): asked at ${listing.sentAt}, answered at ${listing.answeredAt}, ${listing.ms} ms, ` +
      `context slot ${listing.slot}, the chain's time of that slot ${listing.chainTime === null ? "not read" : clock(listing.chainTime)}, ` +
      `${count(listing.accounts.length)} accounts`);
  }
  checks.add(`every account of the open listing is a ${OPEN.space}-byte version 1 ${OPEN.anchorName.slice(8)} of the BTC/USD feed owned by the issuer`,
    open.accounts.every(facts => facts.wellFormed), `${open.accounts.filter(facts => !facts.wellFormed).length} are not`);
  checks.add(`every account of the compacted listing is a ${COMPACTED.space}-byte version 1 ${COMPACTED.anchorName.slice(8)} owned by the issuer`,
    compacted.accounts.every(facts => facts.wellFormed), `${compacted.accounts.filter(facts => !facts.wellFormed).length} are not`);
  checks.add("the compacted listing was read after the open listing", compacted.slot >= open.slot, `slots ${open.slot} and ${compacted.slot}`);

  const openGroups = groupsOf(open.accounts);
  const compactedGroups = groupsOf(compacted.accounts);
  const ranged = openGroups.get(IN_RANGE) ?? [];
  // The two u64 after the feed of the open layout at both places: the one at which every account of the range holds the opening time
  // plus 900 s is the closing time.
  const at54 = ranged.filter(facts => facts.at54 - facts.opensAt === STEP).length;
  const at62 = ranged.filter(facts => facts.at62 - facts.opensAt === STEP).length;
  const closingOffset = at62 >= at54 ? 62 : 54;
  for (const facts of open.accounts) facts.duration = facts.at62 === undefined ? null : facts[`at${closingOffset}`] - facts.opensAt;
  checks.add(`the closing time of the open layout, the opening time plus 900 s, is at bytes ${closingOffset}–${closingOffset + 8} in every account of the range`,
    Math.max(at54, at62) === ranged.length, `${count(Math.max(at54, at62))} of ${count(ranged.length)}: at 54–62 in ${count(at54)}, at 62–70 in ${count(at62)}`);
  // What the other u64 is: its distance from the opening time in the accounts that keep it in seconds, and from the whole seconds
  // of the opening time in the accounts that keep it in units of 10⁻⁴ s.
  const otherOffset = closingOffset === 62 ? 54 : 62;
  const inSeconds = accounts => accounts.filter(facts => facts.at62 !== undefined && categoryOf(facts) !== TEN_THOUSANDTHS);
  const inTenThousandths = accounts => accounts.filter(facts => categoryOf(facts) === TEN_THOUSANDTHS);
  const otherDistances = tally(inSeconds(open.accounts), facts => (facts[`at${otherOffset}`] - facts.opensAt).toString());
  const otherDistancesOfTenThousandths = tally(inTenThousandths(open.accounts), facts => (facts[`at${otherOffset}`] - facts.opensAt / 10_000n).toString());

  // The windows of the range and the accounts that hold them.
  const held = new Map();
  const remember = (facts, layout) => {
    if (!held.has(facts.opensAt)) held.set(facts.opensAt, []);
    held.get(facts.opensAt).push({ layout, account: facts.account });
  };
  for (const facts of ranged) remember(facts, OPEN.name);
  for (const facts of compactedGroups.get(IN_RANGE) ?? []) remember(facts, COMPACTED.name);
  const missing = [];
  for (let opensAt = FIRST; opensAt <= LAST; opensAt += STEP) if (!held.has(opensAt)) missing.push({ opensAt, openedAt: clock(opensAt) });
  const duplicates = [...held].filter(([, accounts]) => new Set(accounts.map(entry => entry.account)).size > 1)
    .map(([opensAt, accounts]) => ({ opensAt, openedAt: clock(opensAt), accounts }));
  // An account that is open in the first listing and compacted in the second: compacted between the two reads.
  const compactedAddresses = new Set(compacted.accounts.map(facts => facts.account));
  const between = open.accounts.filter(facts => compactedAddresses.has(facts.account)).map(facts => ({ account: facts.account, opensAt: facts.opensAt, openedAt: openedAtOf(facts) }));
  const later = [[OPEN.name, open.accounts], [COMPACTED.name, compacted.accounts]].flatMap(([layout, accounts]) =>
    accounts.filter(facts => categoryOf(facts) === AFTER_LAST).map(facts => ({ layout, account: facts.account, opensAt: facts.opensAt, openedAt: clock(facts.opensAt) })))
    .sort((first, second) => byNumber(first.opensAt, second.opensAt));
  const laterWindows = [...new Set(later.map(entry => entry.opensAt))].sort(byNumber);
  // The time of the state: the chain's time of the open listing's slot, or this machine's clock when the chain gives none. The
  // claim's second half is read at a time, and the clock keeps running after the last window: the windows of the grid whose opening
  // time has passed by then are counted, whether or not a market opened for them.
  const asOf = open.chainTime ?? Math.floor(Date.parse(open.answeredAt) / 1_000);
  const asOfSource = open.chainTime === null ? "this machine's clock when the open listing was answered" : "the chain's time of the open listing's slot";
  const passed = asOf < FIRST ? 0 : Math.floor((asOf - Number(FIRST)) / Number(STEP)) + 1;
  const passedAfter = Math.max(0, passed - NAMED_WINDOWS);
  const laterNotOpened = later.filter(entry => entry.opensAt > asOf);
  const outside = { open: outsideTheRange(openGroups), compacted: outsideTheRange(compactedGroups) };

  console.log("\n3 The two listings together: the state at the open listing's slot");
  for (const [layout, groups] of [[OPEN, openGroups], [COMPACTED, compactedGroups]]) {
    console.log(`  ${layout.name} layout: ${describeGroups(groups)}`);
    const thousands = describeTenThousandths(groups.get(TEN_THOUSANDTHS) ?? []);
    if (thousands) console.log(`    of the accounts in units of 10⁻⁴ s: whole seconds on the grid of 300 s in ${count(thousands.wholeSecondsOnTheGridOf300)} and on the grid of 900 s in ` +
      `${count(thousands.wholeSecondsOnTheGridOf900)} of ${count(thousands.accounts)}; the oldest opening ${thousands.oldest.openedAt}, the newest ${thousands.newest.openedAt} UTC`);
  }
  console.log(`  what bytes ${closingOffset}–${closingOffset + 8} of the open layout hold, the distance from the opening time: ` +
    ORDER.filter(name => name !== UNREADABLE && openGroups.has(name)).map(name => `${count(openGroups.get(name).length)} ${name}: ` + (name === TEN_THOUSANDTHS
      ? tally(openGroups.get(name), facts => (facts[`at${closingOffset}`] - facts.opensAt / 10_000n).toString())
        .map(([seconds, size]) => `${count(size)} closing ${seconds} s after its whole seconds`).join(", ")
      : tally(openGroups.get(name), facts => facts.duration.toString()).map(([seconds, size]) => `${count(size)} closing ${seconds} s after it`).join(", "))).join("; "));
  console.log(`  bytes ${otherOffset}–${otherOffset + 8} of the open layout: the opening time plus ${otherDistances.map(([distance, size]) => `${distance} in ${count(size)} accounts`).join(", ")}; ` +
    `the whole seconds of the opening time plus ${otherDistancesOfTenThousandths.map(([distance, size]) => `${distance} in ${count(size)} accounts`).join(", ")}`);
  for (const [layout, entries] of Object.entries(outside)) {
    for (const entry of entries) {
      const shown = entry.category === NOT_A_TIME ? `${count(entry.distinct)} distinct numbers, from ${entry.first} to ${entry.last}`
        : `${count(entry.distinct)} distinct opening times from ${day(clock(entry.first))} to ${day(clock(entry.last))} UTC` +
          (entry.gaps === null ? "" : entry.gaps === 0 ? ", every window between them" : `, ${count(entry.gaps)} of the windows between them not there`) +
          `: ${listed(entry.values, value => isTime(BigInt(value)) ? `${value} (${minute(clock(BigInt(value)))} UTC)` : value)}`;
      console.log(`  ${layout} layout, ${entry.category}: ${count(entry.accounts)} accounts, ${shown}`);
    }
  }
  const ten = describeTenThousandths(openGroups.get(TEN_THOUSANDTHS) ?? []);
  if (ten) console.log(`  the BTC 5-minute series in the open layout: the newest opening time is ${ten.newest.openedAt} UTC, from ${ten.newest.raw} in units of 10⁻⁴ s ` +
    `(${ten.newest.account}); ${count(ten.accounts)} accounts, ${count(ten.distinct)} distinct opening times`);
  console.log(`  the time of the state: ${clock(asOf)} by ${asOfSource}; ` + (passedAfter
    ? `${count(passedAfter)} windows of the grid after the claim's last have had their opening time pass by then, ${minute(clock(LAST + STEP))} to ` +
      `${minute(clock(FIRST + BigInt(passed - 1) * STEP))} UTC, and the next opens at ${minute(clock(FIRST + BigInt(passed) * STEP))} UTC`
    : `no window of the grid after the claim's last has had its opening time pass by then`));
  console.log(`  windows of the range held: ${count(NAMED_WINDOWS - missing.length)} of ${count(NAMED_WINDOWS)} (${count(ranged.length)} in the open layout, ` +
    `${count((compactedGroups.get(IN_RANGE) ?? []).length)} in the compacted one); missing: ` +
    `${missing.length ? listed(missing, entry => `${entry.opensAt} (${entry.openedAt})`) : "none"}; held by two different accounts: ` +
    `${duplicates.length ? listed(duplicates, entry => `${entry.opensAt} (${entry.openedAt}) in ${entry.accounts.map(item => `${item.layout} ${item.account}`).join(" and ")}`) : "none"}; ` +
    `compacted between the two reads: ${between.length ? listed(between, entry => `${entry.account} (${entry.openedAt})`) : "none"}`);
  console.log(`  on the grid after the last window of the claim (${LAST}, ${day(clock(LAST))} UTC): ` +
    (later.length ? `${count(later.length)} accounts for ${count(laterWindows.length)} windows, ${minute(clock(laterWindows[0]))} to ${minute(clock(laterWindows.at(-1)))} UTC, ` +
      `${count(later.length - laterNotOpened.length)} of the accounts for a window whose opening time had passed by the read` +
      (laterNotOpened.length ? `; HELD THOUGH THEIR WINDOW HAD NOT OPENED: ${listed(laterNotOpened, entry => `${entry.opensAt} (${entry.openedAt}) in ${entry.layout} ${entry.account}`)}` : "")
      : `none` + (passedAfter ? `: ${count(passedAfter)} windows of the grid after it have had their opening time pass by the read and no market of the series has opened since` : "")));
  checks.add(EVERY_WINDOW, missing.length === 0, missing.length ? `${missing.length} missing: ${listed(missing, entry => `${entry.opensAt} (${entry.openedAt})`)}` : "none missing");
  checks.add(NO_DUPLICATE, duplicates.length === 0, duplicates.length ? `${duplicates.length}: ${listed(duplicates, entry => `${entry.opensAt}: ${entry.accounts.map(item => item.account).join(", ")}`)}` : "none");
  checks.add(NO_LATER, later.length === 0, later.length
    ? `${later.length} accounts for ${laterWindows.length} windows after the last, ${clock(laterWindows[0])} to ${clock(laterWindows.at(-1))}` : "none");
  return { open, compacted, openGroups, compactedGroups, ranged, held, closingOffset, at54, at62, otherOffset, otherDistances, otherDistancesOfTenThousandths, missing, duplicates,
    between, later, laterWindows, laterNotOpened, asOf, asOfSource, passedAfter, outside, fiveMinute: ten };
}

// The listings for the report: the accounts last, every account with its opening time, so that the read can be analysed later without another one.
function listingFacts(listings) {
  const describe = (layout, listing, groups) => ({ layout: layout.name, space: layout.space, discriminator: layout.discriminator, anchorName: layout.anchorName,
    slice: layout.slice, sentAt: listing.sentAt, answeredAt: listing.answeredAt, ms: listing.ms, contextSlot: listing.slot, chainTime: listing.chainTime,
    chainTimeIso: listing.chainTime === null ? null : clock(listing.chainTime), refusedReads: listing.refused, accounts: listing.accounts.length,
    byCategory: Object.fromEntries(ORDER.filter(name => groups.has(name)).map(name => [name, groups.get(name).length])),
    inUnitsOfTenThousandths: describeTenThousandths(groups.get(TEN_THOUSANDTHS) ?? []) });
  const { open, compacted, openGroups, compactedGroups } = listings;
  return {
    asOf: listings.asOf, asOfIso: clock(listings.asOf), asOfSource: listings.asOfSource, windowsOfTheGridPastByThen: listings.passedAfter,
    afterTheFeed: { closingTimeOffset: listings.closingOffset, openingPlus900At54To62: listings.at54, openingPlus900At62To70: listings.at62,
      theOtherU64Offset: listings.otherOffset, distanceFromTheOpeningTime: Object.fromEntries(listings.otherDistances),
      distanceFromTheWholeSecondsOfTheOpeningTime: Object.fromEntries(listings.otherDistancesOfTenThousandths) },
    open: { ...describe(OPEN, open, openGroups),
      accounts: open.accounts.map(facts => ({ account: facts.account, opensAt: facts.opensAt, openedAt: openedAtOf(facts), category: categoryOf(facts),
        duration: facts.duration ?? null, at54: facts.at54 ?? null, at62: facts.at62 ?? null })) },
    compacted: { ...describe(COMPACTED, compacted, compactedGroups), accounts: compacted.accounts.map(facts => [facts.account, facts.opensAt]) },
    outsideTheRange: listings.outside, missing: listings.missing, duplicates: listings.duplicates, compactedBetweenTheReads: listings.between, later: listings.later,
    laterWindows: listings.laterWindows, laterNotOpenedAtTheRead: listings.laterNotOpened,
  };
}

// The windows drawn, each searched for exactly in both layouts.
async function checkSample({ checks }, listings) {
  const windows = drawWindows(SAMPLE_SIZE, SAMPLE_SEED);
  const rows = [];
  const total = Number((LAST - FIRST) / STEP) + 1;
  console.log(`\n4 ${SAMPLE_SIZE} windows of the range drawn with SHA-256 of "${SAMPLE_SEED}:<n>" — the first four bytes, big-endian; a draw at or above ` +
    `${Math.floor(2 ** 32 / total) * total} is discarded and a window already drawn is drawn again — each searched for exactly in both layouts`);
  for (const opensAt of windows) {
    const row = { opensAt, openedAt: clock(opensAt), listed: listings.held.get(opensAt) ?? [] };
    try {
      const { found, problems, slots } = await searchWindow(opensAt, listings.closingOffset);
      Object.assign(row, { found, problems, slots, ...perLayout(found) });
      row.held = found.length === 1 && problems.length === 0 && row.listed.some(entry => entry.account === found[0].account);
    } catch (error) {
      Object.assign(row, { error: error.message, held: false });
    }
    rows.push(row);
    console.log(`  ${minute(row.openedAt)} UTC ${opensAt} · compacted ${row.compacted ?? "?"} · open ${row.open ?? "?"} · ` +
      (row.error ? `NOT READ: ${row.error}` : row.found.length === 1 ? `${row.found[0].layout} ${row.found[0].account}` : `${row.found.length} accounts`) +
      (row.problems?.length ? ` · ${row.problems.join("; ")}` : ""));
  }
  const anomalies = rows.filter(row => !row.held);
  const inOpen = rows.filter(row => row.held && row.open === 1).length;
  const inCompacted = rows.filter(row => row.held && row.compacted === 1).length;
  console.log(`  held by exactly one account, the one the listings held: ${rows.length - anomalies.length} of ${rows.length}: ${inOpen} in the open layout, ` +
    `${inCompacted} in the compacted one` + (anomalies.length ? `; anomalies: ${anomalies.map(row => row.opensAt).join(", ")}` : ""));
  checks.add(SAMPLED, anomalies.length === 0, anomalies.length ? `${anomalies.length} of ${rows.length} are not: ${anomalies.map(row => row.opensAt).join(", ")}` : "none");
  return { seed: SAMPLE_SEED, size: SAMPLE_SIZE, rule: "SHA-256 of `${seed}:${<n>}`, the first four bytes big-endian; a draw at or above the largest multiple of the number of windows is discarded; a window already drawn is drawn again",
    inOpen, inCompacted, anomalies: anomalies.length, windows: rows };
}

// The twelve windows after the last of the claim, which must be held by no account, and the last window itself, which must be held
// by exactly one: the exact search, a path other than the listings.
async function checkFollowing({ checks }, listings) {
  const rows = [];
  console.log(`\n5 The ${FOLLOWING} windows after the last of the claim, ${minute(clock(LAST + STEP))} to ${minute(clock(LAST + STEP * BigInt(FOLLOWING)))} UTC, ` +
    `each searched for exactly in both layouts`);
  for (let step = 1; step <= FOLLOWING; step++) {
    const opensAt = LAST + STEP * BigInt(step);
    const { found, problems, slots } = await searchWindow(opensAt, listings.closingOffset);
    const row = { opensAt, openedAt: clock(opensAt), found, problems, slots, ...perLayout(found) };
    rows.push(row);
    console.log(`  ${minute(row.openedAt)} UTC ${opensAt} · compacted ${row.compacted} · open ${row.open} · ` +
      (found.length === 1 ? `${found[0].layout} ${found[0].account}` : found.length ? `${found.length} accounts` : "no account") + (problems.length ? ` · ${problems.join("; ")}` : ""));
  }
  const heldRows = rows.filter(row => row.found.length > 0);
  console.log(`  held by no account: ${rows.length - heldRows.length} of ${rows.length}` +
    (heldRows.length ? `; held: ${heldRows.map(row => `${minute(row.openedAt)} UTC (${row.found.map(entry => entry.layout).join(" and ")})`).join(", ")}` : ""));
  checks.add(FOLLOWING_NONE, rows.every(row => row.found.length === 0 && row.problems.length === 0),
    `${heldRows.length} of ${rows.length} are held: ${heldRows.map(row => `${row.opensAt} (${minute(row.openedAt)} UTC)`).join(", ")}`);
  const control = { opensAt: LAST, openedAt: clock(LAST), ...(await searchWindow(LAST, listings.closingOffset)) };
  Object.assign(control, perLayout(control.found));
  control.startsWithTheExpectedPrefix = control.found.every(entry => entry.account.startsWith(CONTROL_PREFIX));
  checks.add(CONTROL, control.found.length === 1 && control.problems.length === 0, control.found.map(entry => `${entry.layout} ${entry.account}`).join(", ") || "no account");
  console.log(`  the last window of the claim itself, ${day(control.openedAt)} UTC ${LAST}: compacted ${control.compacted}, open ${control.open} · ` +
    (control.found.length === 1 ? `${control.found[0].account} in the ${control.found[0].layout} layout, ${control.startsWithTheExpectedPrefix ? "starting" : "not starting"} with ${CONTROL_PREFIX} as expected`
      : control.found.length ? `${control.found.length} accounts` : "no account"));
  return { windows: rows, held: heldRows.length, control };
}

async function main() {
  const [reportPath, ...rest] = process.argv.slice(2);
  if (!reportPath || rest.length) {
    console.error("Usage: node scripts/evidence/cross-check-series-history.mjs <report.json>");
    process.exit(2);
  }
  const startedAt = new Date();
  const checks = makeChecks();
  const report = { script: "scripts/evidence/cross-check-series-history.mjs", node: process.version, startedAt: startedAt.toISOString(), rpc: SOLANA_RPC,
    claim: { issuer: ISSUER, feed: BTC_USD_FEED, first: FIRST, last: LAST, step: STEP, windows: NAMED_WINDOWS, firstIso: clock(FIRST), lastIso: clock(LAST),
      text: "a BTC 15-minute market for every 15-minute window from the one opening at 1784709000 to the one opening at 1796452200, and no market of the series that opened later" } };
  console.log(`cross-check-series-history — started ${report.startedAt} by this machine's clock, Node ${process.version}, report ${resolve(reportPath)}`);
  console.log(`The claim: ${report.claim.text} (${count(NAMED_WINDOWS)} windows), held at finalized commitment by the issuer program ${ISSUER}.`);
  let stopped = null;
  try {
    report.scriptSha256 = sha256(await readFile(fileURLToPath(import.meta.url))).toString("hex");
    report.helpers = await checkHelpers({ checks, report });
    const listings = await readListings({ checks, report });
    report.listings = listingFacts(listings);
    report.sample = await checkSample({ checks, report }, listings);
    report.following = await checkFollowing({ checks, report }, listings);
  } catch (error) {
    stopped = error instanceof Error ? error.message : String(error);
    console.log(`\nSTOPPED: ${stopped}`);
  }
  const finishedAt = new Date();
  report.readLog = readLog;
  report.checks = checks.checks;
  report.failed = checks.failed;
  report.stopped = stopped;
  const passed = name => checks.checks.find(check => check.name === name)?.ok ?? null;
  report.verdict = { everyWindow: passed(EVERY_WINDOW), noDuplicate: passed(NO_DUPLICATE), noLater: passed(NO_LATER), holds: checks.failed === 0 && stopped === null };
  report.finishedAt = finishedAt.toISOString();

  const { later, laterWindows, laterNotOpenedAtTheRead, passedAfter, asOfIso, asOfSource } = report.listings ?? {};
  const noneRead = report.listings === undefined;
  console.log(`\nThe claim, as read at ${noneRead ? "a state that could not be read" : `${asOfIso} (${asOfSource})`}:`);
  console.log(`  a market for every one of the ${count(NAMED_WINDOWS)} windows: ${report.verdict.everyWindow === null ? "not read" : report.verdict.everyWindow ? "holds" : "does not hold"}`);
  console.log(`  and no market of the series that opened later: ${report.verdict.noLater === null ? "not read" : report.verdict.noLater ? "holds" : "does not hold"}` +
    (noneRead ? "" : later.length
      ? ` — ${count(later.length)} accounts for ${count(laterWindows.length)} later windows, ${day(clock(laterWindows[0]))} to ${day(clock(laterWindows.at(-1)))} UTC, ` +
        `${count(later.length - laterNotOpenedAtTheRead.length)} of the accounts for a window whose opening time had passed by the read`
      : passedAfter ? ` — ${count(passedAfter)} windows of the grid after the last have had their opening time pass by the read and no market of the series has opened since` : ""));
  const repeated = readLog.filter(entry => entry.attempts.length > 1).length;
  const refusedTwice = readLog.filter(entry => entry.attempts.at(-1).refusal).length;
  console.log(`\nRead from ${report.startedAt} to ${report.finishedAt}: ${readLog.length} reads, each starting at least ${PAUSE_MS / 1_000} s after the previous one ended; ` +
    `${repeated} refused and repeated; ${refusedTwice} refused twice.`);
  console.log(`Comparisons: ${checks.checks.length - checks.failed} of ${checks.checks.length} hold${stopped ? "; the run stopped before the end" : ""}.`);
  for (const { name, detail } of checks.checks.filter(({ ok }) => !ok)) console.log(`  FAILED ${name}: ${detail}`);
  await writeFile(resolve(reportPath), toJson(report));
  process.exitCode = checks.failed || stopped ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`${new Date().toISOString()} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`); process.exitCode = 1; });
}
