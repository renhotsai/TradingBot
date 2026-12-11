import { describe, expect, it, vi } from "vitest";
import { isRegularMarketHours, shouldTick } from "../scheduler/src/schedule";
import { assessHealth, decideAlert, STALE_AFTER_MS } from "../scheduler/src/health";
import { GitHubIssues } from "../scheduler/src/github";
import { run, type Env } from "../scheduler/src/index";

describe("scheduler: market hours", () => {
  it("is open 9:30 to 16:00 New York time in winter (EST, UTC-5)", () => {
    // Tuesday 2026-12-08
    expect(isRegularMarketHours(new Date("2026-12-08T14:29:00Z"))).toBe(false); // 9:29
    expect(isRegularMarketHours(new Date("2026-12-08T14:30:00Z"))).toBe(true); // 9:30
    expect(isRegularMarketHours(new Date("2026-12-08T20:59:00Z"))).toBe(true); // 15:59
    expect(isRegularMarketHours(new Date("2026-12-08T21:00:00Z"))).toBe(false); // 16:00
  });

  it("follows daylight saving time in summer (EDT, UTC-4)", () => {
    // Monday 2026-07-20
    expect(isRegularMarketHours(new Date("2026-07-20T13:30:00Z"))).toBe(true); // 9:30
    expect(isRegularMarketHours(new Date("2026-07-20T19:59:00Z"))).toBe(true); // 15:59
    expect(isRegularMarketHours(new Date("2026-07-20T20:00:00Z"))).toBe(false); // 16:00
  });

  it("is closed on weekends", () => {
    expect(isRegularMarketHours(new Date("2026-12-12T15:00:00Z"))).toBe(false); // Saturday 10:00
    expect(isRegularMarketHours(new Date("2026-12-13T15:00:00Z"))).toBe(false); // Sunday 10:00
  });

  it("uses New York's weekday, not UTC's", () => {
    // Friday 2026-12-11 15:59 New York is still Friday, while Saturday 00:30
    // UTC is Friday 19:30 New York: closed, but because of the hour, not the day.
    expect(isRegularMarketHours(new Date("2026-12-11T20:59:00Z"))).toBe(true);
    expect(isRegularMarketHours(new Date("2026-12-12T00:30:00Z"))).toBe(false);
  });
});

describe("scheduler: shouldTick", () => {
  it("ticks every minute in market hours", () => {
    expect(shouldTick(new Date("2026-12-08T15:07:00Z"))).toBe(true);
  });

  it("ticks only every 15 minutes outside market hours", () => {
    const night = (m: number) => new Date(`2026-12-08T03:${String(m).padStart(2, "0")}:00Z`);
    const ticking = Array.from({ length: 60 }, (_, m) => m).filter((m) => shouldTick(night(m)));
    expect(ticking).toEqual([0, 15, 30, 45]);
  });
});

