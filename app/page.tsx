import Link from "next/link";
import { marketAddress, readMarket } from "@/lib/markets";
import { pythExampleSignature } from "@/lib/pyth-receipt";
import ReviewDesk from "./review-desk";

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: { searchParams: Promise<{ market?: string | string[] }> }) {
  const example = process.env.PREDICT_DEMO_MARKET || "Ftwpwa1xswwq6prPpsqAtrL68qLoHXND7xoWYXt6ZSVL";
  const { market } = await searchParams;
  const initialAddress = typeof market === "string" && market.length <= 240
    ? await marketAddress(market).catch(() => undefined)
    : undefined;
  const initialMarket = initialAddress ? await readMarket(initialAddress).catch(() => undefined) : undefined;
  return (
    <main className="shell">
      <div className="intro">
        <p className="eyebrow">PREDICT · PM-AMM</p>
        <h1>Review a market outcome</h1>
        <p>Check the proposed result against the market’s rule before the authority signs.</p>
      </div>
      <div className="home-actions">
        <Link className="primary action-link" href="/try">Try a real market</Link>
        <Link className="secondary action-link" href="/create">Create a market</Link>
        <Link className="secondary action-link" href="/audit">Audit a settled market</Link>
        <Link className="secondary action-link" href="/compare" prefetch={false}>Compare BTC settlements</Link>
      </div>
      <ReviewDesk key={initialAddress} example={example} initialMarket={initialMarket} initialAddress={initialAddress} />
      <p className="example-link"><Link href={`/receipts/${pythExampleSignature}`}>See a finalized Pyth settlement on devnet ↗</Link></p>
    </main>
  );
}
