# TradingBot

[![CI](https://github.com/renhotsai/tradingbot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/renhotsai/tradingbot/actions/workflows/ci.yml)
[![Deploy scheduler](https://github.com/renhotsai/tradingbot/actions/workflows/deploy-scheduler.yml/badge.svg?branch=main)](https://github.com/renhotsai/tradingbot/actions/workflows/deploy-scheduler.yml)

A serverless, multi-strategy trading bot for [Alpaca](https://alpaca.markets)
(paper trading) with a live monitoring dashboard. It runs unattended on free
tiers only: Vercel, Neon Postgres, Cloudflare Workers and GitHub Actions.

**Live dashboard:** [trading-bot-weld-phi.vercel.app](https://trading-bot-weld-phi.vercel.app)

![Dashboard](docs/images/dashboard.png)

> ⚠️ Paper trading only. The bot places real orders on whatever Alpaca account
> you point it at, and nothing here is financial advice.

**Stack:** TypeScript, Next.js (App Router), Drizzle ORM, Postgres (Neon),
Cloudflare Workers, Recharts, Vitest, GitHub Actions.

## Architecture

```mermaid
flowchart LR
    subgraph CF[Cloudflare Worker]
        cron["cron, every minute<br/>tick: every min in NYSE hours,<br/>every 15 min otherwise"]
        health["health check, every 15 min"]
    end

    subgraph Vercel[Vercel: Next.js]
        tick["GET /api/cron/tick<br/>bearer auth + DB lock"]
        engine["engine phases:<br/>1. reconcile pending orders<br/>2. adopt untracked positions<br/>3. hard / trailing stops<br/>4. signals on newly closed bars<br/>5. equity + daily P&L"]
        dash["dashboard + JSON / CSV APIs<br/>(read-only)"]
    end

    alpaca[(Alpaca<br/>paper account)]
    db[(Neon Postgres)]
    gh[GitHub Issues<br/>label: bot-down]

    cron --> tick --> engine
    engine <--> alpaca
    engine <--> db
    dash --> db
    health -- "GET /api/status" --> dash
    health -- "open / close issue" --> gh
```

Vercel functions are stateless, so there is no long-running loop. The whole
bot cycle is one HTTP request: the Worker calls `/api/cron/tick`, the route
takes a lock in Postgres, and the engine runs its phases against Alpaca and
the database. Each instrument only acts when a new bar of its timeframe has
closed, so ticks are idempotent per bar. The dashboard only reads the
database and never sends orders.

## Design trade-offs

### 1. Free tiers only

**Problem:** a trading bot needs a scheduler, compute, a database and
monitoring, and this is a personal project that should cost nothing.
**Choice:** Vercel Hobby for the app, Neon's free Postgres, a Cloudflare
Worker for scheduling and GitHub Issues for alerts.
**Gave up:** a long-running process (every tick re-reads state from the DB),
Vercel's per-minute cron (Pro only), and headroom: Neon's compute budget
shapes the tick schedule (see 4).

### 2. A database lock instead of a queue

**Problem:** two ticks can overlap (a slow tick plus a retry, or a duplicate
cron fire) and place the same order twice.
**Choice:** a single lock row with a 55-second expiry and an owner token,
taken with one conditional `UPDATE`. Only the tick that holds the token can
release it, so a late tick can't free a lock a newer tick now owns
([#19](https://github.com/renhotsai/tradingbot/pull/19)).
**Gave up:** queued work and retries. An overlapping tick is skipped, not
deferred, which is fine because the next minute's tick does the same job.
No extra infrastructure needed.

### 3. A pending-order log for crash safety

**Problem:** the database and the broker are two systems updated separately.
A function can time out between "order submitted" and "position recorded",
leaving a real position the bot doesn't know about.
**Choice:** write a `pending_orders` row (with Alpaca's `client_order_id`)
before submitting. Positions and trades are written only once the fill is
confirmed, now or on a later tick. Every tick also adopts any Alpaca position
the DB has no record of and puts it under the same stops
([#6](https://github.com/renhotsai/tradingbot/pull/6)). A symbol with a
pending order is blocked for the rest of the tick so it can't be closed twice
([#18](https://github.com/renhotsai/tradingbot/pull/18)).
**Gave up:** simplicity. The engine has to treat the broker as the source of
truth and reconcile every tick, which is the most heavily tested part of the
code.

### 4. Split-frequency ticks to fit Neon's compute budget

**Problem:** Neon's free plan suspends idle compute and bills the hours it is
awake. A tick every minute, around the clock, would keep it awake 24/7.
**Choice:** tick every minute during NYSE regular hours, every 15 minutes
otherwise, and write equity snapshots at most every 15 minutes
([#20](https://github.com/renhotsai/tradingbot/pull/20),
[#21](https://github.com/renhotsai/tradingbot/pull/21)). Estimated use is
about 88 compute-hours a month.
**Gave up:** off-hours reaction time. BTC/USD trades 24/7, so outside market
hours its stops can be checked up to 15 minutes late. Strategy signals are
unaffected (they run on 1-hour and 4-hour bars).

### 5. The system reports its own downtime

**Problem:** the bot was first driven by an external cron service. On
2026-08-19 it stopped calling the bot and nobody noticed for almost four
months. With no ticks, nothing managed the stops on open positions, and when
the bot came back on 2026-12-09 account equity was about $77.6k, down from
about $103k (≈ −25%). The history is kept as is: the equity curve shows the
gap as "Bot offline" and the drop at its right edge.
**Choice:** move scheduling into a Cloudflare Worker that also checks the
bot's heartbeat every 15 minutes. If it is older than 20 minutes, the Worker
opens a GitHub issue labelled `bot-down`, and closes it when the bot
recovers ([#21](https://github.com/renhotsai/tradingbot/pull/21)).
Incident history: [`bot-down` issues](https://github.com/renhotsai/tradingbot/issues?q=label%3Abot-down).
**Gave up:** a real pager. Alerts arrive as GitHub notifications, and if
Cloudflare itself stops firing there is no alert (the dashboard still shows
the bot as offline).

## Testing and CI

80 Vitest tests cover strategy math, risk rules, the engine (with a fake
broker and an in-memory store), the Postgres store (SQL run against
[PGlite](https://pglite.dev) using the real migration files) and the
scheduler's timing and alert logic. GitHub Actions runs typecheck, tests and
a production build on every pull request; `main` requires it to pass. Merging
changes under `scheduler/` deploys the Worker automatically.

## Instruments and strategies

| Instrument | Strategy | Timeframe | Rules |
|---|---|---|---|
| SPY, QQQ, GLD, BTC/USD | 12-month momentum | daily | Long (25% of equity each) while the last close is above the close 252 bars earlier, otherwise flat; never short; 6×ATR disaster stop |
| USO | Trend following | 4 hour | 50/200 EMA cross; 3×ATR trailing stop |

The 15-minute mean reversion that used to run on SPY/QQQ (and the BTC
breakout and GLD EMA cross) were replaced after backtests showed no edge once
slippage was counted (`scripts/backtest.ts`) and daily trend rules roughly
halved drawdown versus buy and hold (`scripts/backtest-trend.ts`). The old
strategy code stays in the repo and is still covered by tests.

**Risk management (all strategies)**

- **ATR-based sizing:** position size = (equity × 1%) / ATR(14), so a 1-ATR
  adverse move costs 1% of equity.
- **Hard stop** 1 ATR from entry, checked every tick; **trailing stops**
  (2×ATR breakout, 3×ATR trend) only ever tighten.
- **Correlation filter:** no new BTC/USD longs while SPY and QQQ are both long.
- **Market hours:** equities trade only while the market is open; BTC/USD
  trades 24/7. Alpaca spot crypto can't be shorted, so BTC short signals only
  flatten the long.
- **Small-account guard:** below $25,000 equity (the US Pattern Day Trader
  threshold) the bot opens new positions in crypto only. Existing positions
  are always still managed.
- **Resilience:** Alpaca calls retry with backoff (2s/4s/8s). A failing
  instrument or tick is recorded and never crashes the endpoint.

## Known limitations

- Free market data (IEX feed) has slightly different volumes than the
  consolidated tape; set `ALPACA_DATA_FEED=sip` with a data subscription.
- Signals can lag a bar close by up to one tick interval.
- A manually placed trade is adopted with a synthetic entry time (when it was
  first seen); price and stops use Alpaca's real average entry price.

## Run it yourself

Setup, deployment (Vercel, Neon, the Cloudflare Worker) and the project
layout are in [docs/SETUP.md](docs/SETUP.md).
