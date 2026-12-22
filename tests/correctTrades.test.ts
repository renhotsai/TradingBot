import { describe, expect, it } from "vitest";
import type { ClosedOrder } from "@/bot/broker";
import { planTradeCorrections, type LegacyTrade } from "@/bot/correctTrades";

const order = (id: string, side: "buy" | "sell", at: string, qty: number, px: number, symbol = "SPY"): ClosedOrder => ({
  id, symbol, side, status: "filled", filledQty: qty, filledAvgPrice: px, submittedAt: at,
});
// Trade #40 as it was in prod: DB qty 168, Alpaca filled 438.
const t40: LegacyTrade = {
  id: 40, symbol: "SPY", direction: "long", qty: 168, entryPrice: 718.434475, exitPrice: 717.12, pnl: -220.83,
  entryTime: "2026-12-09T19:15:18.989Z", closedAt: "2026-12-09T19:18:18.968Z",
};
const buy = order("in", "buy", "2026-12-09T19:15:19.428Z", 438, 718.434475);
const sell = order("out", "sell", "2026-12-09T19:18:19.221Z", 438, 717.123836);

describe("planTradeCorrections (#48)", () => {
  it("replaces qty, prices and pnl with the matched orders' final fills", () => {
    const { corrections, skipped } = planTradeCorrections([t40], [buy, sell]);
    expect(skipped).toEqual([]);
    expect(corrections[0]).toMatchObject({ id: 40, entryOrderId: "in", exitOrderId: "out" });
    expect(corrections[0].after.qty).toBe(438);
    expect(corrections[0].after.pnl).toBeCloseTo((717.123836 - 718.434475) * 438, 6);
  });

  it("signs pnl for shorts", () => {
    const t = { ...t40, direction: "short" as const };
    const { corrections } = planTradeCorrections([t], [{ ...buy, side: "sell" }, { ...sell, side: "buy" }]);
    expect(corrections[0].after.pnl).toBeCloseTo(-(717.123836 - 718.434475) * 438, 6);
  });

  it("skips instead of guessing when a match is missing, ambiguous or unequal", () => {
    expect(planTradeCorrections([t40], [buy]).skipped[0].id).toBe(40);
    expect(planTradeCorrections([t40], [buy, { ...buy, id: "dup" }, sell]).corrections).toEqual([]);
    expect(planTradeCorrections([t40], [buy, { ...sell, filledQty: 100 }]).skipped[0].reason).toContain("!=");
    expect(planTradeCorrections([t40], [buy, order("o2", "sell", "2026-12-09T19:18:19Z", 438, 1, "QQQ")]).corrections).toEqual([]);
  });
});

describe("planTradeCorrections shared orders (#48)", () => {
  it("skips every trade that matches the same order", () => {
    const twin = { ...t40, id: 41 };
    const { corrections, skipped } = planTradeCorrections([t40, twin], [buy, sell]);
    expect(corrections).toEqual([]);
    expect(skipped.map((s) => s.id)).toEqual([40, 41]);
  });
});
