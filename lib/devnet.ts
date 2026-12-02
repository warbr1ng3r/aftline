import { address, createSolanaRpc } from "@solana/kit";
import { PM_AMM_PROGRAM_ADDRESS } from "./predict-generated/programs";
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

export async function getDevnetRpc() {
  networkCheck ??= rpc.getGenesisHash().send(rpcRequest()).then(genesis => {
    if (genesis !== DEVNET_GENESIS) throw new ReviewError(503, "This app requires a Solana devnet endpoint.");
  }).catch((error: unknown) => {
    networkCheck = undefined;
    throw error;
  });
  await networkCheck;
  return rpc;
}

export function explorerUrl(type: "tx" | "address" | "block", value: string) {
  return `https://explorer.solana.com/${type}/${value}?cluster=devnet`;
}
