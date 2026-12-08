/** Minimal GitHub REST client for the `bot-down` incident issue. */

export const ALERT_LABEL = "bot-down";

export class GitHubIssues {
  constructor(
    private readonly repo: string, // "owner/name"
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const res = await this.fetchImpl(`https://api.github.com/repos/${this.repo}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "User-Agent": "tradingbot-scheduler",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (!res.ok) {
      throw new Error(`GitHub ${init.method ?? "GET"} ${path}: HTTP ${res.status}`);
    }
    return res.json();
  }

  /** Number of the open `bot-down` issue, or null if there is none. */
  async findOpenIncident(): Promise<number | null> {
    const issues = (await this.request(
      `/issues?state=open&labels=${ALERT_LABEL}&per_page=1`,
    )) as { number: number }[];
    return issues[0]?.number ?? null;
  }

  async openIncident(title: string, body: string): Promise<number> {
    const issue = (await this.request("/issues", {
      method: "POST",
      body: JSON.stringify({ title, body, labels: [ALERT_LABEL] }),
    })) as { number: number };
    return issue.number;
  }

  async closeIncident(issueNumber: number, comment: string): Promise<void> {
    await this.request(`/issues/${issueNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: comment }),
    });
    await this.request(`/issues/${issueNumber}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
  }
}
