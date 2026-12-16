// Regime-gated relative-strength rotation with a defensive core.
//
// Idea, in one breath: get invested immediately (a 72-hour window punishes
// sitting in cash), but tilt the opening basket toward the calmer core
// (SOL / JITOSOL / WETH) and away from the highest-beta memes, so the book
// starts with less variance than an equal-weight hold of the whole universe.
// After that, every six hourly bars the book is re-scored cross-sectionally:
// blended 6/12/24-bar momentum plus trend versus an 18-bar EMA, minus a
// volatility penalty. Weak, down-trending holdings are rotated out and the
// proceeds (which land at the next open, never the same reply) are recycled
// into the strongest names the following bar. Hard stops, a trailing give-back
// exit, and a SOL-led regime gate cut losers between rotation marks, and a
// drawdown brake stops new buys if equity falls too far from its peak, which
// protects the maximum-drawdown guardrail. A trade-count guardrail forces one
// rotation late in the window if fills have been too few, so the minimum
// trade count is met even in a quiet tape.
//
// Deterministic by construction: no clock, no randomness, no environment, no
// network, nothing on stdout. Only +, -, *, / and Math.sqrt on floats.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const ROTATE_EVERY = 12; // bars between cross-sectional re-scores (6h whipsaws)
const INITIAL_SLIP_BPS = 300; // first basket: tolerate the next-open gap
const TRADE_SLIP_BPS = 150; // every later order
const HARD_STOP = 0.9; // exit when position value <= 90% of its cost
const TRAIL_ARM = 0.06; // trailing exit arms after +6% at the peak
const TRAIL_GIVEBACK = 0.04; // ...and fires on a 4pp give-back from that peak
const REGIME_SOL_24 = -0.06; // SOL 24-bar return that opens the regime gate
const REGIME_MOM = -0.03; // meme momentum that gets cut behind the gate
const DD_BRAKE = 0.18; // stop new buys past 18% equity drawdown from peak
const RANK_TARGETS = [0.25, 0.22, 0.19, 0.16]; // target weight by score rank
const MIN_GAP = 0.06; // only top up when >6% of equity below target (less churn)
const MIN_SCORE = 0.005; // a buy needs a clearly positive score, not just > 0
const DOWNTREND_SCALE = 0.7; // shrink targets while SOL sits below its EMA18
const CORE = new Set(['SOL', 'JITOSOL', 'WETH']);
const MEMES = new Set(['FARTCOIN', 'POPCAT', 'WIF', 'RAY']);
// Opening basket, as a share of equity: core-heavy, memes light.
const OPENING: Record<string, number> = {
  SOL: 0.22, JITOSOL: 0.18, WETH: 0.18, RAY: 0.11, WIF: 0.11, POPCAT: 0.1, FARTCOIN: 0.1,
};

// ---- per-symbol memory ----------------------------------------------------
interface Track {
  closes: number[]; // close / first close, one entry per batch seen
  firstRaw: number; // first raw close seen, the normaliser (0 = unseen)
  emaFast: number;
  emaSlow: number;
  peakRatio: number; // best value/cost seen while the position is open
}
const tracks = new Map<string, Track>();
function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], firstRaw: 0, emaFast: 0, emaSlow: 0, peakRatio: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

let deployed = false; // opening basket sent
let filledTrades = 0;
let buyNextBar = false; // sells went out last bar; their proceeds are cash now
let peakEquity = 0;
let cashIdleBars = 0; // consecutive bars with >40% of equity sitting in cash
let lastForcedAt = -100; // tradable seq of the last guardrail rotation

const dollars = (units: bigint): number => Number(units) / 1_000_000;
const units = (amount: number): bigint => BigInt(Math.floor(amount * 1_000_000));

// Return over the last `lookback` bars from the normalised close series,
// or null when the series is too short to say.
function ret(t: Track, lookback: number): number | null {
  const n = t.closes.length;
  if (n <= lookback) return null;
  const then = t.closes[n - 1 - lookback]!;
  if (then <= 0) return null;
  return t.closes[n - 1]! / then - 1;
}

