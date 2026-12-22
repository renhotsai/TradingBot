/**
 * Research backtest: daily trend rules (200-day average, 12-month momentum) vs buy and hold.
 * Not wired into the bot; it only informs whether a daily trend strategy is worth building.
 *
 *   NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/backtest-trend.ts fetch
 *   node --experimental-strip-types scripts/backtest-trend.ts run            # 2 bps per side
 *   SLIP=0.001 node --experimental-strip-types scripts/backtest-trend.ts run # 10 bps per side
 *
 * `fetch` needs Alpaca data credentials (APCA-API-KEY-ID / APCA-API-SECRET-KEY headers),
 * same as backtest.ts. Free SIP history starts 2016; Alpaca crypto history starts 2021.
 * Signal is read at the close of day t-1 and earns day t's return; slippage is charged on
 * every position change; cash earns 0%; portfolios are equal weight.
 * BTC is sampled on stock trading days, so 252 samples is about 12 calendar months (live uses 365 daily bars).
 * shortcut: single ~10 year bull-market path, close-price fills, no fees or tax, no
 * out-of-sample split. Good for comparing rules, not for predicting returns.
 */
import { readFileSync, writeFileSync } from "node:fs";

const DATA = "/tmp/daily.json";
const STOCKS = ["SPY", "QQQ", "GLD", "USO"];
const SLIP = Number(process.env.SLIP ?? 0.0002);
type Series = Record<string, [string, number][]>;

async function get(url: string) {
  const res = await fetch(url, {
    headers: {
      "APCA-API-KEY-ID": process.env.APCA_API_KEY_ID ?? "dummy",
      "APCA-API-SECRET-KEY": process.env.APCA_API_SECRET_KEY ?? "dummy",
    },
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as { bars: any; next_page_token: string | null };
}

async function fetchBars() {
  const out: Series = {};
  for (const s of [...STOCKS, "BTC/USD"]) {
    const crypto = s.includes("/");
    const key = crypto ? "BTC" : s;
    out[key] = [];
    let token = "";
    do {
      const url = crypto
        ? `https://data.alpaca.markets/v1beta3/crypto/us/bars?symbols=${s}&timeframe=1Day&limit=10000&start=2015-01-01T00:00:00Z`
        : `https://data.alpaca.markets/v2/stocks/${s}/bars?timeframe=1Day&feed=sip&limit=10000&start=2015-01-01T00:00:00Z&adjustment=all`;
      const j = await get(url + (token ? `&page_token=${token}` : ""));
      for (const b of (crypto ? j.bars[s] : j.bars) ?? []) out[key].push([b.t.slice(0, 10), b.c]);
      token = j.next_page_token ?? "";
    } while (token);
    console.log(key, out[key].length, "bars");
  }
  writeFileSync(DATA, JSON.stringify(out));
}

const sma = (a: (number | null)[], i: number, n: number) => {
  if (i < n - 1) return null;
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) {
    if (a[j] == null) return null;
    s += a[j]!;
  }
  return s / n;
};
type Rule = (a: (number | null)[], i: number) => boolean;
const rules: Record<string, Rule> = {
  buyhold: () => true,
  sma200: (a, i) => {
    const m = sma(a, i, 200);
    return m != null && a[i]! > m;
  },
  mom12: (a, i) => i >= 252 && a[i - 252] != null && a[i]! > a[i - 252]!,
};
rules.both = (a, i) => rules.sma200(a, i) && rules.mom12(a, i);

function stats(r: (number | null)[]) {
  const x = r.filter((v): v is number => v != null);
  let eq = 1, peak = 1, mdd = 0;
  for (const v of x) {
    eq *= 1 + v;
    peak = Math.max(peak, eq);
    mdd = Math.min(mdd, eq / peak - 1);
  }
  const mean = x.reduce((s, v) => s + v, 0) / x.length;
  const sd = Math.sqrt(x.reduce((s, v) => s + (v - mean) ** 2, 0) / x.length);
  return {
    cagr: (Math.pow(eq, 252 / x.length) - 1) * 100,
    mdd: mdd * 100,
    sharpe: (mean / sd) * Math.sqrt(252),
  };
}
const fmt = (r: (number | null)[]) => {
  const s = stats(r);
  return `CAGR ${s.cagr.toFixed(1).padStart(6)}%  maxDD ${s.mdd.toFixed(1).padStart(6)}%  Sharpe ${s.sharpe.toFixed(2)}`;
};

function run() {
  const d = JSON.parse(readFileSync(DATA, "utf8")) as Series;
  const dates = d.SPY.map((x) => x[0]); // stock trading days; BTC is sampled on them
  const px: Record<string, (number | null)[]> = {};
  for (const k of Object.keys(d)) {
    const m = new Map(d[k]);
    px[k] = dates.map((t) => m.get(t) ?? null);
  }
  const daily = (sym: string, rule: string) => {
    const a = px[sym];
    let pos = 0;
    const r: (number | null)[] = dates.map((_, i) => {
      if (i === 0 || a[i] == null || a[i - 1] == null) return null;
      const want = rules[rule](a, i - 1) ? 1 : 0;
      let ret = pos * (a[i]! / a[i - 1]! - 1);
      if (want !== pos) ret -= SLIP;
      pos = want;
      return ret;
    });
    return r;
  };
  const first = (sym: string) => px[sym].findIndex((v) => v != null) + 252; // 252 days of history first
  const portfolio = (syms: string[], title: string) => {
    const from = Math.max(...syms.map(first));
    console.log(`\n${title}  (${dates[from]} .. ${dates.at(-1)}, ${SLIP * 1e4} bps per side)`);
    for (const rule of Object.keys(rules)) {
      const rs = syms.map((s) => daily(s, rule).slice(from));
      console.log(rule.padEnd(8), fmt(rs[0].map((_, i) => rs.reduce((s, r) => s + (r[i] ?? 0), 0) / syms.length)));
    }
  };
  for (const s of Object.keys(d)) {
    const from = first(s);
    console.log(`\n${s} (${dates[from]} ..)`);
    for (const rule of Object.keys(rules)) console.log(rule.padEnd(8), fmt(daily(s, rule).slice(from)));
  }
  portfolio(STOCKS, "Portfolio SPY QQQ GLD USO");
  portfolio([...STOCKS, "BTC"], "Portfolio SPY QQQ GLD USO BTC");
  // USO was dropped after seeing the per-asset results (no rule helped it): selection bias, not a pre-registered choice.
  portfolio(["SPY", "QQQ", "GLD", "BTC"], "Portfolio SPY QQQ GLD BTC (USO dropped after seeing results)");
}

if (process.argv[2] === "fetch") await fetchBars();
else run();
