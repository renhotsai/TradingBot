import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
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
      entryOrderId: p.entryOrderId ?? null,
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
      entryOrderId: t.entryOrderId ?? null,
      exitOrderId: t.exitOrderId ?? null,
    });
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
        entryOrderId: order.entryOrderId ?? null,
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

  async deletePendingOrder(id: number): Promise<void> {
    await this.db.delete(schema.pendingOrders).where(eq(schema.pendingOrders.id, id));
  }

  async insertFills(fills: Fill[], checked: boolean): Promise<void> {
    if (!fills.length) return;
    await this.db
      .insert(schema.fills)
      .values(fills.map((f) => ({ ...f, time: new Date(f.time), checked })))
      .onConflictDoNothing();
  }

  async getLatestFillTime(): Promise<string | null> {
    const [row] = await this.db
      .select({ time: schema.fills.time })
      .from(schema.fills)
      .orderBy(desc(schema.fills.time))
      .limit(1);
    return row?.time.toISOString() ?? null;
  }

  async getUncheckedFills(olderThan: string): Promise<Fill[]> {
    const rows = await this.db
      .select()
      .from(schema.fills)
      .where(and(eq(schema.fills.checked, false), lt(schema.fills.time, new Date(olderThan))));
    return rows.map(({ checked: _c, ...r }) => ({ ...r, time: r.time.toISOString() }));
  }

  async markFillsChecked(activityIds: string[]): Promise<void> {
    if (!activityIds.length) return;
    await this.db
      .update(schema.fills)
      .set({ checked: true })
      .where(inArray(schema.fills.activityId, activityIds));
  }

  async getKnownOrderIds(): Promise<Set<string>> {
    const [t, p, o] = await Promise.all([
      this.db.select({ a: schema.trades.entryOrderId, b: schema.trades.exitOrderId }).from(schema.trades),
      this.db.select({ a: schema.positions.entryOrderId }).from(schema.positions),
      this.db
        .select({ a: schema.pendingOrders.brokerOrderId })
        .from(schema.pendingOrders)
        .where(isNotNull(schema.pendingOrders.brokerOrderId)),
    ]);
    const ids = new Set<string>();
    for (const r of [...t, ...p, ...o]) for (const v of Object.values(r)) if (v) ids.add(v);
    return ids;
  }
}
