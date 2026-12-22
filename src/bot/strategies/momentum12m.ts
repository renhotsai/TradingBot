import type { Momentum12mParams } from "@/config";
import type { Candle, StrategyDecision } from "./types";

/**
 * 12-month time-series momentum on daily candles (SPY, QQQ, GLD, BTC/USD).
 * Long while the last close is above the close `lookbackBars` earlier,
 * otherwise flat. Long-only: a negative reading exits and never shorts.
 * Fails closed ("none") without enough history. scripts/backtest-trend.ts.
 */
export function momentum12mSignal(
  candles: Candle[],
  params: Momentum12mParams,
): StrategyDecision {
  if (candles.length < params.lookbackBars + 1) return "none";
  const last = candles[candles.length - 1].close;
  const past = candles[candles.length - 1 - params.lookbackBars].close;
  return last > past ? "long" : "exit";
}
