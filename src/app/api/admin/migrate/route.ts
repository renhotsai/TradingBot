import { NextRequest, NextResponse } from "next/server";
import { hasDatabase } from "@/db";
import { runMigrations } from "@/db/migrate";
import { cronAuthorized } from "@/lib/auth";
import { logError, logEvent, logUnauthorized } from "@/lib/log";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) {
    logUnauthorized("/api/admin/migrate");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!hasDatabase()) {
    return NextResponse.json(
      { error: "DATABASE_URL is not configured" },
      { status: 503 },
    );
  }

  try {
    const result = await runMigrations();
    logEvent("migrate", { outcome: "ok", statements: result.ensured.length });
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logError("migrate_failed", e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
