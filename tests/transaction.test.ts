import assert from "node:assert/strict";
import { test } from "node:test";
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { evidenceMemo, type BlockEvidence } from "../lib/evidence";
import idl from "../idl/pm_amm.json";
import { marketAddress } from "../lib/markets";
import { findMarketPda } from "../lib/predict-generated/pdas/market";
import { buildSettlementTransaction, inspectSettlement, readWireTransaction, settlementInstructions, wireTransaction } from "../lib/transaction";

const market = address("v6bXtQemZiofKUbs79gVgc9kwBBqZRvQ413cm1oAMCi");
const authority = address("DMHY6Zso8j2AxeH8fPsdPJgourMiEkdt2EnVQMEeMFV5");
const payer = address("CrRBfQqMQNQfnfZjGV2S93pFQ1nMhwAcU7PhWPhwTFYB");
const evidence: BlockEvidence = {
  witnessSlot: "1042", parentSlot: "1041", blockhash: "EfJvt1kgECbWKJJaLeQTM6S5q43tzkvaHnasVUdcDQQp", transactionCount: null,
};
const lifetime = { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 200n };

test("round-trips the approved message with an unambiguous instruction and a memo", () => {
  for (const outcome of ["YES", "NO"] as const) {
    const transaction = buildSettlementTransaction(market, authority, outcome, evidence, lifetime);
    const envelope = readWireTransaction(wireTransaction(transaction));
    assert.deepEqual(inspectSettlement(envelope.messageBytes), { market, authority, outcome, memo: evidenceMemo(evidence) });
    assert.equal(envelope.signatures[authority], null);
  }
});

test("rejects extra instructions and a substituted fee payer", () => {
  const message = createTransactionMessage({ version: "legacy" });
  const instructions = settlementInstructions(market, authority, "NO", evidence);
  const unexpected = compileTransaction(appendTransactionMessageInstructions(
    [instructions[0], instructions[1], instructions[1]],
    setTransactionMessageLifetimeUsingBlockhash(lifetime, setTransactionMessageFeePayer(authority, message)),
  ));
  const wrongPayer = compileTransaction(appendTransactionMessageInstructions(
    instructions, setTransactionMessageLifetimeUsingBlockhash(lifetime, setTransactionMessageFeePayer(payer, message)),
  ));
  assert.throws(() => inspectSettlement(unexpected.messageBytes));
  assert.throws(() => inspectSettlement(wrongPayer.messageBytes));

  const compiled = getCompiledTransactionMessageDecoder().decode(wrongPayer.messageBytes);
  assert.equal(compiled.version, "legacy");
  assert.equal(compiled.header.numSignerAccounts, 2);
  assert.throws(() => inspectSettlement(getCompiledTransactionMessageEncoder().encode({ ...compiled, instructions: [] })));
});

test("rejects a PREDICT claim discriminator even with a settlement-shaped message", () => {
  const claim = idl.instructions.find(instruction => instruction.name === "claim_winnings");
  assert.ok(claim);
  const [resolve, memo] = settlementInstructions(market, authority, "NO", evidence);
  const transaction = compileTransaction(appendTransactionMessageInstructions(
    [{ ...resolve, data: Uint8Array.from(claim.discriminator) }, memo],
    setTransactionMessageLifetimeUsingBlockhash(lifetime, setTransactionMessageFeePayer(authority,
      createTransactionMessage({ version: "legacy" }))),
  ));
  assert.throws(() => inspectSettlement(transaction.messageBytes), { status: 422 });
});

test("imports an address, a devnet explorer link, or a numeric PREDICT market ID", async () => {
  assert.equal(await marketAddress(market), market);
  assert.equal(await marketAddress(`https://explorer.solana.com/address/${market}?cluster=devnet`), market);
  const [derived] = await findMarketPda({ marketId: 1234n });
  assert.equal(await marketAddress("1234"), derived);
  assert.equal(await marketAddress("https://pm-amm-devnet.vercel.app/market/1234"), derived);
  await assert.rejects(marketAddress(`https://explorer.solana.com/address/${market}`));
  await assert.rejects(marketAddress("18446744073709551616"));
});

test("imports the Solscan account link issued by PREDICT only for devnet", async () => {
  const market = "Cz6QLAmeFr1v8scVA4zi1G8gHngkx6Vs3mdQEEhr1wtU";
  const accountUrl = `https://solscan.io/account/${market}`;
  assert.equal(await marketAddress(`${accountUrl}?cluster=devnet`), market);
  assert.equal(await marketAddress(`https://solscan.io/address/${market}?cluster=devnet`), market);
  assert.equal(await marketAddress("https://pm-amm-devnet.vercel.app/market/11447232772738"), market);

  for (const invalid of [
    accountUrl,
    `${accountUrl}?cluster=mainnet-beta`,
    `${accountUrl}?cluster=devnet&cluster=mainnet-beta`,
    `${accountUrl}?cluster=devnet&cluster=devnet`,
    `http://solscan.io/account/${market}?cluster=devnet`,
    `https://solscan.io.example.com/account/${market}?cluster=devnet`,
    `https://explorer.solana.com/account/${market}?cluster=devnet`,
    `https://example.com@solscan.io/account/${market}?cluster=devnet`,
    `https://solscan.io:8443/account/${market}?cluster=devnet`,
  ]) {
    await assert.rejects(marketAddress(invalid), { status: 400 }, invalid);
  }
});
