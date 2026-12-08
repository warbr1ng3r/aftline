# Aftline

Aftline compares how venues settle the same 15-minute Bitcoin window and shows what a pair of opposing positions on them would have paid. It verifies each payout from finalized Solana and Polygon records and publishes a receipt anyone can re-check in a browser without a wallet. On PREDICT devnet, operators can also review outcomes before signing.

## Four links for a judge

Nothing on these pages needs a login or a wallet. Positions are hypothetical: nothing is traded.

1. **Main demo:** [compare a settled window](https://settlement-check-tau.vercel.app/compare) · [the $102 example](https://settlement-check-tau.vercel.app/compare?amounts=example&side=DOWN#position-risk)
2. **Pitch, 31 seconds:** [watch it](https://settlement-check-tau.vercel.app/walkthrough?v=102-example)
3. **Evidence:** [48 verified windows](https://settlement-check-tau.vercel.app/evidence) · [the 6 opposite outcomes](https://settlement-check-tau.vercel.app/evidence?view=opposite) · [journal JSON](https://settlement-check-tau.vercel.app/api/evidence/btc-windows)
4. **Live entry:** [the window that is open now](https://settlement-check-tau.vercel.app/compare?live=1)

**Main demo.** The page opens on the December 3, 2026, 16:15–16:30 UTC window with the status **Payouts verified**. It says "Jupiter Forecast settled UP and Polymarket settled DOWN." and shows that Jupiter DOWN + Polymarket UP would both pay **$0 + $0**.

The two venues used different price inputs. Jupiter's Chainlink spot price rose from $54,313.63 to $54,329.13, so Jupiter paid UP. Polymarket's trailing 60-second average fell from $54,325.50 to $54,311.93, so Polymarket paid DOWN. The four original records of this window: [opening price](https://explorer.solana.com/tx/3Lv6baa9yqRGufiuUUaAq5FMSA769vUMK2counBPUXhNx1jW81u4AHjiLfaAQVfywqaDGc239qjPD9EHKgfXxtyr) and [closing price and outcome](https://explorer.solana.com/tx/2ocDJbT2cEWkTUPHEtk5pdguY6yPF3zM3mHXeXXKBMg7uxuyEiaQuBFA47fvbHcXFAaxR9b3aaE9TjZNPrExtj2R) on Solana; [price report](https://polygon.blockscout.com/tx/0x5ee361e979ac85932b1258633ad5583939c820126f53e0f743e7d42864a41c94) and [payout](https://polygon.blockscout.com/tx/0x0e6972e14fa2e4858e4bc11bfc1c5a9da8d9ecac6c4884a970d5f671288f9ac5) on Polygon.

The $102 example adds amounts: 100 shares on each venue, bought for $55 and $47. Under "How much is at risk?" the box above the table reads "Actual result before fees: Neither of your positions pays out. Payout $0.00, net −$102.00." and links the transaction that recorded each payout. The row "Neither pays" is marked as the verified outcome.

**Pitch.** A 31-second video of the $102 example. It shows how Aftline reads Jupiter’s finalized opening and closing transactions on Solana, checks the Chainlink price at both boundaries and matches the recalculated outcome to Jupiter’s finalized payout ratio.

**Evidence.** 48 consecutive BTC 15-minute windows of December 3, 2026, from 08:15 to 20:15 UTC, Jupiter Forecast against Polymarket. Each row links the four original transactions of its window, 192 in all, and both payouts were verified in every window. Six windows settled in opposite directions, three in each. In each of the six, one pair of opposing positions paid $0 on both venues. **Recheck** verifies a window again from its original transactions.

**Live entry.** The comparison of the BTC 15-minute window that is open now. While Jupiter Forecast publishes no market, the pair is World and Polymarket. **Try $102 in this window** opens the calculation with 100 shares per venue and $102 in total entry costs. On World and Polymarket, the example shows a $100 payout and a $2 loss before fees if both venues settle the same way. The status reads "Live window" until the close, then "Awaiting proof" until both payouts are verified, then "Payouts verified".

**The risk check before the close.** A trader who holds, or is about to open, opposing positions on the two venues for the same window may take them for a hedge. While the window is open, pick a side under **Check opposing positions** and enter shares and costs. The box above the table states the possible loss before fees and the exact pair of settlements under which both positions would pay $0. With Jupiter DOWN and Polymarket UP at a cost of $55 and $47 it reads "Possible loss $102.00 before fees if Jupiter settles UP and Polymarket settles DOWN: both of your positions would pay $0." After the close, the same box says which payouts are confirmed and why the result is not final yet. Once both payouts are verified, it states the result that happened and links the transaction that recorded each payout. The same card serves the Jupiter and the World comparisons.

## How a payout is verified

A comparison reports "Payouts verified" only when both venues have passed. A transaction from another market is rejected.

**World: a signed payout and the resolver’s recorded prices (Solana mainnet).** World’s BTC contract pays Up if the price closes at or above its opening price. World’s program creates and settles the market on Solana. Aftline reads the finalized creation instruction and checks that it names this market, both BTC outcomes and the exact opening and closing times. It checks that World’s resolver signed the finalized settlement after the market closed and that the `determine_outcome` instruction names the same market. When the transaction includes the supported `update_metadata` instruction, Aftline checks the feed, window and market, reads the resolver’s two recorded boundary prices and compares the direction they imply to the signed payout ratio.

The live World BTC series names the same Chainlink 60-second BTC/USD average as Polymarket. Aftline compares the prices recorded on both chains at World’s 11-decimal precision. [World’s current BTC rules](https://world.xyz/event/WXBTC15M) · [Polymarket’s price source](https://docs.polymarket.com/market-data/realtime-data#twap-prices) · [Finalized records from December 8](research/aftline-live-world-judging-2026-12-08.md)

**Jupiter Forecast: recalculation from on-chain prices (Solana mainnet).** Jupiter’s issuer program opens and resolves the market with two instructions. Aftline reads both finalized transactions and matches the instructions to the market account. In each, it checks the successful Chainlink verifier call, the BTC/USD feed and the time boundary of the report, then takes the price the report observed. From the opening and the closing price it recalculates the outcome: UP when the close is at or above the open. It then matches that outcome to the payout Jupiter recorded, in the finalized market account or, after Jupiter compacts that account, in the issuer’s settlement event.

**Polymarket: the report and the payout vector (Polygon mainnet).** Polymarket’s reporter stores the window it will price for a condition: the asset, the duration, the start and the end. Aftline reads the finalized price report transaction and checks that its event answers this exact question, recomputing the question id from the asset, the duration and the opening time. From the event it takes the opening and the closing observation of Chainlink’s trailing 60-second BTC/USD average and recalculates the outcome. It then reads the finalized payout transaction, which must follow within 128 blocks, and checks that the payout vector for the same condition equals the outcome calculated from the report.

## World and Polymarket cards

While Jupiter Forecast publishes no BTC 15-minute market, the live entry opens the same window on World and Polymarket. A card link names the World market, its creation transaction, the window and the Polymarket condition. Once both payouts are verified, the copied receipt link also pins the four original transactions, and the page verifies from those alone. So a card keeps its own window after that window closes, while the live entry moves on to the next one. A card opens without a wallet and without JavaScript.

- [Card of the 22:00–22:15 UTC window of December 6, 2026](https://settlement-check-tau.vercel.app/compare/world?world=HiRsEDyDW561Bi1gcb6vSGzQfGum4veYLkQpTySHuwYS&opening=5DtLrm9NT9CmGkMMC4vDqrfViV6YZszxaL8cJKwWJydrdrUfvvos4YZttg3X8N5Mj24mmKjYdJL84oLAgqGb6xGe&window=1796594400&condition=0x015c01a5ba40e28a2a2781e49599a0d3cf000000000000000000000000000000&settlement=35HUrpyLmwW4FArLp9kHmyzoGbpHpLWvmT1xiNkHJTcPLAbuzqvGwN3rJH3Mb5kxvG3J7Z6hLaMS6yzxACr9Jm95&report=0x5fe2480e4f7129a29fc754e353683359924bd6b59dd3d63e34446b6a2a68ad01&payout=0x376f6c4a0591f66d60f42734f993aec1d1b48738c54de32dafdf6b8c711bc2c4): "World settled DOWN and Polymarket settled DOWN." [World settlement](https://explorer.solana.com/tx/35HUrpyLmwW4FArLp9kHmyzoGbpHpLWvmT1xiNkHJTcPLAbuzqvGwN3rJH3Mb5kxvG3J7Z6hLaMS6yzxACr9Jm95) · [Polygon price report](https://polygon.blockscout.com/tx/0x5fe2480e4f7129a29fc754e353683359924bd6b59dd3d63e34446b6a2a68ad01) · [Polygon payout](https://polygon.blockscout.com/tx/0x376f6c4a0591f66d60f42734f993aec1d1b48738c54de32dafdf6b8c711bc2c4)
- [Card of the 11:45–12:00 UTC window of December 6, 2026](https://settlement-check-tau.vercel.app/compare/world?world=B9Ftaa5UHp1HA2kZoZegHR3FeAxmXdTTPRRZ89mwjSiV&opening=5Wo8yZJ3DSwmRbzjkmimRaYKRy5BgoMEv8KDo1euKDNQGGDU3xZaEJ3aXjmnNzPysmgH5CBizbeCdrUAHUimJLjC&window=1796557500&condition=0x012fda4b3bfa994082a6cab60227ddfaf1000000000000000000000000000000&settlement=5w58g2hp3oTH1FBknDA9y8GpvJgXaDPu36i7dzDtAUi8VpUtZBKeWXgMP7JK3teYQjX4Nk3daXXo9E1zRoW8ze9L&report=0xb23633c403970658de2af775919ccc4baec056a56f26f684e624c1e976241243&payout=0xf0753041584a88987bc034f762cb86d902ba4379886bda2cd009d26bb64ec0e6): "World settled DOWN and Polymarket settled DOWN." World’s resolver recorded Up 0% and Down 100% at 12:00:01 UTC; Polymarket paid DOWN 100% at 12:00:22 UTC. [World market creation](https://explorer.solana.com/tx/5Wo8yZJ3DSwmRbzjkmimRaYKRy5BgoMEv8KDo1euKDNQGGDU3xZaEJ3aXjmnNzPysmgH5CBizbeCdrUAHUimJLjC) · [World settlement](https://explorer.solana.com/tx/5w58g2hp3oTH1FBknDA9y8GpvJgXaDPu36i7dzDtAUi8VpUtZBKeWXgMP7JK3teYQjX4Nk3daXXo9E1zRoW8ze9L) · [Polygon price report](https://polygon.blockscout.com/tx/0xb23633c403970658de2af775919ccc4baec056a56f26f684e624c1e976241243) · [Polygon payout](https://polygon.blockscout.com/tx/0xf0753041584a88987bc034f762cb86d902ba4379886bda2cd009d26bb64ec0e6)

Six windows of December 6 were each followed in one tab from before the close to "Payouts verified": the windows that opened at 14:45, 15:00, 15:15, 16:30, 16:45 and 17:15 UTC. In each, the page showed "Payouts verified" 28.6 to 43.1 seconds after the close.

## BTC settlement comparison

[Open the live BTC window](https://settlement-check-tau.vercel.app/compare?live=1) or paste a Jupiter Forecast or international Polymarket BTC 15-minute link in the comparison. Under **Check opposing positions**, enter shares and entry costs to compare payouts and net results before fees across all four outcomes. **Try example amounts** loads a hypothetical $102 position pair on the [saved zero-payout case](https://settlement-check-tau.vercel.app/compare?side=DOWN#opposing-positions). Amounts stay in the current tab. Once both payouts verify, the calculator highlights the observed outcome and states the actual result above the table. With JavaScript disabled, use **Refresh window status** after the window closes to check the market proofs. The transaction checks reject evidence from another market.

During a confirmed Jupiter publication pause, the live link can open an exact BTC 15-minute pair on World and Polymarket. Aftline ties the World market to its finalized creation and checks the payout ratio in the World resolver’s signed Solana transaction. It checks the Polymarket price report and payout on Polygon. The shared receipt includes the four transaction IDs and can be verified after the original World market account closes.

**Copy market link** shares the matched pair. After close, **Copy proof link** keeps the four original transaction IDs from a pinned link while payout verification is pending. **Copy comparison link** opens directly at the selected positions and carries those same IDs when a pinned proof is pending. **Copy receipt link** shares the verified result and pins both venues’ transaction evidence for imported markets.

**Open receipt JSON** reruns the checks for a verified receipt using the four pinned transactions. It returns the UTC window, Jupiter market account, Polymarket condition and slug, outcomes, and exact USD prices as decimal strings. With JavaScript disabled, the top share action is **Open market link**, **Open proof link**, or **Open receipt link**, depending on the comparison state. Each link opens without a wallet.

The [16:15–16:30 UTC receipt](https://settlement-check-tau.vercel.app/compare) shows Jupiter DOWN and Polymarket UP positions both paying zero. The [11:30–11:45 UTC receipt](https://settlement-check-tau.vercel.app/compare?example=reverse) shows the opposite positions both paying zero. These saved December 3 receipts use finalized mainnet records. **Recheck on-chain evidence** reruns both verifiers. The importer keeps a verified pair match across refreshes. Temporary import failures can retry automatically or with **Retry market import**. A discovery source that has not answered within its bounded wait is cut off and counted as unavailable, so a slow public index does not hold the page open. When the live catalog suggests a match, a finalized exact index must confirm it before Aftline compares payouts. [Discovery waits](research/forecast-import-latency-2026-12-04.md)

Each finalized record is read from a public Solana or Polygon RPC with a reserve endpoint behind it. A read that fails moves to the reserve at once, and so does a read the first endpoint has not answered within 2.5 seconds. The first request is left to finish on its own, because another reader may share its answer, and whatever it returns later is ignored. An endpoint that accepts a connection and never answers costs one bound per read instead of the read's whole timeout. A first endpoint that answers normally is the only one asked. The search for a payout that is not pinned is not hedged this way: it starts its own reserve after one second inside a five-second budget and keeps the order in which its endpoints decide. The search for a price report's log is not hedged either: a reserve is asked only once the first endpoint has failed, so an ambiguous answer is always the first endpoint's.

When a window has opened and Jupiter Forecast has no BTC 15-minute market for it, nor for the window before it, the page says since which window Jupiter has published none, for example "Jupiter Forecast has published no BTC 15-minute market since the window that opened at 06:30 UTC on December 5 (checked at 10:56 UTC on December 5)", and links that window's comparison first. Under that alert the page says why there is no comparison — it needs a market from both venues, Jupiter Forecast and Polymarket — and how Aftline knows: it read Jupiter Forecast's issuer program on Solana. While the pause is the one of December 5, it adds that the series had run without a gap until then, with a link to where it stopped on the evidence page and one to the recorded video, and **Check for a new market** looks up the current UTC window again. The latest comparison link pins the four original transactions when that window is in the journal. The page reads this from the issuer program's accounts on Solana: the open accounts of the feed and, when the newest of them is older than a day, slices of the compacted accounts. A window that has a market is not affected, and a read that fails or is cut off leaves the usual sentence. Jupiter states that its round schedule is not part of the API contract, so a series can pause. The issuer's accounts hold a market for each of the 13,049 windows from July 22 to December 5, 2026, so this pause is the first of that run. The [last five windows before the pause](research/jupiter-series-pause-2026-12-05.md) are on the evidence page below the December 3 journal.

The settlement evidence journal links to 192 original transactions across 48 consecutive BTC windows on December 3, 08:15–20:15 UTC. Both payouts were verified for every window. Six had opposite outcomes, three in each direction. **Recheck** reads these original transactions and finalized market state directly, so the journal also works when discovery indexes are down. [Evidence journal](https://settlement-check-tau.vercel.app/evidence) · [Journal JSON](https://settlement-check-tau.vercel.app/api/evidence/btc-windows)

When Jupiter compacts a closed market account, Aftline recalculates both prices from the original Chainlink reports and matches the payout to the issuer's finalized `MarketResolved` event. An archived Jupiter or Polymarket link can recover the proof when the original transactions and the matching market can be identified unambiguously. [Import and payout sources](research/forecast-import-sources-2026-12-03.md) · [Archived Jupiter market discovery](research/jupiter-closed-discovery-2026-12-04.md) · [Independent check of 48 windows](research/aftline-replicated-evidence.md)

[Watch the walkthrough](https://settlement-check-tau.vercel.app/walkthrough) to follow a replay of a recorded BTC window closing and its payouts being verified in the same tab. The video also explains what verified means, how Aftline checks Jupiter's Solana transactions and finalized market account, the rejection of a transaction from another market, the December 3, 2026, 16:15–16:30 UTC reference window where Jupiter settled UP and Polymarket settled DOWN so that Jupiter DOWN and Polymarket UP both pay $0, and the evidence journal. The [recording scripts](scripts/walkthrough/README.md) rebuild the video, its poster and its captions from a build.

## Run locally

Use Node.js 26 and pnpm 12.25.1 from `packageManager`. With Corepack installed, `corepack enable` exposes the configured pnpm version. The app uses the public Solana devnet endpoint by default.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open [the local app](http://localhost:3000). Import a PREDICT account address, numeric market ID, devnet Explorer link, or PREDICT market URL. You can also paste the [Solscan account link](https://solscan.io/account/Cz6QLAmeFr1v8scVA4zi1G8gHngkx6Vs3mdQEEhr1wtU?cluster=devnet) from the PREDICT market panel. The public receipt for the supported Pyth resolver verifies the earlier rule, the Pyth update, and the final PREDICT outcome. **Test this rule** lets you try an early timestamp or a different feed alongside the accepted update. [Finalized Pyth receipt on devnet](https://settlement-check-tau.vercel.app/receipts/2BNTeX9zC2nB8HqcLbGMq71J3HfS8aKGZxiAxNuPk8F6BbkUFgfuMGQTK6hgQpsenV2w7xhFK8Ty2d4tByt7W7Zf)

Set the optional values from [the environment example](.env.example) in `.env.local` for the web app. Keep custom RPC credentials on the server.

## PREDICT devnet tools

[Try a real market](https://settlement-check-tau.vercel.app/try) replays the outcome check for three finalized devnet markets. The replay evaluates the committed rule against the evidence included in the original settlement memo. The linked receipt independently checks that evidence against Solana or Coinbase.

**Audit a settled market** accepts an address, market ID, or devnet link. The audit shows the outcome from the finalized PREDICT account, separately recalculates supported rules, and identifies the evidence memo when it finds the resolve transaction in recent history. If either check is temporarily unavailable, **Recheck this market** repeats both checks on the same address. The signed receipt contains the evidence recorded at resolution.

The [deliberate devnet mismatch](https://settlement-check-tau.vercel.app/audit?market=123TEzCivYhQo7yjdRbijB2Jk1ZMsaxbNsm3TUeJthAg) shows a successful native PREDICT settlement with `YES`, while the committed Coinbase rule yields `NO`. This was an unseeded test market.

### Devnet trade and payout

A separate test trader spent 1 mUSDC to buy 1.839660 NO tokens through PREDICT. Aftline blocked YES, verified the $65.17 closing price, and finalized NO. The trader claimed 1.839660 mUSDC through PREDICT, confirmed by the finalized collateral balance change.

[Market creation](https://explorer.solana.com/tx/4iusnTrRp9DPe3hkWYAQ99iuwgPnwKzYhi8mg6VUqVcoCj1P6SQ2p2BSqtdGxKdQaL892uDfHXX3w2FMjw5LT3oF?cluster=devnet) · [PREDICT trade](https://explorer.solana.com/tx/5j2yDSN99amTMZ83C5CtF1UsVRbsFUMhFFbXr4mavmooRwbMEQTYFTxW62omdGuBtr4TLM7Hes476UVabLDxXacR?cluster=devnet) · [Settlement receipt](https://settlement-check-tau.vercel.app/receipts/33txPZLbz2oF33WB8Nn4LW7rsaRTpPM1VZvF2buYTM8QTJpE9VkGZxt2L8RWyc3Gxyiz4JYZbM9qtaCttThGyAze) · [PREDICT payout](https://explorer.solana.com/tx/Ws2TciA6YCyJPqG539tME2pJG4oaLxmdS7uHQp3akt4V3vUPm33k9mNVYSyvfzeWvTxFBcUZXBzzEgiFmarK1Lz?cluster=devnet)

## Create and fund a market

Open **Create a market** and connect a Wallet Standard wallet on devnet. Select a Solana transaction threshold or a Coinbase price threshold, set the close time, and enter initial liquidity in test mUSDC. The form shows the committed rule, cutoff and deposit amount before the wallet opens.

Aftline simulates the transaction first. It creates the market and deposits initial liquidity in one transaction at an opening YES price of 50%. The server validates the signed instruction and deposit before broadcasting. If you reload while waiting for finalization, the same browser tab recovers the original signature. After finalization the market opens in the review workspace. A zero deposit creates an unseeded market. **Browse PREDICT markets** opens the protocol’s devnet trading app. [PREDICT Builder Kit](https://predict-pm-amm.dev/hackathon.md)

Use **Track this market** in the review workspace to keep a queue of up to 20 markets in the current browser. **Refresh statuses** reads their finalized accounts in one request. Select a saved market to return to its rule or find its receipt.

**Private draft** saves the proposed outcome and a review note per market in this browser. Reopening a draft restores those inputs. The source and approval are recalculated before signing. Public receipts are rebuilt from finalized transactions and contain the on-chain evidence.

## Review and sign

The signing path supports standalone PREDICT markets on devnet with the official test mUSDC mint and a rule in the market's on-chain name. Other PREDICT accounts can be imported for their basic metadata. A missing or ambiguous rule prevents signing.

| Name committed at creation | YES condition |
| --- | --- |
| `SD3 FROM 528721953 TX >= 100` | Find the first finalized block whose Solana timestamp reaches the cutoff. Its next finalized child records at least 100 transactions. |
| `SD3 CB SOL-USD > 100` | The last trade in the first full UTC minute on Coinbase after the cutoff is above $100. SOL/USD, BTC/USD and ETH/USD are supported. |
| `SD2 SLOT 528540987 PRODUCED` | That slot produced a finalized block. |
| `SD2 SLOT 528540987 TX >= 10` | That slot produced a finalized block containing at least 10 recorded transactions. |

New markets use SD3. The Solana witness uses the child so its contents follow the cutoff boundary. All recorded signatures count, including vote and failed transactions. The Coinbase rule waits until the exact minute ends and requires the candle for that bucket. A missing, ambiguous or unavailable source leaves review pending. Coinbase supplies HTTPS data and the Solana receipt records the selected bucket and price for independent comparison. Older SD2 markets still use their original fixed-slot rules. [Coinbase candle API](https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-candles)

To create a disposable test market, use a separate funded devnet wallet in Solana CLI JSON format. A creation run consumed about 0.034 SOL in a local devnet fork. Keep the keypair file outside this workspace and reuse it only for devnet tests.

```sh
PREDICT_DEVNET_KEYPAIR=/absolute/path/to/devnet-wallet.json pnpm demo:create produced
# Or create a rule on the count of recorded transactions.
PREDICT_DEVNET_KEYPAIR=/absolute/path/to/devnet-wallet.json pnpm demo:create transactions 10
```

Import the printed market address. After close, select the outcome that disagrees with the rule and click **Check proposed outcome**. Solana can successfully simulate it, while the app blocks the transition to signing. Switch to the matching outcome. Connect the market authority through a Wallet Standard wallet that supports `solana:signTransaction` and legacy transactions. The app verifies the evidence, simulates the exact action and invokes the wallet. It compares the wallet's returned message byte for byte with the approved message. The server independently verifies the signature, programs, outcome and committed source before submitting.

Once the resolve transaction finalizes, open the receipt by signature or paste its full Solana Explorer or Solscan transaction link with `cluster=devnet`. You can also use **Find public receipt** on the imported market. The route and its JSON endpoint verify PREDICT's finalized account state and recalculate the result from the signed Memo. A Solana witness must precede the settlement slot. The card refetches the source and includes links to the source and the on-chain resolution. A failed, pending, unrelated or inconsistent transaction cannot produce a confirmed receipt.

**Open my latest receipt** reopens the most recent signed submission in the same browser profile. It stores only the transaction signature in browser storage.

A pending receipt or temporary RPC error triggers a short series of read-only retries on the same signature.

The check applies to transactions sent through Aftline. A PREDICT authority using another client still exercises the permissions granted by the underlying program. The historical Pyth example is a separate, existing resolver flow. [PREDICT resolution instruction](https://github.com/sparkfun-labs/pm-amm/blob/main/anchor/programs/pm_amm/src/instructions/resolve_market.rs)

## Verify

```sh
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

The default browser tests use the public devnet RPC for read-only import, tracked markets and two historical Pyth receipts with opposite outcomes. The state-changing tests are opt-in. To test creation and a 5 mUSDC deposit through the form, set `SETTLEMENT_CREATE_E2E_KEYPAIR` to a disposable devnet keypair with test SOL and mUSDC. Set `SETTLEMENT_CREATE_E2E_RULE=coinbase` to test the external price rule. To test resolution, set `SETTLEMENT_E2E_MARKET`, `SETTLEMENT_E2E_KEYPAIR` and `SETTLEMENT_E2E_EXPECTED=YES` or `NO` for a funded authority and its expired market. The resolution test verifies the resulting receipt from a separate browser context. The emulated Wallet Standard wallet uses the key only inside the isolated test context.

The suite starts one production server for the tests that use it directly, and the other tests each start their own. Every server of a run reads live public Solana and Polygon RPCs, which answer a burst of identical reads with HTTP 429, so `playwright.config.ts` loads `tests/browser/fixtures/finalized-read-replay.cjs` into each of them through `NODE_OPTIONS`, ahead of a server's own fixture. The preload reads each finalized transaction, finalized account and transaction receipt once per run and answers identical repeats from the recorded reply, shared through one temporary directory per run. Index and block-number reads, catalogues, lower commitments and every failed reply still go to the network. Set `AFTLINE_E2E_RPC_COUNT_DIR` to a directory to write the calls per host and JSON-RPC method of each server process there.

Public devnet block 528549304 records 11 transactions and names slot 528549299 as its parent. The block proves `SD2 SLOT 528549303 PRODUCED` yields NO, `SD2 SLOT 528549304 TX >= 11` yields YES, and `SD2 SLOT 528549304 TX >= 12` yields NO. [Block in Solana Explorer](https://explorer.solana.com/block/528549304?cluster=devnet)

Run the state-changing public devnet scenario from creation through receipt with a funded test-only authority:

```sh
PREDICT_DEVNET_KEYPAIR=/absolute/path/to/devnet-wallet.json pnpm test:devnet produced
```

With `SETTLEMENT_E2E_FUNDING_DEADLINE` set to an ISO timestamp, the same command waits until the test wallet has at least 0.035 devnet SOL or the deadline passes. Market creation occurs only after the funds and devnet genesis are verified. After expiry, the runner waits up to two minutes for finalized evidence before running the browser workflow. Devnet SOL is available from test faucets. [Solana devnet funding guide](https://solana.com/developers/cookbook/development/airdrops-and-faucets) · [Funding options checked during development](research/devnet-funding.md)

If the creation RPC loses its response, the script checks the original signature. A retry sends the same signed bytes for the same market. If confirmation still times out, check the printed transaction before rerunning.

The runner records the market and signature in `.settlement/devnet-submissions/<signature>.json` before the browser sends them. The file identifies an unverified submission attempt. Its `receiptPath` can be used to recover the result if the browser exits. Once the card opens without a wallet and Solana's public devnet RPC independently confirms finality, the runner saves the confirmed outcome and links in `.settlement/devnet-receipts/<signature>.json` and updates `.settlement/devnet-receipt.json` to the latest verification. These files contain only public information. Open `receiptPath` from an app instance that uses public devnet.

If the transaction finalized and the browser stopped before saving the receipt, the read-only verification can be replayed against the same signature with a production build.

```sh
SETTLEMENT_E2E_SUBMISSION_REPORT='.settlement/devnet-submissions/<signature>.json' \
  pnpm test:e2e --grep 'verifies a saved public devnet submission'
```

A completed Aftline run recorded YES for `SD2 SLOT 528674453 PRODUCED` in public devnet slot 528675981. Its receipt uses the same market account, finalized block witness, and transaction as the automated verification. [Market account](https://explorer.solana.com/address/ATCfJeK27Tnq859u5X2svhHruTHM96d9PgfZ8UTsRR2j?cluster=devnet) · [Finalized transaction](https://explorer.solana.com/tx/4nSiPn8Yvf2rkknFAKsL8mVDtY7TbCempPuaypUzi2mnDrgujZ7Bvth8PpHjeoKGQoKknb55x8LZ5PWpeQHCyaHN?cluster=devnet)

A second public run recorded NO for `SD2 SLOT 528700028 TX >= 100`. The finalized target block records 42 transactions. Its card and JSON receipt can be reopened by the finalized signature. [Witness block](https://explorer.solana.com/block/528700028?cluster=devnet) · [Finalized transaction](https://explorer.solana.com/tx/4CEqW5gQKqsbEzPwq1WEfhRK4NZre5ZZ9ZaYdWxN3ei1B3A3fvQUDyX8P7ZzAuYf5uUvJmXkp8QbNtTAdVCBRpvp?cluster=devnet)

A legacy fixed-slot market created from the browser received 5 mUSDC and settled YES against 106 transactions at a threshold of 100. The browser blocked NO before signing. The target block occurred eight seconds before market close, exposing the limit addressed by the SD3 rules. [Creation and deposit](https://explorer.solana.com/tx/5at8p7rc8tAxh32SiaZfnGCStQNPn5eBiQYU8RuVhTgiFxrThF6yupQcwQcJEe6oHNoX3oVzi9q41piEVqAeAFWZ?cluster=devnet) · [Finalized settlement](https://explorer.solana.com/tx/TH4d6q32XHz6TEovWWk1ydnzY7oFuxR2ZkRPZbRmxd5dZfcW7nLRPfMvdDnnn3tyHxEprv7xxE9surBimhpBVci?cluster=devnet)

The SD3 Solana market's closing-boundary child at slot 528723459 contained 16 transactions against a threshold of 100. The browser blocked YES and verified the confirmed NO receipt in a separate wallet-free session. [Witness block](https://explorer.solana.com/block/528723459?cluster=devnet) · [Finalized settlement](https://explorer.solana.com/tx/5fRwufugEMuuBdP7KFtTGwf6RGPqUuaNSe5khH6jQMs2YHDuMZfoZVaWbsmN96crVzikjZC8KzftnU9qWq2ccq3C?cluster=devnet)

The SD3 Coinbase market closed at 16:26:45 UTC on 2 December 2026. After trading closed, the app waited for the 16:27 UTC candle to finish. SOL/USD closed at $72.05, below the test threshold of $100,000. The browser blocked YES and verified the confirmed NO receipt and source from a separate session on the hosted app. [Market creation and deposit](https://explorer.solana.com/tx/5Apfm9NCjvEHXs7zhMFzEAgEmiw2r4iGTUBRQ1GMCEX1hWGod1K2PfnZqd3GfkQPUZksR2H7ySheGjMBsrUiynQE?cluster=devnet) · [Finalized settlement](https://explorer.solana.com/tx/3SVv91fUVVN2Se5MMpuMq5oLYunKaDm1LNqxktmpCuRcr89wPNDZDdSWVE2fbwwanof6GSF4sBLugf9y4ZefXAYE?cluster=devnet)

For a zero-cost rehearsal, [Surfpool](https://github.com/solana-foundation/surfpool) can execute the same PREDICT program on a local devnet fork. Run `pnpm test:fork` once Surfpool and Playwright Chromium are installed. This builds the app, creates and funds a disposable fork authority, creates a market, waits for the local block witness, advances only the fork clock past expiry, runs the browser tests and shuts the fork down. The transaction-count scenario can be run with `pnpm test:fork transactions 1`. The process usually takes under one minute. Fork transactions are visible only inside that fork.

The fork test also simulates an unavailable witness just before signing. It verifies that the app withdraws approval without opening the wallet. It then drops the submission response after the server receives the signed transaction and checks that the original signature still opens the finalized receipt without a second submission.

To keep a fork running for a manual demo:

```sh
surfpool start --network devnet --host 127.0.0.1 --no-deploy --no-tui --no-studio \
  --airdrop-keypair-path /absolute/path/to/devnet-wallet.json --airdrop-amount 1000000000
export PREDICT_DEVNET_RPC_URL=http://127.0.0.1:8899
export PREDICT_DEVNET_KEYPAIR=/absolute/path/to/devnet-wallet.json
pnpm demo:create produced
```

Start the app against the fork. Set `SETTLEMENT_E2E_RPC_KIND=fork` to skip the public devnet tests. Set `SETTLEMENT_E2E_URL` to use an already running local app. Wait for the created market to expire before running the browser test.

The TypeScript protocol bindings in `lib/predict-generated` come from the pinned PREDICT Anchor IDL in `idl/pm_amm.json`. Run `pnpm generate` after changing the IDL or selected instructions. The web app uses Solana Kit and Wallet Standard.
