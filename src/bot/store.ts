import type { StrategyName } from "@/config";
import type { Direction } from "./strategies/types";

export interface Position {
  symbol: string;
  strategy: StrategyName;
  direction: Direction;
  qty: number;
  entryPrice: number;
  entryTime: string;
  atrAtEntry: number;
  /** Entry -/+ 1 ATR: a full 1-ATR adverse move = 1% of equity lost. */
  hardStop: number;
  /** Best price seen since entry; anchors the trailing stop. */
  watermark: number;
  /** null when the strategy has no trailing stop (mean reversion). */
  trailStop: number | null;
  trailAtrMult: number | null;
  /** Latest observed price, refreshed each tick; feeds unrealized P&L. */
  lastPrice: number | null;
  /** Alpaca order that opened the position; null for adopted/legacy rows (#47). */
  entryOrderId: string | null;
}

export interface TradeRecord {
  closedAt: string;
  symbol: string;
  strategy: StrategyName;
  direction: Direction;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  exitReason: "signal" | "hard_stop" | "trail_stop" | "reset";
  entryTime: string;
  /** Alpaca order ids of the opening and closing orders; null on legacy rows (#47). */
  entryOrderId: string | null;
  exitOrderId: string | null;
}

/** One execution reported by Alpaca's account activities (#47). */
export interface Fill {
  /** Alpaca activity id. */
  id: string;
  orderId: string;
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  price: number;
  transactionTime: string;
}

export interface BotState {
  /** symbol -> ISO time of the last completed bar the strategy acted on. */
  lastBars: Record<string, string>;
  lastHeartbeat: string | null;
  lastError: string | null;
  /** Set by the admin reset endpoint; while set, ticks flatten every position. */
  resetRequestedAt: string | null;
}

/**
 * Write-ahead record of an order the engine has submitted (or is about to
 * submit) but hasn't yet reflected in the positions/trades tables. Created
 * before the broker call, finalized (and deleted) once the fill is
 * confirmed, so a tick that dies mid-flight leaves a trail the next tick can
 * pick back up instead of a silently desynced position.
 */
export interface PendingOrder {
  id: number;
  /** Sent to the broker as client_order_id so the order can be found again
   * even if the response to the initial submit is lost. */
  clientOrderId: string;
  /** Filled in once the broker accepts the order. */
  brokerOrderId: string | null;
  symbol: string;
  side: "buy" | "sell";
  purpose: "open" | "close";
  /** Requested quantity — the actual fill is read back from the broker at
   * finalize time rather than assumed to match exactly. */
  qty: number;
  strategy: StrategyName;
  /** For "open": the new position's direction. For "close": the direction
   * of the position being closed. */
  direction: Direction;
  /** Set for "open" orders — needed to compute hard/trailing stops once the
   * real fill price is known. */
  atrAtEntry: number | null;
  trailAtrMult: number | null;
  /** Set for "close" orders — the position being closed, needed to compute
   * P&L and write the trade record. */
  entryPrice: number | null;
  entryTime: string | null;
  exitReason: TradeRecord["exitReason"] | null;
  /** Set for "close" orders — the order that opened the position being closed. */
  entryOrderId: string | null;
  createdAt: string;
}

export interface Store {
  getBotState(): Promise<BotState>;
  saveBotState(state: BotState): Promise<void>;
  /**
   * Takes the tick lock. Returns an owner token on success, or null when
   * another tick currently holds an unexpired lock.
   */
  acquireLock(now: Date, ttlSeconds: number): Promise<string | null>;
  /**
   * Releases the lock only if `owner` still holds it. A tick that overran
   * its TTL must not clear the lock a newer tick has since taken.
   */
  releaseLock(owner: string): Promise<void>;
  /** Asks the next ticks to flatten everything. No-op if a reset is already pending. */
  requestReset(now: Date): Promise<void>;
  /**
   * Records the post-flatten baseline and clears the reset request, but only
   * if `requestedAt` is still the pending request (not cancelled/replaced
   * mid-tick). Returns whether it was recorded.
   */
  completeReset(requestedAt: string, time: string, equity: number): Promise<boolean>;
  /** Drops a pending reset request without recording a baseline. */
  cancelReset(): Promise<void>;
  getPositions(): Promise<Position[]>;
  upsertPosition(position: Position): Promise<void>;
  deletePosition(symbol: string): Promise<void>;
  insertTrade(trade: TradeRecord): Promise<void>;
  /** Close time of the newest hard-stop trade on `symbol`, or null. */
  getLastHardStopTime(symbol: string, strategy: StrategyName): Promise<string | null>;
  insertEquitySnapshot(time: string, equity: number): Promise<void>;
  /** Time of the most recent equity snapshot, or null if there is none. */
  getLatestEquitySnapshotTime(): Promise<string | null>;
  /** Creates today's row on first sight (start = end = equity), then keeps end fresh. */
  upsertDailyPnl(date: string, equity: number): Promise<void>;
  getPendingOrders(): Promise<PendingOrder[]>;
  createPendingOrder(order: Omit<PendingOrder, "id">): Promise<PendingOrder>;
  attachBrokerOrderId(id: number, brokerOrderId: string): Promise<void>;
  deletePendingOrder(id: number): Promise<void>;
  /** Transaction time of the newest synced fill, or null if none (#47). */
  getLatestFillTime(): Promise<string | null>;
  /** Stores fills idempotently by activity id; returns only the ones that were new. */
  insertFills(fills: Fill[]): Promise<Fill[]>;
  /** Fills not yet orphan-checked whose transaction time is at or before `before`. */
  getUncheckedFills(before: string): Promise<Fill[]>;
  markFillsChecked(ids: string[], at: string): Promise<void>;
  /** Of these Alpaca order ids, the ones no trade, open position or pending order knows about. */
  untrackedOrderIds(orderIds: string[]): Promise<string[]>;
}
