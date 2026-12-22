import type { MeanReversionParams } from "@/config";
import type { Candle, Direction, StrategyDecision } from "./types";

export function sma(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function stdDev(values: number[]): number {
  const mean = sma(values);
  const variance =
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/** SMA of the last `bars` closes, or null when there is not enough history. */
function trendSma(candles: Candle[], bars: number): number | null {
  return candles.length < bars ? null : sma(candles.slice(-bars).map((c) => c.close));
}

/**
 * Mean reversion on 15-minute candles (SPY z=1.5, QQQ z=1.8).
 * Long when price sits more than `zThreshold` standard deviations below the
 * 20-period SMA, short when above; exit once price returns to the SMA.
 * With `trendBars` set, entries only go with the longer trend (pullbacks, not
 * knife-catching: Dec 16-18 shorts into a rally lost ~$7k).
 */
export function meanReversionSignal(
  candles: Candle[],
  position: Direction | null,
  params: MeanReversionParams,
): StrategyDecision {
  if (candles.length < params.period) return "none";

  const closes = candles.slice(-params.period).map((c) => c.close);
  const mean = sma(closes);
  const sd = stdDev(closes);
  const close = closes[closes.length - 1];

  if (position === "long") {
    return close >= mean ? "exit" : "none";
  }
  if (position === "short") {
    return close <= mean ? "exit" : "none";
  }

  if (sd === 0) return "none";
  const z = (close - mean) / sd;
  // Fail closed: with a trend filter configured but too little history, don't enter.
  const trend = params.trendBars ? trendSma(candles, params.trendBars) : undefined;
  if (trend === null) return "none";
  if (z <= -params.zThreshold) return trend === undefined || close >= trend ? "long" : "none";
  if (z >= params.zThreshold) return trend === undefined || close <= trend ? "short" : "none";
  return "none";
}
