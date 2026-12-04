const STEP_MS = 15 * 60_000;
const DIP_RETAINED_PER_MILLE = 980n;
const TRAIL_RETAINED_PER_MILLE = 980n;
const CONTINUATION_RETURN_PER_MILLE = 1025n;
const PROFIT_TARGET_ENABLED = false;
const HOLD = '{"action":"hold"}\n';
const BUY = '{"action":"buy","pct":100}\n';
const SELL = '{"action":"sell","pct":100}\n';

type Candle = { open: bigint; high: bigint; low: bigint; close: bigint };
type Pending = { side: 'buy' | 'sell'; asset: string; t: number };

interface AssetState {
  history: Candle[];
  barsSeen: number;
  cooldownUntil: number;
}

interface Position {
  asset: string;
  entry: bigint;
  peak: bigint;
  barsHeld: number;
  wasAboveShort: boolean;
}

const assets = new Map<string, AssetState>();
let active: Position | null = null;
let pending: Pending | null = null;

function stateFor(asset: string): AssetState {
  let state = assets.get(asset);
  if (state === undefined) {
    state = { history: [], barsSeen: 0, cooldownUntil: 0 };
    assets.set(asset, state);
  }
  return state;
}

function sumCloses(history: Candle[], length: number): bigint {
  let sum = 0n;
  for (let index = history.length - length; index < history.length; index += 1) {
    sum += history[index].close;
  }
  return sum;
}

function highest(history: Candle[], field: 'high' | 'close', length: number): bigint {
  let result = 0n;
  for (let index = Math.max(0, history.length - length); index < history.length; index += 1) {
    if (history[index][field] > result) result = history[index][field];
  }
  return result;
}

function shouldExit(state: AssetState, candle: Candle): boolean {
  if (active === null) return false;
  active.barsHeld += 1;
  if (candle.close > active.peak) active.peak = candle.close;

  const shortAverage = sumCloses(state.history, 8);
  const belowShort = candle.close * 8n < shortAverage;
  const trendBreak = active.wasAboveShort && belowShort;
  if (candle.close * 8n > shortAverage) active.wasAboveShort = true;

  const trailingStop = candle.close * 1000n < active.peak * TRAIL_RETAINED_PER_MILLE;
  const hardStop = candle.close * 100n < active.entry * 98n;
  const profitTarget = PROFIT_TARGET_ENABLED && candle.close * 100n >= active.entry * 105n;
  const timeStop = active.barsHeld >= 48;
  return trailingStop || trendBreak || hardStop || profitTarget || timeStop;
}

function canEnter(state: AssetState): boolean {
  const history = state.history;
  if (history.length < 32 || state.barsSeen < 32) return false;

  const current = history[history.length - 1];
  const shortSum = sumCloses(history, 8);
  const longSum = sumCloses(history, 32);
  const shortAbove = shortSum * 32n > longSum * 8n;
  const aboveShort = current.close * 8n > shortSum;
  const aboveLong = current.close * 32n > longSum;
  const longRising = history.length > 32 && longSum > sumCloses(history.slice(0, -1), 32);
  const mediumTrendIntact = aboveLong || longRising;

  const recentHigh = highest(history.slice(0, -1), 'high', 24);
  const dip = current.close * 1000n <= recentHigh * DIP_RETAINED_PER_MILLE;
  const bounce = current.close > current.open && aboveShort;
  if (dip && bounce && mediumTrendIntact && shortAbove) return true;

  if (history.length < 25) return false;
  const priorHighClose = highest(history.slice(0, -1), 'close', 24);
  const returnBase = history[history.length - 9].close;
  const strongReturn = current.close * 1000n > returnBase * CONTINUATION_RETURN_PER_MILLE;
  return current.close > priorHighClose && aboveShort && shortAbove && strongReturn;
}

function parseCandle(line: string): { asset: string; t: number; candle: Candle } | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.asset !== 'string' ||
    !Number.isSafeInteger(record.t) ||
    (record.t as number) < 0 ||
    typeof record.open !== 'string' ||
    typeof record.high !== 'string' ||
    typeof record.low !== 'string' ||
    typeof record.close !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(record.open) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(record.high) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(record.low) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(record.close)
  ) {
    return null;
  }
  return {
    asset: record.asset,
    t: record.t as number,
    candle: {
      open: BigInt(record.open),
      high: BigInt(record.high),
      low: BigInt(record.low),
      close: BigInt(record.close),
    },
  };
}

function decide(line: string): string {
  const parsed = parseCandle(line);
  if (parsed === null) return HOLD;
  const { asset, t, candle } = parsed;
  const state = stateFor(asset);

  if (pending !== null && t > pending.t) {
    if (t !== pending.t + STEP_MS) {
      pending = null;
    } else if (asset === pending.asset) {
      if (pending.side === 'buy') {
        active = { asset, entry: candle.open, peak: candle.open, barsHeld: 0, wasAboveShort: false };
      } else if (active !== null && active.asset === asset) {
        active = null;
        state.cooldownUntil = state.barsSeen + 1 + 8;
      }
      pending = null;
    }
  }

  state.history.push(candle);
  if (state.history.length > 64) state.history.shift();
  state.barsSeen += 1;
  if (active !== null && active.asset === asset) {
    if (shouldExit(state, candle)) {
      pending = { side: 'sell', asset, t };
      return SELL;
    }
    return HOLD;
  }

  if (active !== null || pending !== null || state.barsSeen < state.cooldownUntil) return HOLD;
  if (canEnter(state)) {
    pending = { side: 'buy', asset, t };
    return BUY;
  }
  return HOLD;
}

async function* inputLines(): AsyncGenerator<string> {
  let remaining: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    remaining = remaining.length === 0 ? chunk : Buffer.concat([remaining, chunk]);
    for (let newline = remaining.indexOf(0x0a); newline !== -1; newline = remaining.indexOf(0x0a)) {
      yield remaining.subarray(0, newline).toString('utf8');
      remaining = remaining.subarray(newline + 1);
    }
  }
  if (remaining.length > 0) yield remaining.toString('utf8');
}

async function run(): Promise<void> {
  for await (const line of inputLines()) {
    if (!process.stdout.write(decide(line))) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

run().catch(() => {
  process.exitCode = 1;
});
