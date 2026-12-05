// Two Dollars, One Replay: Paper Bots, Thirty Minutes
// Entry bot for make.fun competition
// u-quick-wren-74-4139-two-dollars-one-replay-4c63010b
//
// Strategy v2: EARLY ENTRY, TIGHT STOP, WIDE TARGET (original design,
// calibrated on the kit's 24h dev window: 1,222 mints, Nov 2-3 2026).
//
// What v1 taught us (grade-local on the dev set): a momentum trigger
// (+8% over creation, TP +40% / SL -10%) loses -0.354 SOL over 193 round
// trips — the 2-slot fill latency means the bot buys after the move, and
// the round-trip fees (~2.9% of stake) eat the rest. Slot-level sweeps of
// the dev data confirmed it: every momentum shape is net-negative after
// fees, and buy-the-dip is worse (dips keep dipping).
//
// What survives the sweep: buy at creation, as soon as the buy cap allows
// a >= 0.01 SOL round trip, with a TIGHT stop and a WIDE target —
// TP +50% / SL -3% / age 100 trades nets about +1.3% per round trip
// after fees on the dev set (win rate only ~14%, but 77 of 573 coins gain
// >= +50%: the payoff is in the tail). The tight stop is the whole edge:
// it cuts the slow bleed that kills every other shape, while the wide
// target keeps the runners that pay for the losers.
//  - Entry: first batch where the 1%-of-real-reserves buy cap reaches
//    0.01 SOL (real reserves >= 1 SOL), one buy per coin, never re-entered.
//    Stake min(0.25 SOL, cap).
//  - Exit: sell in full at +50% over the realised fill price (take profit),
//    at -3% (stop loss), or after 600 slots without either (age exit:
//    slots, not trades — a coin with no further trades would otherwise
//    pin a position slot to the end-of-data flatten).
//  - Slippage 500 bps both sides: a fill more than 5% worse than the
//    decision price is refused instead of chased.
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
const TAKE_PROFIT_NUM = 150n;
const STOP_LOSS_NUM = 97n;
const MAX_AGE_SLOTS = 600; // ~4 minutes of chain time; frees slots from dead coins
const SLIPPAGE_BPS = 500;

interface Seen {
  /** Trades seen on this curve. */
  trades: number;
  /** True once a buy was decided for this mint (never re-enter). */
  decided: boolean;
}

interface Held {
  /** Realised fill price, quote lamports per token, as a fraction. */
  entryNum: bigint;
  entryDen: bigint;
  /** Slot of the batch the buy filled on. */
  entrySlot: number;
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
          held.set(f.mint, {
            entryNum: quote,
            entryDen: tokens,
            entrySlot: f.slot,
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
        if (!s) seen.set(e.mint, { trades: 0, decided: false });
      } else if (e.event === "TradeEvent") {
        if (!s) {
          seen.set(e.mint, { trades: 1, decided: false });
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
      if (!p) continue;
      // price/entry >= 1.50 -> take profit; < 0.97 -> stop loss.
      // gte(aNum, aDen, bNum, bDen) checks aNum/aDen >= bNum/bDen, so
      // price/entry >= 150/100 needs aNum = price*100, aDen = 150*entryDen
      // form: (p.num*100)/(p.den*150) >= entryNum/entryDen.
      const tp = gte(p.num * 100n, p.den * TAKE_PROFIT_NUM, h.entryNum, h.entryDen);
      const sl = !gte(p.num * 100n, p.den * STOP_LOSS_NUM, h.entryNum, h.entryDen);
      // Age is slots, not trades: a coin with no further trades never ages
      // in trade count, and a dead position would pin a slot to the flatten.
      const aged = state.slot - h.entrySlot > MAX_AGE_SLOTS;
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

    // 4. Entries: every fresh coin, as soon as the buy cap allows a real
    // round trip, in batch event order.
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
      if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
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
