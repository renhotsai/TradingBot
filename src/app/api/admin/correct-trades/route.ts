import { NextRequest, NextResponse } from "next/server";
import { AlpacaBroker } from "@/bot/broker";
import { planTradeCorrections } from "@/bot/correctTrades";
import { hasDatabase } from "@/db";
import { DbStore } from "@/db/store";
import { cronAuthorized } from "@/lib/auth";
import { logError, logEvent, logUnauthorized } from "@/lib/log";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DAY_MS = 86_400_000;

/**
 * #48: corrects legacy trades (no order ids) to Alpaca's final fills. Dry run
 * by default; POST ?ids=40,43,45&apply=1 writes only the listed trades, and
 * only those with a single clear entry+exit match. Idempotent: corrected rows
 * carry order ids and are no longer legacy.
 */
export async function POST(req: NextRequest) {
  if (!cronAuthorized(req)) {
    logUnauthorized("/api/admin/correct-trades");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!hasDatabase()) return NextResponse.json({ error: "DATABASE_URL is not configured" }, { status: 503 });
  try {
    const params = req.nextUrl.searchParams;
    const apply = params.get("apply") === "1";
    const raw = (params.get("ids") ?? "").split(",").filter(Boolean);
    if (raw.some((s) => !/^\d{1,9}$/.test(s))) return NextResponse.json({ error: "ids must be comma-separated integers" }, { status: 400 });
    const ids = raw.map(Number);
    if (apply && ids.length === 0) {
      return NextResponse.json({ error: "apply=1 needs ids=1,2,3" }, { status: 400 });
    }
    const store = new DbStore();
    const trades = await store.getLegacyTrades(ids.length ? ids : undefined);
    if (trades.length === 0) return NextResponse.json({ ok: true, applied: false, corrections: [], skipped: [] });

    const times = trades.flatMap((t) => [new Date(t.entryTime).getTime(), new Date(t.closedAt).getTime()]);
    const orders = await new AlpacaBroker().getClosedOrders(
      new Date(Math.min(...times) - 5 * 60_000).toISOString(),
      new Date(Math.max(...times) + DAY_MS).toISOString(),
    );
    const plan = planTradeCorrections(trades, orders);
    if (apply) for (const c of plan.corrections) await store.applyTradeCorrection(c);
    logEvent("correct_trades", { apply, corrected: plan.corrections.length, skipped: plan.skipped.length });
    return NextResponse.json({ ok: true, applied: apply, ...plan });
  } catch (e) {
    logError("correct_trades_failed", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
