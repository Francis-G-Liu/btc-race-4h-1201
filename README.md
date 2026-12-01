# btc-race-4h-1201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Francis-G-Liu/btc-race-4h-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Francis-G-Liu/btc-race-4h-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-sleeve cbBTC scalp bot for the make.fun 4-hour race on 1-minute bars. A core lot buys decline-exhaustion dips (EMA30 slope fading inside [-18, -2] bps, close at least 14 bps under EMA30 with the EMA10 deviation recovering; deeper 28+ bps dips enter at larger size), sized by equity fraction and capped so its own price impact stays near 12 bps, and exits on a trailing take-profit, a -100 bps stop, or time stops. A separate 100 USDC pace lot trades EMA4/EMA11 micro-trend signals only when the fill count falls behind pace, keeping the entry above the 20-trade guardrail at minimal cost. All indicator math is BigInt fixed point with no clock, network or randomness, so runs are byte-identical.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=weyfgvzj&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
