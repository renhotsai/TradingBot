/**
 * Cloudflare Worker that drives the trading bot (replaces cron-job.org).
 *
 * The cron trigger fires every minute. Each run:
 *  1. Calls /api/cron/tick when shouldTick() says so (every minute in NYSE
 *     regular hours, every 15 minutes otherwise).
 *  2. Every 15 minutes, right after that minute's tick, checks /api/status
 *     and opens or closes the `bot-down` GitHub issue. Checking on tick
 *     minutes only matters: /api/status reads the database, and a check in
 *     between ticks would wake Neon and undo the off-hours savings.
 */
import { assessHealth, decideAlert, type BotStatus, type Health } from "./health";
import { GitHubIssues } from "./github";
import { shouldTick } from "./schedule";

export interface Env {
  /** Base URL of the Vercel app, e.g. https://example.vercel.app */
  BOT_URL: string;
  /** "owner/name" of the repository that gets `bot-down` issues. */
  GITHUB_REPO: string;
  /** Secret: same value as CRON_SECRET in Vercel. */
  CRON_SECRET: string;
  /** Secret: fine-grained token, this repo only, Issues: read and write. */
  ALERT_GITHUB_TOKEN: string;
}

/** The parts of Cloudflare's ScheduledController and ExecutionContext used here. */
interface ScheduledEvent {
  scheduledTime: number;
}
interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}

export const HEALTH_CHECK_EVERY_MINUTES = 15;

async function callTick(env: Env): Promise<string | null> {
  try {
    const res = await fetch(`${env.BOT_URL}/api/cron/tick`, {
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    });
    console.log(`tick: HTTP ${res.status}`);
    return res.ok ? null : `HTTP ${res.status}${res.status === 401 ? " (check CRON_SECRET in Vercel and in the Worker)" : ""}`;
  } catch (e) {
    console.error("tick failed", e);
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Calls the tick, retrying once after a network error or 4xx (never a 5xx, which may have run the engine). Returns
 * a description of the failure, or null on success. A rejected call (e.g. 401
 * after CRON_SECRET was rotated in Vercel only) leaves no fresh heartbeat, so
 * the health check below reports it directly instead of waiting for staleness.
 */
export async function tick(env: Env): Promise<string | null> {
  const failure = await callTick(env);
  // Never retry an HTTP 5xx: the engine may already have placed orders.
  return failure === null || /^HTTP 5/.test(failure) ? failure : callTick(env);
}

export async function checkHealth(env: Env, now: Date, tickFailure: string | null = null): Promise<void> {
  let status: BotStatus | null = null;
  let fetchError: string | undefined;
  try {
    const res = await fetch(`${env.BOT_URL}/api/status`);
    if (res.ok) status = (await res.json()) as BotStatus;
    else fetchError = `HTTP ${res.status}`;
  } catch (e) {
    fetchError = e instanceof Error ? e.message : String(e);
  }

  const health: Health = tickFailure
    ? { ok: false, reason: `The tick call is failing: ${tickFailure}.` }
    : assessHealth(status, now, fetchError);
  const github = new GitHubIssues(env.GITHUB_REPO, env.ALERT_GITHUB_TOKEN);
  const action = decideAlert(health, await github.findOpenIncident(), now);
  if (action.kind === "open") {
    const n = await github.openIncident(action.title, action.body);
    console.log(`health: opened #${n}`);
  } else if (action.kind === "close") {
    await github.closeIncident(action.issueNumber, action.comment);
    console.log(`health: closed #${action.issueNumber}`);
  }
}

export async function run(env: Env, now: Date): Promise<void> {
  let tickFailure: string | null = null;
  if (shouldTick(now)) tickFailure = await tick(env);
  if (now.getUTCMinutes() % HEALTH_CHECK_EVERY_MINUTES === 0) {
    try {
      await checkHealth(env, now, tickFailure);
    } catch (e) {
      // Alerting itself is broken (bad token, GitHub down): make the run fail
      // visibly in Cloudflare's logs instead of silently doing nothing.
      console.error("health check failed, no alert could be sent", e);
      throw e;
    }
  }
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(run(env, new Date(event.scheduledTime)));
  },
};
