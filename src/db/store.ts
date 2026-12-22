import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { getDb, schema } from "./index";
import type {
  BotState,
  Fill,
  PendingOrder,
  Position,
  Store,
  TradeRecord,
} from "@/bot/store";
import type { LegacyTrade, TradeCorrection } from "@/bot/correctTrades";
import type { StrategyName } from "@/config";
import type { Direction } from "@/bot/strategies/types";

const STATE_ID = 1;

type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * Postgres-backed store. Production uses Neon over HTTP (the default); tests
 * pass an in-process Postgres (PGlite) so the real SQL is exercised.
 */
export class DbStore implements Store {
  constructor(private readonly injectedDb?: Db) {}

  private get db(): Db {
    return this.injectedDb ?? getDb();
  }

  private async ensureStateRow(): Promise<void> {
    await this.db
      .insert(schema.botState)
      .values({ id: STATE_ID, lastBars: {} })
      .onConflictDoNothing();
  }

  async getBotState(): Promise<BotState> {
    await this.ensureStateRow();
    const [row] = await this.db
      .select()
      .from(schema.botState)
      .where(eq(schema.botState.id, STATE_ID));
    return {
      lastBars: row.lastBars ?? {},
      lastHeartbeat: row.lastHeartbeat?.toISOString() ?? null,
      lastError: row.lastError,
      resetRequestedAt: row.resetRequestedAt?.toISOString() ?? null,
    };
  }

  async saveBotState(state: BotState): Promise<void> {
    await this.db
      .update(schema.botState)
      .set({
        lastBars: state.lastBars,
        lastHeartbeat: state.lastHeartbeat ? new Date(state.lastHeartbeat) : null,
        lastError: state.lastError,
      })
      .where(eq(schema.botState.id, STATE_ID));
  }

  async acquireLock(now: Date, ttlSeconds: number): Promise<string | null> {
    await this.ensureStateRow();
    const until = new Date(now.getTime() + ttlSeconds * 1000);
    const owner = randomUUID();
    const rows = await this.db
      .update(schema.botState)
      .set({ lockedUntil: until, lockOwner: owner })
      .where(
        and(
          eq(schema.botState.id, STATE_ID),
          or(
            isNull(schema.botState.lockedUntil),
            lt(schema.botState.lockedUntil, now),
          ),
        ),
      )
      .returning({ id: schema.botState.id });
    return rows.length > 0 ? owner : null;
  }

  async releaseLock(owner: string): Promise<void> {
    await this.db
      .update(schema.botState)
      .set({ lockedUntil: null, lockOwner: null })
      .where(and(eq(schema.botState.id, STATE_ID), eq(schema.botState.lockOwner, owner)));
  }

  async requestReset(now: Date): Promise<void> {
    await this.ensureStateRow();
    await this.db
      .update(schema.botState)
      .set({ resetRequestedAt: now })
      .where(and(eq(schema.botState.id, STATE_ID), isNull(schema.botState.resetRequestedAt)));
  }

  async completeReset(requestedAt: string, time: string, equity: number): Promise<boolean> {
    const rows = await this.db
      .update(schema.botState)
      .set({ resetRequestedAt: null, baselineTime: new Date(time), baselineEquity: equity })
      .where(
        and(
          eq(schema.botState.id, STATE_ID),
          eq(schema.botState.resetRequestedAt, new Date(requestedAt)),
        ),
      )
      .returning({ id: schema.botState.id });
    return rows.length > 0;
  }

  async cancelReset(): Promise<void> {
    await this.db
      .update(schema.botState)
      .set({ resetRequestedAt: null })
      .where(eq(schema.botState.id, STATE_ID));
  }

  async getPositions(): Promise<Position[]> {
    const rows = await this.db.select().from(schema.positions);
    return rows.map((r) => ({
      symbol: r.symbol,
      strategy: r.strategy as StrategyName,
      direction: r.direction as Direction,
      qty: r.qty,
      entryPrice: r.entryPrice,
      entryTime: r.entryTime.toISOString(),
      atrAtEntry: r.atrAtEntry,
      hardStop: r.hardStop,
      watermark: r.watermark,
      trailStop: r.trailStop,
      trailAtrMult: r.trailAtrMult,
      lastPrice: r.lastPrice,
      entryOrderId: r.entryOrderId,
    }));
  }

