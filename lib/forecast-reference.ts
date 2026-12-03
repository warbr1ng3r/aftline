import { forecastExample } from "./forecast-market";
import type { replayJupiter } from "./forecast-receipt";

export const forecastReferencePayout = "0x0e6972e14fa2e4858e4bc11bfc1c5a9da8d9ecac6c4884a970d5f671288f9ac5";

// Output of both on-chain verifiers for the 2026-12-03 16:15–16:30 UTC reference.
export const forecastReference = {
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
      { label: "Price report transaction", url: "https://polygonscan.com/tx/0x5ee361e979ac85932b1258633ad5583939c820126f53e0f743e7d42864a41c94" },
      { label: "Payout transaction", url: `https://polygonscan.com/tx/${forecastReferencePayout}` },
    ],
  },
} satisfies Record<"jupiter" | "polymarket", NonNullable<Awaited<ReturnType<typeof replayJupiter>>>>;
