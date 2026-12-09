import type { EquityPoint } from "./types";

/** Snapshots land every 15 min; a hole this long means the bot was not running. */
export const OFFLINE_GAP_MS = 2 * 60 * 60_000;

export interface ChartRow {
  t: number;
  equity: number | null;
}

/**
 * Turns snapshots into time-scaled chart rows. Each offline gap gets a
 * `null` row so the line breaks there, and is returned as a [from, to]
 * range so the chart can label it.
 */
export function buildEquityChart(points: EquityPoint[]): {
  rows: ChartRow[];
  gaps: Array<[number, number]>;
} {
  const rows: ChartRow[] = [];
  const gaps: Array<[number, number]> = [];
  let prev: number | null = null;
  for (const p of points) {
    const t = Date.parse(p.time);
    if (prev !== null && t - prev > OFFLINE_GAP_MS) {
      gaps.push([prev, t]);
      rows.push({ t: (prev + t) / 2, equity: null });
    }
    rows.push({ t, equity: p.equity });
    prev = t;
  }
  return { rows, gaps };
}
