// The default e2e server reads live public RPCs, and a public endpoint answers a burst of identical reads with
// HTTP 429. A finalized transaction or receipt and a finalized account cannot change, so one server process reads
// each of them once and answers identical repeats from the recorded successful response. The first read still goes
// to the network, so the suite keeps running against real chain data. Nothing else is recorded: catalogues, index
// and block-number reads, lower commitments, missing results, HTTP errors and JSON-RPC errors always go to the
// network. Set AFTLINE_E2E_RPC_COUNT_FILE to write the calls per host and method to that file.
const { writeFileSync } = require("node:fs");

const countFile = process.env.AFTLINE_E2E_RPC_COUNT_FILE;
const fromNetwork = globalThis.fetch;
const recorded = new Map();  // read → { text, contentType, id: [start, end) }
const inFlight = new Map();  // read → Promise<record | undefined>
const counts = new Map();    // "host method" → { total, distinct, replayed, shared, live, reads }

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
  if (countFile) writeFileSync(countFile, `${JSON.stringify(Object.fromEntries(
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

async function capture(key, response) {
  try {
    const copy = response.clone();  // Before the caller reads the original.
    const text = await copy.text();
    const { result, error } = JSON.parse(text);
    const id = idRange(text);
    if (copy.status === 200 && result !== undefined && result !== null && !error && id) {
      const record = { text, contentType: copy.headers.get("content-type"), id };
      recorded.set(key, record);
      return record;
    }
  } catch { /* A reply that cannot be read is not recorded. */ }
  return undefined;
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
  const record = call.immutable && !options?.signal?.aborted ? recorded.get(call.key) : undefined;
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
