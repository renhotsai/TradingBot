import type { InstrumentConfig, StrategyName } from "@/config";
import type { AccountInfo, Broker, BrokerPosition, ClosedOrder, OrderResult, OrderStatus } from "@/bot/broker";
import type { Candle } from "@/bot/strategies/types";
import type { BotState, Fill, PendingOrder, Position, Store, TradeRecord } from "@/bot/store";

/**
 * Build `count` candles of `timeframeMinutes` bars ending with a bar that has
 * just completed relative to `now`. `closes[i]` drives OHLC; volume defaults
 * to 1000 unless overridden per index.
 */
export function makeCandles(args: {
  closes: number[];
  timeframeMinutes: number;
  now: Date;
  volumes?: number[];
  spread?: number;
}): Candle[] {
  const { closes, timeframeMinutes, now, volumes, spread = 0.5 } = args;
  const ms = timeframeMinutes * 60_000;
  return closes.map((close, i) => ({
    time: new Date(now.getTime() - (closes.length - i) * ms).toISOString(),
    open: close,
    high: close + spread,
    low: close - spread,
    close,
    volume: volumes?.[i] ?? 1000,
  }));
}

export class FakeBroker implements Broker {
  account: AccountInfo = { equity: 100_000, buyingPower: 200_000 };
  marketOpen = true;
  bars = new Map<string, Candle[]>();
  prices = new Map<string, number>();
  orders: { symbol: string; side: "buy" | "sell"; qty: number }[] = [];
  /** Symbols whose orders should not report an immediate fill, to exercise
   * the pending-order/reconciliation path even when a price is set. */
  noImmediateFill = new Set<string>();
  /** Symbols whose submitMarketOrder call should throw, to exercise cleanup
   * of the pending-order record on a rejected/failed submission. */
  failSymbols = new Set<string>();
  /** The broker's own view of open positions, kept up to date as fills are
   * confirmed (immediately or via resolveOrder) — what getOpenPosition(s)
   * reads from, so tests can seed or desync it to exercise reconciliation. */
  brokerPositions = new Map<string, BrokerPosition>();
  private orderRecords = new Map<string, OrderStatus>();
  private orderMeta = new Map<string, { symbol: string; side: "buy" | "sell" }>();
  private clientOrderIds = new Map<string, string>();

  async getAccount(): Promise<AccountInfo> {
    return this.account;
  }

  async isMarketOpen(): Promise<boolean> {
    return this.marketOpen;
  }

  async getBars(instrument: InstrumentConfig): Promise<Candle[]> {
    return this.bars.get(instrument.symbol) ?? [];
  }

  async getLatestPrice(instrument: InstrumentConfig): Promise<number> {
    const p = this.prices.get(instrument.symbol);
    if (p === undefined) throw new Error(`no price for ${instrument.symbol}`);
    return p;
  }

  async submitMarketOrder(
    instrument: InstrumentConfig,
    side: "buy" | "sell",
    qty: number,
    clientOrderId: string,
  ): Promise<OrderResult> {
    if (this.failSymbols.has(instrument.symbol)) {
      throw new Error(`Alpaca 403 rejected: insufficient balance for ${instrument.symbol}`);
    }
    this.orders.push({ symbol: instrument.symbol, side, qty });
    const orderId = `fake-${this.orders.length}`;
    const price = this.noImmediateFill.has(instrument.symbol)
      ? null
      : this.prices.get(instrument.symbol) ?? null;
    const status: OrderStatus = {
      orderId,
      status: price !== null ? "filled" : "new",
      filledAvgPrice: price,
      filledQty: price !== null ? qty : null,
    };
    this.orderRecords.set(orderId, status);
    this.orderMeta.set(orderId, { symbol: instrument.symbol, side });
    this.clientOrderIds.set(clientOrderId, orderId);
    if (price !== null) this.applyFill(instrument.symbol, side, qty, price);
    if (price !== null) this.recordFill(orderId, instrument.symbol, side, qty, price);
    return { orderId, filledAvgPrice: status.filledAvgPrice, filledQty: status.filledQty };
  }

  async getOrderStatus(orderId: string): Promise<OrderStatus> {
    const rec = this.orderRecords.get(orderId);
    if (!rec) throw new Error(`no such order ${orderId}`);
    return rec;
  }

