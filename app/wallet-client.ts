import {
  createClient, getBase64EncodedWireTransaction, getBase64Encoder, getSignatureFromTransaction,
  getTransactionDecoder, type TransactionModifyingSigner,
} from "@solana/kit";
import { walletSigner } from "@solana/kit-plugin-wallet";

export const walletClient = createClient().use(walletSigner({ chain: "solana:devnet", storage: null }));

export async function signExactTransaction(signer: TransactionModifyingSigner, wire: string) {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const [signed] = await signer.modifyAndSignTransactions([transaction]);
  if (!signed || signed.messageBytes.length !== transaction.messageBytes.length ||
      !signed.messageBytes.every((value, index) => value === transaction.messageBytes[index])) {
    throw new Error("The wallet changed the approved transaction. Review it again before signing.");
  }
  return { signature: getSignatureFromTransaction(signed), wire: getBase64EncodedWireTransaction(signed) };
}
