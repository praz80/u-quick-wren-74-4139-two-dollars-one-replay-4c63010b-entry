# Two Dollars, One Replay — Early Momentum, One Ride

Entry bot for make.fun competition
`u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` — $2 pot, winner-takes-all
on net PnL over a 6-hour pump.fun replay (10 SOL paper capital).

## Strategy (original design)

**Enter once per coin, on early momentum.** A coin becomes a candidate at its
`CreateEvent`; it is bought when its price first reaches **+8% over its
creation price**, with at least 3 trades seen and at least **1 SOL of real
reserves** (real traction, and the 1%-of-reserves buy cap still buys
≥ 0.01 SOL, the guardrail's round-trip floor). One buy per coin, never
re-entered. Stake is `min(0.25 SOL, buy cap)` — the cap binds on most coins
(median ~0.047 SOL at the trigger) and scales up on bigger ones.

**Exit on take-profit, stop-loss, or age.** A held position is sold in full
when its price reaches **+40%** over its realised fill price, falls to
**-10%**, or **300 trades** pass without either (age exit — never ride a
dead coin to the end-of-data flatten). Exit prices come from the harness's
own fill records; decisions are pure functions of the delivered batches
(no clock, no environment, no randomness), so the two grading runs agree
byte for byte.

## Why these numbers (dev-window research, kit dataset, 24h Nov 2–3 2026)

- 1,222 mints, 1,123 with trades; median max rise in the first 100 trades
  is +61% — coins move fast, but most give it back (median price at trade
  100 is 0.94x the first trade).
- Entering at the first +8% print (2 trades of latency applied) and
  exiting at TP/SL over the next 200 trades: TP +40% / SL -10% gives
  ~29–34% TP vs ~62–69% SL, expected value ≈ **+4.6% gross per round
  trip**. Tighter SLs and wider TPs scored best in the sweep; TP +30% /
  SL -15% is worse (+3.8%).
- Costs: 1.25% curve fees per side + 105k lamports tx fees per order
  ≈ 2.9% of a 0.05 SOL stake per round trip — the edge survives only
  with the wide-TP / tight-SL shape above.
- Real reserves at the +8% trigger: median 4.7 SOL (p10 2.3, p90 10.1),
  so 94% of triggers already clear the 1 SOL traction floor.

## Files

- `main.ts` — the strategy (Node 22, stdlib only, via the vendored shim).
- `vendor/makefun-bot.ts` — the kit's own replay-v2 shim, byte-identical
  to `sdk/ts/makefun-bot.ts` (vendored as the SDK instructs; excluded
  from authorship counts).
- `LICENSE` — MIT (written by the kit's `init`).