// Stdev of the last up-to-24 hourly simple returns (log-free, deterministic).
function volatility(t: Track): number {
  const n = t.closes.length;
  const from = Math.max(1, n - 24);
  let count = 0;
  let mean = 0;
  for (let i = from; i < n; i++) {
    const prev = t.closes[i - 1]!;
    if (prev <= 0) continue;
    mean += t.closes[i]! / prev - 1;
    count++;
  }
  if (count < 2) return 0;
  mean /= count;
  let sq = 0;
  for (let i = from; i < n; i++) {
    const prev = t.closes[i - 1]!;
    if (prev <= 0) continue;
    const d = t.closes[i]! / prev - 1 - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / count);
}

interface Scored {
  symbol: string;
  score: number;
  momentum: number;
  aboveFast: boolean;
  belowSlow: boolean;
}

// Cross-sectional score: blended momentum + half the EMA18 trend gap,
// less a volatility penalty. Short histories renormalise the blend weights.
function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = track(symbol);
    if (t.closes.length === 0) continue;
    const parts: Array<[number, number]> = [];
    const r6 = ret(t, 6);
    const r12 = ret(t, 12);
    const r24 = ret(t, 24);
    if (r6 !== null) parts.push([0.5, r6]);
    if (r12 !== null) parts.push([0.3, r12]);
    if (r24 !== null) parts.push([0.2, r24]);
    let momentum = 0;
    if (parts.length > 0) {
      const wSum = parts.reduce((a, [w]) => a + w, 0);
      momentum = parts.reduce((a, [w, r]) => a + (w / wSum) * r, 0);
    }
    const last = t.closes[t.closes.length - 1]!;
    const trend = t.emaSlow > 0 ? last / t.emaSlow - 1 : 0;
    out.push({
      symbol,
      score: momentum + 0.5 * trend - 0.3 * volatility(t),
      momentum,
      aboveFast: t.emaFast > 0 && last > t.emaFast,
      belowSlow: t.emaSlow > 0 && last < t.emaSlow,
    });
  }
  // Best first; symbol name breaks ties so two runs agree byte for byte.
  out.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
  return out;
}

