// Two Dollars, One Replay: Paper Bots, Thirty Minutes
// Entry bot for make.fun competition
// u-quick-wren-74-4139-two-dollars-one-replay-4c63010b
//
// Strategy: EARLY MOMENTUM, ONE RIDE (original design, calibrated on the
// kit's 24h dev window: 1,222 mints, Nov 2-3 2026).
//
// Dev-window research behind the numbers (see README.md):
//  - A coin whose price first rises +8% over its creation price goes on to
//    +40% before -10% in ~29-34% of cases vs ~62-69% the other way; the
//    expected value per round trip is about +4.6% gross at TP +40% / SL -10%.
//  - Round-trip costs are ~2.9% of stake (1.25% curve fees per side plus
//    105k lamports tx fees), so the edge survives only with a wide TP and
//    a tight SL, and only on coins with real traction (real SOL reserves
//    >= 1 SOL at entry, so the 1%-of-reserves buy cap still buys >= 0.01 SOL).
//  - Median real reserves at the +8% trigger are ~4.7 SOL, so the buy cap
//    (1% of real reserves) is the binding size limit on most coins; the
//    stake is therefore min(STAKE, cap) and scales up on bigger coins.
//
// Rules:
//  - ENTER once per coin: price >= 1.08x its creation price, >= 3 trades
//    seen, real reserves >= 1 SOL, buy cap >= 0.01 SOL, a free position
//    slot and enough free cash. One buy per coin, never re-entered.
//  - EXIT a held position when its price (virtual quote / virtual token
//    reserves) reaches +40% over its realised fill price (take profit),
//    falls to -10% (stop loss), or 300 trades pass without either (age
//    exit: sell at market, never ride a dead coin to the flatten).
//  - Deterministic: no clock, no environment, no randomness; every
//    decision is a pure function of the batches the harness delivered.
//    Entry prices come from the harness's own fill records.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from "./vendor/makefun-bot.ts";

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 4n; // 0.25 SOL target per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL round-trip floor
const MIN_REAL_RESERVES = LAMPORTS_PER_SOL; // 1 SOL of real traction
const MIN_TRADES = 3;
const ENTRY_RISE_NUM = 108n;
const ENTRY_RISE_DEN = 100n;
const TAKE_PROFIT_NUM = 140n;
const STOP_LOSS_NUM = 90n;
const MAX_AGE_TRADES = 300;
const SLIPPAGE_BPS = 2000;

interface Seen {
  /** Price (quote lamports per token, scaled) at creation / first sight. */
  refNum: bigint;
  refDen: bigint;
  /** Trades seen on this curve. */
  trades: number;
  /** True once a buy was decided for this mint (never re-enter). */
  decided: boolean;
}

interface Held {
  /** Realised fill price, quote lamports per token, as a fraction. */
  entryNum: bigint;
  entryDen: bigint;
  /** Trades seen on this curve when the buy filled. */
  entryTrades: number;
}

const seen = new Map<string, Seen>();
const held = new Map<string, Held>();

function priceOf(state: BotState, mint: string): { num: bigint; den: bigint } | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n) return null;
  return { num: c.virtual_quote_reserves, den: c.virtual_token_reserves };
}

/** a/b >= c/d, cross-multiplied (all positive). */
function gte(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen >= bNum * aDen;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // 1. Fold this batch's fills into our held positions (realised prices).
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      if (f.side === "buy") {
        const tokens = BigInt(f.token_amount);
        const quote = BigInt(f.quote_lamports);
        if (tokens > 0n && quote > 0n) {
          const s = seen.get(f.mint);
          held.set(f.mint, {
            entryNum: quote,
            entryDen: tokens,
            entryTrades: s ? s.trades : 0,
          });
        }
      } else {
        held.delete(f.mint);
      }
    }

    // 2. Track new curves and trade counts from this batch's events.
    for (const e of batch.events) {
      const s = seen.get(e.mint);
      if (e.event === "CreateEvent") {
        if (!s) {
          const den = BigInt(e.virtual_token_reserves);
          const num = BigInt(e.virtual_sol_reserves);
          seen.set(e.mint, {
            refNum: num > 0n ? num : 1n,
            refDen: den > 0n ? den : 1n,
            trades: 0,
            decided: false,
          });
        }
      } else if (e.event === "TradeEvent") {
        if (!s) {
          const p = priceOf(state, e.mint);
          seen.set(e.mint, {
            refNum: p ? p.num : 1n,
            refDen: p ? p.den : 1n,
            trades: 1,
            decided: false,
          });
        } else {
          s.trades += 1;
        }
      }
    }

    // 3. Exits first: TP / SL / age on every held position.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (!pos) {
        held.delete(mint);
        continue;
      }
      const p = priceOf(state, mint);
      const s = seen.get(mint);
      if (!p) continue;
      // price/entry >= 1.40 -> take profit; <= 0.90 -> stop loss.
      const tp = gte(p.num * TAKE_PROFIT_NUM, p.den * 100n, h.entryNum, h.entryDen);
      const sl = !gte(p.num * 100n, p.den * STOP_LOSS_NUM, h.entryNum, h.entryDen);
      const aged = s !== undefined && s.trades - h.entryTrades > MAX_AGE_TRADES;
      if (tp || sl || aged) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const sell: SellInput = {
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        };
        orders.push(sell);
        held.delete(mint);
      }
    }

    // 4. Entries: momentum coins, in batch event order.
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const mint = e.mint;
      const s = seen.get(mint);
      if (!s || s.decided) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        s.decided = true;
        continue;
      }
      if (s.trades < MIN_TRADES) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
      const p = priceOf(state, mint);
      if (!p) continue;
      // price >= 1.08x creation price.
      if (!gte(p.num * 100n, p.den, s.refNum * ENTRY_RISE_NUM, s.refDen * ENTRY_RISE_DEN)) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      const buy: BuyInput = {
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      };
      orders.push(buy);
      s.decided = true;
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
