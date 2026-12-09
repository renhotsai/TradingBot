import type { NextRequest } from "next/server";

/** Bearer CRON_SECRET (or ?token= for schedulers that can't set headers). */
export function cronAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret === "change_me") return false;
  const header = req.headers.get("authorization");
  if (header === `Bearer ${secret}`) return true;
  return req.nextUrl.searchParams.get("token") === secret;
}
