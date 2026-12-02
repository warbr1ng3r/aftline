import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertIsSendableTransaction,
  createKeyPairSignerFromBytes,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  partiallySignTransactionWithSigners,
} from "@solana/kit";
import { DEVNET_RPC_URL, explorerUrl, getDevnetRpc, rpcRequest } from "../lib/devnet";
import { makeRuleName } from "../lib/evidence";
import { buildMarketCreationTransaction } from "../lib/market-creation";

async function main() {
  const walletPath = process.env.PREDICT_DEVNET_KEYPAIR;
  if (!walletPath) throw new Error("Set PREDICT_DEVNET_KEYPAIR to a separate devnet wallet file.");
  const rpc = await getDevnetRpc();
  const values: unknown = JSON.parse(await readFile(walletPath, "utf8"));
  if (!Array.isArray(values) || values.length !== 64 || values.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error("The wallet file must contain the 64-byte Solana CLI format.");
  }
  const authority = await createKeyPairSignerFromBytes(Uint8Array.from(values));
  const balance = (await rpc.getBalance(authority.address, { commitment: "confirmed" }).send(rpcRequest())).value;
  if (balance === 0n) {
    throw new Error(`Fund the separate wallet ${authority.address} with devnet SOL for rent and fees.`);
  }

  const [kind = "produced", threshold] = process.argv.slice(2);
  const endTs = Math.ceil(Date.now() / 1_000 + 370);
  const currentSlot = await rpc.getSlot({ commitment: "finalized" }).send(rpcRequest());
  const name = makeRuleName(currentSlot + 60n, kind, threshold, endTs);
  const marketId = randomBytes(8).readBigUInt64LE();
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send(rpcRequest());
  const { market, transaction: unsigned } = await buildMarketCreationTransaction({
    authority: authority.address, marketId: marketId.toString(), name, endTime: endTs, liquidity: 0,
  }, lifetime);
  const transaction = await partiallySignTransactionWithSigners([authority], unsigned);
  assertIsSendableTransaction(transaction);
  const wire = getBase64EncodedWireTransaction(transaction);
  const { value: simulation } = await rpc.simulateTransaction(wire, {
    encoding: "base64", commitment: "confirmed", sigVerify: true,
  }).send(rpcRequest());
  if (simulation.err) {
    console.error(simulation.logs?.slice(-10));
    throw new Error("Market creation failed devnet simulation.");
  }

  const id = getSignatureFromTransaction(transaction);
  console.log("Market account:", market);
  console.log("Authority:", authority.address);
  console.log("Committed name:", name);
  console.log("Closes:", new Date(endTs * 1_000).toISOString());
  const endpoint = new URL(process.env.PREDICT_DEVNET_RPC_URL || DEVNET_RPC_URL);
  const localFork = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  console.log("Expected transaction:", localFork ? id : explorerUrl("tx", id));
  const broadcast = () => rpc.sendTransaction(wire, {
    encoding: "base64", preflightCommitment: "confirmed", skipPreflight: false, maxRetries: 2n,
  }).send(rpcRequest()).catch(() => null);

  let sent = await broadcast();
  let retried = false;
  const confirmBy = Date.now() + 60_000;
  while (Date.now() < confirmBy) {
    if (sent !== null && sent !== id) throw new Error("Devnet returned an unexpected transaction signature.");
    const response = await rpc.getSignatureStatuses([id], { searchTransactionHistory: true }).send(rpcRequest()).catch(() => null);
    const status = response?.value[0];
    if (status?.err) throw new Error("Market creation failed on devnet.");
    if (status?.confirmationStatus === "finalized") {
      console.log("Finalized market:", localFork ? market : explorerUrl("address", market));
      return;
    }
    if (sent === null && response !== null && !status && !retried) {
      // The first send may have reached Solana. Reuse the exact signed bytes and market address.
      retried = true;
      sent = await broadcast();
    }
    await delay(2_000);
  }
  throw new Error("Market creation has not finalized. Check the printed transaction before rerunning.");
}

main().catch(error => {
  console.error(error instanceof Error ? error.message.replace(/https?:\/\/[^\s]+/g, "[RPC URL]") : "Market creation failed.");
  process.exitCode = 1;
});
