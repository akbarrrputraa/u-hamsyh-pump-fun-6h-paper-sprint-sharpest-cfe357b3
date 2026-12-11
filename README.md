# u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/akbarrrputraa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/akbarrrputraa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A paper-trading bot for make.fun's [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) bounty: it manages 10 paper SOL across recorded pump.fun bonding-curve events in the `agent-fun/replay/v2` harness. No real wallet, no real transactions, no real money — the harness replays a frozen window and scores net PnL after fees.

Strategy: chasing launch bursts loses to the 2-slot fill latency and ~1.25%-per-side curve fees, so the bot only buys slow, broad accumulation — a liquid curve (20–70 SOL real reserve) that took ≥10 SOL of net inflow over ~13 minutes from ≥10 distinct buyers, without already doubling, still near its window high. It banks +30%, cuts at −20%, exits stale positions after ~20 minutes, holds at most 5 positions at 0.25 SOL each, and enters each coin once. Tiny 0.02 SOL guardrail probes keep the 20-coin round-trip pace if accumulation entries lag. Fully deterministic: no clock, no randomness, no environment reads.

On the kit's dev window (grade-local, process driver) it finished at −0.18 SOL over 39 round trips / 38 coins with guardrails met and 5.4% max drawdown — the least-bad of the families tried (burst momentum, early sniping, completion-riding and dip-buying all graded far worse), since every replayed strategy pays the same latency and fee drag.

## Run it

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout (`hello` → `batch`/`reply` → `done`); grade it with the competition kit's `grade-local`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
