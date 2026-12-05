// Preloaded after pinned-catalog.cjs. The first Solana RPC accepts a transaction read and never answers it: the
// request settles only when the application's own abort signal fires, as with an endpoint that drops a request.
// Every silenced read is appended to the file named by AFTLINE_TEST_SILENT_RPC_FILE.
const { appendFileSync } = require("node:fs");

const silentHost = "solana-rpc.publicnode.com";
const silentMethod = "getTransaction";
const logFile = process.env.AFTLINE_TEST_SILENT_RPC_FILE;
const fixtureFetch = globalThis.fetch;

globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  let method;
  try { method = JSON.parse(options?.body).method; } catch { method = undefined; }
  if (url.hostname !== silentHost || method !== silentMethod) return fixtureFetch(input, options);
  appendFileSync(logFile, `${url.hostname} ${method}\n`);
  const signal = options?.signal;
  signal?.throwIfAborted();
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
};
