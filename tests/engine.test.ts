import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INSTRUMENTS, timeframeString, type InstrumentConfig } from "@/config";
import { TradingEngine, completedCandles, shouldSnapshotEquity, tradingDate } from "@/bot/engine";
import { computeAtr } from "@/bot/riskManager";
import { emaSeries } from "@/bot/strategies/trendFollowing";
import type { Position } from "@/bot/store";
import { FakeBroker, MemoryStore, makeCandles } from "./helpers";

const now = new Date("2026-07-20T18:00:00Z");

// The live config now runs daily momentum; these tests exercise the engine's
// generic paths through the original short-term strategies, so swap them in.
const LIVE_INSTRUMENTS = [...INSTRUMENTS];
const equityBase = { assetClass: "equity", canShort: true } as const;
const LEGACY_INSTRUMENTS: InstrumentConfig[] = [
  { ...equityBase, symbol: "SPY", strategy: "mean_reversion", timeframeMinutes: 15, barsToFetch: 200, meanReversion: { period: 20, zThreshold: 1.5, trendBars: 130 } },
  { ...equityBase, symbol: "QQQ", strategy: "mean_reversion", timeframeMinutes: 15, barsToFetch: 200, meanReversion: { period: 20, zThreshold: 1.8, trendBars: 130 } },
  { symbol: "BTC/USD", assetClass: "crypto", strategy: "momentum_breakout", timeframeMinutes: 60, barsToFetch: 120, canShort: false, momentumBreakout: { period: 20, volumeMult: 1.5, trailAtrMult: 2 } },
  { ...equityBase, symbol: "GLD", strategy: "trend_following", timeframeMinutes: 240, barsToFetch: 500, trendFollowing: { emaFast: 50, emaSlow: 200, trailAtrMult: 3 } },
  { ...equityBase, symbol: "USO", strategy: "trend_following", timeframeMinutes: 240, barsToFetch: 500, trendFollowing: { emaFast: 50, emaSlow: 200, trailAtrMult: 3 } },
];
const useInstruments = (list: InstrumentConfig[]) => INSTRUMENTS.splice(0, INSTRUMENTS.length, ...list);

function meanRevCloses(finalClose: number): number[] {
  return [
    // History far enough back (and low enough) that the 130-bar trend filter allows a long at 97.5.
    ...Array.from({ length: 110 }, () => 90),
    ...Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 101 : 99)),
    finalClose,
  ];
}

function breakoutCandles(finalClose: number, finalVolume: number) {
  const closes = [
    ...Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 90.5 : 109.5)),
    finalClose,
  ];
  const volumes = [...Array.from({ length: 20 }, () => 1000), finalVolume];
  return makeCandles({ closes, timeframeMinutes: 60, now, volumes });
}

function openPosition(overrides: Partial<Position>): Position {
  return {
    symbol: "SPY",
    strategy: "mean_reversion",
    direction: "long",
    entryOrderId: null,
    qty: 100,
    entryPrice: 97.4,
    entryTime: "2026-07-20T15:00:00Z",
    atrAtEntry: 2,
    hardStop: 95.4,
    watermark: 97.4,
    trailStop: null,
    trailAtrMult: null,
    lastPrice: null,
    ...overrides,
  };
}

/** Seeds a position into both the DB and the broker's own ledger, so the
 * engine's broker-vs-DB reconciliation checks see them as already in sync. */
async function seed(store: MemoryStore, broker: FakeBroker, position: Position): Promise<void> {
  await store.upsertPosition(position);
  broker.brokerPositions.set(position.symbol, {
    symbol: position.symbol,
    side: position.direction,
    qty: position.qty,
    avgEntryPrice: position.entryPrice,
  });
}

