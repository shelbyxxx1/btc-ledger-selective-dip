# Strategy

The bot keeps a bounded candle history for each asset and waits until that asset has 32 observations before considering an entry. It can hold only one position at a time and commits 100% of total holdings when an entry qualifies.

The primary entry is a confirmed dip: the close is at least 2% below the highest high in the preceding 24 candles, the candle closes above its open and the 8-candle moving average, the 8-candle average is above the 32-candle average, and the close is above the 32-candle average or that average is rising. The alternative entry is a continuation breakout: the close exceeds the previous 24 closes, the close and 8-candle average are above the 32-candle average, and the 8-candle return is greater than 2.5%. If more than one asset qualifies, the first line in the protocol's asset order wins.

The bot exits the full position if the close breaks the 8-candle average after previously closing above it, falls 2% below the best close since entry, falls 2% below entry, or reaches 48 held candles. A 5% profit target was tested but is disabled. After a filled exit, that asset has an eight-candle cooldown. Orders are tracked until the asset's next 15-minute candle; an order is considered filled only on that exact next candle.

All price comparisons use `BigInt` cross-products, avoiding rounded price ratios. The bot uses no randomness, external files, environment values, or network access; identical input lines therefore produce identical decisions. Unfilled final-step orders do not change the position.