  cancelled: string[] = [];
  async cancelOrder(orderId: string): Promise<void> {
    this.cancelled.push(orderId);
    const rec = this.orderRecords.get(orderId);
    if (rec && rec.status !== "filled") this.orderRecords.set(orderId, { ...rec, status: "canceled" });
  }

  async getOrderByClientOrderId(clientOrderId: string): Promise<OrderStatus | null> {
    const orderId = this.clientOrderIds.get(clientOrderId);
    return orderId ? this.getOrderStatus(orderId) : null;
  }

  async getOpenPositions(): Promise<BrokerPosition[]> {
    return [...this.brokerPositions.values()];
  }

  /** Fills Alpaca would report; every confirmed fill is appended (tests may also push extra ones). */
  fills: Fill[] = [];

  async getFills(after: string): Promise<Fill[]> {
    return this.fills.filter((f) => f.transactionTime > after);
  }

  async getClosedOrders(): Promise<ClosedOrder[]> {
    return [];
  }

  async getOpenPosition(symbol: string): Promise<BrokerPosition | null> {
    return this.brokerPositions.get(symbol) ?? null;
  }

  /** Test helper: simulate the broker confirming a fill on a later poll/tick. */
  async resolveOrder(orderId: string, filledAvgPrice: number, filledQty: number): Promise<void> {
    const already = this.orderRecords.get(orderId)?.filledQty ?? 0;
    this.orderRecords.set(orderId, { orderId, status: "filled", filledAvgPrice, filledQty });
    const meta = this.orderMeta.get(orderId);
    if (meta && filledQty > already) this.applyFill(meta.symbol, meta.side, filledQty - already, filledAvgPrice);
  }

  /** Test helper: Alpaca-style partial fill (price is already set, order not done). */
  partialFill(orderId: string, filledAvgPrice: number, filledQty: number): void {
    this.orderRecords.set(orderId, { orderId, status: "partially_filled", filledAvgPrice, filledQty });
    const meta = this.orderMeta.get(orderId);
    if (meta) this.applyFill(meta.symbol, meta.side, filledQty, filledAvgPrice);
  }

  /** Test helper: the order ended (canceled/expired) with what had filled so far. */
  endOrder(orderId: string, status: "canceled" | "expired", filledAvgPrice: number | null, filledQty: number | null): void {
    this.orderRecords.set(orderId, { orderId, status, filledAvgPrice, filledQty });
  }

  private recordFill(orderId: string, symbol: string, side: "buy" | "sell", qty: number, price: number): void {
    this.fills.push({ id: `act-${this.fills.length + 1}`, orderId, symbol, side, qty, price, transactionTime: new Date(Date.UTC(2100, 0, 1, 0, 0, this.fills.length)).toISOString() });
  }

  private applyFill(symbol: string, side: "buy" | "sell", qty: number, price: number): void {
    const existing = this.brokerPositions.get(symbol);
    if (!existing) {
      this.brokerPositions.set(symbol, {
        symbol,
        side: side === "buy" ? "long" : "short",
        qty,
        avgEntryPrice: price,
      });
      return;
    }
    const isClosing =
      (existing.side === "long" && side === "sell") || (existing.side === "short" && side === "buy");
    if (isClosing) {
      const remaining = existing.qty - qty;
      if (remaining <= 1e-9) this.brokerPositions.delete(symbol);
      else this.brokerPositions.set(symbol, { ...existing, qty: remaining });
    } else {
      const totalQty = existing.qty + qty;
      const avgEntryPrice = (existing.avgEntryPrice * existing.qty + price * qty) / totalQty;
      this.brokerPositions.set(symbol, { ...existing, qty: totalQty, avgEntryPrice });
    }
  }
}

export class MemoryStore implements Store {
  state: BotState = { lastBars: {}, lastHeartbeat: null, lastError: null, resetRequestedAt: null };
  baseline: { time: string; equity: number } | null = null;
  positions = new Map<string, Position>();
  trades: TradeRecord[] = [];
  equitySnapshots: { time: string; equity: number }[] = [];
  dailyPnl = new Map<string, { start: number; end: number }>();
  locked = false;
  pendingOrders = new Map<number, PendingOrder>();
  private nextPendingId = 1;
  fills: Fill[] = [];
  checkedFills = new Set<string>();

