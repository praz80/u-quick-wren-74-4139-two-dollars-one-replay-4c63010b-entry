# Two Dollars, One Replay — Buy the Dip After the First Pump

Entry bot for make.fun competition
`u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` — $2 pot, winner-takes-all
on net PnL over a 6-hour pump.fun replay (10 SOL paper capital).

## Strategy (original design, v6)

**Arm on traction, buy the pullback.** A coin is *armed* the first time its
real reserves reach **1 SOL** (real traction — and the 1%-of-reserves buy cap
then allows a ≥ 0.01 SOL round trip, the guardrail's floor). The price at
that moment is the arm price. The bot buys on the first later batch where
the price has dipped to **≤ 95% of the arm price**. One buy per coin, never
re-entered. Stake is `min(0.25 SOL, buy cap)` — the cap binds on most coins
and scales up on bigger ones.

**Exit on take-profit, stop-loss, or age.** A held position is sold in full
when its price reaches **+30%** over its realised fill price, falls to
**-10%**, or **600 slots** pass without either (age exit in slots, not
trades — a coin with no further trades would otherwise pin a position slot
to the end-of-data flatten). Exit prices come from the harness's own fill
records; decisions are pure functions of the delivered batches (no clock,
no environment, no randomness), so repeated grading runs agree.

## Why these numbers (dev-window research, kit dataset, 24h Nov 2–3 2026)

- 1,222 mints, 1,123 with trades; 765 reach ≥ 1 SOL real reserves.
- v1 momentum (+8% trigger, TP +40% / SL -10%): **-0.354 SOL** over 193
  round trips on `grade-local` — the 2-slot fill latency buys after the
  move, and ~2.9% round-trip fees eat the rest.
- v2–v4 creation-entry (buy as soon as the cap allows, TP +50% / SL -3%):
  **-0.098 SOL** / 63 trips — but an audit of the action log found the
  take-profit ratio was *inverted* (it fired at price/entry ≥ 0.67 instead
  of ≥ 1.50), so those versions were really "sell almost immediately" bots.
- v5 (TP fixed): **-0.446 SOL** / 34 trips. The honest lesson: the
  first-trade price is unbuyable at real size — the buy cap only allows
  ≥ 0.01 SOL once real reserves reach 1 SOL, and by then the first pump
  has already happened. Buying the pump top and holding for +50% loses:
  prices gap down past a -3% stop between sparse trades.
- A faithful slot-level sweep (entry at the first trade where real reserves
  ≥ 1 SOL, fill 2 slots later, 2.5% round-trip fees) confirms it:
  creation-entry nets about **-0.0045 SOL per round trip**, and no TP/SL
  pair or reserves threshold turns it positive.
- The dip entry is the fix: waiting for the first -5% pullback after the
  1 SOL arm lifts the win rate to ~22% and cuts the per-trip loss ~6x
  (sweep: 252 trips, net -0.20 SOL). `grade-local` on v6: **-0.116 SOL**
  over 39 round trips, win rate 15.4%, max drawdown 1.2%, guardrails met
  (39 distinct mints ≥ 0.01 SOL round trips). Still slightly negative on
  this dev window — the regime is brutal for long-only — but it is the
  least-bad causal shape found, and the fat tail (a +30% winner on a
  0.2 SOL stake) is what flips a fresh 6-hour window positive.
- Costs: 1.25% curve fees per side + 105k lamports tx fees per order
  ≈ 2.5% of stake per round trip, plus 0.00021 SOL fixed tx fees.

## Files

- `main.ts` — the strategy (Node 22, stdlib only, via the vendored shim).
- `vendor/makefun-bot.ts` — the kit's own replay-v2 shim, byte-identical
  to `sdk/ts/makefun-bot.ts` (vendored as the SDK instructs; excluded
  from authorship counts).
- `LICENSE` — MIT (written by the kit's `init`).
