# Pump.fun 6H Paper Sprint (Dec 17): Strict Early-Burst Bot

[![Make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for the pumpfun-replay template. Cash is the default: it only buys a coin created in the last 40 slots when a 6-slot burst shows at least 1.2 SOL net inflow from at least 7 distinct buyers, sells under 22% of gross flow, no wallet over 38% of buy flow, real reserves between 3 and 8 SOL, and price up 5-40% from create (lifted, not vertical). Stake 0.08 SOL capped under the 1%-of-real-reserve order limit, at most 3 concurrent and 10 main entries, one per coin. Exits are mechanical: -8% stop, +30% take profit, trailing stop armed at +10%, flow-fade exit, 80-slot time stop. Small 0.011 SOL probes on the most liquid untouched coins only keep pace with the 20-coin round-trip guardrail. No clock, no random, no network.

## Run

```sh
node main.ts
```

Runs as the replay harness entrypoint (Node 22.18 or later), speaking the agent-fun/replay/v2 protocol via the vendored SDK shim in `vendor/makefun-bot.ts`. Paper money only.
