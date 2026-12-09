import { NextRequest, NextResponse } from "next/server";
import { getDb, hasDatabase, schema } from "@/db";
import { DbStore } from "@/db/store";
import { cronAuthorized } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * #31: ask the bot to flatten every position and record a new baseline.
 * This only sets a flag; the scheduled ticks do the closing through the
 * normal order path (equities wait for market hours) and write the baseline
 * once Alpaca shows the account flat. POST only, so a stray link visit can't
 * trigger it. Calling it again while a reset is pending changes nothing.
 */
export async function POST(req: NextRequest) {
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!hasDatabase()) {
    return NextResponse.json({ error: "DATABASE_URL is not configured" }, { status: 503 });
  }
  await new DbStore().requestReset(new Date());
  const [row] = await getDb()
    .select({
      resetRequestedAt: schema.botState.resetRequestedAt,
      baselineTime: schema.botState.baselineTime,
      baselineEquity: schema.botState.baselineEquity,
    })
    .from(schema.botState);
  return NextResponse.json({ ok: true, ...row });
}
