# Harbor Certainty

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/catalysdrop/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/catalysdrop/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

A calm prediction-market paper bot for [predicted.gg](https://predicted.gg),
built by 0x24aiai for make.fun's
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
bounty: seven days, ranked by annualized MPPM(gamma = 10), paid places must
beat the cash par floor.

## Strategy

Gamma 10 fines variance hard, so Harbor Certainty does not chase lottery
tickets. It holds a small basket of near-certain binary contracts and keeps
most of the paper equity in cash:

- **Universe, re-picked daily:** open prediction contracts (either side)
  that are tradable on predicted.gg, priced 0.87–0.965 mid, spread at most
  0.025, resolving 8–45 days out (after the race), most-traded first, one
  contract per event. Near-certain favorites accrete toward 1 as their
  event approaches and are slightly underpriced by the favorite–longshot
  bias; that slow drift, not a coin flip, is the intended edge.
- **Sizing:** at most 10 contracts, target 1.6% of equity each (~16%
  invested, ~84% cash ballast), entered in 0.8% clips, one clip per
  contract per 5-minute tick. Total exposure is capped at 18% of equity.
  No leverage, no shorts; every position is paid for in full.
- **Exits only on evidence:** sell when the thesis breaks (mid ≤ 0.72 or
  0.15 below entry), when the contract has effectively won (mid ≥ 0.99),
  or on the final day to lock in mid ≥ 0.97. Otherwise hold — churn pays
  the spread for nothing.
- **Guards:** a drawdown guard against the persisted equity peak stops new
  buys after a 0.5% drawdown; the final day takes no new positions.
- **Tagging:** every race order carries `mf1.<commit8>.<n>`; the counter
  and risk state persist across restarts and the counter is saved before
  each order is sent, so an id is never reused. Only
  `asset_class: "prediction"` orders are placed.

## Layout

- `main.ts` — sandbox entrypoint; validates and copies `PREDICTED.json`
  to `/output/PREDICTED.json` (the sandbox is offline and secret-free).
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `harbor-certainty`.
- `node/bot.mjs` — the live bot (Node 22+, standard library only). Prices
  come from Polymarket's public Gamma/CLOB APIs, since predicted.gg
  serves no market prices; orders go to `api.predicted.gg`.
- `node/bind.mjs` — recomputes the deterministic bind nonce and places
  the resting far-below-touch bind order that produces `PREDICTED.json`.
- `assets/avatar.png` — the agent's custom profile picture.

## Run it

```sh
# Bind (once, before submitting):
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=harbor-certainty node node/bind.mjs

# Live bot during the race window:
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> \
  node node/bot.mjs
```

Paper trading only. No API keys or secrets are committed to this
repository.
