// BTC Ledger bot: slow dual-EMA trend follower with confirmation, a trailing
// stop per asset and an equity-drawdown guard that flattens everything.
//
// The game, in one paragraph: the bot starts with 1 BTC of paper money and
// trades ETH, SOL and RAY, each quoted in BTC, on 15-minute candles. An order
// decided on one candle fills at the next candle's open, with a 0.3% fee each
// way. The score is the final BTC times one minus the worst drawdown of the
// equity curve, so a deep dip costs exactly as much as the same-sized gain
// pays. Every trade therefore has to earn its round-trip fee (~0.6%) and its
// drawdown risk, which is why this bot trades rarely: a handful of patient
// entries, never churn.
//
// How it decides, per asset, on each candle line:
//   - It keeps a fast (12-candle) and a slow (36-candle) exponential moving
//     average of closes, all in exact integer pBTC. The trend is the fast
//     average's distance above the slow one, in basis points.
//   - It buys 33% of total holdings only when the trend has stayed above
//     +60 bps for two closes in a row. The two-close confirmation and the
//     slow averages exist to keep it out of noise: a single 15-minute wiggle
//     is 30-45 bps of ordinary volatility, and a buy that fills one candle
//     later must survive that noise plus the fee.
//   - While it holds an asset it sells everything (100%) on the first of:
//     the trend falling below -100 bps (the uptrend is gone), the close
//     falling 5% below the highest close since entry (trailing stop), or
//     total equity falling 2.0% below its peak (drawdown guard). The guard
//     flattens every asset and then blocks new buys for 8 steps, so a sharp
//     sell-off cannot be bought straight back into.
//   - It never pyramids: one position per asset, bought once, sold once.
//
// What it tracks, so its decisions use the same numbers the replay uses:
//   - Pending orders. An order fills at the next candle's open only when the
//     asset's next line closes exactly 15 minutes after the order's line;
//     otherwise the order was rejected and nothing changed. The bot applies
//     fills itself, in pBTC, with the same fee arithmetic as the replay:
//     a buy spends floor(E * pct / 100) and receives
//     floor(floor(spend * 9970 / 10000) * 10^12 / open) units; a sell
//     receives floor(floor(qty * open / 10^12) * 9970 / 10000) pBTC.
//   - Inferred BTC balance and positions, so total holdings E (BTC plus every
//     position at its latest close) is exact, and a buy is only sent when its
//     spend fits the BTC balance less the buys already waiting to fill.
//   - All money math is BigInt. The only divisions that can go negative (the
//     EMA updates and the trend) use floored division, so the bot is exactly
//     deterministic: same lines in, same answers out, every run.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision per line out, nothing else on either stream. A line it cannot
// read is answered with a hold, so it stays in lockstep whatever comes.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;

// Strategy parameters, chosen by grading parameter variants on the practice
// window and on reversed / rise-then-fall / fall-then-rise rearrangements of
// it, keeping the variant that was best on its worst window, not its best.
const FAST_N = 12; // fast EMA length, in candles
const SLOW_N = 36; // slow EMA length, in candles
const ENTRY_BPS = 60; // trend must exceed this, in basis points, to buy
const CONFIRM = 2; // consecutive closes above ENTRY_BPS before buying
const EXIT_BPS = -100; // trend below this sells the whole position
const TRAIL_BPS = 500; // sell when the close is this far below its peak since entry
const GUARD_BPS = 200; // sell everything when equity is this far below its peak
const COOLDOWN_STEPS = 8; // no new buys for this many steps after a guard flatten
const BUY_PCT = 33; // percent of total holdings spent on each entry
const SELL_PCT = 100;

const HOLD = { action: 'hold' } as const;

/** Floored division for BigInts (b > 0): Python-style //, unlike / which truncates toward zero. */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && a < 0n ? q - 1n : q;
}

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

/** One asset's view: its EMAs, its inferred position, its pending order, its peak since entry. */
interface AssetView {
  emaFast: bigint | null;
  emaSlow: bigint | null;
  closes: number;
  qty: bigint;
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  peak: bigint;
  above: number; // consecutive closes with trend above ENTRY_BPS, while flat
}

function newAsset(): AssetView {
  return { emaFast: null, emaSlow: null, closes: 0, qty: 0n, pending: null, peak: 0n, above: 0 };
}

const views = new Map<string, AssetView>();
let btc = PBTC; // inferred BTC balance, pBTC
let latest = new Map<string, bigint>(); // latest close per asset, pBTC per unit
let equityPeak = PBTC; // highest inferred total holdings seen, pBTC
let coolUntilStep = -1; // no buys while the step index is below this
let t0: number | null = null; // close time of the first line, for step indices

/** Total holdings E: inferred BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [asset, v] of views) {
    if (v.qty > 0n) e += value(v.qty, latest.get(asset)!);
  }
  return e;
}

/** The decision for one candle line. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  if (t0 === null) t0 = tNum;
  const step = Math.floor((tNum - t0) / STEP_MS);

  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = newAsset()));

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; otherwise it was rejected.
  if (v.pending !== null) {
    if (tNum === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const q = (afterFee(v.pending.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= v.pending.amount;
          v.qty += q;
          v.peak = k;
        }
      } else {
        btc += afterFee(value(v.pending.amount, o));
        v.qty -= v.pending.amount;
      }
    }
    v.pending = null;
  }
  latest.set(asset, k);

  // EMA update on the close. Alpha is 2 / (n + 1), in floored integer math.
  v.closes += 1;
  if (v.emaFast === null || v.emaSlow === null) {
    v.emaFast = k;
    v.emaSlow = k;
  } else {
    v.emaFast += floorDiv((k - v.emaFast) * 2n, BigInt(FAST_N + 1));
    v.emaSlow += floorDiv((k - v.emaSlow) * 2n, BigInt(SLOW_N + 1));
  }

  // Equity and its peak, from the inferred balances.
  const e = equity();
  if (e > equityPeak) equityPeak = e;
  if (v.qty > 0n && k > v.peak) v.peak = k;

  if (v.closes < SLOW_N || v.pending !== null) return HOLD;

  const trend = floorDiv((v.emaFast! - v.emaSlow!) * 10_000n, v.emaSlow!);
  const guardHit = ((equityPeak - e) * 10_000n) / equityPeak >= BigInt(GUARD_BPS);

  if (v.qty > 0n) {
    const trailHit = ((v.peak - k) * 10_000n) / v.peak >= BigInt(TRAIL_BPS);
    if (trend < BigInt(EXIT_BPS) || trailHit || guardHit) {
      const want = e; // sell 100% of total holdings' worth, capped at the position
      let q = (want * PBTC) / k;
      if (q > v.qty) q = v.qty;
      if (q <= 0n) return HOLD;
      v.pending = { side: 'sell', t: tNum, amount: q };
      if (guardHit) coolUntilStep = step + COOLDOWN_STEPS;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Flat: count consecutive closes with a confirmed uptrend, then buy once.
  if (trend > BigInt(ENTRY_BPS)) v.above += 1;
  else v.above = 0;
  if (step < coolUntilStep) return HOLD;
  if (v.above >= CONFIRM) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    let waiting = 0n;
    for (const other of views.values()) {
      if (other.pending !== null && other.pending.side === 'buy') waiting += other.pending.amount;
    }
    if (spend > btc - waiting) return HOLD;
    v.pending = { side: 'buy', t: tNum, amount: spend };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay never sends
 * one), an empty line is a line, and a last line with no newline is yielded too. Each is answered before the next is
 * read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
