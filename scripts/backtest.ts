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
  /** Per-symbol notional cap as a fraction of equity (1 = no extra cap beyond maxLeverage). */
  perSymbolCap: number;
  /** true: size = 1% equity / (stopAtr x ATR), so a stop-out still costs ~1%; false: size stays 1% / ATR. */
  scaleQtyToStop: boolean;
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

function simulate(data: Record<string, Candle[]>, v: Variant, from: number, to: number, slipBps = 0) {
  const slip = slipBps / 10_000; // adverse move on every fill, entry and exit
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
    const pnl = (price * (1 - p.dir * slip) - p.entry) * p.qty * p.dir;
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
        const qty = Math.floor(Math.min((equity * 0.01) / (a * (v.scaleQtyToStop ? v.stopAtr : 1)), cap / b.close, (v.perSymbolCap * equity) / b.close));
        if (qty <= 0) continue;
        pos[symbol] = { dir, qty, entry: b.close * (1 + dir * slip), stop: b.close - dir * v.stopAtr * a, entryIdx: i };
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
  const cuts = [0, 1, 2, 3].map((k) => t0 + ((t1 - t0) * k) / 3); // thirds, to see consistency
  const live = { maxLeverage: 1, trendFilter: true, cooldownBars: 8, stopAtr: 1, perSymbolCap: 1, scaleQtyToStop: false };
  const variants: Variant[] = [
    { name: "live (1x, trend, cd, 1ATR)", ...live },
    { name: "per-symbol cap 50%", ...live, perSymbolCap: 0.5 },
    { name: "stop 1.5ATR, same qty", ...live, stopAtr: 1.5 },
    { name: "stop 1.5ATR, qty scaled", ...live, stopAtr: 1.5, scaleQtyToStop: true },
    { name: "stop 2ATR, same qty", ...live, stopAtr: 2 },
    { name: "stop 2ATR, qty scaled", ...live, stopAtr: 2, scaleQtyToStop: true },
    { name: "cap50% + stop2 scaled", ...live, perSymbolCap: 0.5, stopAtr: 2, scaleQtyToStop: true },
  ];
  const f = (r: ReturnType<typeof simulate>) => `${r.ret.toFixed(1).padStart(5)}/${r.maxDd.toFixed(1).padStart(4)}`;
  console.log(`window ${new Date(t0).toISOString().slice(0, 10)} .. ${new Date(t1).toISOString().slice(0, 10)}; cells = return%/maxDD% (thirds T1 T2 T3, then ALL, then trades/win%/stop%)`);
  for (const slip of [0, 2]) {
    console.log(`\n--- slippage ${slip} bps per fill ---`);
    for (const v of variants) {
      const segs = [0, 1, 2].map((k) => f(simulate(data, v, cuts[k], cuts[k + 1], slip)));
      const all_ = simulate(data, v, t0, t1, slip);
      console.log(v.name.padEnd(28), segs.join(" | "), "| ALL", f(all_), `| n ${all_.trades} win ${all_.winRate.toFixed(0)}% stop ${all_.stopShare.toFixed(0)}%`);
    }
  }
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "fetch") await fetchBars(a, b);
else run();