describe("scheduler: health", () => {
  const now = new Date("2026-12-08T15:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

  it("is healthy with a recent heartbeat and no error", () => {
    expect(assessHealth({ lastHeartbeat: ago(60_000), lastError: null }, now)).toEqual({ ok: true });
  });

  it("flags a stale heartbeat", () => {
    const h = assessHealth({ lastHeartbeat: ago(STALE_AFTER_MS + 60_000), lastError: null }, now);
    expect(h.ok).toBe(false);
  });

  it("allows one full 15-minute off-hours gap", () => {
    expect(assessHealth({ lastHeartbeat: ago(16 * 60_000), lastError: null }, now).ok).toBe(true);
  });

  it("flags a tick error, a missing heartbeat, sample data and an unreachable status", () => {
    expect(assessHealth({ lastHeartbeat: ago(60_000), lastError: "boom" }, now).ok).toBe(false);
    expect(assessHealth({ lastHeartbeat: null, lastError: null }, now).ok).toBe(false);
    expect(assessHealth({ sample: true, lastHeartbeat: null, lastError: null }, now).ok).toBe(false);
    expect(assessHealth(null, now, "HTTP 502").ok).toBe(false);
  });

  it("opens one incident, stays quiet while it is open, and closes it on recovery", () => {
    const down = { ok: false as const, reason: "No heartbeat for 30 minutes." };
    const open = decideAlert(down, null, now);
    expect(open.kind).toBe("open");
    expect(open.kind === "open" && open.body).toContain("No heartbeat for 30 minutes.");

    expect(decideAlert(down, 42, now)).toEqual({ kind: "none" });
    expect(decideAlert({ ok: true }, 42, now)).toMatchObject({ kind: "close", issueNumber: 42 });
    expect(decideAlert({ ok: true }, null, now)).toEqual({ kind: "none" });
  });
});

describe("scheduler: run", () => {
  const env: Env = {
    BOT_URL: "https://bot.example",
    GITHUB_REPO: "owner/repo",
    CRON_SECRET: "s3cret",
    ALERT_GITHUB_TOKEN: "ghp_test",
  };

  function stubFetch(status: object, openIssues: object[] = []) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/api/cron/tick")) return new Response("{}");
      if (url.endsWith("/api/status")) return new Response(JSON.stringify(status));
      if (url.includes("/issues?")) return new Response(JSON.stringify(openIssues));
      return new Response(JSON.stringify({ number: 7 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    return calls;
  }

  it("ticks with the bearer secret and skips the health check between quarter hours", async () => {
    const calls = stubFetch({});
    await run(env, new Date("2026-12-08T15:07:00Z")); // market hours, minute 7
    expect(calls.map((c) => c.url)).toEqual(["https://bot.example/api/cron/tick"]);
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer s3cret");
    vi.unstubAllGlobals();
  });

  it("opens a bot-down issue when the heartbeat is stale", async () => {
    const calls = stubFetch({ lastHeartbeat: "2026-08-19T00:00:00Z", lastError: null });
    await run(env, new Date("2026-12-08T03:15:00Z")); // off-hours quarter hour
    const create = calls.find((c) => c.init?.method === "POST");
    expect(create?.url).toBe("https://api.github.com/repos/owner/repo/issues");
    expect(JSON.parse(String(create?.init?.body)).labels).toEqual(["bot-down"]);
    vi.unstubAllGlobals();
  });

  function stubWith(tickResponses: Response[], githubStatus = 200) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith("/api/cron/tick")) return tickResponses.shift() ?? new Response("{}");
        if (url.endsWith("/api/status")) {
          return new Response(JSON.stringify({ lastHeartbeat: "2026-12-08T03:14:00Z", lastError: null }));
        }
        if (url.startsWith("https://api.github.com")) {
          return new Response(url.includes("/issues?") ? "[]" : '{"number":7}', { status: githubStatus });
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
    return calls;
  }

  it("opens an alert when the tick keeps getting rejected, even with a fresh heartbeat", async () => {
    const calls = stubWith([new Response("no", { status: 401 }), new Response("no", { status: 401 })]);
    await run(env, new Date("2026-12-08T03:15:00Z"));
    expect(calls).toContain("POST https://api.github.com/repos/owner/repo/issues");
    vi.unstubAllGlobals();
  });

  it("does not alert on a single rejected tick that succeeds on retry", async () => {
    const calls = stubWith([new Response("x", { status: 429 })]);
    await run(env, new Date("2026-12-08T03:15:00Z"));
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("fails the run loudly when the alert cannot be sent", async () => {
    stubWith([new Response("no", { status: 401 }), new Response("no", { status: 401 })], 403);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(env, new Date("2026-12-08T03:15:00Z"))).rejects.toThrow(/GitHub/);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe("scheduler: GitHubIssues", () => {
  it("comments and then closes the incident", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
    const gh = new GitHubIssues("owner/repo", "t", fetchMock as unknown as typeof fetch);
    await gh.closeIncident(12, "Recovered");
    expect(fetchMock.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ["POST", "https://api.github.com/repos/owner/repo/issues/12/comments"],
      ["PATCH", "https://api.github.com/repos/owner/repo/issues/12"],
    ]);
  });
});
