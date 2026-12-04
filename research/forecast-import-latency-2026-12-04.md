# Import latency when a discovery source is slow

A Polymarket BTC 15-minute link names a window, not a Jupiter market. `findJupiterMarket` asks for the Jupiter market in a fixed order: the public Solana program-accounts index, Jupiter's event catalog (live and near windows only), then a second public index hostname. A listed address counts only after its finalized account passes `readJupiterMarket`. The comparison page waits for that lookup before it sends its first byte, so one slow source used to hold the whole page for its full request timeout: 10 seconds for a Solana RPC, 4 seconds for the catalog. [Jupiter Get Events](https://developers.jup.ag/docs/api-reference/prediction/get-events) · [Solana `getProgramAccounts`](https://solana.com/developers/docs/rpc/http/getprogramaccounts)

## Change

A source that is being awaited now gets a bounded wait. If it has not answered when its budget expires, the request is aborted and the source is counted as failed, exactly as when its own timeout fires; the lookup then continues with the next source in the same order. Within the budget nothing changes. The last source has no budget, because nothing is left to fall back to.

| Budget | Healthy latency observed | Basis |
| --- | --- | --- |
| Solana program-accounts search: 500 ms | 113–216 ms, median 125 | about 2.3x the maximum of 24 samples |
| Jupiter catalog: 2 000 ms | 204–535 ms, median 316 | about 3.7x the maximum of 24 samples |

Samples were read on December 4, 2026 between 21:50 and 21:52 UTC, one call per endpoint every 4 seconds, from one development machine. The margins are wide because exceeding a budget now ends that source for this lookup. A source that is healthy but slower than its budget is therefore cut off, and the match has to come from a later source.

## Measurements

Local replay of one real window (December 4, 2026, 18:30–18:45 UTC) with the captured Gamma listing, Jupiter catalog, finalized 676-byte account and Polygon rule. The clock is fixed five minutes after the open, or five minutes after the close for the closed-window rows. Fixed delays per source: index 100 ms, Gamma 110 ms, catalog 130 ms, account 90 ms, Polygon rule 85 ms. Every request is the first import of the window in a fresh production Next.js process with an empty data cache, so no pair cache or warm route hides the lookup. No external requests. Before: commit `b60b925`. After: commit `801d396`.

| Scenario | Runs | Before: server headers / first paint | After: server headers / first paint | Result |
| --- | --- | --- | --- | --- |
| Healthy primary index | 6 | 326–342 / 364–384 ms | 331–336 / 368–376 ms | pair, unchanged |
| Primary fails at once | 6 | 460–467 / 500–512 ms | 462–478 / 496–520 ms | pair, unchanged |
| Primary fails after 1.8 s | 6 | 2165–2173 / 2208–2228 ms | 859–881 / 900–916 ms | pair |
| Primary answers after 1.8 s | 6 | 2030–2046 / 2072–2092 ms | 857–893 / 900–924 ms | pair |
| Primary never answers | 2 → 3 | 10 375–10 380 / 10 424–10 428 ms | 867–872 / 912–924 ms | pair |
| Stale-empty primary, catalog matches | 6 | 430–440 / 460–488 ms | 433–446 / 468–504 ms | pair, unchanged |
| Stale-empty primary, catalog never answers | 3 | 4419–4424 / 4448–4464 ms | 2417–2425 / 2468–2480 ms | pair |
| Every source fails at once | 6 | 381–391 / 412–428 ms | 380–388 / 412–424 ms | error, unchanged |
| Primary never answers, catalog and alternate fail | 2 → 3 | 10 285–10 293 / 10 332–10 336 ms | 789–795 / 824–828 ms | error |
| Closed window, healthy index | 3 | 422–443 / 484–488 ms | 432–437 / 472–480 ms | pair, unchanged |
| Closed window, primary fails after 1.8 s | 3 | 2244–2249 / 2284–2300 ms | 935–941 / 972–984 ms | pair |
| Closed window, primary never answers | 3 | 10 436–10 451 / 10 492–10 500 ms | 937–943 / 992–996 ms | pair |

"Server headers" is when the initial native `GET` answers; "first paint" is the first contentful paint of a cold Chromium navigation. The "Runs" column gives runs before → after. A client-side import from the saved receipt page follows the same curve: 2156 → 840 ms (medians) for a primary that fails after 1.8 s, about 10 350 → 856 ms for one that never answers. Firefox cold navigation lands within about 40 ms of Chromium in every row.

Every run returned the same kind of result before and after the change, and no request left the fixture. The delays are fixed local values, not slowed live endpoints. The traces show where the time went for a primary that fails after 1.8 s. Before: index 33 → 1835 ms, catalog 1837 → 1969, account 1974 → 2066, Polygon rule 2074 → 2161. After: index 36 → 538 (aborted), catalog 537 → 670, account 671 → 762, rule 764 → 850. Firefox's cold first paint was within 42 ms of Chromium's in every run, before and after.

Before the change, on the public deployment, a client-side import of the live window took 296 ms in Chromium and 263 ms in Firefox, and a cold navigation reached the matched pair in 636 and 657 ms.

## Checks

- `tests/forecast-market-hedge.test.ts` uses mocked timers to pin the boundary itself (one millisecond before the budget, and at the budget) and each outcome: a cut-off primary, a cut-off catalog, a closed window, all sources down with a silent primary, several candidates, a stale listing, an unreadable candidate, the last source never cut off, no timer or request left after the lookup, and no late read.
- `tests/forecast-discovery-invariants.test.ts` pins, without timers, what makes the match exact and unambiguous: the exact index query, the catalog as hints, on-chain verification of each accepted address, conflicts, stale and foreign accounts, unreadable sources, the strongest `Retry-After`, and when a missing market is reported.
- `tests/browser/forecast-import-recovery.spec.ts` opens the live pair through the real page while the primary index is held for 2.5 seconds, without JavaScript and through a client-side import, and expects it within 1 250 ms.
