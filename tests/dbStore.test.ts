import { readdirSync, readFileSync } from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { schema } from "@/db";
import { DbStore } from "@/db/store";

/**
 * Runs DbStore's real SQL against PGlite (Postgres compiled to WASM, in
 * process), with the schema built from the checked-in drizzle migrations.
 */
async function freshStore(): Promise<{ store: DbStore; client: PGlite }> {
  const client = new PGlite();
  const dir = path.resolve(__dirname, "../drizzle");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await client.exec(readFileSync(path.join(dir, file), "utf8"));
  }
  return { store: new DbStore(drizzle(client, { schema })), client };
}

const TTL = 55;
const t0 = new Date("2026-12-08T15:00:00Z");
const later = (s: number) => new Date(t0.getTime() + s * 1000);

describe("DbStore tick lock", () => {
  let store: DbStore;
  let client: PGlite;

  beforeEach(async () => {
    ({ store, client } = await freshStore());
  });

  it("refuses a second tick while the lock is held, and allows it after release", async () => {
    const a = await store.acquireLock(t0, TTL);
    expect(a).toEqual(expect.any(String));
    expect(await store.acquireLock(later(10), TTL)).toBeNull();

    await store.releaseLock(a!);
    expect(await store.acquireLock(later(11), TTL)).toEqual(expect.any(String));
  });

  it("does not let an overrunning tick release a newer tick's lock (#13)", async () => {
    // Tick A takes the lock, then runs past its 55 s TTL.
    const a = await store.acquireLock(t0, TTL);
    // Tick B arrives after A's lock expired and takes it over.
    const b = await store.acquireLock(later(60), TTL);
    expect(b).toEqual(expect.any(String));
    expect(b).not.toBe(a);

    // A finally finishes and releases. That must not clear B's lock...
    await store.releaseLock(a!);

    // ...so a third tick, while B is still inside its TTL, is refused.
    expect(await store.acquireLock(later(70), TTL)).toBeNull();
    const { rows } = await client.query<{ lock_owner: string | null }>(
      `SELECT lock_owner FROM bot_state WHERE id = 1`,
    );
    expect(rows[0].lock_owner).toBe(b);
  });
});

describe("DbStore equity snapshots", () => {
  it("returns the time of the newest snapshot, or null when there is none", async () => {
    const { store } = await freshStore();
    expect(await store.getLatestEquitySnapshotTime()).toBeNull();

    await store.insertEquitySnapshot("2026-12-08T15:15:00.000Z", 100_100);
    await store.insertEquitySnapshot("2026-12-08T15:00:00.000Z", 100_000);
    expect(await store.getLatestEquitySnapshotTime()).toBe("2026-12-08T15:15:00.000Z");
  });
});

describe("DbStore restart reset (#31)", () => {
  it("keeps the first request, survives a tick's saveBotState, and clears on completion", async () => {
    const { store, client } = await freshStore();
    await store.requestReset(t0);
    await store.requestReset(later(30)); // repeat call must not move the request time

    // A tick that read state before the request must not wipe it when saving.
    await store.saveBotState({ lastBars: {}, lastHeartbeat: later(40).toISOString(), lastError: null, resetRequestedAt: null });
    expect((await store.getBotState()).resetRequestedAt).toBe(t0.toISOString());

    // A tick holding a stale/cancelled request must not record a baseline.
    expect(await store.completeReset(later(30).toISOString(), later(60).toISOString(), 1)).toBe(false);
    expect(await store.completeReset(t0.toISOString(), later(60).toISOString(), 75_000)).toBe(true);
    expect((await store.getBotState()).resetRequestedAt).toBeNull();
    const { rows } = await client.query<{ baseline_time: Date; baseline_equity: number }>(
      `SELECT baseline_time, baseline_equity FROM bot_state WHERE id = 1`,
    );
    expect(rows[0].baseline_time.toISOString()).toBe(later(60).toISOString());
    expect(rows[0].baseline_equity).toBe(75_000);
  });
});

