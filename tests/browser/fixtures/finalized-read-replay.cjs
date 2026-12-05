// The browser suite reads live public RPCs, and a public endpoint answers a burst of identical reads with HTTP 429.
// A finalized transaction or receipt and a finalized account cannot change, so identical reads are answered from the
// first successful reply: always inside one server process, and across every server of one run when
// AFTLINE_E2E_RPC_REPLAY_DIR names a directory they share. The first read still goes to the network, so the suite keeps
// running against real chain data. Nothing else is recorded: catalogues, index and block-number reads, lower
// commitments, missing results, HTTP errors and JSON-RPC errors always go to the network. Set AFTLINE_E2E_RPC_COUNT_DIR
// to write the calls per host and JSON-RPC method of each server process there, one file per process.
const { createHash } = require("node:crypto");
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const cacheDir = process.env.AFTLINE_E2E_RPC_REPLAY_DIR;
const countDir = process.env.AFTLINE_E2E_RPC_COUNT_DIR;
const fromNetwork = globalThis.fetch;
const recorded = new Map();  // read → { text, contentType, id: [start, end) }
const inFlight = new Map();  // read → Promise<record | undefined>
const counts = new Map();    // "host method" → { total, distinct, replayed, shared, live, reads }
if (cacheDir) mkdirSync(cacheDir, { recursive: true });
if (countDir) mkdirSync(countDir, { recursive: true });

// The Solana client numbers every request, so ids never repeat and stay out of the key.
function describe(input, options) {
  const url = new URL(input.url ?? input);
  let call;
  try { call = JSON.parse(options?.body); } catch { return undefined; }
  if (typeof call?.method !== "string") return undefined;
  // A missing commitment is the node default, which is finalized for both methods.
  const commitment = call.params?.[1]?.commitment ?? "finalized";
  return {
    key: JSON.stringify([url.href, call.method, call.params]),
    id: call.id,
    name: `${url.hostname} ${call.method}`,
    immutable: commitment === "finalized" && ["getAccountInfo", "getTransaction"].includes(call.method) ||
      call.method === "eth_getTransactionReceipt",
  };
}

function tally(call, outcome) {
  const row = counts.get(call.name) ?? { total: 0, distinct: 0, replayed: 0, shared: 0, live: 0, reads: new Set() };
  counts.set(call.name, row);
  row.total++;
  row[outcome]++;
  row.reads.add(call.key);
  row.distinct = row.reads.size;
  if (countDir) writeFileSync(join(countDir, `${process.pid}.json`), `${JSON.stringify(Object.fromEntries(
    [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, { reads, ...count }]) => [name, count])), null, 2)}\n`);
}

const skipSpace = (text, index) => { while (/\s/.test(text[index] ?? "")) index++; return index; };

// The text range of the top-level JSON-RPC id, so that a replay answers with the caller's own id.
function idRange(text) {
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== '"') {
      if ("{[".includes(text[index])) depth++;
      else if ("}]".includes(text[index])) depth--;
      continue;
    }
    let end = index + 1;
    while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    const colon = skipSpace(text, end + 1);
    const isId = depth === 1 && text.slice(index, end + 1) === '"id"' && text[colon] === ":";
    index = end;
    if (!isId) continue;
    const start = skipSpace(text, colon + 1);
    let stop = start + 1;
    if (text[start] === '"') while (text[stop] !== '"') stop += text[stop] === "\\" ? 2 : 1;
    else while (stop < text.length && !/[\s,}]/.test(text[stop])) stop++;
    return [start, text[start] === '"' ? stop + 1 : stop];
  }
  return undefined;
}

// Only a successful read of something that exists is an answer worth keeping.
function accept(text, contentType) {
  try {
    const { result, error } = JSON.parse(text);
    const id = idRange(text);
    if (result !== undefined && result !== null && !error && id) return { text, contentType, id };
  } catch { /* A reply that cannot be read is not an answer. */ }
  return undefined;
}

const entry = key => join(cacheDir, `${createHash("sha256").update(key).digest("hex")}.json`);

// Another server of the same run may already hold the answer. A missing, partial or unreadable entry is no answer.
function recall(key) {
  const record = recorded.get(key);
  if (record || cacheDir === undefined) return record;
  try {
    const saved = JSON.parse(readFileSync(entry(key), "utf8"));
    const shared = accept(saved.text, saved.contentType);
    if (shared) recorded.set(key, shared);
    return shared;
  } catch { return undefined; }
}

// The entry appears under its final name only once it is complete; a crash leaves a temp file that nobody reads.
function share(key, record) {
  if (cacheDir === undefined) return;
  const temporary = `${entry(key)}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ text: record.text, contentType: record.contentType }));
    renameSync(temporary, entry(key));
  } catch { /* Without the shared directory, each server still replays inside its own process. */ }
}

async function capture(key, response) {
  try {
    const copy = response.clone();  // Before the caller reads the original.
    const text = await copy.text();
    if (copy.status !== 200) return undefined;
    const record = accept(text, copy.headers.get("content-type"));
    if (record) {
      recorded.set(key, record);
      share(key, record);
    }
    return record;
  } catch { return undefined; }
}

function answer(record, id) {
  const [start, end] = record.id;
  return new Response(`${record.text.slice(0, start)}${JSON.stringify(id ?? null)}${record.text.slice(end)}`,
    { status: 200, headers: { "content-type": record.contentType ?? "application/json" } });
}

const aborted = signal => new Promise((_, reject) =>
  signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

globalThis.fetch = async function finalizedOnce(input, options) {
  const call = describe(input, options);
  if (!call) return fromNetwork(input, options);
  const record = call.immutable && !options?.signal?.aborted ? recall(call.key) : undefined;
  if (record) {
    tally(call, "replayed");
    return answer(record, call.id);
  }
  const pending = call.immutable ? inFlight.get(call.key) : undefined;
  if (!pending) {
    // This request owns the live read. Repeats that arrive meanwhile wait for its answer.
    const settled = call.immutable ? Promise.withResolvers() : undefined;
    if (settled) inFlight.set(call.key, settled.promise.finally(() => inFlight.delete(call.key)));
    tally(call, "live");
    let response;
    try { response = await fromNetwork(input, options); } catch (error) { settled?.resolve(undefined); throw error; }
    if (settled) void capture(call.key, response).then(settled.resolve);
    return response;
  }
  const first = await (options?.signal ? Promise.race([pending, aborted(options.signal)]) : pending);
  if (first && !options?.signal?.aborted) {
    tally(call, "shared");
    return answer(first, call.id);
  }
  // A failed first read is not an answer, so this repeat takes a live read of its own.
  return finalizedOnce(input, options);
};
