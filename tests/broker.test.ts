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
