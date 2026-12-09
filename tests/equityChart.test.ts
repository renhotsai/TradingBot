import { describe, expect, it } from "vitest";
import { buildEquityChart } from "@/lib/equityChart";

const at = (iso: string, equity: number) => ({ time: iso, equity });

describe("buildEquityChart", () => {
  it("keeps regular snapshots as one unbroken, time-scaled line", () => {
    const { rows, gaps } = buildEquityChart([
      at("2026-08-19T14:00:00Z", 100),
      at("2026-08-19T14:15:00Z", 101),
      at("2026-08-19T14:30:00Z", 102),
    ]);
    expect(gaps).toEqual([]);
    expect(rows.map((r) => r.t)).toEqual([
      Date.parse("2026-08-19T14:00:00Z"),
      Date.parse("2026-08-19T14:15:00Z"),
      Date.parse("2026-08-19T14:30:00Z"),
    ]);
  });

  it("breaks the line and reports the range when the bot was offline", () => {
    const down = Date.parse("2026-08-19T14:15:00Z");
    const up = Date.parse("2026-12-09T03:00:00Z");
    const { rows, gaps } = buildEquityChart([
      at("2026-08-19T14:00:00Z", 103_000),
      at("2026-08-19T14:15:00Z", 103_100),
      at("2026-12-09T03:00:00Z", 77_592),
    ]);
    expect(gaps).toEqual([[down, up]]);
    expect(rows.map((r) => r.equity)).toEqual([103_000, 103_100, null, 77_592]);
  });

  it("handles no data", () => {
    expect(buildEquityChart([])).toEqual({ rows: [], gaps: [] });
  });
});