describe("DbStore fills (#47)", () => {
  it("inserts idempotently by activity id, and finds orders no trade/position/pending order knows", async () => {
    const { store } = await freshStore();
    const f = (id: string, orderId: string) => ({
      id, orderId, symbol: "SPY", side: "buy" as const, qty: 1, price: 100, transactionTime: "2026-12-17T15:00:00.000Z",
    });
    expect(await store.insertFills([f("a1", "o1"), f("a2", "o2")])).toHaveLength(2);
    expect(await store.insertFills([f("a1", "o1"), f("a3", "o3")])).toEqual([f("a3", "o3")]);
    expect(await store.getLatestFillTime()).toBe("2026-12-17T15:00:00.000Z");

    await store.createPendingOrder({
      clientOrderId: "c", brokerOrderId: "o1", symbol: "SPY", side: "buy", purpose: "open", qty: 1,
      strategy: "mean_reversion", direction: "long", atrAtEntry: 1, trailAtrMult: null, entryPrice: null,
      entryTime: null, exitReason: null, entryOrderId: null, createdAt: "2026-12-17T15:00:00.000Z",
    });
    await store.insertTrade({
      closedAt: "2026-12-17T16:00:00.000Z", symbol: "SPY", strategy: "mean_reversion", direction: "long", qty: 1,
      entryPrice: 100, exitPrice: 101, pnl: 1, exitReason: "signal", entryTime: "2026-12-17T15:00:00.000Z",
      entryOrderId: "o2", exitOrderId: "o9",
    });
    expect((await store.getUncheckedFills("2026-12-17T15:00:00.000Z")).map((x) => x.id).sort()).toEqual(["a1", "a2", "a3"]);
    await store.markFillsChecked(["a1", "a2"], "2026-12-17T16:00:00.000Z");
    expect((await store.getUncheckedFills("2026-12-17T15:00:00.000Z")).map((x) => x.id)).toEqual(["a3"]);
    expect(await store.untrackedOrderIds(["o1", "o2", "o3", "o9"])).toEqual(["o3"]);
  });
});

describe("DbStore trade correction (#48)", () => {
  it("lists only legacy trades and corrects each exactly once", async () => {
    const { store, client } = await freshStore();
    const base = { entryOrderId: null, exitOrderId: null, closedAt: t0.toISOString(), symbol: "SPY", strategy: "mean_reversion" as const, direction: "long" as const, qty: 1, entryPrice: 1, exitPrice: 2, pnl: 1, exitReason: "signal" as const, entryTime: t0.toISOString() };
    await store.insertTrade(base);
    await store.insertTrade({ ...base, entryOrderId: "e", exitOrderId: "x" });
    const legacy = await store.getLegacyTrades();
    expect(legacy.map((t) => t.id)).toEqual([1]);
    const c = { id: 1, entryOrderId: "a", exitOrderId: "b", before: { qty: 1, entryPrice: 1, exitPrice: 2, pnl: 1 }, after: { qty: 5, entryPrice: 3, exitPrice: 4, pnl: 5 } };
    await store.applyTradeCorrection(c);
    await store.applyTradeCorrection({ ...c, after: { ...c.after, qty: 99 } }); // repeat is a no-op
    expect(await store.getLegacyTrades()).toEqual([]);
    const { rows } = await client.query<{ qty: number; exit_order_id: string }>(`SELECT qty, exit_order_id FROM trades WHERE id = 1`);
    expect(rows[0]).toEqual({ qty: 5, exit_order_id: "b" });
  });
});

describe("DbStore last hard stop", () => {
  it("looks only at the given strategy's hard stops, newest first", async () => {
    const { store } = await freshStore();
    const base = { entryOrderId: null, exitOrderId: null, symbol: "SPY", direction: "long" as const, qty: 1, entryPrice: 1, exitPrice: 0, pnl: -1, entryTime: t0.toISOString() };
    await store.insertTrade({ ...base, strategy: "mean_reversion", exitReason: "hard_stop", closedAt: "2026-12-22T15:05:00.000Z" });
    await store.insertTrade({ ...base, strategy: "momentum_12m", exitReason: "signal", closedAt: "2026-12-22T16:00:00.000Z" });
    expect(await store.getLastHardStopTime("SPY", "momentum_12m")).toBeNull();
    await store.insertTrade({ ...base, strategy: "momentum_12m", exitReason: "hard_stop", closedAt: "2026-12-20T15:00:00.000Z" });
    await store.insertTrade({ ...base, strategy: "momentum_12m", exitReason: "hard_stop", closedAt: "2026-12-21T15:00:00.000Z" });
    expect(await store.getLastHardStopTime("SPY", "momentum_12m")).toBe("2026-12-21T15:00:00.000Z");
    expect(await store.getLastHardStopTime("SPY", "mean_reversion")).toBe("2026-12-22T15:05:00.000Z");
    expect(await store.getLastHardStopTime("QQQ", "momentum_12m")).toBeNull();
  });
});
