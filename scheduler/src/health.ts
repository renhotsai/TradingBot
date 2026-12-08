/**
 * Downtime detection. The bot went silent for almost four months in 2026
 * because the old external scheduler stopped calling it and nothing noticed.
 * The Worker now checks the bot's own /api/status and reports problems as a
 * GitHub issue labelled `bot-down`, which also leaves a public incident log.
 */

/**
 * Longest gap between heartbeats that still counts as healthy. Off-hours
 * ticks are 15 minutes apart, so allow one missed minute plus a slow tick.
 */
export const STALE_AFTER_MS = 20 * 60_000;

export interface BotStatus {
  sample?: boolean;
  botOnline?: boolean;
  lastHeartbeat: string | null;
  lastError: string | null;
}

export type Health =
  | { ok: true }
  | { ok: false; reason: string };

export function assessHealth(status: BotStatus | null, now: Date, fetchError?: string): Health {
  if (!status) {
    return { ok: false, reason: `Could not read /api/status: ${fetchError ?? "unknown error"}` };
  }
  if (status.sample) {
    return { ok: false, reason: "The dashboard is serving sample data: DATABASE_URL is not configured." };
  }
  if (!status.lastHeartbeat) {
    return { ok: false, reason: "The bot has never recorded a heartbeat." };
  }
  const ageMs = now.getTime() - new Date(status.lastHeartbeat).getTime();
  if (ageMs > STALE_AFTER_MS) {
    const minutes = Math.round(ageMs / 60_000);
    return {
      ok: false,
      reason: `No heartbeat for ${minutes} minutes (last: ${status.lastHeartbeat}).`,
    };
  }
  if (status.lastError) {
    return { ok: false, reason: `The last tick reported an error: ${status.lastError}` };
  }
  return { ok: true };
}

export type AlertAction =
  | { kind: "none" }
  | { kind: "open"; title: string; body: string }
  | { kind: "close"; issueNumber: number; comment: string };

/**
 * What to do with the `bot-down` issue, given the current health and the
 * currently open incident (if any). At most one incident is open at a time;
 * while it stays open, repeated failures don't add noise.
 */
export function decideAlert(
  health: Health,
  openIssueNumber: number | null,
  now: Date,
): AlertAction {
  if (!health.ok && openIssueNumber === null) {
    return {
      kind: "open",
      title: "Bot is down",
      body:
        `The scheduler detected a problem at ${now.toISOString()}:\n\n` +
        `> ${health.reason}\n\n` +
        "This issue was opened automatically and will be closed automatically " +
        "once the bot is healthy again.",
    };
  }
  if (health.ok && openIssueNumber !== null) {
    return {
      kind: "close",
      issueNumber: openIssueNumber,
      comment: `Recovered: the bot is healthy again as of ${now.toISOString()}.`,
    };
  }
  return { kind: "none" };
}
