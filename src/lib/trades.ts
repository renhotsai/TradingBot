import { count, desc, gt, sql, type SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { schema } from "@/db";
import type { StrategyStat, TradeView, TradesPage } from "./types";

export const PAGE_SIZE = 25;

type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Page of trades (newest first) plus per-strategy stats over ALL matching trades. */
export async function queryTradesPage(
  db: Db,
  page: number,
  since: Date | null,
): Promise<TradesPage> {
  const where: SQL | undefined = since ? gt(schema.trades.closedAt, since) : undefined;
  const [rows, statRows] = await Promise.all([
    db
      .select()
      .from(schema.trades)
      .where(where)
      .orderBy(desc(schema.trades.closedAt), desc(schema.trades.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE),
    db
      .select({
        strategy: schema.trades.strategy,
        count: count(),
        wins: sql<number>`count(*) filter (where ${schema.trades.pnl} > 0)`.mapWith(Number),
        pnl: sql<number>`coalesce(sum(${schema.trades.pnl}), 0)`.mapWith(Number),
      })
      .from(schema.trades)
      .where(where)
      .groupBy(schema.trades.strategy),
  ]);
  const stats = statRows.sort((a, b) => b.pnl - a.pnl);
  return {
    trades: rows.map((r) => ({
      closedAt: r.closedAt.toISOString(),
      entryTime: r.entryTime.toISOString(),
      symbol: r.symbol,
      strategy: r.strategy,
      direction: r.direction as "long" | "short",
      qty: r.qty,
      entryPrice: r.entryPrice,
      exitPrice: r.exitPrice,
      pnl: r.pnl,
      exitReason: r.exitReason,
    })),
    total: stats.reduce((n, s) => n + s.count, 0),
    page,
    pageSize: PAGE_SIZE,
    stats,
  };
}

/** Same shape as queryTradesPage, for the no-database sample mode. */
export function pageOfTrades(all: TradeView[], page: number, since: string | null): TradesPage {
  const sorted = all
    .filter((t) => !since || t.closedAt > since)
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt));
  const byStrategy = new Map<string, StrategyStat>();
  for (const t of sorted) {
    const s = byStrategy.get(t.strategy) ?? { strategy: t.strategy, count: 0, wins: 0, pnl: 0 };
    s.count += 1;
    if (t.pnl > 0) s.wins += 1;
    s.pnl += t.pnl;
    byStrategy.set(t.strategy, s);
  }
  return {
    trades: sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    total: sorted.length,
    page,
    pageSize: PAGE_SIZE,
    stats: [...byStrategy.values()].sort((a, b) => b.pnl - a.pnl),
  };
}
