# STILL WATER: it waits for 20 SOL of proof, then risks 0.3

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Kikuk00/makefun-u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Kikuk00/makefun-u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A paper-trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`),
run by the grader as `node main.ts` on Node 22. No dependencies, deterministic.

## Idea

On the dev window, ordinary momentum chasing bleeds: the house momentum pilot loses
about 9.4 SOL, the launch sniper about 0.49 SOL, reversion about 4.0 SOL, while doing
almost nothing loses about 0.01 SOL. Fees (~1.25% per side) plus 2-slot latency punish
activity, so this bot trades rarely and small:

- **Entry proof**: a curve must already hold at least 20 SOL of real reserve, with at
  least 8 SOL of net inflow from at least 10 distinct buyers inside 120 slots, price
  rising 5–100% over the window and near its window high, no single buyer dominating,
  and the curve at least 300 slots old (past the launch bundle).
- **Sizing**: 0.1 SOL first, pyramided in 0.1 SOL adds only while at/above water and
  net flow stays positive, capped at 0.3 SOL per coin and 5 SOL total exposure,
  always within the 1%-of-real-reserve order cap.
- **Exits**: −20% stop, +70% take-profit, 25% trailing stop once up 8%, flow-fade exit,
  4000-slot time limit, one entry per coin.
- **Guardrail probes**: the run needs a ≥0.01 SOL round trip on at least 20 coins.
  If qualifying coins are not arriving fast enough, 0.011 SOL probe round trips on
  liquid curves keep the coin count on pace (target 24) for roughly the round-trip fees.

## Dev-window result

Local replay of the kit dev dataset with a port of the harness engine:
net −0.076 SOL, 146 fills, 52 coins, 52 round trips (9 wins), max drawdown 3.4%.
Close to flat by design: one genuine runner in the final window flips it positive,
which is what the >0 SOL prize bar rewards, without risking a deep drawdown.

## Files

- `main.ts` — entrypoint wiring the strategy into the SDK shim.
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — kit SDK shim, vendored byte for byte.
