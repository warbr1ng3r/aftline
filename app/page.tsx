import Link from "next/link";
import { forecastRiskExamplePath } from "@/lib/forecast-share";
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
      <section className="panel home-terminal" aria-labelledby="market-tools">
        <div className="home-terminal-content">
          <h1 id="market-tools">Check the risk of a BTC hedge</h1>
          <p>Check what opposing BTC positions could lose before the 15-minute window closes. Verify payouts on Solana and Polygon after close.</p>
          <div className="home-actions home-proof-actions">
            <a className="primary action-link" href="/compare?live=1">Open live BTC window</a>
            <a className="secondary action-link" href={forecastRiskExamplePath}>Try the $102 example</a>
            <Link className="secondary action-link" href="/evidence?view=opposite" prefetch={false}>Review opposing outcomes</Link>
            <Link className="secondary action-link" href="/walkthrough?v=102-example" prefetch={false}>Watch the 31-second pitch</Link>
          </div>
          <form action="/compare" className="input-row">
            <label htmlFor="homepage-market-link" className="sr-only">Market link</label>
            <input id="homepage-market-link" name="market" type="url" required maxLength={360}
              placeholder="Paste a Jupiter Forecast or Polymarket link" />
            <button type="submit" className="primary">Find matching market</button>
          </form>
        </div>
        <aside className="home-reference" aria-label="Verified historical comparison">
          <div className="market-identity"><span className="btc-mark" aria-hidden="true">₿</span><div>
            <strong>BTC / USD</strong><span>Verified 15-minute window</span>
          </div></div>
          <div className="home-reference-row"><span>Jupiter Forecast</span><strong className="outcome outcome-up">UP</strong></div>
          <div className="home-reference-row"><span>Polymarket</span><strong className="outcome outcome-down">DOWN</strong></div>
        </aside>
      </section>
      <div className="workspace-heading" id="predict-workspace">
        <div>
          <p className="eyebrow">PREDICT · DEVNET</p>
          <h2>Review a market outcome</h2>
          <p>Check the proposed result against the market’s rule before the authority signs.</p>
        </div>
        <div className="home-actions">
          <Link className="secondary action-link" href="/try">Try a real market</Link>
          <Link className="secondary action-link" href="/create">Create a market</Link>
          <Link className="secondary action-link" href="/audit">Audit a settled market</Link>
        </div>
      </div>
      <ReviewDesk key={initialAddress} example={example} initialMarket={initialMarket} initialAddress={initialAddress} />
      <p className="example-link"><Link href={`/receipts/${pythExampleSignature}`}>See a finalized Pyth settlement on devnet ↗</Link></p>
    </main>
  );
}
