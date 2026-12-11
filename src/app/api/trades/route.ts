import { NextResponse } from "next/server";
import { getDb, hasDatabase, schema } from "@/db";
import { buildSampleData } from "@/lib/sampleData";
import { pageOfTrades, queryTradesPage } from "@/lib/trades";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const n = Number(params.get("page"));
  const page = Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : 1;
  // Default "since restart"; with no baseline recorded that is everything.
  const wantAll = params.get("scope") === "all";

  if (!hasDatabase()) {
    return NextResponse.json(pageOfTrades(buildSampleData().trades, page, null));
  }
  const db = getDb();
  let since: Date | null = null;
  if (!wantAll) {
    const [state] = await db.select().from(schema.botState).limit(1);
    // Same condition as the dashboard's status.baseline, so the UI toggle matches.
    since = state?.baselineTime && state.baselineEquity !== null ? state.baselineTime : null;
  }
  return NextResponse.json(await queryTradesPage(db, page, since));
}
