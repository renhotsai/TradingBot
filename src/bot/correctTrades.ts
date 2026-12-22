import type { ClosedOrder } from "./broker";

/** A trade row from before order ids were recorded (#47). */
export interface LegacyTrade {
  id: number;
  symbol: string;
  direction: "long" | "short";
  qty: number;
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  entryTime: string;
  closedAt: string;
}

export interface TradeCorrection {
  id: number;
  entryOrderId: string;
  exitOrderId: string;
  before: { qty: number; entryPrice: number; exitPrice: number; pnl: number };
  after: { qty: number; entryPrice: number; exitPrice: number; pnl: number };
}

export interface CorrectionPlan {
  corrections: TradeCorrection[];
  /** Trades with no single clear match; left untouched for a human to decide. */
  skipped: { id: number; reason: string }[];
}

/** The bot submits an order within a couple of seconds of recording entry/close time. */
const MATCH_WINDOW_MS = 90_000;

/**
 * Matches each legacy trade to its Alpaca entry and exit orders (same symbol and
 * side, submitted within MATCH_WINDOW_MS, exactly one candidate, fully filled,
 * equal quantity) and returns the figures Alpaca actually filled. Anything
 * ambiguous is skipped, never guessed (#48).
 */
export function planTradeCorrections(trades: LegacyTrade[], orders: ClosedOrder[]): CorrectionPlan {
  const plan: CorrectionPlan = { corrections: [], skipped: [] };
  const used = new Set<string>();
  const find = (symbol: string, side: "buy" | "sell", at: string): ClosedOrder[] =>
    orders.filter(
      (o) =>
        o.symbol === symbol &&
        o.side === side &&
        o.filledQty > 0 &&
        Math.abs(new Date(o.submittedAt).getTime() - new Date(at).getTime()) <= MATCH_WINDOW_MS,
    );

  for (const t of trades) {
    const long = t.direction === "long";
    const entries = find(t.symbol, long ? "buy" : "sell", t.entryTime);
    const exits = find(t.symbol, long ? "sell" : "buy", t.closedAt);
    if (entries.length !== 1 || exits.length !== 1) {
      plan.skipped.push({ id: t.id, reason: `entry matches ${entries.length}, exit matches ${exits.length}` });
      continue;
    }
    const [entry] = entries;
    const [exit] = exits;
    if (entry.status !== "filled" || exit.status !== "filled" || entry.filledAvgPrice === null || exit.filledAvgPrice === null) {
      plan.skipped.push({ id: t.id, reason: "matched order not fully filled" });
      continue;
    }
    if (entry.filledQty !== exit.filledQty) {
      plan.skipped.push({ id: t.id, reason: `entry qty ${entry.filledQty} != exit qty ${exit.filledQty}` });
      continue;
    }
    if (used.has(entry.id) || used.has(exit.id)) {
      plan.skipped.push({ id: t.id, reason: "order already matched to another trade" });
      continue;
    }
    used.add(entry.id);
    used.add(exit.id);
    const qty = exit.filledQty;
    const pnl = (exit.filledAvgPrice - entry.filledAvgPrice) * qty * (long ? 1 : -1);
    plan.corrections.push({
      id: t.id,
      entryOrderId: entry.id,
      exitOrderId: exit.id,
      before: { qty: t.qty, entryPrice: t.entryPrice, exitPrice: t.exitPrice, pnl: t.pnl },
      after: { qty, entryPrice: entry.filledAvgPrice, exitPrice: exit.filledAvgPrice, pnl },
    });
  }
  return plan;
}
