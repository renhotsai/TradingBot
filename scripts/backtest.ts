/**
 * Offline backtest of the SPY/QQQ mean-reversion strategy and candidate risk fixes.
 *
 *   node --experimental-strip-types scripts/backtest.ts fetch 2026-06-01 2026-12-21
 *   node --experimental-strip-types scripts/backtest.ts run
 *
 * `fetch` needs Alpaca data credentials (APCA-API-KEY-ID / APCA-API-SECRET-KEY headers).
 * Reuses the bot's real signal function; sizing/ATR/stop are re-implemented here
 * because riskManager.ts imports the "@/config" alias, which plain node can't resolve.
 * shortcut: IEX-only volume, bar high/low stand in for tick-level stop checks, fills at bar
 * close with no slippage/fees. Good for comparing variants, not for predicting P&L.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { meanReversionSignal } from "../src/bot/strategies/meanReversion.ts";
import type { Candle } from "../src/bot/strategies/types.ts";

const DATA = "/tmp/bars.json";
const SYMBOLS = [
  { symbol: "SPY", z: 1.5 },
  { symbol: "QQQ", z: 1.8 },
];

async function fetchBars(start: string, end: string) {
  const out: Record<string, Candle[]> = {};
  for (const { symbol } of SYMBOLS) {
    out[symbol] = [];
    let token = "";
    do {
      const url =
        `https://data.alpaca.markets/v2/stocks/${symbol}/bars?timeframe=15Min&feed=iex&limit=10000` +
        `&start=${start}T00:00:00Z&end=${end}T23:59:59Z&adjustment=split${token ? `&page_token=${token}` : ""}`;
      const res = await fetch(url, {
        headers: {
          "APCA-API-KEY-ID": process.env.APCA_API_KEY_ID ?? "dummy",
          "APCA-API-SECRET-KEY": process.env.APCA_API_SECRET_KEY ?? "dummy",
        },
      });
      if (!res.ok) throw new Error(`${symbol}: HTTP ${res.status}`);
      const j = (await res.json()) as { bars: any[] | null; next_page_token: string | null };
      for (const b of j.bars ?? [])
        out[symbol].push({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
      token = j.next_page_token ?? "";
    } while (token);
    console.log(symbol, out[symbol].length, "bars");
  }
  writeFileSync(DATA, JSON.stringify(out));
}

interface Variant {
  name: string;
  maxLeverage: number; // notional / equity cap
  trendFilter: boolean; // no entries against the N-bar trend
  cooldownBars: number; // after a stop-out, skip entries on that symbol
  stopAtr: number;
}

const BARS_PER_DAY = 26;
const TREND_BARS = 5 * BARS_PER_DAY;

function atr(c: Candle[], end: number, period = 14): number | null {
  if (end < period + 1) return null;
  const slice = c.slice(Math.max(0, end - 119), end + 1); // bot sees 120 bars
  const trs: number[] = [];
  for (let i = 1; i < slice.length; i++)
    trs.push(Math.max(slice[i].high - slice[i].low, Math.abs(slice[i].high - slice[i - 1].close), Math.abs(slice[i].low - slice[i - 1].close)));
  let a = trs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  for (let i = period; i < trs.length; i++) a = (a * (period - 1) + trs[i]) / period;
  return a;
}

function simulate(data: Record<string, Candle[]>, v: Variant, from: number, to: number) {
  let equity = 100_000;
  const BUYING_POWER = 4; // bot is only capped by 4x margin buying power
  type Pos = { dir: 1 | -1; qty: number; entry: number; stop: number; entryIdx: number };
  const pos: Record<string, Pos | null> = {};
  const cooldownUntil: Record<string, number> = {};
  let trades = 0, wins = 0, stops = 0, peak = equity, maxDd = 0;
  const times = [...new Set(SYMBOLS.flatMap((s) => data[s.symbol].map((b) => b.time)))].sort().filter((t) => {
    const ms = Date.parse(t);
    return ms >= from && ms < to;
  });
  const idx: Record<string, Map<string, number>> = {};
  const lastClose: Record<string, number> = {}; // IEX bars are sparse: carry the last close forward
  for (const s of SYMBOLS) idx[s.symbol] = new Map(data[s.symbol].map((b, i) => [b.time, i]));
  const close = (sym: string, price: number, reason: "stop" | "signal") => {
    const p = pos[sym]!;
    const pnl = (price - p.entry) * p.qty * p.dir;
    equity += pnl;
    trades++;
    if (pnl > 0) wins++;
    if (reason === "stop") stops++;
    pos[sym] = null;
  };
  times.forEach((t, n) => {
    for (const { symbol, z } of SYMBOLS) {
      const i = idx[symbol].get(t);
      if (i === undefined) continue;
      const bars = data[symbol];
      const b = bars[i];
      lastClose[symbol] = b.close;
      const p = pos[symbol];
      if (p) {
        // hard stop first (gap-aware: worse of stop and open)
        if (p.dir === 1 && b.low <= p.stop) close(symbol, Math.min(p.stop, b.open), "stop"), (cooldownUntil[symbol] = n + v.cooldownBars);
        else if (p.dir === -1 && b.high >= p.stop) close(symbol, Math.max(p.stop, b.open), "stop"), (cooldownUntil[symbol] = n + v.cooldownBars);
      }
      const window = bars.slice(Math.max(0, i - 119), i + 1);
      const cur = pos[symbol];
      const decision = meanReversionSignal(window, cur ? (cur.dir === 1 ? "long" : "short") : null, { period: 20, zThreshold: z });
      if (decision === "exit" && cur) close(symbol, b.close, "signal");
      else if ((decision === "long" || decision === "short") && !pos[symbol]) {
        if (n < (cooldownUntil[symbol] ?? -1)) continue;
        const dir = decision === "long" ? 1 : -1;
        if (v.trendFilter && i >= TREND_BARS) {
          const sma = bars.slice(i - TREND_BARS + 1, i + 1).reduce((s, x) => s + x.close, 0) / TREND_BARS;
          // mean reversion only trades pullbacks WITH the trend: longs above the SMA, shorts below
          if ((dir === 1 && b.close < sma) || (dir === -1 && b.close > sma)) continue;
        }
        const a = atr(bars, i);
        if (!a || a <= 0) continue;
        const heldNotional = Object.entries(pos).reduce((s, [sy, q]) => s + (q ? q.qty * lastClose[sy] : 0), 0);
        const cap = Math.min(v.maxLeverage, BUYING_POWER) * equity - heldNotional;
        const qty = Math.floor(Math.min((equity * 0.01) / a, cap / b.close));
        if (qty <= 0) continue;
        pos[symbol] = { dir, qty, entry: b.close, stop: b.close - dir * v.stopAtr * a, entryIdx: i };
      }
    }
    // mark-to-market for drawdown
    let mtm = equity;
    for (const [sy, q] of Object.entries(pos)) if (q) mtm += (lastClose[sy] - q.entry) * q.qty * q.dir;
    peak = Math.max(peak, mtm);
    maxDd = Math.max(maxDd, (peak - mtm) / peak);
  });
  for (const sy of Object.keys(pos)) if (pos[sy]) close(sy, data[sy][data[sy].length - 1].close, "signal");
  return { ret: (equity / 100_000 - 1) * 100, trades, winRate: trades ? (wins / trades) * 100 : 0, stopShare: trades ? (stops / trades) * 100 : 0, maxDd: maxDd * 100 };
}

function run() {
  const data = JSON.parse(readFileSync(DATA, "utf8")) as Record<string, Candle[]>;
  const all = data.SPY.map((b) => Date.parse(b.time));
  const t0 = all[0], t1 = all[all.length - 1] + 1;
  const split = t0 + (t1 - t0) * 0.6; // variants were compared on both halves; the later 40% is a sanity check, not a clean holdout
  const variants: Variant[] = [
    { name: "baseline (4x, 1ATR)", maxLeverage: 4, trendFilter: false, cooldownBars: 0, stopAtr: 1 },
    { name: "cap 1x", maxLeverage: 1, trendFilter: false, cooldownBars: 0, stopAtr: 1 },
    { name: "cap 2x", maxLeverage: 2, trendFilter: false, cooldownBars: 0, stopAtr: 1 },
    { name: "trend filter", maxLeverage: 4, trendFilter: true, cooldownBars: 0, stopAtr: 1 },
    { name: "cooldown 8 bars", maxLeverage: 4, trendFilter: false, cooldownBars: 8, stopAtr: 1 },
    { name: "stop 2 ATR", maxLeverage: 4, trendFilter: false, cooldownBars: 0, stopAtr: 2 },
    { name: "cap 1x+trend+cooldown", maxLeverage: 1, trendFilter: true, cooldownBars: 8, stopAtr: 1 },
    { name: "cap 2x+trend+cooldown", maxLeverage: 2, trendFilter: true, cooldownBars: 8, stopAtr: 1 },
    { name: "cap 1x+trend+cd+2ATR", maxLeverage: 1, trendFilter: true, cooldownBars: 8, stopAtr: 2 },
  ];
  const fmt = (r: ReturnType<typeof simulate>) =>
    `ret ${r.ret.toFixed(1).padStart(6)}%  dd ${r.maxDd.toFixed(1).padStart(5)}%  n ${String(r.trades).padStart(3)}  win ${r.winRate.toFixed(0)}%  stop ${r.stopShare.toFixed(0)}%`;
  console.log(`window ${new Date(t0).toISOString().slice(0, 10)} .. ${new Date(t1).toISOString().slice(0, 10)}, split ${new Date(split).toISOString().slice(0, 10)}`);
  for (const v of variants) {
    console.log(v.name.padEnd(24), "| train", fmt(simulate(data, v, t0, split)), "| test", fmt(simulate(data, v, split, t1)));
  }
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "fetch") await fetchBars(a, b);
else run();
