import { address, createSolanaRpc, isSolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from "@solana/kit";
import { setTimeout as delay } from "node:timers/promises";
import { PM_AMM_PROGRAM_ADDRESS } from "./predict-generated/programs";
import { serviceRetryAfter } from "./retry-after";
import { ReviewError } from "./review-error";

export const PREDICT_PROGRAM = PM_AMM_PROGRAM_ADDRESS;
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const COLLATERAL_MINT = address("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const rpc = createSolanaRpc(process.env.PREDICT_DEVNET_RPC_URL || DEVNET_RPC_URL);
let networkCheck: Promise<void> | undefined;

export function rpcRequest() {
  return { abortSignal: AbortSignal.timeout(10_000) };
}

export function devnetRateLimit(error: unknown) {
  if (!isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return undefined;
  const { statusCode, headers } = error.context;
  const hint = serviceRetryAfter(statusCode, headers);
  if (hint === undefined && statusCode !== 429) return undefined;
  const wait = hint ?? 1;
  const retryAfter = Math.max(1, wait);
  const unit = retryAfter === 1 ? "second" : "seconds";
  const reason = statusCode === 429 ? "Solana devnet is rate-limiting requests." : "Solana devnet is temporarily unavailable.";
  return { wait, error: new ReviewError(503, `${reason} Try again in ${retryAfter} ${unit}.`, retryAfter) };
}

export function devnetReader(budgetMs = 28_000) {
  const deadline = Date.now() + budgetMs;
  let retries = 2;
  return async function read<T>(request: { send(options: { abortSignal: AbortSignal }): Promise<T> }) {
    for (;;) {
      try {
        const remaining = Math.max(1, deadline - Date.now());
        return await request.send({ abortSignal: AbortSignal.timeout(Math.min(remaining, 10_000)) });
      } catch (error) {
        const limited = devnetRateLimit(error);
        if (!limited) throw error;
        if (retries === 0 || Date.now() + limited.wait * 1_000 + 2_000 >= deadline) throw limited.error;
        retries -= 1;
        await delay(limited.wait * 1_000);
      }
    }
  };
}

export async function getDevnetRpc() {
  networkCheck ??= rpc.getGenesisHash().send(rpcRequest()).then(genesis => {
    if (genesis !== DEVNET_GENESIS) throw new ReviewError(503, "This app requires a Solana devnet endpoint.");
  }).catch((error: unknown) => {
    networkCheck = undefined;
    throw devnetRateLimit(error)?.error ?? error;
  });
  await networkCheck;
  return rpc;
}

export function explorerUrl(type: "tx" | "address" | "block", value: string) {
  return `https://explorer.solana.com/${type}/${value}?cluster=devnet`;
}