  async upsertPosition(p: Position): Promise<void> {
    const values = {
      symbol: p.symbol,
      strategy: p.strategy,
      direction: p.direction,
      qty: p.qty,
      entryPrice: p.entryPrice,
      entryTime: new Date(p.entryTime),
      atrAtEntry: p.atrAtEntry,
      hardStop: p.hardStop,
      watermark: p.watermark,
      trailStop: p.trailStop,
      trailAtrMult: p.trailAtrMult,
      lastPrice: p.lastPrice,
      entryOrderId: p.entryOrderId,
    };
    await this.db
      .insert(schema.positions)
      .values(values)
      .onConflictDoUpdate({ target: schema.positions.symbol, set: values });
  }

  async deletePosition(symbol: string): Promise<void> {
    await this.db
      .delete(schema.positions)
      .where(eq(schema.positions.symbol, symbol));
  }

  async insertTrade(t: TradeRecord): Promise<void> {
    await this.db.insert(schema.trades).values({
      closedAt: new Date(t.closedAt),
      symbol: t.symbol,
      strategy: t.strategy,
      direction: t.direction,
      qty: t.qty,
      entryPrice: t.entryPrice,
      exitPrice: t.exitPrice,
      pnl: t.pnl,
      exitReason: t.exitReason,
      entryTime: new Date(t.entryTime),
      entryOrderId: t.entryOrderId,
      exitOrderId: t.exitOrderId,
    });
  }

  async getLastHardStopTime(symbol: string, strategy: StrategyName): Promise<string | null> {
    const [row] = await this.db
      .select({ closedAt: schema.trades.closedAt })
      .from(schema.trades)
      .where(and(eq(schema.trades.symbol, symbol), eq(schema.trades.strategy, strategy), eq(schema.trades.exitReason, "hard_stop")))
      .orderBy(desc(schema.trades.closedAt))
      .limit(1);
    return row?.closedAt.toISOString() ?? null;
  }

  /** #48: trades recorded before order ids existed, optionally limited to `ids`. */
  async getLegacyTrades(ids?: number[]): Promise<LegacyTrade[]> {
    const rows = await this.db
      .select()
      .from(schema.trades)
      .where(and(isNull(schema.trades.entryOrderId), isNull(schema.trades.exitOrderId), ids ? inArray(schema.trades.id, ids) : undefined));
    return rows.map((r) => ({
      id: r.id,
      symbol: r.symbol,
      direction: r.direction as Direction,
      qty: r.qty,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      pnl: r.pnl,
      entryTime: r.entryTime.toISOString(),
      closedAt: r.closedAt.toISOString(),
    }));
  }

  /** #48: only touches a row that is still legacy, so a repeat call changes nothing. */
  async applyTradeCorrection(c: TradeCorrection): Promise<void> {
    await this.db
      .update(schema.trades)
      .set({
        qty: c.after.qty,
        entryPrice: c.after.entryPrice,
        exitPrice: c.after.exitPrice,
        pnl: c.after.pnl,
        entryOrderId: c.entryOrderId,
        exitOrderId: c.exitOrderId,
      })
      .where(and(eq(schema.trades.id, c.id), isNull(schema.trades.entryOrderId), isNull(schema.trades.exitOrderId)));
  }

  async insertEquitySnapshot(time: string, equity: number): Promise<void> {
    await this.db
      .insert(schema.equitySnapshots)
      .values({ time: new Date(time), equity });
  }

  async getLatestEquitySnapshotTime(): Promise<string | null> {
    const [row] = await this.db
      .select({ time: schema.equitySnapshots.time })
      .from(schema.equitySnapshots)
      .orderBy(desc(schema.equitySnapshots.time))
      .limit(1);
    return row?.time.toISOString() ?? null;
  }

  async upsertDailyPnl(date: string, equity: number): Promise<void> {
    await this.db
      .insert(schema.dailyPnl)
      .values({ date, startEquity: equity, endEquity: equity, pnl: 0 })
      .onConflictDoUpdate({
        target: schema.dailyPnl.date,
        set: {
          endEquity: equity,
          pnl: sql`${equity} - ${schema.dailyPnl.startEquity}`,
        },
      });
  }

