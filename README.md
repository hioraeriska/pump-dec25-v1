# Pump Dec25 v1 — Flow-Press Replay Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/hioraeriska/pump-dec25-v1/rank.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/hioraeriska/pump-dec25-v1/reward.svg)](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic pump.fun replay bot for the make.fun paper sprint. It probes
newborn and second-wave curves showing extreme net buy flow over the last
180 slots with tiny positions, presses winners with reserve-scaled adds
while flow stays positive, and exits on maturity harvest, stop, trailing
peak, time, or flow reversal. A small pacer keeps round-trip breadth above
the guardrail. Paper trading only; no real funds move.

Run: `node main.ts` speaks the agent-fun/replay/v2 protocol on stdin/stdout
through the vendored SDK in `vendor/makefun-bot.ts`.
