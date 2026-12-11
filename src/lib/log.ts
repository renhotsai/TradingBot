/** One JSON line per event so Vercel runtime logs stay greppable. Never pass secrets in. */
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logUnauthorized(path: string): void {
  logEvent("auth_rejected", { path });
}