describe("TradingEngine.runTick", () => {
  let broker: FakeBroker;
  let store: MemoryStore;
  let engine: TradingEngine;

  beforeEach(() => {
    useInstruments(LEGACY_INSTRUMENTS);
    broker = new FakeBroker();
    store = new MemoryStore();
    engine = new TradingEngine(broker, store);
  });
  afterEach(() => useInstruments(LIVE_INSTRUMENTS));

  it("opens an ATR-sized long on a mean-reversion signal and doesn't re-fire on the same bar", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.prices.set("SPY", 97.4);

    const report = await engine.runTick(now);
    expect(report.errors).toEqual([]);

    const pos = store.positions.get("SPY");
    expect(pos).toBeDefined();
    expect(pos!.direction).toBe("long");

    const atr = computeAtr(candles, 14)!;
    const expectedQty = Math.floor((100_000 * 0.01) / atr);
    expect(pos!.qty).toBe(expectedQty);
    expect(pos!.entryPrice).toBe(97.4);
    expect(pos!.hardStop).toBeCloseTo(97.4 - atr, 10);
    expect(pos!.trailStop).toBeNull(); // mean reversion has no trailing stop
    expect(broker.orders).toEqual([{ symbol: "SPY", side: "buy", qty: expectedQty }]);

    // Same bar again: the engine must not act twice.
    await engine.runTick(now);
    expect(broker.orders).toHaveLength(1);
    expect(store.trades).toHaveLength(0);
  });

  it("skips a new mean-reversion entry for the cooldown after a hard stop on that symbol", async () => {
    await store.insertTrade({
      closedAt: new Date(now.getTime() - 60 * 60_000).toISOString(), symbol: "SPY", strategy: "mean_reversion",
      direction: "long", qty: 10, entryPrice: 100, exitPrice: 99, pnl: -10, exitReason: "hard_stop",
      entryTime: new Date(now.getTime() - 90 * 60_000).toISOString(), entryOrderId: null, exitOrderId: null,
    });
    broker.bars.set("SPY", makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now }));
    broker.prices.set("SPY", 97.4);

    const report = await engine.runTick(now);
    expect(report.actions.join()).toContain("cooldown");
    expect(broker.orders).toEqual([]);
  });

  it("closes a position when the hard stop is breached and logs the trade", async () => {
    const pos = openPosition({ hardStop: 95.4, qty: 100 });
    await seed(store, broker, pos);
    broker.prices.set("SPY", 95.0); // below the hard stop
    broker.bars.set("SPY", []);

    await engine.runTick(now);

    expect(store.positions.has("SPY")).toBe(false);
    expect(broker.orders).toEqual([{ symbol: "SPY", side: "sell", qty: 100 }]);
    expect(store.trades).toHaveLength(1);
    const trade = store.trades[0];
    expect(trade.exitReason).toBe("hard_stop");
    expect(trade.pnl).toBeCloseTo((95.0 - 97.4) * 100, 10);
  });

  it("records Alpaca order ids on the position and the closed trade, with no orphan-fill alert (#47)", async () => {
    broker.bars.set("SPY", makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now }));
    broker.prices.set("SPY", 97.4);
    expect((await engine.runTick(now)).errors).toEqual([]);
    expect(store.positions.get("SPY")!.entryOrderId).toBe("fake-1");

    broker.prices.set("SPY", 90); // below the hard stop
    const later = new Date(now.getTime() + 60_000);
    expect((await engine.runTick(later)).errors).toEqual([]);
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0]).toMatchObject({ entryOrderId: "fake-1", exitOrderId: "fake-2" });
    expect(store.fills.map((f) => f.orderId)).toEqual(["fake-1", "fake-2"]);
  });

  it("flags a fill no trade, position or pending order knows about, once (#47)", async () => {
    broker.fills.push({
      id: "act-x", orderId: "ghost", symbol: "SPY", side: "buy", qty: 5, price: 100,
      transactionTime: new Date(now.getTime() - 4 * 60_000).toISOString(),
    });
    const first = await engine.runTick(now);
    expect(first.errors.join(" ")).toContain("FILL without a trade: order ghost");
    expect((await engine.runTick(new Date(now.getTime() + 60_000))).errors).toEqual([]);
  });

  it("exits a mean-reversion long once price returns to the moving average", async () => {
    await seed(store, broker, openPosition({ qty: 50 }));
    broker.prices.set("SPY", 100.5);
    broker.bars.set(
      "SPY",
      makeCandles({ closes: meanRevCloses(100.5), timeframeMinutes: 15, now }),
    );

    await engine.runTick(now);

    expect(store.positions.has("SPY")).toBe(false);
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0].exitReason).toBe("signal");
  });

  it("blocks a BTC long when SPY and QQQ are both long (correlation filter)", async () => {
    await store.upsertPosition(openPosition({ symbol: "SPY" }));
    await store.upsertPosition(openPosition({ symbol: "QQQ", entryPrice: 500, hardStop: 490, watermark: 500 }));
    broker.prices.set("SPY", 100);
    broker.prices.set("QQQ", 505);
    broker.bars.set("BTC/USD", breakoutCandles(111, 2000));

    const report = await engine.runTick(now);

    expect(broker.orders).toHaveLength(0);
    expect(store.positions.has("BTC/USD")).toBe(false);
    expect(report.actions.join(" ")).toContain("correlation filter");
  });

  it("flattens instead of shorting BTC on a confirmed breakdown", async () => {
    await seed(
      store,
      broker,
      openPosition({
        symbol: "BTC/USD",
        strategy: "momentum_breakout",
        qty: 0.01,
        entryPrice: 100,
        hardStop: 85,
        trailStop: 86,
        trailAtrMult: 2,
        watermark: 100,
      }),
    );
    broker.prices.set("BTC/USD", 89.5); // above stored stops, below the range low
    broker.bars.set("BTC/USD", breakoutCandles(89, 2000));

    await engine.runTick(now);

    expect(store.positions.has("BTC/USD")).toBe(false);
    expect(broker.orders).toEqual([{ symbol: "BTC/USD", side: "sell", qty: 0.01 }]);
    // Long-only instrument: the short signal must not open a short.
    expect(store.trades).toHaveLength(1);
  });

  it("skips equities when the market is closed but still trades crypto", async () => {
    broker.marketOpen = false;
    broker.bars.set("SPY", makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now }));
    broker.bars.set("BTC/USD", breakoutCandles(111, 2000));
    broker.prices.set("BTC/USD", 111);

    await engine.runTick(now);

    expect(broker.orders).toHaveLength(1);
    expect(broker.orders[0].symbol).toBe("BTC/USD");
    expect(broker.orders[0].side).toBe("buy");
    expect(store.positions.has("SPY")).toBe(false);
    const btc = store.positions.get("BTC/USD");
    expect(btc).toBeDefined();
    expect(Number.isInteger(btc!.qty)).toBe(false); // fractional crypto sizing
    expect(btc!.trailAtrMult).toBe(2);
    expect(btc!.trailStop).not.toBeNull();
  });

  it("holds a pending order instead of writing the position until the fill is confirmed", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.noImmediateFill.add("SPY"); // order accepted but not yet confirmed filled

    const report = await engine.runTick(now);
    expect(report.errors).toEqual([]);
    expect(store.positions.has("SPY")).toBe(false); // not written yet
    expect(store.pendingOrders.size).toBe(1);
    const pending = [...store.pendingOrders.values()][0];
    expect(pending.symbol).toBe("SPY");
    expect(pending.purpose).toBe("open");
    expect(pending.brokerOrderId).not.toBeNull();
    expect(broker.orders).toHaveLength(1);

    // Same bar, order still unresolved: must not submit a second order.
    await engine.runTick(now);
    expect(broker.orders).toHaveLength(1);
    expect(store.pendingOrders.size).toBe(1);

    // Broker confirms the fill on a later tick.
    await broker.resolveOrder(pending.brokerOrderId!, 97.6, pending.qty);
    broker.prices.set("SPY", 97.6); // needed for this tick's own stop-check on the newly opened position
    const report2 = await engine.runTick(now);
    expect(report2.errors).toEqual([]);
    expect(store.pendingOrders.size).toBe(0);
    const pos = store.positions.get("SPY");
    expect(pos).toBeDefined();
    expect(pos!.entryPrice).toBe(97.6);
    expect(pos!.qty).toBe(pending.qty);
  });

  it("keeps a partially filled order pending and records the final filled qty (#32)", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.noImmediateFill.add("SPY");
    await engine.runTick(now);
    const pending = [...store.pendingOrders.values()][0];

    broker.partialFill(pending.brokerOrderId!, 97.5, 10);
    broker.prices.set("SPY", 97.5);
    await engine.runTick(now);
    expect(store.positions.has("SPY")).toBe(false);
    expect(store.pendingOrders.size).toBe(1);

    await broker.resolveOrder(pending.brokerOrderId!, 97.6, pending.qty);
    broker.prices.set("SPY", 97.6);
    const done = await engine.runTick(now);
    expect(done.errors).toEqual([]);
    expect(store.pendingOrders.size).toBe(0);
    expect(store.positions.get("SPY")!.qty).toBe(pending.qty);
  });

  it("records a cancelled-after-partial-fill open at the filled qty, and does not adopt mid-fill (#32)", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.noImmediateFill.add("SPY");
    await engine.runTick(now);
    const pending = [...store.pendingOrders.values()][0];

    broker.partialFill(pending.brokerOrderId!, 97.5, 10); // broker now holds 10 SPY
    broker.prices.set("SPY", 97.5);
    const mid = await engine.runTick(now);
    expect(store.positions.has("SPY")).toBe(false); // not adopted while the order is live
    expect(mid.errors.join()).not.toContain("RECONCILE");

    broker.endOrder(pending.brokerOrderId!, "canceled", 97.5, 10);
    await engine.runTick(now);
    expect(store.pendingOrders.size).toBe(0);
    expect(store.positions.get("SPY")!.qty).toBe(10);
  });

  it("cancels an order stuck partially filled after the max age and settles on the filled qty (#46)", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.noImmediateFill.add("SPY");
    await engine.runTick(now);
    const pending = [...store.pendingOrders.values()][0];
    broker.partialFill(pending.brokerOrderId!, 97.5, 10);
    broker.prices.set("SPY", 97.5);

    await engine.runTick(new Date(now.getTime() + 60_000)); // young: still waiting
    expect(broker.cancelled).toEqual([]);
    expect(store.pendingOrders.size).toBe(1);

    const late = await engine.runTick(new Date(now.getTime() + 6 * 60_000));
    expect(broker.cancelled).toEqual([pending.brokerOrderId]);
    expect(late.errors.join()).toContain("cancelling the rest");
    expect(store.pendingOrders.size).toBe(0);
    expect(store.positions.get("SPY")!.qty).toBe(10);
  });

  it("drops a stale pending order the broker never heard of, so the stray position is adopted (#46)", async () => {
    broker.bars.set("SPY", makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now }));
    broker.prices.set("SPY", 97.5);
    await store.createPendingOrder({
      clientOrderId: "lost", brokerOrderId: null, symbol: "SPY", side: "buy", purpose: "open", qty: 10,
      strategy: "mean_reversion", direction: "long", atrAtEntry: 2, trailAtrMult: null,
      entryPrice: null, entryTime: null, exitReason: null, entryOrderId: null, createdAt: new Date(now.getTime() - 10 * 60_000).toISOString(),
    });
    broker.brokerPositions.set("SPY", { symbol: "SPY", side: "long", qty: 10, avgEntryPrice: 97 });
    const report = await engine.runTick(now);
    expect(report.errors.join()).toContain("unknown to broker");
    expect(store.pendingOrders.size).toBe(0);
    expect(store.positions.get("SPY")?.qty).toBe(10);
  });

  it("does not resubmit a close order while one is pending, and finalizes the trade once confirmed", async () => {
    await seed(store, broker, openPosition({ hardStop: 95.4, qty: 100 }));
    broker.prices.set("SPY", 95.0); // below the hard stop
    broker.bars.set("SPY", []);
    broker.noImmediateFill.add("SPY");

    const report = await engine.runTick(now);
    expect(report.errors).toEqual([]);
    expect(store.positions.has("SPY")).toBe(true); // close not confirmed yet
    expect(store.pendingOrders.size).toBe(1);
    const pending = [...store.pendingOrders.values()][0];
    expect(pending.purpose).toBe("close");
    expect(broker.orders).toHaveLength(1);

    // Stop is still breached, but a close is already in flight: must not resubmit.
    await engine.runTick(now);
    expect(broker.orders).toHaveLength(1);
    expect(store.positions.has("SPY")).toBe(true);

    broker.noImmediateFill.delete("SPY");
    await broker.resolveOrder(pending.brokerOrderId!, 95.0, 100);
    await engine.runTick(now);
    expect(store.positions.has("SPY")).toBe(false);
    expect(store.pendingOrders.size).toBe(0);
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0].exitReason).toBe("hard_stop");
  });

  it("keeps the position (reduced qty, same stop) when a close is cancelled after a partial fill (#32)", async () => {
    await seed(store, broker, openPosition({ hardStop: 95.4, qty: 100 }));
    broker.prices.set("SPY", 95.0);
    broker.bars.set("SPY", []);
    broker.noImmediateFill.add("SPY");
    await engine.runTick(now);
    const pending = [...store.pendingOrders.values()][0];

    broker.partialFill(pending.brokerOrderId!, 95.0, 60);
    broker.endOrder(pending.brokerOrderId!, "canceled", 95.0, 60);
    await engine.runTick(now);
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0].qty).toBe(60);
    // Stop still breached, so the next close for the remaining 40 goes out.
    expect([...store.pendingOrders.values()].map((o) => o.qty)).toEqual([40]);
    const left = store.positions.get("SPY");
    expect(left?.qty).toBe(40);
    expect(left?.hardStop).toBe(95.4);
  });

  it("does not submit a second close in the same tick when a stop close is still pending (#12)", async () => {
    // Phase 1: the hard stop is breached, but the close order doesn't fill
    // within the confirmation poll, so the position row stays in the DB.
    await seed(store, broker, openPosition({ hardStop: 95.4, qty: 100 }));
    broker.prices.set("SPY", 95.0);
    broker.noImmediateFill.add("SPY");
    // Phase 2: the same tick also sees a mean-reversion exit signal on SPY.
    broker.bars.set(
      "SPY",
      makeCandles({ closes: meanRevCloses(100.5), timeframeMinutes: 15, now }),
    );

    const report = await engine.runTick(now);

    // Only the stop close goes out. A second sell would flip the long short
    // once both fill.
    expect(broker.orders).toEqual([{ symbol: "SPY", side: "sell", qty: 100 }]);
    expect(store.pendingOrders.size).toBe(1);
    expect([...store.pendingOrders.values()][0].exitReason).toBe("hard_stop");
    expect(report.errors).toEqual([]);
  });

  it("waits for a reversal's close to fill before opening the other side", async () => {
    // Uptrend then collapse, cut at the bar where the 50 EMA crosses below the
    // 200 EMA: trend following on a long GLD position now wants to go short.
    const closes: number[] = [];
    for (let i = 0; i < 250; i++) closes.push(100 + i * 0.5);
    for (let i = 0; i < 120; i++) closes.push(225 - i * 1.5);
    let crossEnd = -1;
    for (let end = 201; end <= closes.length; end++) {
      const fast = emaSeries(closes.slice(0, end), 50);
      const slow = emaSeries(closes.slice(0, end), 200);
      if (fast[fast.length - 1] < slow[slow.length - 1]) {
        crossEnd = end;
        break;
      }
    }
    expect(crossEnd).toBeGreaterThan(0);
    const candles = makeCandles({ closes: closes.slice(0, crossEnd), timeframeMinutes: 240, now });
    const lastClose = candles[candles.length - 1].close;

    await seed(
      store,
      broker,
      openPosition({
        symbol: "GLD",
        strategy: "trend_following",
        qty: 10,
        entryPrice: lastClose,
        hardStop: lastClose - 50, // far away: no stop fires
        watermark: lastClose,
        trailAtrMult: 3,
      }),
    );
    broker.bars.set("GLD", candles);
    broker.prices.set("GLD", lastClose);
    broker.noImmediateFill.add("GLD");

    const report = await engine.runTick(now);

    // Only the close of the long goes out; the short entry waits for a later
    // tick, after the close is confirmed.
    expect(broker.orders).toEqual([{ symbol: "GLD", side: "sell", qty: 10 }]);
    expect([...store.pendingOrders.values()].map((p) => p.purpose)).toEqual(["close"]);
    expect(report.errors).toEqual([]);
  });

  it("cleans up the pending order record when the broker rejects the order outright", async () => {
    const candles = makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now });
    broker.bars.set("SPY", candles);
    broker.prices.set("SPY", 97.4);
    broker.failSymbols.add("SPY");

    const report = await engine.runTick(now);
    expect(report.errors.join(" ")).toContain("insufficient balance");
    expect(store.positions.has("SPY")).toBe(false);
    expect(store.pendingOrders.size).toBe(0);
    expect(broker.orders).toHaveLength(0);
  });

  it("adopts a broker position the DB has no record of, protecting it with a stop the same tick", async () => {
    // Broker already holds a position the DB has never recorded (e.g. a
    // manual trade, or one opened before this reconciliation logic existed).
    // Reported as "BTCUSD" — Alpaca's positions endpoints identify crypto
    // without the slash even though orders/bars use "BTC/USD" — must still
    // match against the configured instrument and adopt under our own
    // canonical symbol.
    broker.brokerPositions.set("BTCUSD", { symbol: "BTCUSD", side: "long", qty: 0.01, avgEntryPrice: 100 });
    broker.bars.set("BTC/USD", breakoutCandles(105, 1000)); // enough bars for ATR; volume too low to also trigger a signal
    broker.prices.set("BTC/USD", 105);

    const report = await engine.runTick(now);

    expect(report.errors.join(" ")).toContain("RECONCILE mismatch");
    expect(report.actions.join(" ")).toContain("adopted untracked");
    const pos = store.positions.get("BTC/USD");
    expect(pos).toBeDefined();
    expect(pos!.direction).toBe("long");
    expect(pos!.qty).toBe(0.01);
    expect(pos!.entryPrice).toBe(100); // the broker's real avg entry price, not the current price
    expect(pos!.hardStop).toBeLessThan(100);
    expect(broker.orders).toHaveLength(0); // adoption itself never places an order
  });

  it("does not re-adopt a position already tracked under its canonical symbol", async () => {
    await store.upsertPosition(
      openPosition({
        symbol: "BTC/USD",
        strategy: "momentum_breakout",
        qty: 0.01,
        entryPrice: 100,
        hardStop: 85,
        trailStop: 86,
        trailAtrMult: 2,
        watermark: 100,
      }),
    );
    // Broker reports it back without the slash, as Alpaca does — must still
    // be recognized as already tracked, not re-adopted every tick (which
    // would reset its entry price and stop each time).
    broker.brokerPositions.set("BTCUSD", { symbol: "BTCUSD", side: "long", qty: 0.01, avgEntryPrice: 100 });
    broker.prices.set("BTC/USD", 100);
    broker.bars.set("BTC/USD", []);

    const report = await engine.runTick(now);

    expect(report.actions.join(" ")).not.toContain("adopted untracked");
    expect(report.errors.join(" ")).not.toContain("RECONCILE mismatch");
    expect(store.positions.get("BTC/USD")!.entryPrice).toBe(100);
  });

  it("closes using the broker's actual quantity when it differs from the DB's recorded quantity", async () => {
    await seed(store, broker, openPosition({ hardStop: 95.4, qty: 100 }));
    // Simulate the kind of rounding drift a real fill can leave behind.
    broker.brokerPositions.set("SPY", { symbol: "SPY", side: "long", qty: 99.5, avgEntryPrice: 97.4 });
    broker.prices.set("SPY", 95.0); // below the hard stop
    broker.bars.set("SPY", []);

    const report = await engine.runTick(now);
    expect(report.actions.join(" ")).toContain("qty mismatch");
    expect(broker.orders).toEqual([{ symbol: "SPY", side: "sell", qty: 99.5 }]);
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0].qty).toBe(99.5);
  });

  it("drops a stale DB position instead of submitting a close when the broker already shows it flat", async () => {
    await store.upsertPosition(openPosition({ hardStop: 95.4, qty: 100 }));
    // Deliberately leave broker.brokerPositions empty for "SPY" — the DB
    // thinks there's a position, but the broker (the source of truth)
    // doesn't; this is the state a desync eventually reaches.
    broker.prices.set("SPY", 95.0); // below the hard stop
    broker.bars.set("SPY", []);

    const report = await engine.runTick(now);
    expect(report.errors.join(" ")).toContain("RECONCILE mismatch");
    expect(broker.orders).toHaveLength(0);
    expect(store.positions.has("SPY")).toBe(false);
    expect(store.trades).toHaveLength(0);
  });

  it("blocks new equity entries below the equity-trading minimum but still trades crypto", async () => {
    broker.account = { equity: 1000, buyingPower: 2000 }; // below RISK.equityTradingMinEquity
    broker.bars.set("SPY", makeCandles({ closes: meanRevCloses(97.5), timeframeMinutes: 15, now }));
    broker.prices.set("SPY", 97.4);
    broker.bars.set("BTC/USD", breakoutCandles(111, 2000));
    broker.prices.set("BTC/USD", 111);

    const report = await engine.runTick(now);

    expect(store.positions.has("SPY")).toBe(false); // equity entry blocked
    expect(report.actions.join(" ")).toContain("equity trading disabled");
    expect(store.positions.get("BTC/USD")).toBeDefined(); // crypto still trades
    expect(broker.orders.every((o) => o.symbol === "BTC/USD")).toBe(true);
  });

  it("still manages and closes an existing equity position even below the equity-trading minimum", async () => {
    broker.account = { equity: 1000, buyingPower: 2000 };
    await seed(store, broker, openPosition({ hardStop: 95.4, qty: 100 }));
    broker.prices.set("SPY", 95.0); // below the hard stop
    broker.bars.set("SPY", []);

    await engine.runTick(now);

    expect(store.positions.has("SPY")).toBe(false); // closed despite low equity
    expect(store.trades).toHaveLength(1);
    expect(store.trades[0].exitReason).toBe("hard_stop");
  });

  describe("restart reset (#31)", () => {
    it("closes every position as 'reset', blocks new entries, and records the baseline once flat", async () => {
      await seed(store, broker, openPosition({ qty: 100 }));
      await seed(store, broker, openPosition({ symbol: "GLD", strategy: "trend_following", qty: 10, hardStop: 1 }));
      broker.prices.set("SPY", 97.0);
      broker.prices.set("GLD", 200);
      // A fresh BTC breakout signal that would normally open a position.
      broker.bars.set("BTC/USD", breakoutCandles(111, 2000));
      broker.prices.set("BTC/USD", 111);
      await store.requestReset(now);
      // A snapshot one minute ago: the regular 15-minute rule would skip this tick.
      await store.insertEquitySnapshot(new Date(now.getTime() - 60_000).toISOString(), 74_000);
      const pre = { equity: 74_000, buyingPower: 74_000 };
      const post = { equity: 75_000, buyingPower: 75_000 };
      let reads = 0;
      broker.getAccount = async () => (reads++ === 0 ? pre : post); // equity changes once closes fill

      const report = await engine.runTick(now);

      expect(report.errors).toEqual([]);
      expect(broker.orders.map((o) => o.symbol).sort()).toEqual(["GLD", "SPY"]);
      expect(store.trades.map((t) => t.exitReason)).toEqual(["reset", "reset"]);
      expect(store.positions.size).toBe(0);
      expect(store.state.resetRequestedAt).toBeNull();
      expect(store.baseline).toEqual({ time: now.toISOString(), equity: 75_000 });
      expect(store.equitySnapshots.at(-1)?.equity).toBe(75_000);
    });

    it("reports a stuck reset when Alpaca holds a position the bot can't adopt", async () => {
      // SPY with no bars: adoption fails, so nothing will ever close it.
      broker.brokerPositions.set("SPY", { symbol: "SPY", side: "long", qty: 5, avgEntryPrice: 100 });
      await store.requestReset(now);

      const report = await engine.runTick(now);
      expect(report.errors.some((e) => e.startsWith("reset blocked: Alpaca holds SPY"))).toBe(true);
      expect(store.baseline).toBeNull();

      await store.cancelReset();
      expect(store.state.resetRequestedAt).toBeNull();
    });

    it("waits for equity closes until the market opens before recording the baseline", async () => {
      await seed(store, broker, openPosition({ qty: 100 }));
      await seed(store, broker, openPosition({ symbol: "BTC/USD", strategy: "momentum_breakout", qty: 0.5, hardStop: 1 }));
      broker.prices.set("SPY", 97.0);
      broker.prices.set("BTC/USD", 100);
      await store.requestReset(now);
      broker.marketOpen = false;

      await engine.runTick(now);
      expect(broker.orders.map((o) => o.symbol)).toEqual(["BTC/USD"]);
      expect(store.positions.has("SPY")).toBe(true);
      expect(store.baseline).toBeNull();
      expect(store.state.resetRequestedAt).not.toBeNull();

      broker.marketOpen = true;
      await engine.runTick(now);
      expect(store.positions.size).toBe(0);
      expect(store.baseline).not.toBeNull();
    });

    it("does not record the baseline while a reset close is still unfilled", async () => {
      await seed(store, broker, openPosition({ qty: 100 }));
      broker.prices.set("SPY", 97.0);
      broker.noImmediateFill.add("SPY");
      await store.requestReset(now);

      await engine.runTick(now);
      expect(store.baseline).toBeNull();
      const pending = [...store.pendingOrders.values()][0];
      expect(pending.exitReason).toBe("reset");

      await broker.resolveOrder(pending.brokerOrderId!, 97.0, 100);
      await engine.runTick(now);
      expect(store.trades.map((t) => t.exitReason)).toEqual(["reset"]);
      expect(store.baseline).not.toBeNull();
      expect(broker.orders).toHaveLength(1);
    });
  });

  it("records an equity snapshot and daily P&L every tick", async () => {
    await engine.runTick(now);
    expect(store.equitySnapshots).toHaveLength(1);
    expect(store.equitySnapshots[0].equity).toBe(100_000);
    expect(store.dailyPnl.get(tradingDate(now))).toEqual({ start: 100_000, end: 100_000 });
    expect(store.state.lastHeartbeat).toBe(now.toISOString());
  });

  it("writes at most one equity snapshot per 15 minutes but keeps daily P&L fresh every tick (#14)", async () => {
    const minute = (m: number) => new Date(now.getTime() + m * 60_000);
    for (let m = 0; m < 15; m++) {
      broker.account = { ...broker.account, equity: 100_000 + m };
      await engine.runTick(minute(m));
    }
    expect(store.equitySnapshots).toEqual([{ time: now.toISOString(), equity: 100_000 }]);
    expect(store.dailyPnl.get(tradingDate(now))!.end).toBe(100_014);

    await engine.runTick(minute(15));
    expect(store.equitySnapshots.map((s) => s.time)).toEqual([
      now.toISOString(),
      minute(15).toISOString(),
    ]);
  });
});