await runBars({
  onBatch(state, batch) {
    // Fold this batch into memory first: fresh bars move the EMAs, every
    // symbol with a known close appends one normalised close per batch.
    const present = new Set<string>();
    for (const bar of batch.bars) {
      present.add(bar.symbol);
      const t = track(bar.symbol);
      const raw = Number(BigInt(bar.c));
      if (t.firstRaw === 0) {
        t.firstRaw = raw;
        t.emaFast = 1;
        t.emaSlow = 1;
      }
      const norm = raw / t.firstRaw;
      t.emaFast += (2 / 7) * (norm - t.emaFast);
      t.emaSlow += (2 / 19) * (norm - t.emaSlow);
    }
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const close = state.close(symbol);
      if (close !== null && t.firstRaw !== 0) t.closes.push(Number(close) / t.firstRaw);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];

    const equity = dollars(state.equity);
    const cash = dollars(state.cash);
    if (equity > peakEquity) peakEquity = equity;
    const tradable = state.seq - state.warmupBars;
    const minNotional = dollars(BigInt(state.hello.fees.min_notional_quote_units));
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Track each open position's best value/cost for the trailing exit;
    // forget the peak once the position is gone.
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.cost === 0n) {
        t.peakRatio = 0;
      } else {
        const ratio = dollars(state.value(symbol, pos.qty)) / dollars(pos.cost);
        if (ratio > t.peakRatio) t.peakRatio = ratio;
      }
    }

    // ---- opening basket: deploy ~98% of cash on the first tradable bar ---
    if (!deployed) {
      const priced = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      deployed = true;
      const weightSum = priced.reduce((a, s) => a + (OPENING[s] ?? 0.1), 0);
      let budget = cash * 0.98;
      for (const symbol of priced) {
        if (orders.length >= maxOrders) break;
        const share = ((OPENING[symbol] ?? 0.1) / weightSum) * 0.98 * equity;
        const room = dollars(state.weightRoom(symbol));
        const amount = Math.min(share, room, budget);
        if (amount < minNotional) continue;
        budget -= amount;
        orders.push({
          side: 'buy', symbol, notional_quote_units: units(amount),
          max_slippage_bps: INITIAL_SLIP_BPS,
        });
      }
      return orders;
    }

    const ranked = scoreAll(state);
    const rankOf = new Map(ranked.map((r, i) => [r.symbol, i]));
    const bySymbol = new Map(ranked.map((r) => [r.symbol, r]));
    const rotationBar = tradable > 0 && tradable % ROTATE_EVERY === 0;
    const solRet24 = ret(track('SOL'), 24);
    const regimeRiskOff = solRet24 !== null && solRet24 < REGIME_SOL_24;

    // ---- exits, sells first ---------------------------------------------
    const selling = new Set<string>();
    const sellWhole = (symbol: string): void => {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n || selling.has(symbol)) return;
      if (orders.length >= maxOrders) return;
      selling.add(symbol);
      orders.push({
        side: 'sell', symbol, qty: pos.qty, max_slippage_bps: TRADE_SLIP_BPS,
      });
    };

    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const value = dollars(state.value(symbol, pos.qty));
      const cost = dollars(pos.cost);
      const info = bySymbol.get(symbol);
      const rank = rankOf.get(symbol) ?? 99;
      if (cost > 0 && value <= HARD_STOP * cost) {
        sellWhole(symbol); // (a) hard stop, checked every bar
      } else if (t.peakRatio >= 1 + TRAIL_ARM && t.peakRatio - value / cost >= TRAIL_GIVEBACK) {
        sellWhole(symbol); // (b) trailing give-back from a real peak
      } else if (
        rotationBar && info !== undefined &&
        rank >= ranked.length - 2 && info.momentum < -0.02 && info.belowSlow
      ) {
        sellWhole(symbol); // (c) rotation: bottom-2, falling, below trend
      } else if (regimeRiskOff && MEMES.has(symbol) && info !== undefined && info.momentum < REGIME_MOM) {
        sellWhole(symbol); // (d) regime gate: cut weak memes, keep the core
      }
    }

    // ---- guardrail insurance: never finish short of the trade minimum ---
    let forcedBuyNext = false;
    if (tradable >= 40 && filledTrades < 10 && tradable - lastForcedAt >= ROTATE_EVERY) {
      const held = ranked.filter((r) => state.positions.has(r.symbol) && !selling.has(r.symbol));
      const weakest = held[held.length - 1];
      if (weakest !== undefined) {
        sellWhole(weakest.symbol);
        lastForcedAt = tradable;
        forcedBuyNext = true;
      }
    }

    // ---- entries / adds ---------------------------------------------------
    // Buys spend only cash already in hand; this reply's sells fund next bar.
    const ddFromPeak = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const buysAllowed = ddFromPeak <= DD_BRAKE;
    cashIdleBars = equity > 0 && cash > 0.4 * equity ? cashIdleBars + 1 : 0;
    const idleTooLong = cashIdleBars > 12;
    const wantBuys = rotationBar || buyNextBar || idleTooLong;
    buyNextBar = selling.size > 0 || forcedBuyNext;

    if (buysAllowed && wantBuys && equity > 0) {
      let budget = cash;
      const cashHeavy = cash > 0.3 * equity;
      // Behind a falling SOL trend, recycle only part of the proceeds and
      // let the rest sit in cash: in a down-tape, uninvested beats rotated.
      const solInfo = bySymbol.get('SOL');
      const scale = solInfo !== undefined && solInfo.belowSlow ? DOWNTREND_SCALE : 1;
      for (let i = 0; i < ranked.length && i < RANK_TARGETS.length; i++) {
        if (orders.length >= maxOrders) break;
        const cand = ranked[i]!;
        if (selling.has(cand.symbol) || !present.has(cand.symbol)) continue;
        const qualifies =
          (cand.score > MIN_SCORE && cand.aboveFast) ||
          (i < 2 && cashHeavy && cand.momentum > -0.01) ||
          (idleTooLong && i < 2);
        if (!qualifies) continue;
        const pos = state.positions.get(cand.symbol);
        const current = pos === undefined ? 0 : dollars(state.value(cand.symbol, pos.qty));
        const target = (idleTooLong && i < 2 ? 0.15 : RANK_TARGETS[i]! * scale) * equity;
        const gap = target - current;
        if (gap <= MIN_GAP * equity) continue;
        const amount = Math.min(gap, dollars(state.weightRoom(cand.symbol)), budget);
        if (amount < Math.max(minNotional, 0.005 * equity)) continue;
        budget -= amount;
        orders.push({
          side: 'buy', symbol: cand.symbol, notional_quote_units: units(amount),
          max_slippage_bps: TRADE_SLIP_BPS,
        });
      }
      if (idleTooLong) cashIdleBars = 0;
    }

    return orders;
  },
});
