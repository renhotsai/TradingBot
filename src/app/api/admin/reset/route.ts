import { NextRequest, NextResponse } from "next/server";
import { getDb, hasDatabase, schema } from "@/db";
import { DbStore } from "@/db/store";
import { cronAuthorized } from "@/lib/auth";
import { logError, logEvent, logUnauthorized } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * #31: ask the bot to flatten every position and record a new baseline.
 * This only sets a flag; the scheduled ticks do the closing through the
 * normal order path (equities wait for market hours) and write the baseline
 * once Alpaca shows the account flat. POST only, so a stray link visit can't
 * trigger it. Calling it again while a reset is pending changes nothing.
 * DELETE cancels a pending reset (positions already closed stay closed).
 */
export async function POST(req: NextRequest) {
  return handle(req, (store) => store.requestReset(new Date()));
}

export async function DELETE(req: NextRequest) {
  return handle(req, (store) => store.cancelReset());
}

async function handle(req: NextRequest, action: (store: DbStore) => Promise<void>) {
  if (!cronAuthorized(req)) {
    logUnauthorized("/api/admin/reset");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!hasDatabase()) {
    return NextResponse.json({ error: "DATABASE_URL is not configured" }, { status: 503 });
  }
  try {
    await action(new DbStore());
  } catch (e) {
    logError("reset_failed", e, { method: req.method });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
  const [row] = await getDb()
    .select({
      resetRequestedAt: schema.botState.resetRequestedAt,
      baselineTime: schema.botState.baselineTime,
      baselineEquity: schema.botState.baselineEquity,
    })
    .from(schema.botState);
  logEvent("reset", { method: req.method });
  return NextResponse.json({ ok: true, ...row });
}