describe("shouldSnapshotEquity", () => {
  it("snapshots when there is no previous snapshot", () => {
    expect(shouldSnapshotEquity(null, now)).toBe(true);
  });

  it("waits 15 minutes between snapshots within a day", () => {
    const last = "2026-07-20T18:00:00Z";
    expect(shouldSnapshotEquity(last, new Date("2026-07-20T18:14:59Z"))).toBe(false);
    expect(shouldSnapshotEquity(last, new Date("2026-07-20T18:15:00Z"))).toBe(true);
  });

  it("snapshots on the first tick of a new New York trading day", () => {
    // 23:59 and 00:01 New York time (EDT, UTC-4), two minutes apart.
    const last = "2026-07-21T03:59:00Z";
    expect(shouldSnapshotEquity(last, new Date("2026-07-21T04:01:00Z"))).toBe(true);
  });
});

describe("completedCandles", () => {
  it("drops the still-forming bar", () => {
    const candles = makeCandles({ closes: [1, 2, 3], timeframeMinutes: 15, now });
    // Shift the last bar to start 5 minutes ago — incomplete.
    candles[2] = { ...candles[2], time: new Date(now.getTime() - 5 * 60_000).toISOString() };
    const completed = completedCandles(candles, 15, now);
    expect(completed).toHaveLength(2);
  });
});

