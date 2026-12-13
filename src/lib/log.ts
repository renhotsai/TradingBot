/** One JSON line per event so Vercel runtime logs stay greppable. Never pass secrets in. */
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logUnauthorized(path: string): void {
  logEvent("auth_rejected", { path });
}

/** Message plus the cause chain: drizzle wraps DB errors as "Failed query: ..." and keeps the real reason in `cause`. */
export function errorText(e: unknown): string {
  const parts: string[] = [];
  for (let err: unknown = e, d = 0; err && d < 4; d++) {
    parts.push(err instanceof Error ? err.message : String(err));
    err = (err as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

/** Error event with the stack, so Vercel runtime logs show where it broke. */
export function logError(event: string, err: unknown, fields: Record<string, unknown> = {}): void {
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(JSON.stringify({ ...fields, level: "error", event, error: e.message, stack: e.stack }));
}
