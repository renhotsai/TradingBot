import { afterEach, describe, expect, it, vi } from "vitest";
import { AlpacaBroker, normalizeAlpacaBaseUrl } from "@/bot/broker";
import type { InstrumentConfig } from "@/config";

describe("normalizeAlpacaBaseUrl", () => {
  const canonical = "https://paper-api.alpaca.markets";

  it("leaves a clean base URL untouched", () => {
    expect(normalizeAlpacaBaseUrl(canonical)).toBe(canonical);
  });

  it("strips a trailing slash", () => {
    expect(normalizeAlpacaBaseUrl(`${canonical}/`)).toBe(canonical);
  });

  it("strips a trailing /v2 (methods append their own /v2 paths)", () => {
    expect(normalizeAlpacaBaseUrl(`${canonical}/v2`)).toBe(canonical);
  });

  it("strips a trailing /v2/", () => {
    expect(normalizeAlpacaBaseUrl(`${canonical}/v2/`)).toBe(canonical);
  });

  it("works for the live URL too", () => {
    expect(normalizeAlpacaBaseUrl("https://api.alpaca.markets/v2")).toBe(
      "https://api.alpaca.markets",
    );
  });
});

describe("submitMarketOrder (#32)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not report a partial fill as final", async () => {
    vi.useFakeTimers();
    const json = (b: unknown) => ({ ok: true, json: async () => b });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? json({ id: "o1", filled_avg_price: null })
          : json({ id: "o1", status: "partially_filled", filled_avg_price: "100", filled_qty: "10" }),
      ),
    );
    const p = new AlpacaBroker({ keyId: "k", secretKey: "s" }).submitMarketOrder(
      { symbol: "SPY", assetClass: "equity" } as InstrumentConfig,
      "buy",
      50,
      "c1",
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toEqual({ orderId: "o1", filledAvgPrice: null, filledQty: null });
    vi.useRealTimers();
  });
});

describe("getOrderByClientOrderId / cancelOrder (#46)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const resp = (status: number, body = "") => ({ ok: status < 400, status, text: async () => body, json: async () => ({}) });

  it("returns null only for a 404; other errors propagate", async () => {
    const b = new AlpacaBroker({ keyId: "k", secretKey: "s" });
    vi.stubGlobal("fetch", vi.fn(async () => resp(404, "not found")));
    expect(await b.getOrderByClientOrderId("x")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => resp(401, "nope")));
    await expect(b.getOrderByClientOrderId("x")).rejects.toThrow("401");
  });

  it("treats 204 as success and 422 (already done) as a no-op", async () => {
    const b = new AlpacaBroker({ keyId: "k", secretKey: "s" });
    vi.stubGlobal("fetch", vi.fn(async () => resp(204)));
    await expect(b.cancelOrder("o")).resolves.toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => resp(422, "done")));
    await expect(b.cancelOrder("o")).resolves.toBeUndefined();
  });
});

describe("getFillActivities (#47)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("maps activities and pages until a short page", async () => {
    const act = (id: string) => ({ id, order_id: "o", symbol: "SPY", side: "buy", qty: "2", price: "3.5", transaction_time: "2026-12-01T00:00:00Z" });
    const urls: string[] = [];
    const pages = [Array.from({ length: 100 }, (_, i) => act(`a${i}`)), [act("last")]];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(pages.shift()), { status: 200 });
    });
    const fills = await new AlpacaBroker({ keyId: "k", secretKey: "s", baseUrl: "https://x" }).getFillActivities("2026-11-30T00:00:00Z");
    expect(fills).toHaveLength(101);
    expect(fills[100]).toEqual({ activityId: "last", orderId: "o", symbol: "SPY", side: "buy", qty: 2, price: 3.5, time: "2026-12-01T00:00:00Z" });
    expect(urls[1]).toContain("page_token=a99");
  });
});
