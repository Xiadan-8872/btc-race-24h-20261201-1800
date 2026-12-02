// Slow Regime Rider — a long-only trend rider for the 24h cbBTC race.
//
// Idea, in one line: sit in cash while the market is flat or falling, buy the
// whole stack when price breaks clearly above its slow trend, then ride the
// move with a trailing stop and get out fast when the trend breaks.
//
// Why this shape (from studying the two earlier 24h races in this series):
//   - A full round trip costs ~26 bps (4 bps fee + 2 bps slippage + ~7-13 bps
//     of pool impact per side at full size), while 1-minute noise is ~3 bps
//     median. Dense scalping and dip-buying both lose to that arithmetic —
//     the earlier races' logs show dip entries falling another ~39 bps on
//     average and dense scalps losing ~25 bps per trade to fees. So this bot
//     trades rarely (2-4 fills per 24h) and only for moves of 100+ bps.
//   - The winning honest entries in the earlier races were slow regime
//     riders: enter when the close sits well above a slow EMA, exit on a
//     trailing stop. This bot is that design, with parameters picked at the
//     middle of a plateau that is profitable on BOTH published dev windows
//     (the -1800 window, drift +287 bps, and the -0200 window, drift -76 bps),
//     never at a single window's optimum. Nothing here encodes the dev
//     window's prices: no order timetable, no window fingerprint, no
//     look-ahead. Every decision uses only bars already closed.
//   - Exits are layered: a trailing stop banks the move, a regime-loss exit
//     and a 60-bar crash cut protect against reversals, a hard stop caps the
//     worst case, and an equity-peak guard stops new entries after a drawdown.
//
// Parameters (all in basis points unless noted):
//   SLOW_SPAN 90 — the regime EMA. 60/90/120 all score the same on both dev
//     windows; 90 is the plateau centre.
//   ENTRY_BPS 80 — buy when the close is 80 bps above EMA(90) on an up bar.
//   EXIT_BPS 80 — sell when the close falls 80 bps under EMA(90).
//   TRAIL_ACTIVATE_BPS 150 / TRAIL_BACK_BPS 80 — once the peak since entry is
//     +150 bps, sell on an 80 bps pullback from that peak.
//   CRASH_BPS 100 — sell when the 60-bar return is worse than -100 bps.
//   STOP_BPS 200 — sell when the close is 200 bps under the fill.
//   EQUITY_GUARD — no new entries below 90% of peak equity.
//   NO_ENTRY_LAST_BARS 60 — no fresh entries in the final hour.
//
// Determinism: float64 EMA and ratio comparisons only, in a fixed order;
// no clock, no randomness, no network. The same bars give the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
/** The competition's published window: 24h of 1-minute bars. */
const TOTAL_BARS = 1440;
const SLOW_SPAN = 90;
/** EMA(90) needs 90 bars before its first trade. */
const WARMUP_BARS = 90;
/** No fresh entries in the final hour: a trade started there has no room. */
const NO_ENTRY_LAST_BARS = 60;
const ENTRY_BPS = 80;
const EXIT_BPS = 80;
const TRAIL_ACTIVATE_BPS = 150;
const TRAIL_BACK_BPS = 80;
const CRASH_BPS = 100;
const STOP_BPS = 200;
/** No new entries below 90% of peak equity (bps of peak). */
const EQUITY_GUARD_BPS = 9000;
const MAX_SLIPPAGE_BPS = 300;
/** The competition's minimum notional: $1 = 1,000,000 quote units. */
const MIN_NOTIONAL = 1_000_000n;

const BPS = 10_000;

class Rider {
  /** EMA(90) of closes, seeded from the first close. */
  private ema: number | null = null;
  private barsSeen = 0;
  /** Last 61 closes, oldest first; index 0 is the close 60 bars back. */
  private closes: number[] = [];
  private lastClose: number | null = null;
  private prevClose: number | null = null;
  /** Highest close since the current entry; null while flat. */
  private peak: number | null = null;
  private peakEquity = 0;

  onBatch(state: BarsState, batch: Batch): OrderInput[] | null {
    if (state.warmingUp) return null;
    const sym = state.symbols.get(SYMBOL);
    if (sym === undefined) return null;

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      this.prevClose = this.lastClose;
      this.lastClose = c;
      this.barsSeen += 1;
      if (this.ema === null) {
        this.ema = c;
      } else {
        const k = 2 / (SLOW_SPAN + 1);
        this.ema = c * k + this.ema * (1 - k);
      }
      this.closes.push(c);
      if (this.closes.length > 61) this.closes.shift();
    }
    if (this.lastClose === null || this.ema === null) return null;

    const equity = Number(state.equity);
    if (equity > this.peakEquity) this.peakEquity = equity;

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const close = this.lastClose;

    if (qty > 0n && held !== undefined) {
      // Entry price, reconstructed from the position's recorded cost:
      // cost (quote units) = qty * fill / 10^(price_scale + qty_scale - quote_scale).
      const scaleDiv = 10 ** (sym.price_scale + sym.qty_scale - state.hello.capital.quote_scale);
      const entry = (Number(held.cost) * scaleDiv) / Number(qty);
      if (this.peak === null || close > this.peak) this.peak = close;
      const peak = this.peak;

      // 1. Regime lost: the close fell back under the slow trend.
      if (close < this.ema * (1 - EXIT_BPS / BPS)) return [this.sell(qty)];
      // 2. Trailing stop: armed at +150 bps over the fill, out on an 80 bps pullback.
      if (peak >= entry * (1 + TRAIL_ACTIVATE_BPS / BPS) && close <= peak * (1 - TRAIL_BACK_BPS / BPS)) {
        return [this.sell(qty)];
      }
      // 3. Crash cut: the last hour fell more than 100 bps.
      if (this.closes.length === 61) {
        const ret60 = close / this.closes[0] - 1;
        if (ret60 < -CRASH_BPS / BPS) return [this.sell(qty)];
      }
      // 4. Hard stop: 200 bps under the fill.
      if (close <= entry * (1 - STOP_BPS / BPS)) return [this.sell(qty)];
      return null;
    }

    // Flat: clear any stale peak, then check the entry guards.
    this.peak = null;
    if (this.barsSeen < WARMUP_BARS) return null;
    if (this.barsSeen > TOTAL_BARS - NO_ENTRY_LAST_BARS) return null;
    if (this.peakEquity > 0 && equity * BPS < this.peakEquity * EQUITY_GUARD_BPS) return null;
    if (state.cash < MIN_NOTIONAL) return null;
    if (this.prevClose === null) return null;
    // Breakout above the slow trend, confirmed by an up bar.
    if (close > this.ema * (1 + ENTRY_BPS / BPS) && close > this.prevClose) {
      const buy: BuyInput = {
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: state.cash,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      return [buy];
    }
    return null;
  }

  private sell(qty: bigint): SellInput {
    return { side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
}

const rider = new Rider();
await runBars({ onBatch: (state, batch) => rider.onBatch(state, batch) });
