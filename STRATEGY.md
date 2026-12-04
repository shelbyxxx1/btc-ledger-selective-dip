# Strategy

## State and entry

The bot trades ETH, SOL and RAY against BTC, keeping at most 64 candles per asset, an observation count, a per-asset cooldown, one active position and one pending order. Prices and price comparisons use exact `BigInt` pBTC arithmetic. The current candle is added to history before signals are evaluated.

An asset cannot enter before its 33rd observed candle. When there is no active position or pending order and its cooldown has expired, it buys only if all three conditions hold:

- The close is at least 0.5% below the maximum **close** of the last 24 candles, including the current candle: `close * 1000 <= highestClose24 * 995`.
- The candle closes up: `close > open`.
- The close is strictly above the mean of the last 32 closes, including the current one: `close * 32 > sumClose32`.

There is no breakout alternative or short-average filter. The first eligible line in the protocol's ETH, SOL, RAY order wins. The buy requests 100% of total holdings, so the bot holds only one asset at a time and otherwise stays in BTC.

## Exit and drawdown control

The entry reference is the actual next-candle **fill open**, not the signal candle's close. The peak starts at that fill open and is updated with each held candle's close. The bot requests a 100% sell on the first held candle satisfying any of:

- Exhaustion: the close is at least 6% above the close eight observations earlier: `close * 1000 >= closeEightEarlier * 1060`. That earlier observation may precede entry.
- Trailing stop: the close is at least 5% below the running peak: `close * 1000 <= peak * 950`.
- Hard stop: the close is at least 2% below the entry fill open: `close * 1000 <= entry * 980`.

There is no fixed entry-relative profit target, moving-average exit or time stop. After a filled exit, the same asset cannot re-enter until four further observations of that asset have arrived; other assets can qualify once the position is closed. Stops are close-based signals filled at the following open, not guaranteed execution prices. All-in sizing, overnight gaps, fees and delayed fills can produce drawdowns larger than the nominal stop thresholds; there is no portfolio drawdown cap.

## Orders and runtime

Orders are tracked by asset, side and signal timestamp. A fill is recognized only when that asset's candle arrives exactly 15 minutes after the signal, at that candle's open. A missing next-step candle causes the pending order to expire without changing the position. Last-step orders do not fill. The grader, not the bot, liquidates any remaining position at its last close with the normal fee; this liquidation is not counted as a bot trade. Each filled trade pays the rules' 0.3% fee.

The bot streams one JSON decision per input line and exits at EOF. It uses no randomness, clock, environment values, external files, imports, network access or file writes. State is entirely in memory, so identical input bytes produce identical output bytes. Invalid input is answered with hold.

## Measured verification

Official `grade-local --driver process --worktree --json` on the kit's 288-step practice window reports:

- Valid: `true`; 864 input lines; no rejected orders.
- Score: **1.104676898041** (`1104676898041` pBTC).
- Final BTC after liquidation and fees: **1.159499755854**.
- Worst drawdown: **4.7281%** (reported, floored `47281` ppm).
- Filled bot trades: **3**: BUY RAY at step 42, SELL RAY at step 251, BUY ETH at step 256. Steps are zero-based; ETH remains held until the grader's final liquidation.

`node tests/verify.mjs <kit-directory>` reproduces the practice prices and ledger arithmetic directly from the kit's harness source and checks:

- Two independent `node main.ts` runs over a saved 864-line practice fixture have byte-identical stdout, also compared with `diff`.
- A synthetic down-window reverses the practice step order, swaps each candle's open and close, preserves high/low, and assigns forward 15-minute timestamps in ETH, SOL, RAY order. The bot answers all 864 lines in lockstep, exits 0, produces only valid decisions and has no rejected orders. Its result is **3 trades**, **5.5850% worst drawdown** (`55850` ppm), **0.974325792955 final BTC** and **0.919909016292 score**. This is informational, not another official practice score or a guarantee of future performance.
- A 135-line fixture runs with the entire filesystem, including the repository, mounted read-only, using `env -i`; `MAKEFUN_OUTPUT_DIR` is unset. It exits 0 with valid replies identical to the corresponding practice outputs. A syscall trace records zero file-write attempts by the bot.
- `main.ts` remains byte-for-byte unchanged during verification: SHA-256 `4d2aef486e5be568b75b179c8e8c6b4ca3f2d3a0fc4015a0871781a4a136380f`.

The verification helper requires Node 24 with TypeScript stripping, `tar`, `diff`, `bwrap` and `strace`; the bot itself needs only the kit's supported Node runtime. The local grade was run without a transcript bundle, so submission authorship/cost eligibility still depends on the orchestrator supplying the required session transcripts.