  async getUncheckedFills(before: string): Promise<Fill[]> {
    return this.fills.filter((f) => !this.checkedFills.has(f.id) && f.transactionTime <= before);
  }

  async markFillsChecked(ids: string[]): Promise<void> {
    ids.forEach((id) => this.checkedFills.add(id));
  }

  async getLatestFillTime(): Promise<string | null> {
    return this.fills.map((f) => f.transactionTime).sort().at(-1) ?? null;
  }

  async insertFills(fills: Fill[]): Promise<Fill[]> {
    const added = fills.filter((f) => !this.fills.some((x) => x.id === f.id));
    this.fills.push(...added);
    return added;
  }

  async untrackedOrderIds(orderIds: string[]): Promise<string[]> {
    const known = new Set<string | null>([
      ...this.trades.flatMap((t) => [t.entryOrderId, t.exitOrderId]),
      ...this.positions.values().map((p) => p.entryOrderId),
      ...[...this.pendingOrders.values()].map((p) => p.brokerOrderId),
    ]);
    return orderIds.filter((id) => !known.has(id));
  }

  async getBotState(): Promise<BotState> {
    return {
      ...this.state,
      lastBars: { ...this.state.lastBars },
    };
  }

  async saveBotState(state: BotState): Promise<void> {
    // Like DbStore: resetRequestedAt is owned by requestReset/completeReset.
    this.state = { ...state, lastBars: { ...state.lastBars }, resetRequestedAt: this.state.resetRequestedAt };
  }

  async requestReset(now: Date): Promise<void> {
    this.state.resetRequestedAt ??= now.toISOString();
  }

  async completeReset(requestedAt: string, time: string, equity: number): Promise<boolean> {
    if (this.state.resetRequestedAt !== requestedAt) return false;
    this.state.resetRequestedAt = null;
    this.baseline = { time, equity };
    return true;
  }

  async cancelReset(): Promise<void> {
    this.state.resetRequestedAt = null;
  }

  async acquireLock(): Promise<string | null> {
    if (this.locked) return null;
    this.locked = true;
    return "memory-lock";
  }

  async releaseLock(): Promise<void> {
    this.locked = false;
  }

  async getPositions(): Promise<Position[]> {
    return [...this.positions.values()].map((p) => ({ ...p }));
  }

  async upsertPosition(position: Position): Promise<void> {
    this.positions.set(position.symbol, { ...position });
  }

  async deletePosition(symbol: string): Promise<void> {
    this.positions.delete(symbol);
  }

  async insertTrade(trade: TradeRecord): Promise<void> {
    this.trades.push({ ...trade });
  }

  async getLastHardStopTime(symbol: string, strategy: StrategyName): Promise<string | null> {
    const times = this.trades
      .filter((t) => t.symbol === symbol && t.strategy === strategy && t.exitReason === "hard_stop")
      .map((t) => t.closedAt);
    return times.length ? times.sort().at(-1)! : null;
  }

  async insertEquitySnapshot(time: string, equity: number): Promise<void> {
    this.equitySnapshots.push({ time, equity });
  }

  async getLatestEquitySnapshotTime(): Promise<string | null> {
    const times = this.equitySnapshots.map((s) => s.time).sort();
    return times.length ? times[times.length - 1] : null;
  }

  async upsertDailyPnl(date: string, equity: number): Promise<void> {
    const existing = this.dailyPnl.get(date);
    if (existing) existing.end = equity;
    else this.dailyPnl.set(date, { start: equity, end: equity });
  }

  async getPendingOrders(): Promise<PendingOrder[]> {
    return [...this.pendingOrders.values()].map((p) => ({ ...p }));
  }

  async createPendingOrder(order: Omit<PendingOrder, "id">): Promise<PendingOrder> {
    const id = this.nextPendingId++;
    const full: PendingOrder = { ...order, id };
    this.pendingOrders.set(id, full);
    return { ...full };
  }

  async attachBrokerOrderId(id: number, brokerOrderId: string): Promise<void> {
    const po = this.pendingOrders.get(id);
    if (po) po.brokerOrderId = brokerOrderId;
  }

  async deletePendingOrder(id: number): Promise<void> {
    this.pendingOrders.delete(id);
  }
}
