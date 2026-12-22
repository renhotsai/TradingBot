export type AssetClass = "equity" | "crypto";
export type StrategyName =
  | "mean_reversion"
  | "momentum_breakout"
  | "trend_following"
  | "momentum_12m";

export interface MeanReversionParams {
  period: number;
  zThreshold: number;
  /** Only enter with the trend: longs above, shorts below the SMA of this many bars. */
  trendBars?: number;
}

export interface MomentumBreakoutParams {
  period: number;
  volumeMult: number;
  trailAtrMult: number;
}

export interface TrendFollowingParams {
  emaFast: number;
  emaSlow: number;
  trailAtrMult: number;
}

export interface Momentum12mParams {
  /** Long while the last close is above the close this many bars earlier, otherwise flat (252 = 12 months of trading days; crypto trades daily, so 365). */
  lookbackBars: number;
  /** Position size as a fraction of equity (equal weight across the instruments using this strategy). */
  targetWeight: number;
  /** Disaster stop distance in ATRs. The backtest had no stop; this only guards a gap or crash. */
  stopAtrMult: number;
}

export interface InstrumentConfig {
  symbol: string;
  assetClass: AssetClass;
  strategy: StrategyName;
  timeframeMinutes: number;
  /** How many completed bars to request from the data API. */
  barsToFetch: number;
  /** Alpaca spot crypto cannot be sold short — short signals flatten instead. */
  canShort: boolean;
  meanReversion?: MeanReversionParams;
  momentumBreakout?: MomentumBreakoutParams;
  trendFollowing?: TrendFollowingParams;
  momentum12m?: Momentum12mParams;
}

export const INSTRUMENTS: InstrumentConfig[] = [
  {
    symbol: "SPY",
    assetClass: "equity",
    strategy: "momentum_12m",
    timeframeMinutes: 1440,
    barsToFetch: 300,
    canShort: false,
    momentum12m: { lookbackBars: 252, targetWeight: 0.25, stopAtrMult: 6 },
  },
  {
    symbol: "QQQ",
    assetClass: "equity",
    strategy: "momentum_12m",
    timeframeMinutes: 1440,
    barsToFetch: 300,
    canShort: false,
    momentum12m: { lookbackBars: 252, targetWeight: 0.25, stopAtrMult: 6 },
  },
  {
    symbol: "BTC/USD",
    assetClass: "crypto",
    strategy: "momentum_12m",
    timeframeMinutes: 1440,
    barsToFetch: 400,
    canShort: false,
    momentum12m: { lookbackBars: 365, targetWeight: 0.25, stopAtrMult: 6 },
  },
  {
    symbol: "GLD",
    assetClass: "equity",
    strategy: "momentum_12m",
    timeframeMinutes: 1440,
    barsToFetch: 300,
    canShort: false,
    momentum12m: { lookbackBars: 252, targetWeight: 0.25, stopAtrMult: 6 },
  },
];

export const RISK = {
  atrPeriod: 14,
  /** A 1-ATR adverse move costs exactly this fraction of account equity. */
  riskPerTrade: 0.01,
  /**
   * Equity instruments (SPY/QQQ/GLD) only *open new* positions when the
   * account is at least this large; below it the bot trades crypto only.
   *
   * Rationale: a sub-$25k US margin account is a Pattern Day Trader — capped
   * at 3 day-trades per rolling 5 days — which the mean-reversion strategy's
   * intraday churn would trip almost immediately, restricting the account.
   * Crypto is exempt from PDT, allows fractional sizing, and its larger ATR
   * keeps the 1%-risk sizing from ballooning into buying-power-capped
   * leverage. Existing equity positions are always still stop-managed and
   * closed regardless of this threshold — it only gates new entries.
   */
  equityTradingMinEquity: 25000,
  /**
   * Total open notional may not exceed this multiple of equity. Without it the
   * 1-ATR sizing on 15-minute bars (ATR ~0.3% of price) piled up to ~4x
   * leverage; scripts/backtest.ts: test-half drawdown fell from ~26% to ~11% with a 1x cap alone (rough, IEX bars).
   */
  maxLeverage: 1,
  /** After a mean-reversion hard stop, skip new entries on that symbol for this long (8 x 15m bars). */
  stopCooldownMinutes: 120,
  /** After a momentum_12m hard stop the signal still reads long on the next bar; wait this long (5 days) before re-entering. */
  momentumStopCooldownMinutes: 5 * 1440,
};

export function instrumentBySymbol(symbol: string): InstrumentConfig | undefined {
  return INSTRUMENTS.find((i) => i.symbol === symbol);
}

export function timeframeString(minutes: number): string {
  if (minutes === 1440) return "1Day";
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1Hour" : `${hours}Hour`;
  }
  return `${minutes}Min`;
}
