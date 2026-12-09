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
import { assessHealth, decideAlert, type BotStatus } from "./health";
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

export async function tick(env: Env): Promise<void> {
  const res = await fetch(`${env.BOT_URL}/api/cron/tick`, {
    headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
  });
  // The tick records its own errors in bot_state; the health check reports them.
  console.log(`tick: HTTP ${res.status}`);
}

export async function checkHealth(env: Env, now: Date): Promise<void> {
  let status: BotStatus | null = null;
  let fetchError: string | undefined;
  try {
    const res = await fetch(`${env.BOT_URL}/api/status`);
    if (res.ok) status = (await res.json()) as BotStatus;
    else fetchError = `HTTP ${res.status}`;
  } catch (e) {
    fetchError = e instanceof Error ? e.message : String(e);
  }

  const health = assessHealth(status, now, fetchError);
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
  if (shouldTick(now)) {
    try {
      await tick(env);
    } catch (e) {
      console.error("tick failed", e);
    }
  }
  if (now.getUTCMinutes() % HEALTH_CHECK_EVERY_MINUTES === 0) {
    await checkHealth(env, now);
  }
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(run(env, new Date(event.scheduledTime)));
  },
};
