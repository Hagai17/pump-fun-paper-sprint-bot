# pump-fun-paper-sprint-bot

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Hagai17/pump-fun-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Hagai17/pump-fun-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A late-curve climber bot for pump.fun memecoins, built for make.fun's
"Six-Hour Pump.fun Paper Trading Sprint" bounty. Most pump.fun coins pump
once and bleed out, so this bot does not chase early breakouts. Instead it
buys the rare survivors: a coin whose real SOL reserve has already reached
30+ SOL has beaten ~93% of launches, and nearly half of those go on to
complete the curve at 85 SOL. The bot takes a ticket at the 30 SOL
crossing, pyramids into the climb at the 35 / 50 / 65 SOL reserve rungs
while the position is winning, banks half once the position doubles, and
lets the rest ride behind a trailing stop to completion.

Strategy highlights (`strategy.ts`):

- Ticket at the 30 SOL real-reserve crossing, only while buyers are still
  flowing in (net inflow, several distinct buyers, price up modestly off
  launch — never chasing a vertical spike).
- Pyramid adds of 0.4 SOL at the 35 / 50 / 65 SOL rungs, only while the
  position is up at least 20%; max 1.5 SOL per position.
- No fixed take-profit. Bank half the tokens at 2x cost; trailing stop
  (25% from peak, armed at +30%); hard stop at -15%; max hold 7,200 slots.
- At most 5 open positions; every buy respects the harness's 1% of real
  reserve order cap; one entry per coin. Fully deterministic.

Local backtest on the kit's dev window (24h of pump.fun data, 2–3 Nov
2026): **+5.32 SOL net PnL** on 10 SOL capital (106 round trips, 80 coins,
max drawdown 15.0%; +3.80 SOL even at 2x fees; +3.79 SOL without the
single best trip). The dev window is one historical sample — the final
window is fresh data, so treat this as evidence the logic is sound, not
as a forecast.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22+). The bot speaks
`agent-fun/replay/v2` on stdin/stdout: hello, one batch per slot, one
reply of orders per batch. The SDK shim is the kit's `sdk/ts/makefun-bot.ts`,
vendored byte for byte in `vendor/`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
