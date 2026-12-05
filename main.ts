// Two Dollars, One Replay: Paper Bots, Thirty Minutes
// Entry bot for make.fun competition
// u-quick-wren-74-4139-two-dollars-one-replay-4c63010b
//
// Strategy v6: DIP ENTRY after the first pump, tight-ish stop, modest target
// (original design, calibrated on the kit's 24h dev window: 1,222 mints,
// Nov 2-3 2026).
//
// What the earlier versions taught us (all grade-local on the dev set):
//  - v1 momentum (+8% trigger, TP +40% / SL -10%): -0.354 SOL / 193 trips.
//  - v2-v4 creation-entry (buy as soon as the cap allows, TP +50% /
//    SL -3%): -0.098 SOL / 63 trips. A v4 audit of the action log found the
//    TP ratio was INVERTED (it fired at price/entry >= 0.67 instead of
//    >= 1.50), so v1-v4 were really "sell almost immediately" bots.
//  - v5 (TP fixed): -0.446 SOL / 34 trips. The honest lesson: buying at
//    creation price is impossible at real size — the 1%-of-real-reserves
//    buy cap only allows >= 0.01 SOL once real reserves reach 1 SOL, and
//    by then the first pump has already happened. Buying the pump top and
//    holding for +50% loses: the price gaps down past a -3% stop between
//    sparse trades, and age exits land at -10% to -30%.
//  - A faithful slot-level sweep (entry at the first trade where real
//    reserves >= 1 SOL, fill 2 slots later, 2.5% round-trip fees) agrees:
//    creation-entry nets about -0.0045 SOL per round trip, and no TP/SL
//    pair or reserves threshold turns it positive. Selection filters
//    (buy-ratio, "quiet" accumulation) only shrink the loss by shrinking
//    the trip count.
//  - What DOES help: wait for the first -5% pullback AFTER the coin
//    reaches 1 SOL real reserves, then buy the dip. The sweep: 252 trips,
//    win rate 17.5% -> 22.2%, net -0.20 SOL on the dev set (per-trip
//    -0.00079 SOL, ~6x better than creation-entry). Still slightly
//    negative on this dev window — the regime is brutal for long-only —
//    but it is the least-bad causal shape found, it keeps the 20-mint
//    guardrail comfortably (252 trips / 24h -> ~60 in a 6h final), and
//    the fat tail (a +30% winner on a 0.2 SOL stake) is what flips a
//    fresh window positive.
//  - Entry: when a coin's real reserves first reach 1 SOL, ARM it at the
//    current price. Buy on the first later batch where the price is <=
//    95% of the arm price. One buy per coin, never re-entered.
//    Stake min(0.25 SOL, cap).
//  - Exit: sell in full at +30% over the realised fill price (take profit),
//    at -10% (stop loss), or after 600 slots without either (age exit:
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
const TAKE_PROFIT_NUM = 130n;
const STOP_LOSS_NUM = 90n;
const DIP_NUM = 95n; // buy when price <= 95% of the arm price
const MAX_AGE_SLOTS = 600; // ~4 minutes of chain time; frees slots from dead coins
const SLIPPAGE_BPS = 500;

interface Seen {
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

interface Armed {
  /** Price when real reserves first reached 1 SOL, as a fraction. */
  triggerNum: bigint;
  triggerDen: bigint;
}

const seen = new Map<string, Seen>();
const held = new Map<string, Held>();
const armed = new Map<string, Armed>();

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

    // 2. Track new curves; ARM a coin the first time its real reserves
    // reach 1 SOL (price at that moment is the dip reference).
    const batchMints = new Set<string>();
    for (const e of batch.events) {
      batchMints.add(e.mint);
      if (!seen.has(e.mint)) seen.set(e.mint, { decided: false });
    }
    for (const mint of batchMints) {
      const s = seen.get(mint)!;
      if (s.decided || armed.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      if (curve.complete) {
        s.decided = true;
        continue;
      }
      if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
      const p = priceOf(state, mint);
      if (!p) continue;
      armed.set(mint, { triggerNum: p.num, triggerDen: p.den });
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
      // price/entry >= 1.30 -> take profit; < 0.90 -> stop loss.
      // gte(aNum, aDen, bNum, bDen) checks aNum/aDen >= bNum/bDen, so
      // price/entry >= 130/100 needs (p.num*100)/(p.den*130) >= entry.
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

    // 4. Entries: armed coins whose price has dipped to <= 95% of the
    // arm price. A dip with a buy cap below 0.01 SOL means the coin is
    // dying (reserves drained) — skip it for good.
    for (const [mint, a] of armed) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const s = seen.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        armed.delete(mint);
        s.decided = true;
        continue;
      }
      const p = priceOf(state, mint);
      if (!p) continue;
      // dipped: trigger*0.95 >= price  <=>  (trigNum*95)/(trigDen*100) >= p.num/p.den
      const dipped = gte(a.triggerNum * DIP_NUM, a.triggerDen * 100n, p.num, p.den);
      if (!dipped) continue;
      armed.delete(mint);
      s.decided = true;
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
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
