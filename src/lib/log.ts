/** One JSON line per event so Vercel runtime logs stay greppable. Never pass secrets in. */
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logUnauthorized(path: string): void {
  logEvent("auth_rejected", { path });
}

/** Error event with the stack, so Vercel runtime logs show where it broke. */
export function logError(event: string, err: unknown, fields: Record<string, unknown> = {}): void {
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(JSON.stringify({ ...fields, level: "error", event, error: e.message, stack: e.stack }));
}
