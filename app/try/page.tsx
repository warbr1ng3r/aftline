import type { Metadata } from "next";
import Link from "next/link";
import { calculateOutcome, observationLabel, parseRule, readEvidenceMemo, ruleLabel, sourceUrl } from "@/lib/evidence";
import { OutcomeReplay, type ReplayMarket } from "./outcome-replay";

export const metadata: Metadata = {
  title: "Try a real market · Aftline",
  description: "Replay a pre-sign outcome check using evidence from a finalized PREDICT market on Solana devnet.",
};

// Each snapshot is the canonical memo from the linked finalized devnet transaction.
const recordedMarkets = [
  {
    name: "Solana transaction count",
    committedName: "SD3 FROM 528721953 TX >= 100",
    endsAt: 1796228674,
    memo: 'settlement-check:3:["528723459","528723458","Ea4hNthsWhRMtUymaDrHN6f7vYPVj8F9eDFJaje6BsJZ",16,1796228673,1796228674,1796228674]',
    signature: "5fRwufugEMuuBdP7KFtTGwf6RGPqUuaNSe5khH6jQMs2YHDuMZfoZVaWbsmN96crVzikjZC8KzftnU9qWq2ccq3C",
    rejectedOutcomeSimulated: true,
  },
  {
    name: "Coinbase SOL/USD",
    committedName: "SD3 CB SOL-USD > 100000",
    endsAt: 1796228805,
    memo: 'settlement-check:3:[1796228820,"72.05"]',
    signature: "3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE",
    rejectedOutcomeSimulated: true,
  },
  {
    name: "Solana block production",
    committedName: "SD2 SLOT 528674453 PRODUCED",
    endsAt: 1796217245,
    memo: 'settlement-check:2:["528674453","528674452","AXrmmZoVyvQMZj24q2o73BoCJ87VcwfVxBshC31BgSvn",null]',
    signature: "4nSiPn8Yvf2rkknFAKsL8mVDtY7TbCempPuaypUzi2mnDrgujZ7Bvth8PpHjeoKGQoKknb55x8LZ5PWpeQHCyaHN",
  },
];

export default function TryMarketPage() {
  const markets: ReplayMarket[] = recordedMarkets.map(record => {
    const rule = parseRule(record.committedName, record.endsAt);
    if (!rule) throw new Error(`Invalid rule for recorded market ${record.signature}`);
    const evidence = readEvidenceMemo(record.memo, rule);
    return {
      name: record.name,
      rule: ruleLabel(rule),
      observed: observationLabel(rule, evidence),
      outcome: calculateOutcome(rule, evidence),
      source: rule.source,
      sourceUrl: sourceUrl(rule, evidence),
      receipt: `/receipts/${record.signature}`,
      rejectedOutcomeSimulated: record.rejectedOutcomeSimulated ?? false,
    };
  });

  return (
    <main className="shell">
      <div className="intro">
        <h1>Try a real market</h1>
        <p>Replay the pre-sign check on a finalized PREDICT market. You can try either outcome without a wallet.</p>
      </div>
      <noscript>
        <p>The interactive replay requires JavaScript.</p>
      </noscript>
      <div className="home-actions">
        {markets.map(market => <a key={market.receipt} href={market.receipt}>{market.name} receipt ↗</a>)}
      </div>
      <OutcomeReplay markets={markets} />
      <p className="example-link"><Link href="/audit">Audit another settled market without a wallet ↗</Link></p>
    </main>
  );
}
