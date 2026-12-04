import { isSignature } from "@solana/kit";

export const maxReceiptInputLength = 240;
export const invalidReceiptInputMessage = "Paste a valid Solana transaction signature or a devnet link from Solana Explorer or Solscan.";

export function parseReceiptInput(input: string) {
  if (input.length > maxReceiptInputLength) return;
  const value = input.trim();
  if (isSignature(value)) return value;

  let link: URL;
  try {
    link = new URL(value);
  } catch {
    return;
  }
  const match = /^\/tx\/([^/]+)$/.exec(link.pathname);
  const isDevnetExplorer = link.origin === "https://explorer.solana.com" || link.origin === "https://solscan.io";
  if (!match || !isDevnetExplorer || link.username || link.password ||
      link.searchParams.size !== 1 || link.searchParams.get("cluster") !== "devnet") return;
  return isSignature(match[1]) ? match[1] : undefined;
}
