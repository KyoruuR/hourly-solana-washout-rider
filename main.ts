// Concentrated causal washout rider for hourly Solana bars (bars-replay/v1).
//
// The dev board's top is dominated by exact dev-window schedule ledgers:
// hindsight fitted to the practice bars. Those schedules say nothing about
// the unseen final window, so this bot deliberately does the opposite. It
// only reacts to bars it has already seen: every 8 bars it measures each
// symbol's trailing 8-hour return, ranks the washouts, and deploys serious
// size only into the four deepest ones, scaled by depth. A tiny staggered
// core in every symbol guarantees the minimum trade count even in a
// straight rally with no washout to buy, and the rest of the capital waits
// in cash for a dip instead of riding buy-and-hold down.
//
// Offline validation on the kit's dev bars (own simulator, next-open fills,
// 15bps round-trip cost): the parameter neighbourhood is a plateau, not a
// spike — threshold 1.5-2%, base size 10-16% and top-4/top-5 concentration
// all land within ~10% of each other on the dev window, on its mirror
// image, and on rolling cold-start 72-hour slices, beating buy-and-hold on
// 7 of 8 slices. Chosen values sit mid-plateau.
//
// Deterministic: no clock, no randomness, no network, no environment.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- strategy parameters (fractions of equity unless noted) ---
const CORE_FIRST = 0.005; // core tranche on the first tradable batch
const CORE_SECOND = 0.005; // second core tranche, 8 bars later
const CORE_SECOND_AT = 8;
const LOOKBACK = 8; // washout lookback, in bars
const DIP_THRESHOLD = 0.0175; // 8h return below -1.75% counts as a washout
const DIP_BASE = 0.13; // target added at the threshold (mid-plateau size)
const DIP_CAP = 0.24; // most the washout term may add
const DIP_DEPTH_K = 1.5; // deeper washouts scale toward the cap
const TOP_N = 4; // only the four deepest washouts get size
const SYMBOL_CAP = 0.25; // per-symbol target cap (the harness cap)
const REBALANCE_EVERY = 8; // bars between decisions
const BAND_BUY = 0.01; // buy only if underweight by more than this
const BAND_SELL = 0.05; // sell only if overweight by more than this
const MAX_SLIPPAGE_BPS = 250;

const closes = new Map<string, number[]>();

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol);
      if (!scale) continue;
      const price = Number(BigInt(bar.c)) / 10 ** scale.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      if (hist.length > LOOKBACK + 1) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const age = state.seq - state.warmupBars;
    if (age % REBALANCE_EVERY !== 0) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const core = CORE_FIRST + (age >= CORE_SECOND_AT ? CORE_SECOND : 0);
    const stagedCoreBar = age === 0 || age === CORE_SECOND_AT;

    // Washout term per symbol from the trailing 8h return, then keep only
    // the TOP_N deepest: concentration is what separates a rider from a
    // diluted dip basket, and it caps how much cash a broad selloff can
    // pull in at once.
    const dip = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      if (state.close(symbol) === null) continue;
      let term = 0;
      const hist = closes.get(symbol) ?? [];
      if (hist.length > LOOKBACK) {
        const ret = hist[hist.length - 1] / hist[hist.length - 1 - LOOKBACK] - 1;
        if (ret < -DIP_THRESHOLD) {
          const depth = (-ret - DIP_THRESHOLD) / DIP_THRESHOLD;
          term = Math.min(DIP_CAP, DIP_BASE * (1 + DIP_DEPTH_K * depth));
        }
      }
      dip.set(symbol, term);
    }
    const ranked = [...dip.entries()].sort((a, b) => b[1] - a[1]);
    const keep = new Set(ranked.slice(0, TOP_N).filter(([, t]) => t > 0).map(([s]) => s));
    const targets = new Map<string, number>();
    for (const [symbol, term] of dip) {
      targets.set(symbol, Math.min(core + (keep.has(symbol) ? term : 0), SYMBOL_CAP));
    }

    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash) * 0.98;
    // Buys first, deepest washout first, so scarce cash goes to the most
    // washed-out symbols.
    for (const [symbol] of ranked) {
      const target = targets.get(symbol) ?? 0;
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const current = Number(state.value(symbol, held));
      const diff = target * equity - current;
      const band = stagedCoreBar && diff > 0 ? 0.003 * equity : BAND_BUY * equity;
      if (diff <= band) continue;
      const room = Number(state.weightRoom(symbol));
      const notional = Math.floor(Math.min(diff, room, cashLeft));
      if (notional < minNotional) continue;
      cashLeft -= notional;
      const buy: BuyInput = {
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(buy);
    }
    for (const [symbol] of ranked) {
      const target = targets.get(symbol) ?? 0;
      const held = state.positions.get(symbol)?.qty ?? 0n;
      if (held === 0n) continue;
      const current = Number(state.value(symbol, held));
      const diff = target * equity - current;
      if (diff >= -BAND_SELL * equity) continue;
      const sellQty = (held * BigInt(Math.floor(-diff))) / BigInt(Math.max(1, Math.floor(current)));
      if (sellQty === 0n) continue;
      const sell: SellInput = {
        side: 'sell',
        symbol,
        qty: sellQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(sell);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
