# The last BTC windows before Jupiter's series paused on December 5, 2026

Checked on December 5, 2026. As of the reads recorded below, Jupiter Forecast's issuer program has created no BTC 15-minute market since the one that opened at 06:30 UTC that day, and no five-minute round of the same feed opened after 06:35:00.03 UTC. The last five windows of the 15-minute series, 05:30–06:45 UTC, paid the same side on both venues: DOWN, DOWN, UP, UP, DOWN. A second block on the evidence page lists them below the journal of December 3 and offers their journal as a download. [Evidence page](https://settlement-check-tau.vercel.app/evidence)

Two passes produced and checked the five rows. The capture script runs the application's own verification code, one window at a time. A second script that imports nothing from `lib/` decoded the raw responses again, with its own base58 and keccak256, and compared 48 facts per row: all 240 comparisons hold, and the application's four prices of every window equal the second script's.

## Sample boundary

The boundary was fixed at 11:00:54 UTC on December 5, before any row was read: every scheduled BTC 15-minute window from 05:30:00 to 06:45:00 UTC, that is the windows opening at opensAt 1796448600, 1796449500, 1796450400, 1796451300 and 1796452200. Fixing it first keeps the choice of rows independent of their outcomes. These five are the last of a run of 123 consecutive fifteen-minute markets that joins without a gap from 2026-12-04T00:00:00Z to 2026-12-05T06:30:00Z ([compacted accounts](#compacted-accounts-and-the-issuers-transactions) below). The window that opened at 06:45 UTC and every later one has no Jupiter market, so there is no pair and no row for them. Each of the five has both venues' payouts, none needed a repeated read, and every `retried` in the journal is `false`.

## The rows

The journal is `app/evidence/btc-windows-2026-12-05.json` in the format of the first journal, SHA-256 `8ef2d8d7efc5b128912f2861a3fef09e9ef20e26037fadd0945a30cf65de2773`.

| Window · UTC | Jupiter Forecast · Solana | Polymarket · Polygon |
|---|---|---|
| 05:30–05:45 | [DOWN](https://explorer.solana.com/tx/3wPAoAKbZEaMMgpbMkev8r2eBQ5TkcKqN7hZzUV3jdg4zQxrVRh8rs56RVW6QpPijDinvVa3abiCTRq1Gs3oPswn) · market [FpaXvqEM5NKJiF1TunYxnuk2iA9vsXL5dpAkfa4QAayR](https://explorer.solana.com/address/FpaXvqEM5NKJiF1TunYxnuk2iA9vsXL5dpAkfa4QAayR) · opening [5zSB5LCMy7xG6R9GphdKCjv2pN1yW2LWNgETLyUYpaHWQQvS4KfQbvNsahhkq5ZwhebSopssdV1Ep8RDy8zHjWEB](https://explorer.solana.com/tx/5zSB5LCMy7xG6R9GphdKCjv2pN1yW2LWNgETLyUYpaHWQQvS4KfQbvNsahhkq5ZwhebSopssdV1Ep8RDy8zHjWEB) | [DOWN](https://polygonscan.com/tx/0x9fef2f5dfe6666d16247a20dd3af9bd5eff7888b8ab10c8fb31518fa4bd2bea0) · condition `0x01a251748586caf6c0346ad02d37ee4b20000000000000000000000000000000` · report [0xc2a900c270558d98b42cad90e118f00f3c52fb1fa6d32105f2e1339f12d1663f](https://polygonscan.com/tx/0xc2a900c270558d98b42cad90e118f00f3c52fb1fa6d32105f2e1339f12d1663f) |
| 05:45–06:00 | [DOWN](https://explorer.solana.com/tx/44X35WZ5RUFueFa2ZE8MdNtmpJhJ5pHY4w6hQ2rmaCqifksrkKFAnm5aWfRarLuyKKanNCVQYoxoJQgJip8r1F6x) · market [6pgH1nz71AE8W2DTsCYmFfbuyicQ63NdAFfNbhzzYwAQ](https://explorer.solana.com/address/6pgH1nz71AE8W2DTsCYmFfbuyicQ63NdAFfNbhzzYwAQ) · opening [3KnjRe2WbX9hHp6ocWbvoVtyA5WGwWrVajiNaDhJZsGpvzSdKhcfYzb3qcDa7uZzjjNp85vmLcr6xgm9d4nPqRuY](https://explorer.solana.com/tx/3KnjRe2WbX9hHp6ocWbvoVtyA5WGwWrVajiNaDhJZsGpvzSdKhcfYzb3qcDa7uZzjjNp85vmLcr6xgm9d4nPqRuY) | [DOWN](https://polygonscan.com/tx/0xb2a9f3e24fdf3b5e53e3e83061b004c5f6b401715b0c5c59847ce261cc14fde6) · condition `0x01ea8e7d69257a0442aad1e36c5f304a89000000000000000000000000000000` · report [0xfcbd027a9bc5942893dbf299edfc792376700e4666b56998fc89fc144c6298be](https://polygonscan.com/tx/0xfcbd027a9bc5942893dbf299edfc792376700e4666b56998fc89fc144c6298be) |
| 06:00–06:15 | [UP](https://explorer.solana.com/tx/5hbeheCNi83an5rEMAfsn8Khw2SnvVSNyBdqwy3zNnpJVUxTV4emuYyhq5f7mpVxagk9BNUN8tBuG5C7yWBy3yfx) · market [7qtVcxUVT8zFu9aHhqBB6gPncR4B5gW63AwiBNmVff3a](https://explorer.solana.com/address/7qtVcxUVT8zFu9aHhqBB6gPncR4B5gW63AwiBNmVff3a) · opening [3VNBcwmWKfZfg5obSkHkdx2CNAcS3XaJboE98wDZCGktmUV2DczhjMjE19kbKUBCpRHVkQnywDniZj6LpDdQb9KK](https://explorer.solana.com/tx/3VNBcwmWKfZfg5obSkHkdx2CNAcS3XaJboE98wDZCGktmUV2DczhjMjE19kbKUBCpRHVkQnywDniZj6LpDdQb9KK) | [UP](https://polygonscan.com/tx/0x9f11c60bd5aa732facf45b1aee040257eee8c4d9ec97cb8a04a29cb53f23a8f6) · condition `0x01e34ec7a2891943d3731a704c42069863000000000000000000000000000000` · report [0xcf5b8afa94f2eec6ab0de3f120460f086b26df5cd6271a4c0309aa5294202c50](https://polygonscan.com/tx/0xcf5b8afa94f2eec6ab0de3f120460f086b26df5cd6271a4c0309aa5294202c50) |
| 06:15–06:30 | [UP](https://explorer.solana.com/tx/3W1aHWQV3rvE77xfATwW4tv7Bf29mM7nbvGpHNaeCg4c6iFoBtwktxtc6qsWaTgrVpnrMQxrkFmGWFuDRWFUWfx5) · market [AYdvtVKqVzfdxTsJrZSA37LTQZU6Tz6jLatNPQkvuANR](https://explorer.solana.com/address/AYdvtVKqVzfdxTsJrZSA37LTQZU6Tz6jLatNPQkvuANR) · opening [3MwhMwec6Ytcw7b61pAjtYLuPLizeDb9yGn2JZhWGZ8isWvjUapu9bHJ3Lc9sf74fXhcyLv86b6rYafXXsLhHZAS](https://explorer.solana.com/tx/3MwhMwec6Ytcw7b61pAjtYLuPLizeDb9yGn2JZhWGZ8isWvjUapu9bHJ3Lc9sf74fXhcyLv86b6rYafXXsLhHZAS) | [UP](https://polygonscan.com/tx/0x2a1a0a8e61670bd97ce06a1fb4c0791f2429245f904f9932ae176de1ef2336cb) · condition `0x010c17a19d2c50a08e712fa5b6d6894bfd000000000000000000000000000000` · report [0x22f8ca82d0f04cb54c71f1790ab5c19491002d24dcbb08a8334a2f52ee3db8fa](https://polygonscan.com/tx/0x22f8ca82d0f04cb54c71f1790ab5c19491002d24dcbb08a8334a2f52ee3db8fa) |
| 06:30–06:45 | [DOWN](https://explorer.solana.com/tx/5mHGmLwkwPMFuXsuHvvz1L12iA6ZCsg1qoazs6oE19TC6bZHp9jQLSkV7d8uUeVqrKpHBEaShF9cgZQo9ACFuMqs) · market [7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL](https://explorer.solana.com/address/7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL) · opening [48XShHedyULHKGuCkUaCULmopLpfnYd5SFe5xKVv2xBH4EQtm8s7hRgGcbxo7gVk7hqfFFY7aZ5bS2trN4t7eFSb](https://explorer.solana.com/tx/48XShHedyULHKGuCkUaCULmopLpfnYd5SFe5xKVv2xBH4EQtm8s7hRgGcbxo7gVk7hqfFFY7aZ5bS2trN4t7eFSb) | [DOWN](https://polygonscan.com/tx/0x94f995b0cf2b0ee2e02f475e2de4db1872c8bbe9ddc3332d6fa012d616cd8860) · condition `0x01d5a181bb2ba152d0b0021c631b8da4ff000000000000000000000000000000` · report [0x7a53261458491559b8b309ec7d3f3b45b21c52496f5efefebada79b9e8ec8b2c](https://polygonscan.com/tx/0x7a53261458491559b8b309ec7d3f3b45b21c52496f5efefebada79b9e8ec8b2c) |

Jupiter's cells link the settlement transaction, the market account and the opening transaction on Solana. Polymarket's cells name the condition and link the payout transaction and the price report on Polygon.

## How the rows were produced

```
fnm exec --using 26.14.0 -- pnpm exec tsx scripts/evidence/capture-windows-2026-12-05.ts
fnm exec --using 26.14.0 -- pnpm exec tsx scripts/evidence/capture-windows-2026-12-05.ts --out <handoff>/out/capture-run-2.json
```

`<handoff>/out` is the directory where this run kept its outputs. Both runs, 11:22:54–11:23:24 UTC and 11:23:40–11:24:09 UTC, wrote byte-identical files (the SHA-256 above) and printed the same five lines:

```
05:30–05:45 Jupiter DOWN Polymarket DOWN
05:45–06:00 Jupiter DOWN Polymarket DOWN
06:00–06:15 Jupiter UP Polymarket UP
06:15–06:30 Jupiter UP Polymarket UP
06:30–06:45 Jupiter DOWN Polymarket DOWN
```

The script takes one window at a time. `importForecastPair` finds Jupiter's market for the window of the Polymarket link and refuses a compacted account or another window. Two seconds later `replayJupiter` and `replayPolymarket`, the functions behind the comparison page, read the finalized account, the two Solana transactions, the receipts, the logs and the blocks, and the row takes its four signatures from the labels of the records they return (`Opening price transaction`, `Closing price and outcome transaction`, `Price report transaction`, `Payout transaction`). Three seconds separate the windows. A 503 is repeated once, after ten seconds or the provider's `Retry-After`, and only then is `retried` set. The file is written only when all five rows verified, with thirty distinct identifiers.

The first run made 93 requests: 87 answered 200, 5 answered 400 and 1 was cut by the application's 500 ms budget for a program-accounts index. The 400s are `eth_getLogs` on `polygon.drpc.org` (error 35, `ranges over 100 blocks are not supported on free plan`), after which the application read the same logs from `polygon-bor-rpc.publicnode.com`; the cut read was answered by the second index, `api.mainnet.solana.com`. The second run made 92 requests with the same five 400s. For the first two windows `solana-rpc.publicnode.com` answered `getSignaturesForAddress` with 0 and 2 rows, so the application asked `api.mainnet-beta.solana.com`, which answered 5. An excerpt of the first window of the first run, from the script's request log on stderr:

```
2026-12-05T11:22:55.328Z api.mainnet-beta.solana.com getProgramAccounts 200 129 ms accounts=1
2026-12-05T11:22:55.348Z gamma-api.polymarket.com /markets/slug/btc-updown-15m-1796448600 200 147 ms
2026-12-05T11:22:55.455Z solana-rpc.publicnode.com getAccountInfo 200 125 ms
2026-12-05T11:22:57.535Z solana-rpc.publicnode.com getAccountInfo 200 75 ms
2026-12-05T11:22:57.610Z solana-rpc.publicnode.com getSignaturesForAddress 200 71 ms rows=0
2026-12-05T11:22:57.838Z api.mainnet-beta.solana.com getSignaturesForAddress 200 226 ms rows=5
2026-12-05T11:22:58.281Z polygon.drpc.org eth_getLogs 400 65 ms error 35 ranges over 100 blocks are not supported on free plan
2026-12-05T11:22:58.417Z polygon-bor-rpc.publicnode.com eth_getLogs 200 134 ms
2026-12-05T11:22:58.610Z window 05:30–05:45: Jupiter DOWN (45004080725606372000000 → 44417075040192190000000), Polymarket DOWN (45121125942860105908224 → 44483985509287660093440)
```

Three runs of earlier versions of the script, 11:18:47–11:19:17, 11:20:12–11:20:41 and 11:20:54–11:21:24 UTC, printed the same rows; the last two also wrote files with that hash.

## Independent cross-check

`scripts/evidence/cross-check-windows-2026-12-05.mjs` imports nothing from `lib/`. It decodes base58 and keccak256 with its own code (the base58 encoder against `@solana/kit`'s; keccak256 against four published vectors and against `@noble/hashes` for 1,803 inputs), reads Solana from `api.mainnet-beta.solana.com` and Polygon through the application's two endpoints, `https://polygon.drpc.org` and `https://polygon-bor-rpc.publicnode.com`, 2.5 s and 0.5 s apart, and compares 48 facts per row.

```
fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-windows-2026-12-05.mjs rows app/evidence/btc-windows-2026-12-05.json --out <handoff>/out/cross-check-rows.json
```

Run from 11:51:10 to 11:51:52 UTC; 15 Solana reads, all HTTP 200; Polygon through drpc. Output:

```
05:30–05:45 UTC · Jupiter DOWN · Polymarket DOWN · 48 of 48 comparisons hold
  Jupiter: account 0 bps for UP, settled in slot 477663888; opening 45004.08 in slot 477659719 at 05:30:11, settlement 44417.07 in slot 477663888 at 05:45:07
  Polymarket: report 45121.12 → 44483.98, UP 0 / DOWN 1000000 in block 98496016; resolution UP 0 / DOWN 1000000 in block 98496020; finalized head 98510655; the catalog's prices ["0","1"]

05:45–06:00 UTC · Jupiter DOWN · Polymarket DOWN · 48 of 48 comparisons hold
  Jupiter: account 0 bps for UP, settled in slot 477668066; opening 44417.07 in slot 477663892 at 05:45:08, settlement 44229.88 in slot 477668066 at 06:00:03
  Polymarket: report 44483.98 → 44226.01, UP 0 / DOWN 1000000 in block 98496620; resolution UP 0 / DOWN 1000000 in block 98496624; finalized head 98510660; the catalog's prices ["0","1"]

06:00–06:15 UTC · Jupiter UP · Polymarket UP · 48 of 48 comparisons hold
  Jupiter: account 10000 bps for UP, settled in slot 477672296; opening 44229.88 in slot 477668069 at 06:00:04, settlement 44666.52 in slot 477672296 at 06:15:09
  Polymarket: report 44226.01 → 44645.84, UP 1000000 / DOWN 0 in block 98497216; resolution UP 1000000 / DOWN 0 in block 98497221; finalized head 98510667; the catalog's prices ["1","0"]

06:15–06:30 UTC · Jupiter UP · Polymarket UP · 48 of 48 comparisons hold
  Jupiter: account 10000 bps for UP, settled in slot 477676472; opening 44666.52 in slot 477672299 at 06:15:10, settlement 44737.06 in slot 477676472 at 06:30:05
  Polymarket: report 44645.84 → 44729.19, UP 1000000 / DOWN 0 in block 98497817; resolution UP 1000000 / DOWN 0 in block 98497821; finalized head 98510673; the catalog's prices ["1","0"]

06:30–06:45 UTC · Jupiter DOWN · Polymarket DOWN · 48 of 48 comparisons hold
  Jupiter: account 0 bps for UP, settled in slot 477680647; opening 44737.06 in slot 477676475 at 06:30:06, settlement 44565.79 in slot 477680647 at 06:45:01
  Polymarket: report 44729.19 → 44552.78, UP 0 / DOWN 1000000 in block 98498417; resolution UP 0 / DOWN 1000000 in block 98498422; finalized head 98510677; the catalog's prices ["0","1"]

5 rows, 240 comparisons, 0 failed. Read from 2026-12-05T11:51:10.228Z to 2026-12-05T11:51:52.094Z.
```

What the 48 comparisons of a row are.

**Jupiter, 30.** Raw `getAccountInfo` of the market account: owned by the issuer program `2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3`, 676 bytes, the `account:Market` discriminator, version 1, the row's opening and closing time at bytes 9–17 and 62–70, the Chainlink BTC/USD spot feed `00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8` at bytes 22–54, a settlement slot at bytes 594–602 that the read's slot follows, and the payout share for UP at bytes 592–594, 0 or 10,000 basis points, which is the row's outcome. Raw `getTransaction` (`jsonParsed`) of each signature: it exists, succeeded and carries the signature; the opening ran inside the window and before the settlement slot, the settlement at or after the close and in the account's settlement slot. Each transaction holds exactly one instruction of the issuer with the Anchor tag of the opening (`global:update_market_with_chainlink`) or of the settlement (`global:resolve_market_with_chainlink`) and the market as its second account. The instruction's data is the tag, a length and the input the issuer passes to the Chainlink verifier `Gt9S41PtjR58CbG9JhJ3J6vxesqrNAswbWYbLNTMZA3c`; the verifier's nested instruction carries that input whole, succeeded, and returned one 288-byte report of nine 32-byte words whose first word is the feed. The report is valid from a time at or before the boundary and was observed between the boundary and the transaction's time. In the opening transaction the issuer returned the same report, which is also the transaction's return data; in the settlement transaction the issuer's self-call inside the instruction records the `MarketResolved` event for this market, this window, the row's payout share and the transaction's slot. Each price lies between $1,000 and $10,000,000 and equals the account's opening or closing price. The two prices give the row's outcome.

**Polymarket, 18.** Raw `eth_getTransactionReceipt` of both hashes: each exists, succeeded and carries its hash. The report transaction logs exactly one report of the Chainlink reporter `0xc12ec12e0000326890ca5560def5eb5c22b16814` for the condition, with its open, close and payout vector; the payout transaction logs exactly one resolution of the condition by the binary module `0x1000008dd9001b968442c1000017eae6e0da00ba`. The report's question ID equals `keccak256(abi.encode("CHAINLINK_CANDLE", asset, 900, opensAt))`, computed in the script. The report's two prices give the row's outcome, its payout vector gives it, the resolution is a two-outcome payout vector that gives it and pays what the report said, and the payout follows the report within 128 blocks. `eth_call 0x310e8bae` on the reporter returns the condition's record: the asset, 900 seconds, the opening and the closing time. Both receipts sit in canonical blocks that hold their transactions, at or below the finalized head. Gamma lists the condition for the window, and its outcome prices name the row's outcome.

| Window · UTC | Jupiter Forecast: opening report → settlement report | Polymarket: report, resolution, question ID |
|---|---|---|
| 05:30–05:45 UTC | slot 477,659,719 at 05:30:11: $45,004.080725606372 → slot 477,663,888 at 05:45:07: $44,417.07504019219; 0 bps for UP in the account (settled in slot 477,663,888) and in the resolution event | report in block 98,496,016: $45,121.125942860105908224 → $44,483.98550928766009344, UP 0 / DOWN 1,000,000; resolution in block 98,496,020: UP 0 / DOWN 1,000,000; question ID `0x713746561d01b953f0d12f772ecc386362ff4dc0e21adab70d912a9e0e6155dd` |
| 05:45–06:00 UTC | slot 477,663,892 at 05:45:08: $44,417.07504019219 → slot 477,668,066 at 06:00:03: $44,229.886530756635; 0 bps for UP in the account (settled in slot 477,668,066) and in the resolution event | report in block 98,496,620: $44,483.98550928766009344 → $44,226.019659925701001216, UP 0 / DOWN 1,000,000; resolution in block 98,496,624: UP 0 / DOWN 1,000,000; question ID `0x1f749146f14ed711ab667c5e28bfe92bc2d55c1ef9a760bd11abf61d989d070e` |
| 06:00–06:15 UTC | slot 477,668,069 at 06:00:04: $44,229.886530756635 → slot 477,672,296 at 06:15:09: $44,666.5241385190325; 10000 bps for UP in the account (settled in slot 477,672,296) and in the resolution event | report in block 98,497,216: $44,226.019659925701001216 → $44,645.846020323232710656, UP 1,000,000 / DOWN 0; resolution in block 98,497,221: UP 1,000,000 / DOWN 0; question ID `0x7e3938b6fc2f0382d9b1fb4961b75b3c948b0c484ed4666b0494f1c12629039e` |
| 06:15–06:30 UTC | slot 477,672,299 at 06:15:10: $44,666.5241385190325 → slot 477,676,472 at 06:30:05: $44,737.066866281795; 10000 bps for UP in the account (settled in slot 477,676,472) and in the resolution event | report in block 98,497,817: $44,645.846020323232710656 → $44,729.198974907692613632, UP 1,000,000 / DOWN 0; resolution in block 98,497,821: UP 1,000,000 / DOWN 0; question ID `0x041c3ecde71986bf72ec336756f6da535b49308389fd64332be541c8cd2c71c8` |
| 06:30–06:45 UTC | slot 477,676,475 at 06:30:06: $44,737.066866281795 → slot 477,680,647 at 06:45:01: $44,565.790972768458; 0 bps for UP in the account (settled in slot 477,680,647) and in the resolution event | report in block 98,498,417: $44,729.198974907692613632 → $44,552.787279056568582144, UP 0 / DOWN 1,000,000; resolution in block 98,498,422: UP 0 / DOWN 1,000,000; question ID `0xd7fcfd4bdc2b82eb8eb7b63182f2e6598e7a25a1c7531ab2cba09dab671fae86` |

Prices are the 18-decimal integers of the chains. The application's four prices of each window, in the capture log, equal these. The binary module's answer to `eth_call 0x8b005065` was `1` for all five conditions; it does not tell the direction, which the payout vectors do. The cross-check does not use `getSignaturesForAddress`: it reads the two signatures the journal names.

## The pause on chain

### The listing read

One `getProgramAccounts` of the issuer with `dataSize: 676`, the discriminator `dbbed53700e3c69a` at offset 0 and `dataSlice: { offset: 0, length: 64 }`, at finalized commitment. The listing was read at 12:05 UTC on December 5: the request went out at 12:05:46.279Z and was answered at 12:05:46.497Z with HTTP 200 and context slot 477770703. This is the minute the evidence page names.

```
fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-windows-2026-12-05.mjs list --out <handoff>/out/listing-read.json
```

```
listing read: start 2026-12-05T12:05:46Z
2026-12-05T12:05:46.497Z api.mainnet-beta.solana.com getProgramAccounts 200
2026-12-05T12:05:46.835Z lite-api.jup.ag/prediction/v1/events 200
feed 00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8: 223 accounts in 0.0001 s, newest 2026-12-05T06:35:00.03Z (G6YK7RGL2PF5DyoXJKQ8kTvsaiCrxbuKuGEzf7vSCLuw), oldest 2026-12-04T12:05:00.03Z, 223 of 223 on a 300-second grid, 223 distinct opening times, versions 1, spaces 676, owners 2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3
feed 00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8: 86 accounts in s, newest 2026-12-05T06:30:00Z (7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL), oldest 2026-05-28T09:35:00Z, 76 of 86 on a 900-second grid, 86 distinct opening times, versions 1, spaces 676, owners 2sVcg2dBSUzXkmdZ8M5cp1LbnzDrWJmr6hktkHwB8nY3

read at 2026-12-05T12:05:46.279Z, answered at 2026-12-05T12:05:46.836Z, finalized slot 477770703, 421 accounts; Jupiter's live catalog lists 0 events
exit 0: end 2026-12-05T12:05:46Z
```

The output leaves out 112 lines, one for each account of the other family, which the script at that time printed as a group of its own.

The issuer owned 421 open 676-byte accounts. A market of a Chainlink stream names the stream at bytes 22–54 and keeps its opening time at bytes 9–17: in seconds for the 15-minute rounds, in units of 10⁻⁴ s for the 5-minute rounds. The BTC/USD spot feed has 309 accounts in two such groups. The only other family does not name a stream: it has the same 8-byte key at bytes 22–30, its opening and closing seconds at bytes 30–38 and 38–46, and at bytes 9–17 the opening time in 10⁻⁴ s plus 300,000,000,000,000 plus the duration.

| Group | Accounts | Opening time | Newest account | Oldest account | On the grid |
|---|---|---|---|---|---|
| BTC/USD spot, 5-minute rounds | 223 | bytes 9–17 in units of 10⁻⁴ s | 2026-12-05T06:35:00.03Z, `G6YK7RGL2PF5DyoXJKQ8kTvsaiCrxbuKuGEzf7vSCLuw` | 2026-12-04T12:05:00.03Z | 223 of 223, 300 s apart, no gap |
| BTC/USD spot, 15-minute rounds | 86 | bytes 9–17 in seconds | 2026-12-05T06:30:00Z, opensAt 1796452200, `7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL` | 2026-05-28T09:35:00Z | 75 consecutive from 2026-12-04T12:00:00Z to 2026-12-05T06:30:00Z; 11 older, 10 of them a minute apart on 2026-05-28 |
| Other family, key `f20c00000400fbff` at bytes 22–30 | 112 | bytes 30–38 in seconds | opened 2026-12-04T21:25:00Z, `HTVNwtD9ks2JLReWk9ScFMWYh7LTkFVsW1o9wyotciXV` | opened 2026-12-04T14:30:00Z | 84 five-minute and 28 fifteen-minute markets over 84 opening times, 300 s apart |

The newest 15-minute market is the market of the last sample window, and the newest 5-minute market opened five minutes later. Each of the five sample markets is in the listing exactly once. No account of the feed opened later than these.

One number differs from what the brief expected. The other family's newest account holds 317964195000300 at bytes 9–17. Read as hundredths of a second that is 2977-08-03T02:45:00Z, and read as seconds it is a date far outside the calendar; the brief expected 2026-08-03. The family's own opening time at bytes 30–38 is 2026-12-04T21:25:00Z, which the table shows. At the time of the read the script printed the other family as 112 groups of one account, keyed by bytes 22–54. The saved response was grouped again offline, and the script now groups it as the table shows.

### Compacted accounts and the issuer's transactions

A closed market is compacted to 35 bytes that keep the discriminator `631933fea1b49493`, the opening time at bytes 9–17 and the slot and time of compaction. The bytes at 11–12 are bits 16–31 of the opening time, so one value of them names a slice of 65,536 seconds. Reads at finalized commitment on December 5, the transactions from 12:23:51 to 12:23:59 UTC and the two listings at 12:24:48 and 12:24:51 UTC:

- `getSignaturesForAddress` of the issuer, limit 12: twelve signatures from 11:41:06 to 12:20:08 UTC, all successful and finalized, one about every five minutes.
- `getTransaction` of the four newest: each holds one `global:close_market2` instruction of the issuer whose three inner instructions close three token accounts.
- `getProgramAccounts` of the issuer with `dataSize: 35`, the discriminator at offset 0 and the slice at offset 11, `dataSlice: { offset: 8, length: 27 }`, twice. Slice 27411, opening times from 2026-12-04T18:01:36Z to 2026-12-05T12:13:52Z, holds 3 accounts, none on the 15-minute grid: numbers of other series, compacted in August and October. Slice 27410, the eighteen hours and a quarter before, holds 49 accounts, all on the grid: the markets opened from 2026-12-04T00:00:00Z to 12:00:00Z, 900 s apart, compacted 1455 to 1456 minutes after opening.

Excerpts of the output:

```
12 newest signatures of the issuer, 2026-12-05T11:41:06Z to 2026-12-05T12:20:08Z; statuses ok; 12 finalized
2026-12-05T12:20:08Z slot 477774760 2cHzZDXYFNT2jKLnxtiPdenx1irXci15AQvvYFgV5vHK9WZNLttfaK8kZTDz1BeMFgMer9uMLY74KoSd8jM51Vdk: ok; outer: global:close_market2 (11 accounts); inner: spl-token:closeAccount, spl-token:closeAccount, spl-token:closeAccount
compacted accounts whose opening time lies in slice 27411 (2026-12-04T18:01:36Z to 2026-12-05T12:13:52Z): 3, read at context slot 477776066; versions 1; on the 15-minute grid: 0
compacted accounts whose opening time lies in slice 27410 (2026-12-03T23:49:20Z to 2026-12-04T18:01:36Z): 49, read at context slot 477776077; versions 1; on the 15-minute grid: 49
  opened 2026-12-04T12:00:00Z, compacted 2026-12-05T12:15:08Z in slot 477773347, 1455 minutes after opening
```

The issuer still closes markets about 24 hours and 15 minutes after they open; the four newest of its twelve newest transactions are all of that kind, and the other eight were not decoded. The 49 compacted markets end where the 75 open consecutive ones begin, with the market of 2026-12-04T12:00:00Z in both: 123 fifteen-minute markets in an unbroken run from 2026-12-04T00:00:00Z to 2026-12-05T06:30:00Z, and none after it, open or compacted. A market opened after 06:30 UTC on December 5 could not have been compacted by the read, given that lag; the slice that would hold it holds none.

### The run before the pause

The evidence page's block also says that the series had no gap until the window that opened at 06:30 UTC on December 5. Two listings of the issuer's accounts at finalized commitment back that sentence, and their order makes them one complete picture: a market account only moves from the open layout to the compacted one, so an account open at the first read is in the first list, and an account not open then was already compacted and is still compacted at the second.

| Read | Request at | Context slot | Filters and slice | Accounts | Opening times on the quarter-hour grid |
|---|---|---|---|---|---|
| Open accounts | 2026-12-05T13:50:53Z | 477800201 | `dataSize: 676`, the discriminator `dbbed53700e3c69a` at offset 0, the BTC/USD spot feed at bytes 22–54, `dataSlice: { offset: 0, length: 64 }` | 282 | 69 in seconds: one market of 2026-05-31T18:45:00Z, and 68 consecutive windows from 2026-12-04T13:45:00Z to 2026-12-05T06:30:00Z |
| Compacted accounts | 2026-12-05T13:50:55Z | 477800209 | `dataSize: 35`, the discriminator `631933fea1b49493` at offset 0, `dataSlice: { offset: 8, length: 9 }` | 61,870 | 12,981 in seconds, from 2026-07-22T08:30:00Z to 2026-12-04T13:30:00Z, with no window missing between them |

The other accounts of the first read hold 10 opening times in seconds off the grid, the older markets of 2026-05-28, and 203 in units of 10⁻⁴ s, the newest for 06:35:00.03Z on December 5. The other 48,889 of the second hold units of 10⁻⁴ s or the numbers of other series.

From 2026-07-22T08:30:00Z (opensAt 1784709000) to 2026-12-05T06:30:00Z (opensAt 1796452200) lie 13,049 windows of 900 seconds, both ends counted. The two lists hold all 13,049 and share none: the compacted ones end at 13:30 UTC on December 4 and the open run begins at 13:45. Nothing in either list opened later than 06:30 UTC on December 5 on the grid. The newest market's account is `7JEvK54yYja3PR3QdM2BAJybAJF5kL8CoHtgwh2R5HhL`, and its window had closed 426 minutes before the first read. The page named the later of these two reads until the script's third run (below) was read; since then both of its sentences name that run.

```
2026-12-05T13:50:53Z open accounts of the feed: 145 ms, context slot 477800201; on the quarter-hour grid 69
2026-12-05T13:50:55Z compacted accounts: 941 ms, context slot 477800209; all 61870; on the quarter-hour grid 12981
 first 1780253100, firstUtc 05-31 18:45 | newest 1796452200, newestUtc 12-05 06:30
 windows 13049, present 13049, missing 0, gaps 0, overlapOfTheTwoReads 0
```

An earlier listing of the compacted accounts alone, at 2026-12-05T13:48:59Z with context slot 477799674, gave the same 12,981 with no gap. Every account of the program, read by its first 80 bytes at 2026-12-05T13:47:15Z, has one of four shapes: 61,869 of 35 bytes, 394 of the open market layout, 17 accounts of 74 bytes with the discriminator `3ad2a6f6f302b7c4` and one account of 80 bytes with the discriminator `95089ccaa0fcb0d9`. No other shape holds a newer market.

A second script, `scripts/evidence/cross-check-series-history.mjs`, was written for this count without the lead's probe and imports nothing from `lib/`; it read the series three times on December 5 and confirmed it each time. It takes the two listings in the same order, draws 60 windows of the range with SHA-256 and searches for each one exactly in both layouts, searches for the twelve windows after the last one, and for the last one itself.

```
fnm exec --using 26.14.0 -- node scripts/evidence/cross-check-series-history.mjs <report.json>
```

| | First run | Second run | Third run |
|---|---|---|
| Read, by the machine's clock | 14:21:46.463 – 14:25:14.824 UTC | 14:42:17.158 – 14:45:49.142 UTC | 16:45:25.010 – 16:48:54.996 UTC |
| Open listing, asked – answered, context slot | 14:21:48.339 – 14:21:48.416, slot 477808869 | 14:42:18.637 – 14:42:18.720, slot 477814619 | 16:45:26.460 – 16:45:26.539, slot 477849212 |
| Compacted listing, asked – answered, context slot | 14:21:49.719 – 14:21:51.143, slot 477808875 | 14:42:20.022 – 14:42:21.308, slot 477814625 | 16:45:27.841 – 16:45:29.100, slot 477849219 |
| Accounts, open layout / compacted layout | 273 / 61,878 | 268 / 61,885 | 234 / 61,953 |
| Windows of the range held | 13,049 of 13,049 (66 open, 12,983 compacted) | 13,049 of 13,049 (65 open, 12,984 compacted) | 13,049 of 13,049 (56 open, 12,993 compacted) |
| Missing; held by two accounts; compacted between the two reads | none | none | none |
| Opening time on the grid after the last window | none, although 31 later windows had opened | none, although 32 later windows had opened | none, although 41 later windows had opened |
| The 60 drawn windows | each in exactly one account, all in the compacted layout | the same | the same |
| The twelve windows after the last one | no account in either layout | no account in either layout | no account in either layout |
| Reads, refused | 151, 0 | 151, 0 | 151, 0 |
| Comparisons, exit status | 16 of 16, 0 | 16 of 16, 0 | 16 of 16, 0 |

The two discriminators are Anchor's own: the first eight bytes of the SHA-256 of `account:Market` and of `account:ClosedMarket`. The script checked the layout instead of trusting the brief it was given, and found the brief eight bytes out: in the open layout bytes 54–62 repeat the opening time in whole seconds, and the closing time lies at bytes 62–70, which is where the application reads it. Three limits of the method stay: a compacted account names neither a feed nor a closing time, so it belongs to the series by its opening time on the grid alone, and no window is held by two accounts; the 60 drawn windows all lay more than a day back, so the exact search of the open layout was exercised only by the last window and the twelve after it; and in the two JSON reports the field `accounts` of a listing holds the account rows, not their number, which the output prints.

### When the last market leaves the open listing

The comparison page names the window of the newest market from the open listing only while that market opened at most a day before the check. From 06:30:01 UTC on December 6 the market of 06:30 UTC on December 5 is older than that, so the page then reads the compacted accounts slice by slice. That path had run against fixtures only, so it was taken on the real chain on December 5, before it is needed, with the application's own lookup (`lib/forecast-market.ts`, unmodified) and the answer to one request replaced: the open listing was returned once with no account and once with its real rows minus the fifteen-minute markets of the last two days, as it will be once the issuer has compacted them. Every other request had the real answer.

| Run, by the machine's clock | 16:38:15 UTC | 16:38:30 UTC |
|---|---|---|
| The open listing, as returned to the application | no account | its 237 real rows minus the 57 fifteen-minute markets of 2026-12-04T16:30:00Z to 2026-12-05T06:30:00Z: 180 rows |
| Slice 27412, rows / on the grid | 1 / 0 | 1 / 0 |
| Slice 27411, rows / on the grid | 3 / 0 | 3 / 0 |
| Slice 27410, rows / on the grid, newest | 66 / 66, 2026-12-04T16:15:00Z | 66 / 66, 2026-12-04T16:15:00Z |
| Time of the three reads | 73, 73 and 78 ms | 72, 73 and 79 ms |
| Whole import, of which the walk | 884 ms, about 220 ms | 890 ms, about 220 ms |
| Sentence | no BTC 15-minute market since the window that opened at 16:15 UTC on December 4 (checked at 16:38 UTC on December 5) | the same |

The whole compacted listing, read at 16:33:29 UTC, holds 12,992 accounts on the grid from 2026-07-22T08:30:00Z to 2026-12-04T16:15:00Z, and with the 57 open ones they are the 13,049 windows; the script's third run, begun at 16:45:25 UTC, counted them again as the market of 16:30 UTC was compacted. The walk's result is that market, and the two slices it read before hold nothing of the grid.

The evidence page names that third run for both of its statements, as the chain's own time of the two listings' slots: no market of the series has opened since the window of 06:30 UTC on December 5, its accounts read at 16:45 UTC on December 5, and the 13,049 windows of the run before it, read at 16:45 UTC on December 5. The run found no opening time on the grid after the last window, although 41 later windows had opened by then.

The rows off the grid are accounts of other series whose stored number has the same bits 16–31 as the slice. A slice is named by two bytes of the stored number, whatever its unit, so such a row is met in most slices; the application keeps a row only when its number is a quarter hour in seconds. Eight slices, 27412 down to 27405, were read in the whole listing and one by one, twice, at 16:36:16 to 16:36:36 UTC and at 16:44:03 to 16:44:20 UTC: each slice read held exactly the accounts of that slice in the whole listing, with the same numbers, none to 73 of them, in 120 to 137 ms and 274 to 17,961 bytes, and six of the eight also one to three rows off the grid, ten in all. Six of the ten are five-minute markets, their numbers seconds times 10,000 plus 300, as 17928990000300 for 2026-10-25T03:30:00Z; four are numbers of the other feed's series, as 317872326000300, compacted between 2026-07-22 and 2026-08-21.

How long a closed market stays open was measured on the accounts that hold the slot and time of their compaction at bytes 17–33. The boundary was fixed before the rows were read: every account of the grid that opened in the three days before the read. That is the 191 windows from 2026-12-02T16:45:00Z to 2026-12-04T16:15:00Z; all 191 are compacted, each 87,302 to 87,425 seconds after it opened, 87,343 in the median: 24 hours and 15 minutes, within about two minutes. The newest, opened at 16:15:00Z, was compacted at 16:30:23Z. So the market of 06:30 UTC on December 5 should leave the open listing between 06:45:02 and 06:47:05 UTC on December 6, and lie in slice 27411, the third that the walk reads: a forecast from three days of that lag, to be compared with the page on December 6.

The lead's check reads the chain its own way and takes a second path from the same minute: when the open listing holds nothing of the last day, it reads the whole compacted listing. Called with its clock a day ahead at 16:38:46 UTC it answered from both listings in 1,479 ms: 58 open and 12,992 compacted accounts on the grid, the newest the market of 06:30 UTC on December 5, the same as from the open listing alone in 144 ms.

The eleven older open accounts named under limits are now read: one is a fifteen-minute market of 2026-05-31T18:45:00Z that the issuer has not compacted, and ten are one-minute markets opened from 09:35:00Z to 09:44:00Z on 2026-05-28, each closed sixty seconds after it opened. None of the eleven opened within a day of a check made now, so the page names none of them.

Three limits of these reads stay: the two runs replaced one answer of the application, and the application's walk from the deployment's own address is first seen on December 6; the time of compaction is a lag measured over three days, not a rule the issuer published; and the unit of the other feed's four numbers is not known.

### Jupiter's catalog

One query at 12:05:46 UTC: [`/prediction/v1/events?provider=bisonfi&category=crypto&tag=15m&includeMarkets=true&filter=live&sortBy=beginAt&sortDirection=desc&start=0&end=15`](https://lite-api.jup.ag/prediction/v1/events?provider=bisonfi&category=crypto&tag=15m&includeMarkets=true&filter=live&sortBy=beginAt&sortDirection=desc&start=0&end=15) on `lite-api.jup.ag` answered HTTP 200 with `{"data":[],"pagination":{"start":0,"end":0,"hasNext":false}}`: no live event of the tag, as expected when no round is open.

A second read of the catalog at 13:47:15 UTC, over every category: 48 live events, whose 2,916 sports, 28 crypto and 14 esports markets all name `polymarket`; 100 upcoming events, whose 1,497, 116 and 14 markets name `polymarket` too; and for `provider=bisonfi` no live and no upcoming event. The issuer's 40 newest signatures, read at the same second, run from 11:21:05 to 13:45:16 UTC on December 5 (10 in the eleventh hour, 16 in the twelfth and 14 in the thirteenth); these were not decoded.

### Jupiter's documentation

The Forecast guide, fetched at 12:04:29 UTC as text/markdown, says in its section Markets: "The round schedule is not part of the API contract and can change. Use `filter=live` to see which rounds are open now." [Jupiter Forecast](https://developers.jup.ag/docs/prediction/forecast)

## What this does not show

- Why the series stopped, and whether it will resume. The reads show an absence of new markets and a closing routine that continues; they do not show a cause.
- The page's sentence holds up to the minute it names, 16:45 UTC on December 5, the cross-check's third run; the reads of the compacted slices and of the issuer's signatures at 12:23 and 12:24 UTC found none either, but nothing on the page notices a later market by itself. The comparison page's live window does: it reads the accounts on each load.
- The four compacted accounts of the other feed's series that a slice read meets are known by their numbers only (see "When the last market leaves the open listing", which also reads the eleven older open accounts).
- The run is counted from the accounts the issuer keeps. A market that it created and later deleted outright would leave no account to count.
- Five windows in which both venues agreed say nothing about how often outcomes differ; the journal of December 3 holds that sample.
