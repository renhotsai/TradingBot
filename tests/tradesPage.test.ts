import { readdirSync, readFileSync } from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { schema } from "@/db";
import { PAGE_SIZE, queryTradesPage } from "@/lib/trades";

async function freshDb() {
  const client = new PGlite();
  const dir = path.resolve(__dirname, "../drizzle");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await client.exec(readFileSync(path.join(dir, f), "utf8"));
  }
  return drizzle(client, { schema });
}

const trade = (i: number, strategy: string, pnl: number) => ({
  closedAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
  entryTime: new Date(Date.UTC(2026, 11, 1, 0, 0)),
  symbol: "SPY",
  strategy,
  direction: "long",
  qty: 1,
  entryPrice: 100,
  exitPrice: 100 + pnl,
  pnl,
  exitReason: "signal",
});

describe("queryTradesPage", () => {
  it("paginates newest first and aggregates stats over every trade, not just the page", async () => {
    const db = await freshDb();
    // 30 trades: mean_reversion even i wins +2, odd i loses -1; plus 5 trend trades.
    const rows = Array.from({ length: 30 }, (_, i) =>
      trade(i, "mean_reversion", i % 2 === 0 ? 2 : -1),
    ).concat(Array.from({ length: 5 }, (_, i) => trade(30 + i, "trend_following", 10)));
    await db.insert(schema.trades).values(rows);

    const p1 = await queryTradesPage(db, 1, null);
    expect(p1.trades).toHaveLength(PAGE_SIZE);
    expect(p1.total).toBe(35);
    expect(p1.trades[0].closedAt > p1.trades[1].closedAt).toBe(true);
    const p2 = await queryTradesPage(db, 2, null);
    expect(p2.trades).toHaveLength(10);
    expect((await queryTradesPage(db, 3, null)).trades).toHaveLength(0);

    expect(p1.stats).toEqual(p2.stats);
    expect(p1.stats).toEqual([
      { strategy: "trend_following", count: 5, wins: 5, pnl: 50 },
      { strategy: "mean_reversion", count: 30, wins: 15, pnl: 15 },
    ]);
  });

  it("scopes to trades closed after the baseline", async () => {
    const db = await freshDb();
    await db.insert(schema.trades).values([trade(1, "a", 1), trade(5, "a", 1), trade(9, "a", -3)]);
    const page = await queryTradesPage(db, 1, new Date(Date.UTC(2026, 11, 1, 0, 5)));
    expect(page.total).toBe(1);
    expect(page.stats).toEqual([{ strategy: "a", count: 1, wins: 0, pnl: -3 }]);
  });
});