  async getPendingOrders(): Promise<PendingOrder[]> {
    const rows = await this.db.select().from(schema.pendingOrders);
    return rows.map((r) => ({
      id: r.id,
      clientOrderId: r.clientOrderId,
      brokerOrderId: r.brokerOrderId,
      symbol: r.symbol,
      side: r.side as "buy" | "sell",
      purpose: r.purpose as "open" | "close",
      qty: r.qty,
      strategy: r.strategy as StrategyName,
      direction: r.direction as Direction,
      atrAtEntry: r.atrAtEntry,
      trailAtrMult: r.trailAtrMult,
      entryPrice: r.entryPrice,
      entryTime: r.entryTime?.toISOString() ?? null,
      exitReason: r.exitReason as TradeRecord["exitReason"] | null,
      entryOrderId: r.entryOrderId,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async createPendingOrder(order: Omit<PendingOrder, "id">): Promise<PendingOrder> {
    const [row] = await this.db
      .insert(schema.pendingOrders)
      .values({
        clientOrderId: order.clientOrderId,
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
        side: order.side,
        purpose: order.purpose,
        qty: order.qty,
        strategy: order.strategy,
        direction: order.direction,
        atrAtEntry: order.atrAtEntry,
        trailAtrMult: order.trailAtrMult,
        entryPrice: order.entryPrice,
        entryTime: order.entryTime ? new Date(order.entryTime) : null,
        exitReason: order.exitReason,
        entryOrderId: order.entryOrderId,
        createdAt: new Date(order.createdAt),
      })
      .returning();
    return { ...order, id: row.id };
  }

  async attachBrokerOrderId(id: number, brokerOrderId: string): Promise<void> {
    await this.db
      .update(schema.pendingOrders)
      .set({ brokerOrderId })
      .where(eq(schema.pendingOrders.id, id));
  }

  async getLatestFillTime(): Promise<string | null> {
    const [row] = await this.db
      .select({ time: schema.fills.transactionTime })
      .from(schema.fills)
      .orderBy(desc(schema.fills.transactionTime))
      .limit(1);
    return row?.time.toISOString() ?? null;
  }

  async insertFills(fills: Fill[]): Promise<Fill[]> {
    if (fills.length === 0) return [];
    const rows = await this.db
      .insert(schema.fills)
      .values(fills.map((f) => ({ ...f, transactionTime: new Date(f.transactionTime) })))
      .onConflictDoNothing()
      .returning({ id: schema.fills.id });
    const added = new Set(rows.map((r) => r.id));
    return fills.filter((f) => added.has(f.id));
  }

  async getUncheckedFills(before: string): Promise<Fill[]> {
    const rows = await this.db
      .select()
      .from(schema.fills)
      .where(and(isNull(schema.fills.checkedAt), lte(schema.fills.transactionTime, new Date(before))));
    return rows.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      symbol: r.symbol,
      side: r.side as "buy" | "sell",
      qty: r.qty,
      price: r.price,
      transactionTime: r.transactionTime.toISOString(),
    }));
  }

  async markFillsChecked(ids: string[], at: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.update(schema.fills).set({ checkedAt: new Date(at) }).where(inArray(schema.fills.id, ids));
  }

  async untrackedOrderIds(orderIds: string[]): Promise<string[]> {
    if (orderIds.length === 0) return [];
    const known = await Promise.all([
      this.db.select({ id: schema.trades.entryOrderId }).from(schema.trades).where(inArray(schema.trades.entryOrderId, orderIds)),
      this.db.select({ id: schema.trades.exitOrderId }).from(schema.trades).where(inArray(schema.trades.exitOrderId, orderIds)),
      this.db.select({ id: schema.positions.entryOrderId }).from(schema.positions).where(inArray(schema.positions.entryOrderId, orderIds)),
      this.db.select({ id: schema.pendingOrders.brokerOrderId }).from(schema.pendingOrders).where(inArray(schema.pendingOrders.brokerOrderId, orderIds)),
    ]);
    const seen = new Set(known.flat().map((r) => r.id));
    return orderIds.filter((id) => !seen.has(id));
  }

  async deletePendingOrder(id: number): Promise<void> {
    await this.db.delete(schema.pendingOrders).where(eq(schema.pendingOrders.id, id));
  }
}
