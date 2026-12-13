# Pump.fun Paper Sprint — Selective Momentum

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shieui/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shieui/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the [make.fun](https://make.fun) Pump.fun Paper
Sprint: 10 paper SOL, six hours of replayed pump.fun chain data, ranked on
net PnL after fees, and it must finish above holding cash.

## Strategy

Most fresh curves die quietly, and the moment one first looks strong is
usually the top of its first burst — so the bot never snipes a create and
never buys on first sight. The main tier waits for confirmation inside the
first minutes of a coin's life (many distinct buyers, buy volume far above
sell volume, the real SOL reserve still climbing, the creator not selling,
a confirmed but not vertical price rise) and then requires the coin to
still pass the same test 50 slots later; only those survivors get a real
stake, sized to the per-order reserve cap with a hard ceiling. Survivors
are rare and the guardrails want round trips on at least twenty coins, so
a breadth tier trades the minimum useful size on a looser version of the
same test until enough distinct coins are banked. A sold coin is never
re-entered.

Exits are fast and mechanical: take-profit, a trailing exit once a trade is
well in profit, a tight stop-loss, a time stop for coins that go quiet, and
a hard maximum hold. Equity is marked every batch; new buys stop after a
small drawdown and everything is flattened well before the 50% drawdown
guardrail could be threatened.

The entrypoint is `main.ts` (Node 22+, no dependencies); `vendor/makefun-bot.ts`
is the kit's replay-protocol shim, copied unchanged. The bot is fully
deterministic: no clock, no environment, no randomness, no network.
