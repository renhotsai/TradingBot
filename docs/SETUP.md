# Setup, deployment and development

Everything here runs on free tiers: Vercel Hobby, Neon Postgres, Cloudflare
Workers, GitHub Actions.

> The default configuration targets Alpaca's **paper trading** API. The bot
> places real orders on whatever account you point it at. Nothing here is
> financial advice.

## 1. Alpaca keys

Create an account at [alpaca.markets](https://app.alpaca.markets) and generate
**paper trading** API keys.

## 2. Database (Neon)

Create a free Postgres at [neon.tech](https://neon.tech) (or Vercel →
Storage → Neon) and copy the connection string. Then create the tables:

```bash
cp .env.example .env.local   # fill in your values
npm install
npm run db:push              # creates tables from src/db/schema.ts
```

On a hosted deployment, `GET /api/admin/migrate` (with the cron bearer token)
runs the same schema setup idempotently (`CREATE TABLE IF NOT EXISTS` /
`ADD COLUMN IF NOT EXISTS`).

To start over from a clean, flat account (e.g. after an outage), run
`POST /api/admin/reset` with the same token. It only sets a flag: the next
ticks close every position through the bot's normal order path (exit reason
`reset`; equities wait for market hours), open nothing new, and once Alpaca
shows the account flat they record the baseline the dashboard's
"Since restart" tile counts from. Older trades stay and are tagged pre-restart. `DELETE /api/admin/reset`
cancels a pending reset (if Alpaca holds a position the bot cannot close,
the tick error says so).

## 3. Run locally

```bash
npm run dev                  # dashboard at http://localhost:3000
# trigger one bot cycle manually:
curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/tick
```

Without a `DATABASE_URL` the dashboard shows built-in **sample data** so you
can preview it before wiring anything up.

## 4. Deploy the app to Vercel

1. Import the repo in [vercel.com](https://vercel.com) (Next.js is
   auto-detected).
2. In **Settings → Environment Variables**, add `APCA_API_KEY_ID`,
   `APCA_API_SECRET_KEY`, `APCA_API_BASE_URL`, `DATABASE_URL` and
   `CRON_SECRET` (generate with `openssl rand -hex 32`).
3. Deploy.

## 5. Deploy the scheduler (Cloudflare Worker)

The bot is driven by a cron-only Cloudflare Worker in [`scheduler/`](../scheduler).
It fires every minute and decides which minutes actually call the bot:
every minute during NYSE regular hours, every 15 minutes otherwise. Every
15 minutes it also checks `/api/status` and opens (or closes) a GitHub issue
labelled `bot-down` when the heartbeat is older than 20 minutes.

1. Set `BOT_URL` and `GITHUB_REPO` in [`scheduler/wrangler.toml`](../scheduler/wrangler.toml).
2. Open **Workers & Pages** once in the Cloudflare dashboard so the account's
   `workers.dev` subdomain exists (Cloudflare refuses cron triggers without
   it, error 10063).
3. Add these repository secrets in GitHub:
   - `CLOUDFLARE_API_TOKEN`: a token with the "Edit Cloudflare Workers" template
   - `CLOUDFLARE_ACCOUNT_ID`
   - `CRON_SECRET`: same value as in Vercel
   - `ALERT_GITHUB_TOKEN`: a fine-grained PAT for this repo only, with
     Issues: read and write
4. Push to `main` (or run the **Deploy scheduler** workflow manually).
   [`.github/workflows/deploy-scheduler.yml`](../.github/workflows/deploy-scheduler.yml)
   deploys with Wrangler and sets the Worker secrets.

If the tick call is rejected (for example a 401 after rotating `CRON_SECRET`
in Vercel but not in the Worker), it is retried once and then reported in the
same 15-minute check, so a broken secret alerts within 15 minutes. If the
alert itself can't be sent (bad `ALERT_GITHUB_TOKEN`), the Worker run fails
and shows as an error in Cloudflare's Workers logs.

**Test the alert end to end** (do this after changing tokens or the Worker):
run `cd scheduler && npx wrangler dev --test-scheduled --var CRON_SECRET:wrong`
with `ALERT_GITHUB_TOKEN` set in `scheduler/.dev.vars`, then
`curl "http://localhost:8787/__scheduled?time=$(date -d '2026-12-08T03:15:00Z' +%s000)"`.
The minute-15 time makes it a health-check run; the bad secret gets a 401, and
a `bot-down` issue should appear. Close it afterwards; the next healthy
check also closes it.

To deploy by hand instead: `cd scheduler && npx wrangler deploy`, then
`npx wrangler secret put CRON_SECRET` and `npx wrangler secret put ALERT_GITHUB_TOKEN`.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest: strategy math, risk rules, engine, DB store, scheduler
npm run build       # production build (what Vercel runs)
```

CI runs all three on every pull request, and `main` requires it to pass.

Project layout:

```
src/config.ts                 instruments, timeframes, strategy + risk parameters
src/bot/strategies/           meanReversion.ts, momentumBreakout.ts, trendFollowing.ts
src/bot/riskManager.ts        ATR, sizing, hard/trailing stops, correlation filter
src/bot/broker.ts             Alpaca REST client (bars, orders, positions, account, clock) + retries
src/bot/engine.ts             one full tick cycle: pending-order reconciliation, untracked-
                               position adoption, stops, signals (pure orchestration, unit-tested)
src/bot/store.ts              storage interface used by the engine
src/db/                       Drizzle schema (positions, trades, pending_orders, …) + Neon store
src/app/api/cron/tick/        the scheduled bot endpoint (auth + lock + engine)
src/app/api/admin/migrate/    idempotent hosted schema setup
src/app/api/admin/reset/      flatten everything and record a new baseline
src/app/api/…                 dashboard JSON endpoints + CSV exports
src/components/               dashboard UI (Recharts)
scheduler/                    Cloudflare Worker: cron, tick cadence, downtime alerts
tests/                        vitest suites with synthetic candles, a fake broker and PGlite
```

## Where to look when something is wrong

- **App (Vercel runtime logs):** one JSON line per tick (`"event":"tick"`, outcome, duration, equity, action count, errors) and one `"event":"auth_rejected"` line (path only, never the secret) for each rejected call. Hobby keeps these for about an hour.
- **Scheduler (Cloudflare Workers logs):** whether the cron fired and what the bot answered.
