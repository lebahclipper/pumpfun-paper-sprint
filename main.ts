// Pump.fun Paper Sprint entry: patient strength, bought only at or below the
// price where the coin first proved itself.
//
// Why this shape (from grading the dev window and studying its tape):
// a coin that first reaches ~20 SOL of real reserve usually does so inside a
// burst of buys, and the price two slots later (when an order decided now
// actually fills) is a median ~11% higher. Chasing that burst is how the
// obvious momentum bots bleed: curve fees are ~1.25% a side, so a chased
// entry starts deep underwater. This bot instead treats the crossing price
// as a limit: it watches the coin for a while after the crossing and only
// sends a buy when the curve is back at or under that price, with almost no
// slippage tolerance, so a fill can never be a chase. Coins that never come
// back are simply skipped; there are always more launches.
//
// Exits are mechanical and quick: take profit, stop loss, a trailing stop
// once a position has been meaningfully green, and a hard time stop, because
// on this tape positions left alone decay. One entry per coin, ever: paying
// the round-trip fees twice on the same coin has never paid in testing.
//
// Sizing is a fraction of the per-reply cap (1% of real reserve) with a hard
// ceiling, so five open positions can never threaten the 50% drawdown bar,
// while every buy is comfortably above the 0.01 SOL round-trip minimum.
//
// Everything is a pure function of the batch stream: no clock, no randomness,
// no I/O. Iteration is over insertion-ordered maps and event order, so the
// two graded executions produce byte-identical action logs.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry: the strength crossing -------------------------------------------
/** Real SOL reserve (lamports) a curve must first reach to be watched. */
const CROSS_REAL = 20n * SOL;
/** After crossing, the curve must still hold at least this much to buy. */
const MIN_REAL_AT_BUY = 12n * SOL;
/** Slots after the crossing during which a pullback buy may be sent. */
const WATCH_SLOTS = 800;
/** Buy only at or below this multiple of the crossing price. */
const PRICE_CAP_MULT = 1.0;
/** Near-zero slippage: a fill worse than the decision price is refused. */
const BUY_SLIPPAGE_BPS = 10;
/** Stake ceilings per coin, and the smallest buy worth sending. */
const MAX_STAKE = 200_000_000n; // 0.20 SOL on a conviction crossing
const BASE_STAKE = 10_000_000n; // 0.01 SOL on an ordinary crossing: bar insurance
const MIN_STAKE = 10_000_000n; // exactly the 0.01 SOL round-trip bar minimum

// --- conviction: which crossings earned size in testing ---------------------
// Two crossing shapes behaved materially better than the average on the dev
// tape: a coin that reaches the line within a few slots of launch (a whale or
// dev buy with real size behind it, not a slow bundle), and a coin that
// grinds up to the line gradually (price up no more than ~40% over the last
// 100 slots) instead of bursting through it. Everything else still gets a
// small stake: the minimum bar needs round trips on 20+ coins, and a
// diversified tail of small positions is cheap insurance for that bar.
const FAST_CROSS_AGE = 5; // slots from create to crossing
const GRIND_MAX_RECENT_RISE = 0.4; // price rise over the lookback, as a fraction
const RECENT_LOOKBACK_SLOTS = 100;

// --- exit --------------------------------------------------------------------
const TAKE_PROFIT = 0.3; // sell all at +30% liquidation value over cost
const STOP_LOSS = 0.18; // sell all at -18%
const TRAIL_ARM = 0.2; // trailing stop arms once value reached cost * 1.20
const TRAIL_GIVEBACK = 0.12; // then sells if value falls 12% from its peak
const MAX_HOLD_SLOTS = 450;
const SELL_SLIPPAGE_BPS = 10_000; // exits always go through; no trapping

interface Watch {
  crossSlot: number;
  crossPrice: number;
  /** Fast or grinding crossing: earns the larger stake. */
  conviction: boolean;
  /** A buy order is in flight or filled; never buy this coin again. */
  committed: boolean;
}

/** Per-coin tape summary, kept only until the coin crosses or goes stale. */
interface CoinTape {
  createdSlot: number | null;
  /** [slot, price] snapshots, one per trade, trimmed to the lookback. */
  snapshots: [number, number][];
}

interface Held {
  entrySlot: number;
  peakValue: number; // lamports, liquidation estimate
}

const watches = new Map<string, Watch>();
const held = new Map<string, Held>();
const seenComplete = new Set<string>();
const tapes = new Map<string, CoinTape>();

function tapeFor(mint: string): CoinTape {
  let t = tapes.get(mint);
  if (!t) {
    t = { createdSlot: null, snapshots: [] };
    tapes.set(mint, t);
  }
  return t;
}

