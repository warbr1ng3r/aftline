import { address, isAddress, type Address } from "@solana/kit";
import { getSysvarClockDecoder, SYSVAR_CLOCK_ADDRESS } from "@solana/sysvars";
import { COLLATERAL_MINT, devnetRateLimit, devnetReader, getDevnetRpc, PREDICT_PROGRAM, rpcRequest, SYSTEM_PROGRAM } from "./devnet";
import { parseRule, ruleLabel, type Outcome, type Rule } from "./evidence";
import { getMarketDecoder, MARKET_DISCRIMINATOR } from "./predict-generated/accounts/market";
import { findMarketPda } from "./predict-generated/pdas/market";
import { ReviewError } from "./review-error";

export type MarketSnapshot = {
  address: Address;
  id: string;
  authority: Address;
  name: string;
  endTime: number;
  phase: "open" | "expired" | "resolved";
  winningSide: Outcome | null;
  rule: Rule | null;
  ruleDescription: string | null;
  reviewBlockedReason: string | null;
};

const maxMarketId = (1n << 64n) - 1n;

export async function marketAddress(input: string): Promise<Address> {
  const value = input.trim();
  if (isAddress(value)) return address(value);

  let id = value;
  if (value.startsWith("https://")) {
    let url: URL;
    try { url = new URL(value); } catch {
      throw new ReviewError(400, "The market link is invalid.");
    }
    const explorerPath = url.host === "solscan.io" && !url.username && !url.password &&
      url.searchParams.getAll("cluster").length === 1
      ? /^\/(?:address|account)\/([^/]+)\/?$/ : /^\/address\/([^/]+)\/?$/;
    const match = explorerPath.exec(url.pathname);
    if ((url.hostname === "explorer.solana.com" || url.hostname === "solscan.io")
      && url.searchParams.get("cluster") === "devnet" && match && isAddress(match[1])) {
      return address(match[1]);
    }
    const predict = /^\/market\/(\d{1,20})\/?$/.exec(url.pathname);
    if (url.hostname !== "pm-amm-devnet.vercel.app" || !predict) {
      throw new ReviewError(400, "Paste a PREDICT devnet market address, market ID, or devnet link.");
    }
    id = predict[1];
  }
  if (/^\d{1,20}$/.test(id) && BigInt(id) <= maxMarketId) {
    const [derived] = await findMarketPda({ marketId: BigInt(id) });
    return derived;
  }
  throw new ReviewError(400, "Paste a PREDICT devnet market address, market ID, or devnet link.");
}

async function loadMarketAccounts(markets: Address[], minimumSlot?: bigint, retryRateLimit = false) {
  const rpc = await getDevnetRpc();
  const request = rpc.getMultipleAccounts([...markets, SYSVAR_CLOCK_ADDRESS], {
    encoding: "base64",
    commitment: "finalized",
    minContextSlot: minimumSlot,
  });
  const response = retryRateLimit ? devnetReader(10_000)(request) : request.send(rpcRequest());
  const { context, value } = await response.catch(error => { throw devnetRateLimit(error)?.error ?? error; });
  if (minimumSlot !== undefined && (typeof context?.slot !== "bigint" || context.slot < minimumSlot)) {
    throw new ReviewError(503, "The finalized market snapshot is unavailable at the settlement slot.");
  }

  const accounts = value.slice(0, -1);
  const clockAccount = value.at(-1);
  if (!clockAccount) throw new ReviewError(503, "The Solana clock is unavailable.");
  const { unixTimestamp } = getSysvarClockDecoder().decode(Buffer.from(clockAccount.data[0], "base64"));
  return { accounts, unixTimestamp };
}

export async function readMarket(
  market: Address, minimumSlot?: bigint, { retryRateLimit = false }: { retryRateLimit?: boolean } = {},
): Promise<MarketSnapshot> {
  const { accounts: [account], unixTimestamp } = await loadMarketAccounts([market], minimumSlot, retryRateLimit);
  return decodeMarket(market, account, unixTimestamp);
}

export async function readMarketQueue(markets: Address[]) {
  const { accounts, unixTimestamp } = await loadMarketAccounts(markets);
  return Promise.all(markets.map(async (market, index) => {
    try {
      return { address: market, market: await decodeMarket(market, accounts[index], unixTimestamp) };
    } catch (error) {
      if (error instanceof ReviewError && error.status < 500) return { address: market, market: null };
      throw error;
    }
  }));
}

async function decodeMarket(
  market: Address,
  value: Awaited<ReturnType<typeof loadMarketAccounts>>["accounts"][number],
  unixTimestamp: bigint,
): Promise<MarketSnapshot> {
  if (!value) throw new ReviewError(404, "This market was not found on Solana devnet.");
  const [encoded] = value.data;
  const bytes = Buffer.from(encoded, "base64");
  if (value.owner !== PREDICT_PROGRAM || value.executable ||
      bytes.length < getMarketDecoder().fixedSize ||
      !Buffer.from(MARKET_DISCRIMINATOR).equals(bytes.subarray(0, 8))) {
    throw new ReviewError(422, "This account is not a PREDICT market.");
  }

  const account = getMarketDecoder().decode(bytes);
  const [derived] = await findMarketPda({ marketId: account.marketId });
  if (derived !== market) throw new ReviewError(422, "The market does not match the PREDICT address derived from its ID.");

  const rawName = Buffer.from(account.name);
  const zeroIndex = rawName.indexOf(0);
  const name = new TextDecoder().decode(zeroIndex < 0 ? rawName : rawName.subarray(0, zeroIndex));
  const canonicalName = zeroIndex < 0 || rawName.subarray(zeroIndex).every(byte => byte === 0);
  const endTime = Number(account.endTs);
  if (!Number.isSafeInteger(endTime) || endTime <= 0 || endTime > 4_102_444_800) {
    throw new ReviewError(422, "The market has an unsupported expiration timestamp.");
  }

  const rule = canonicalName ? parseRule(name, endTime) : null;
  const reviewBlockedReason = account.collateralMint !== COLLATERAL_MINT
    ? "This market uses a different collateral mint. Only PREDICT devnet mUSDC is supported for settlement here."
    : account.group !== SYSTEM_PROGRAM
      ? "This market belongs to a group. It has a separate settlement instruction."
      : !rule
        ? "The market name does not commit to a supported rule. Review requires a rule recorded at creation."
        : null;

  return {
    address: market,
    id: account.marketId.toString(),
    authority: account.authority,
    name,
    endTime,
    phase: account.resolved ? "resolved" : unixTimestamp >= account.endTs ? "expired" : "open",
    winningSide: account.winningSide === 1 ? "YES" : account.winningSide === 2 ? "NO" : null,
    rule,
    ruleDescription: rule ? ruleLabel(rule) : null,
    reviewBlockedReason,
  };
}
