import { NextRequest, NextResponse } from "next/server";
import { AlpacaBroker } from "@/bot/broker";
import { TradingEngine } from "@/bot/engine";
import { hasDatabase } from "@/db";
import { cronAuthorized } from "@/lib/auth";
import { logError, logEvent, logUnauthorized } from "@/lib/log";
import { DbStore } from "@/db/store";

export const dynamic = "force-dynamic";
// Vercel Hobby allows up to 60s — enough for a full tick including retries.
export const maxDuration = 60;

const LOCK_TTL_SECONDS = 55;


async function handle(req: NextRequest): Promise<NextResponse> {
  if (!cronAuthorized(req)) {
    logUnauthorized("/api/cron/tick");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!hasDatabase()) {
    return NextResponse.json(
      { error: "DATABASE_URL is not configured" },
      { status: 503 },
    );
  }

  const store = new DbStore();
  const now = new Date();

  const lockOwner = await store.acquireLock(now, LOCK_TTL_SECONDS);
  if (!lockOwner) {
    logEvent("tick", { outcome: "skipped_locked" });
    return NextResponse.json(
      { skipped: true, reason: "previous tick still running" },
      { status: 200 },
    );
  }

  try {
    const engine = new TradingEngine(new AlpacaBroker(), store);
    const report = await engine.runTick(now);
    logEvent("tick", {
      outcome: report.errors.length ? "ok_with_errors" : "ok",
      ms: Date.now() - now.getTime(),
      equity: report.equity,
      marketOpen: report.marketOpen,
      actions: report.actions.length,
      actionList: report.actions,
      errors: report.errors,
    });
    return NextResponse.json(report);
  } catch (e) {
    // A failed tick must never take the endpoint down — report and let the
    // scheduler try again next minute.
    const msg = e instanceof Error ? e.message : String(e);
    logError("tick", e, { outcome: "error", ms: Date.now() - now.getTime() });
    try {
      const state = await store.getBotState();
      state.lastError = msg;
      state.lastHeartbeat = now.toISOString();
      await store.saveBotState(state);
    } catch {
      // state save is best-effort here
    }
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    await store.releaseLock(lockOwner).catch(() => {});
  }
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
