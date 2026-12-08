import { address } from "@solana/kit";
import { forecastExample, type ForecastPair } from "./forecast-market";
import type { replayJupiter } from "./forecast-receipt";
import { polygonTransactionExplorer } from "./forecast-share";

type ReceiptProof = NonNullable<Awaited<ReturnType<typeof replayJupiter>>>;
type ForecastReference = { pair: ForecastPair; polygonPayout: string; jupiter: ReceiptProof; polymarket: ReceiptProof };

const originalPayout = "0x0e6972e14fa2e4858e4bc11bfc1c5a9da8d9ecac6c4884a970d5f671288f9ac5";
const reversePayout = "0x49a87c5154b900d76759b2f81fee8bafcd7c35a70690accfcf673dacafa3749a";
const reverseMarket = address("8UciqusjRUgepuZ5oxdS5QfpCG56Fw474NYnpRoR6md5");

// Output of both on-chain verifiers for the 2026-12-03 16:15–16:30 UTC reference.
export const forecastReference = {
  pair: forecastExample,
  polygonPayout: originalPayout,
  jupiter: {
    outcome: "UP",
    open: 54313631283752070000000n,
    close: 54329125836742382500000n,
    records: [
      { label: "Opening price transaction", url: "https://explorer.solana.com/tx/3Lv6baa9yqRGufiuUUaAq5FMSA769vUMK2counBPUXhNx1jW81u4AHjiLfaAQVfywqaDGc239qjPD9EHKgfXxtyr" },
      { label: "Closing price and outcome transaction", url: "https://explorer.solana.com/tx/2ocDJbT2cEWkTUPHEtk5pdguY6yPF3zM3mHXeXXKBMg7uxuyEiaQuBFA47fvbHcXFAaxR9b3aaE9TjZNPrExtj2R" },
      { label: "Finalized market account", url: `https://explorer.solana.com/address/${forecastExample.jupiter.market}` },
    ],
  },
  polymarket: {
    outcome: "DOWN",
    open: 54325502759525960122368n,
    close: 54311925493825970110464n,
    records: [
      { label: "Price report transaction", url: polygonTransactionExplorer + "0x5ee361e979ac85932b1258633ad5583939c820126f53e0f743e7d42864a41c94" },
      { label: "Payout transaction", url: polygonTransactionExplorer + originalPayout },
    ],
  },
} satisfies ForecastReference;

// Output of both on-chain verifiers for the 2026-12-03 11:30–11:45 UTC reference.
export const reverseForecastReference = {
  pair: {
    opensAt: 1796297400,
    closesAt: 1796298300,
    jupiter: { market: reverseMarket },
    polymarket: {
      condition: "0x0105f7902a94e0512771b77bf9b03d055e000000000000000000000000000000",
      slug: "btc-updown-15m-1796297400",
    },
  },
  polygonPayout: reversePayout,
  jupiter: {
    outcome: "DOWN",
    open: 52866070563917942500000n,
    close: 52824462541057110000000n,
    records: [
      { label: "Opening price transaction", url: "https://explorer.solana.com/tx/47PYyrTERjLU6rxLYgpQLc9xqKgfau97KhkVg4AEg3TUvynuWxRKw1rjMKjycKPcYuBafYBZFiZGGL1Ayz4dhyed" },
      { label: "Closing price and outcome transaction", url: "https://explorer.solana.com/tx/E4Fct6XS8N2B7AjkFQi4F4rgPhnGLUxBuopQt1zr8apF7homZYHoNcpVChVJNWzoVUpqHPjeLLxLfoLQo3QDAn4" },
      { label: "Finalized market account", url: `https://explorer.solana.com/address/${reverseMarket}` },
    ],
  },
  polymarket: {
    outcome: "UP",
    open: 52844481886302234476544n,
    close: 52896362073493572943872n,
    records: [
      { label: "Price report transaction", url: polygonTransactionExplorer + "0xd19987d85187fe155324aef5b47140c075eefa8157f2f235987121fae1311a28" },
      { label: "Payout transaction", url: polygonTransactionExplorer + reversePayout },
    ],
  },
} satisfies ForecastReference;