describe("tradingDate", () => {
  it("buckets by the New York calendar day", () => {
    // 01:00 UTC on July 21 is still July 20 in New York (UTC-4).
    expect(tradingDate(new Date("2026-07-21T01:00:00Z"))).toBe("2026-07-20");
    expect(tradingDate(new Date("2026-07-21T12:00:00Z"))).toBe("2026-07-21");
  });
});

describe("daily 12-month momentum (live config)", () => {
  const day = 1440;
  const closes = (last: number) => [100, ...Array.from({ length: 260 }, () => 100), last];

  const stopTrade = (strategy: "mean_reversion" | "momentum_12m") => ({
    closedAt: new Date(now.getTime() - 60 * 60_000).toISOString(), symbol: "SPY", strategy,
    direction: "long" as const, qty: 10, entryPrice: 100, exitPrice: 99, pnl: -10, exitReason: "hard_stop" as const,
    entryTime: new Date(now.getTime() - 90 * 60_000).toISOString(), entryOrderId: null, exitOrderId: null,
  });

  it("ignores hard stops from the retired strategy but honors its own 5-day cooldown", async () => {
    for (const [strategy, enters] of [["mean_reversion", true], ["momentum_12m", false]] as const) {
      const broker = new FakeBroker();
      const store = new MemoryStore();
      await store.insertTrade(stopTrade(strategy));
      broker.bars.set("SPY", makeCandles({ closes: closes(110), timeframeMinutes: day, now }));
      broker.prices.set("SPY", 110);
      const report = await new TradingEngine(broker, store).runTick(now);
      expect(store.positions.has("SPY")).toBe(enters);
      if (!enters) expect(report.actions.join()).toContain("cooldown");
    }
  });

  it("buys SPY at 25% of equity with a 6-ATR hard stop, and exits when the signal turns", async () => {
    const broker = new FakeBroker();
    const store = new MemoryStore();
    const engine = new TradingEngine(broker, store);
    broker.bars.set("SPY", makeCandles({ closes: closes(110), timeframeMinutes: day, now }));
    broker.prices.set("SPY", 110);

    const report = await engine.runTick(now);
    expect(report.errors).toEqual([]);
    const pos = store.positions.get("SPY")!;
    expect(pos.direction).toBe("long");
    expect(pos.qty).toBe(Math.floor((100_000 * 0.25) / 110));
    expect(pos.hardStop).toBeCloseTo(pos.entryPrice - 6 * pos.atrAtEntry);

    // A day later the latest close is below the close 252 bars earlier.
    const later = new Date(now.getTime() + 3 * day * 60_000);
    // Price stays above the hard stop, so only the signal can close it.
    broker.bars.set("SPY", makeCandles({ closes: closes(99), timeframeMinutes: day, now: later }));
    broker.prices.set("SPY", 108);
    await engine.runTick(later);
    expect(store.positions.has("SPY")).toBe(false);
    expect(store.trades.at(-1)?.exitReason).toBe("signal");
  });
});

describe("timeframeString", () => {
  it("maps minutes to Alpaca timeframes, daily as 1Day", () => {
    expect([15, 60, 240, 1440].map(timeframeString)).toEqual(["15Min", "1Hour", "4Hour", "1Day"]);
  });
});