/** Price rise over the lookback ending at the crossing trade. */
function recentRise(tape: CoinTape, crossSlot: number, crossPrice: number): number {
  const target = crossSlot - RECENT_LOOKBACK_SLOTS;
  let base: number | null = null;
  for (const [s, p] of tape.snapshots) {
    if (s <= target) base = p;
    else break;
  }
  if (base === null || base <= 0) return Number.POSITIVE_INFINITY;
  return crossPrice / base - 1;
}

/** Curve price in lamports per raw token unit, as a float ratio. */
function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** What selling every held token right now would net, fees included. */
function liquidationValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  const gross = (vq * t) / (vt + t);
  return gross * 0.9875; // protocol + creator curve fees
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Learn from this batch's events before deciding anything.
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        seenComplete.add(e.mint);
        watches.delete(e.mint);
        tapes.delete(e.mint);
        continue;
      }
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint).createdSlot = slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      const tape = tapeFor(e.mint);
      const tradePrice =
        Number(BigInt(e.virtual_quote_reserves)) /
        Number(BigInt(e.virtual_token_reserves));
      tape.snapshots.push([slot, tradePrice]);
      while (
        tape.snapshots.length > 2 &&
        tape.snapshots[1][0] <= slot - RECENT_LOOKBACK_SLOTS
      ) {
        tape.snapshots.shift();
      }
      // The crossing price is the price of the trade that first took the real
      // reserve over the line, read from that event's own post-trade reserves.
      // Using the batch-end curve instead would let a burst that continues
      // inside the same slot raise the limit, which is exactly the chase this
      // strategy exists to avoid.
      if (!watches.has(e.mint) && BigInt(e.real_quote_reserves) >= CROSS_REAL) {
        const age =
          tape.createdSlot === null ? Number.POSITIVE_INFINITY : slot - tape.createdSlot;
        const conviction =
          age <= FAST_CROSS_AGE ||
          recentRise(tape, slot, tradePrice) <= GRIND_MAX_RECENT_RISE;
        watches.set(e.mint, {
          crossSlot: slot,
          crossPrice: tradePrice,
          conviction,
          committed: false,
        });
      }
    }
    // A rejected buy frees the coin to be tried again inside its watch window;
    // a filled buy marks it held. Fills arrive in later batches.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (!held.has(f.mint)) held.set(f.mint, { entrySlot: f.slot, peakValue: 0 });
        const w = watches.get(f.mint);
        if (w) w.committed = true;
      } else if (f.side === 'buy' && f.status !== 'filled') {
        const w = watches.get(f.mint);
        if (w && !state.positions.has(f.mint)) w.committed = false;
      }
    }

    // --- exits first: freeing a position slot matters more than a new buy ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || seenComplete.has(mint)) continue;
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, peakValue: 0 };
        held.set(mint, h);
      }
      const value = liquidationValue(state, mint, pos.token_amount);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports);
      const ret = cost > 0 ? value / cost - 1 : 0;
      const age = slot - h.entrySlot;
      const trailing =
        h.peakValue >= cost * (1 + TRAIL_ARM) &&
        value <= h.peakValue * (1 - TRAIL_GIVEBACK);
      if (ret >= TAKE_PROFIT || ret <= -STOP_LOSS || age >= MAX_HOLD_SLOTS || trailing) {
        // Do not double-sell while a sell is already in flight.
        let sellPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
        }
        if (!sellPending && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }
    }
    // Forget positions that are gone.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- entries: pullbacks to the crossing price, strongest first ----------
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const candidates: { mint: string; real: bigint; conviction: boolean }[] = [];
    for (const [mint, w] of watches) {
      if (w.committed || state.positions.has(mint)) continue;
      if (slot - w.crossSlot > WATCH_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_AT_BUY) continue;
      if (priceOf(state, mint) > w.crossPrice * PRICE_CAP_MULT) continue;
      candidates.push({ mint, real: curve.real_quote_reserves, conviction: w.conviction });
    }
    // Deterministic order: conviction first, then largest real reserve, then mint.
    candidates.sort((a, b) => {
      if (a.conviction !== b.conviction) return a.conviction ? -1 : 1;
      if (a.real !== b.real) return a.real > b.real ? -1 : 1;
      return a.mint < b.mint ? -1 : 1;
    });
    for (const { mint, conviction } of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      const wanted = conviction ? MAX_STAKE : BASE_STAKE;
      const stake = cap < wanted ? cap : wanted;
      if (stake < MIN_STAKE) continue;
      if (freeCash < stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const w = watches.get(mint);
      if (w) w.committed = true;
      freeCash -= stake + txFee;
      slotsFree -= 1;
    }

    // Prune stale watches so the map stays small over a long replay.
    if (batch.seq % 512 === 0) {
      for (const [mint, w] of watches) {
        if (!w.committed && slot - w.crossSlot > WATCH_SLOTS) watches.delete(mint);
      }
    }
    return orders;
  },
});
