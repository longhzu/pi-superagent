import {
  type SourceCursor,
  type SourceInboxEvent,
} from "@superagent/contracts";
import type { Store } from "../store/store.js";
import type { GitHubSourceConfig } from "./external-source-config.js";
import { GitHubInstallationTokenProvider } from "./github-installation-token.js";
import {
  GitHubClient,
  GitHubHttpError,
  type GitHubConditionalHeaders,
  type GitHubPage,
  type GitHubPageRequest,
  type GitHubReader,
} from "./github-client.js";
import {
  normalizeGitHubCheckRun,
  normalizeGitHubIssue,
  normalizeGitHubPullRequest,
  normalizeGitHubReview,
  type GitHubCheckRun,
  type GitHubIssue,
  type GitHubPullRequest,
  type GitHubReview,
} from "./github-normalizer.js";
import { SourceDecisionProcessor } from "./source-decision-processor.js";

interface StreamState {
  conditional: GitHubConditionalHeaders;
  since: string | null;
  cursor: Record<string, unknown>;
}

interface PullPage {
  pullRequests: GitHubPullRequest[];
  etag: string | null;
  lastModified: string | null;
}

export interface GitHubSourcePollSummary {
  sourceInstanceId: string;
  status: "ok" | "not_modified" | "partial" | "failed";
  received: number;
  duplicate: number;
  observed: number;
  acted: number;
  createdTickets: number;
  createdFollowUpTickets: number;
  deliveredFollowUps: number;
  errors: Array<{ stream: string; kind: string; message: string; retryAt: string | null }>;
  completedAt: string;
}

interface PollAccumulator {
  received: number;
  duplicate: number;
  observed: number;
  acted: number;
  createdTickets: number;
  createdFollowUpTickets: number;
  deliveredFollowUps: number;
  errors: GitHubSourcePollSummary["errors"];
}

export class GitHubSource {
  constructor(
    private readonly store: Store,
    private readonly config: GitHubSourceConfig,
    private readonly reader: GitHubReader,
    private readonly now: () => Date = () => new Date(),
    private readonly decisionProcessor: SourceDecisionProcessor | null = null,
  ) {}

  static fromConfig(
    store: Store,
    config: GitHubSourceConfig,
    env: NodeJS.ProcessEnv = process.env,
    decisionProcessor: SourceDecisionProcessor | null = null,
  ): GitHubSource {
    if (config.appAuth) {
      // The plane mints and refreshes its own installation token, so a Source started at 09:00 is still
      // authenticating at 15:00. A static token would have expired an hour in and every stream would fail.
      const provider = new GitHubInstallationTokenProvider({ ...config.appAuth, apiBaseUrl: config.apiBaseUrl, env });
      return new GitHubSource(store, config, new GitHubClient({
        getToken: () => provider.token(),
        apiBaseUrl: config.apiBaseUrl,
      }), () => new Date(), decisionProcessor);
    }
    const token = env[config.tokenEnv];
    if (!token) throw new Error(`GitHub Source ${config.instanceId} requires credential environment ${config.tokenEnv}.`);
    return new GitHubSource(store, config, new GitHubClient({
      token,
      apiBaseUrl: config.apiBaseUrl,
    }), () => new Date(), decisionProcessor);
  }

  async poll(): Promise<GitHubSourcePollSummary> {
    const accumulator: PollAccumulator = {
      received: 0,
      duplicate: 0,
      observed: 0,
      acted: 0,
      createdTickets: 0,
      createdFollowUpTickets: 0,
      deliveredFollowUps: 0,
      errors: [],
    };
    let anyNotModified = false;
    try {
      const issues = await this.pollIssues(accumulator);
      anyNotModified ||= issues.notModified;
    } catch (error) {
      this.recordError(accumulator, "issues", error);
    }

    let pullPage: PullPage | null = null;
    try {
      pullPage = await this.pollPullRequests(accumulator);
    } catch (error) {
      this.recordError(accumulator, "pull_requests", error);
    }

    if (pullPage) {
      for (const pull of pullPage.pullRequests.slice(0, this.config.maxPullRequestsPerPoll)) {
        try {
          await this.pollReviews(pull, accumulator);
        } catch (error) {
          this.recordError(accumulator, `reviews:${pull.number}`, error);
        }
        try {
          await this.pollChecks(pull, accumulator);
        } catch (error) {
          this.recordError(accumulator, `checks:${pull.number}`, error);
        }
      }
    }

    if (this.decisionProcessor) {
      try {
        const decisions = await this.decisionProcessor.processPending("github", this.config.instanceId);
        accumulator.observed += decisions.observed;
        accumulator.acted += decisions.acted;
        accumulator.createdTickets += decisions.createdTickets;
        accumulator.createdFollowUpTickets += decisions.createdFollowUpTickets;
        accumulator.deliveredFollowUps += decisions.deliveredFollowUps;
        for (const error of decisions.errors) {
          accumulator.errors.push({
            stream: `decision:${error.sourceEventId}`,
            kind: `decision_${error.stage}`,
            message: error.message,
            retryAt: null,
          });
        }
      } catch (error) {
        this.recordError(accumulator, "decision", error);
      }
    }

    const status: GitHubSourcePollSummary["status"] = accumulator.errors.length > 0
      ? (accumulator.received > 0 || accumulator.duplicate > 0 ? "partial" : "failed")
      : (anyNotModified && accumulator.received === 0 ? "not_modified" : "ok");
    return {
      sourceInstanceId: this.config.instanceId,
      status,
      received: accumulator.received,
      duplicate: accumulator.duplicate,
      observed: accumulator.observed,
      acted: accumulator.acted,
      createdTickets: accumulator.createdTickets,
      createdFollowUpTickets: accumulator.createdFollowUpTickets,
      deliveredFollowUps: accumulator.deliveredFollowUps,
      errors: accumulator.errors,
      completedAt: this.now().toISOString(),
    };
  }

  private async pollIssues(accumulator: PollAccumulator): Promise<{ notModified: boolean }> {
    const response = await this.fetchCollection<GitHubIssue>(
      "issues",
      `/repos/${this.config.repository}/issues`,
      {
        state: "all",
        sort: "updated",
        direction: "desc",
        per_page: String(this.config.perPage),
        since: this.streamState("issues").since,
      },
    );
    if (response.status === "not_modified") return { notModified: true };
    const issues = response.items.filter((item) => !item.pull_request);
    this.ingestMany(issues.map((issue) => normalizeGitHubIssue(issue, this.config.repository, this.now().toISOString())), accumulator);
    this.commitCollectionCursor("issues", response, issues.map((issue) => issue.updated_at));
    return { notModified: false };
  }

  private async pollPullRequests(accumulator: PollAccumulator): Promise<PullPage | null> {
    const state = this.streamState("pull_requests");
    const response = await this.fetchCollection<GitHubPullRequest>(
      "pull_requests",
      `/repos/${this.config.repository}/pulls`,
      {
        state: "all",
        sort: "updated",
        direction: "desc",
        per_page: String(this.config.perPage),
      },
    );
    if (response.status === "not_modified") {
      const tracked = trackedPullRequests(state.cursor.tracked);
      return tracked.length > 0 ? {
        pullRequests: tracked,
        etag: response.etag,
        lastModified: response.lastModified,
      } : null;
    }
    this.ingestMany(
      response.items.map((pull) => normalizeGitHubPullRequest(pull, this.config.repository, this.now().toISOString())),
      accumulator,
    );
    this.commitCollectionCursor(
      "pull_requests",
      response,
      response.items.map((pull) => pull.updated_at),
      {
        tracked: response.items.map((pull) => ({
          number: pull.number,
          headSha: pull.head.sha,
          htmlUrl: pull.html_url,
          state: pull.state,
          updatedAt: pull.updated_at,
        })),
      },
    );
    return {
      pullRequests: response.items,
      etag: response.etag,
      lastModified: response.lastModified,
    };
  }

  private async pollReviews(pull: GitHubPullRequest, accumulator: PollAccumulator): Promise<void> {
    const stream = `reviews:${pull.number}`;
    const response = await this.fetchCollection<GitHubReview>(
      stream,
      `/repos/${this.config.repository}/pulls/${pull.number}/reviews`,
      { per_page: String(this.config.perPage) },
    );
    if (response.status === "not_modified") return;
    this.ingestMany(response.items.map((review) => normalizeGitHubReview(review, {
      repository: this.config.repository,
      pullRequestNumber: pull.number,
      pullRequestUrl: pull.html_url,
      receivedAt: this.now().toISOString(),
    })), accumulator);
    this.commitCollectionCursor(stream, response, [pull.updated_at]);
  }

  private async pollChecks(pull: GitHubPullRequest, accumulator: PollAccumulator): Promise<void> {
    const stream = `checks:${pull.number}:${pull.head.sha}`;
    const response = await this.fetchCollection<GitHubCheckRun>(
      stream,
      `/repos/${this.config.repository}/commits/${pull.head.sha}/check-runs`,
      { filter: "all", per_page: String(this.config.perPage) },
      // The real Checks API wraps runs in an object, unlike the collection streams.
      { itemsKey: "check_runs" },
    );
    if (response.status === "not_modified") return;
    this.ingestMany(response.items.map((check) => normalizeGitHubCheckRun(check, {
      repository: this.config.repository,
      pullRequestNumber: pull.number,
      pullRequestUrl: pull.html_url,
      receivedAt: this.now().toISOString(),
    })), accumulator);
    this.commitCollectionCursor(stream, response, [
      ...response.items.map((check) => check.completed_at ?? check.started_at ?? ""),
      pull.updated_at,
    ]);
  }

  private async fetchCollection<T>(
    stream: string,
    path: string,
    query: Record<string, string | null>,
    options: { itemsKey?: string } = {},
  ): Promise<{
    status: "ok" | "not_modified";
    items: T[];
    etag: string | null;
    lastModified: string | null;
  }> {
    const state = this.streamState(stream);
    const url = new URL(path, "https://cursor.invalid");
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== "") url.searchParams.set(key, value);
    }
    let pathOrUrl = `${url.pathname}${url.search}`;
    let firstPage = true;
    let firstEtag: string | null = null;
    let firstLastModified: string | null = null;
    const items: T[] = [];
    for (let page = 0; page < this.config.maxPages; page += 1) {
      const request: GitHubPageRequest = firstPage
        ? { pathOrUrl, conditional: state.conditional }
        : { pathOrUrl };
      const result: GitHubPage<T[]> = await this.reader.getPage<T[]>(request);
      if (result.status === 304) {
        if (!firstPage) {
          throw new GitHubHttpError("protocol", "GitHub returned 304 after a paginated first page.", 304, null);
        }
        return {
          status: "not_modified",
          items: [],
          etag: result.etag ?? state.conditional.etag ?? null,
          lastModified: result.lastModified ?? state.conditional.lastModified ?? null,
        };
      }
      const pageItems = readCollectionItems<T>(result.data, options.itemsKey);
      if (pageItems === null) {
        throw new GitHubHttpError("protocol", `GitHub stream ${stream} did not return a JSON array.`, result.status, null);
      }
      items.push(...pageItems);
      if (firstPage) {
        firstEtag = result.etag;
        firstLastModified = result.lastModified;
        firstPage = false;
      }
      if (!result.nextUrl) break;
      pathOrUrl = result.nextUrl;
    }
    return {
      status: "ok",
      items,
      etag: firstEtag,
      lastModified: firstLastModified,
    };
  }

  private ingestMany(events: SourceInboxEvent[], accumulator: PollAccumulator): void {
    for (const event of events) {
      const result = this.store.ingestSourceInboxEvent(event);
      if (result.duplicate) {
        accumulator.duplicate += 1;
      } else {
        accumulator.received += 1;
      }
    }
  }

  private streamState(stream: string): StreamState {
    const cursor = this.store.listSourceCursors("github", this.config.instanceId)
      .find((candidate) => candidate.stream === stream);
    if (!cursor) {
      return {
        conditional: {},
        since: new Date(this.now().getTime() - this.config.initialLookbackMinutes * 60_000).toISOString(),
        cursor: {},
      };
    }
    return {
      conditional: {
        ...(typeof cursor.cursor.etag === "string" ? { etag: cursor.cursor.etag } : {}),
        ...(typeof cursor.cursor.lastModified === "string" ? { lastModified: cursor.cursor.lastModified } : {}),
      },
      since: typeof cursor.cursor.since === "string" ? cursor.cursor.since : null,
      cursor: cursor.cursor,
    };
  }

  private commitCollectionCursor(
    stream: string,
    response: { etag: string | null; lastModified: string | null },
    timestamps: string[],
    extraCursor: Record<string, unknown> = {},
  ): void {
    const previous = this.store.listSourceCursors("github", this.config.instanceId)
      .find((candidate) => candidate.stream === stream);
    const since = latestTimestamp([...timestamps, typeof previous?.cursor.since === "string" ? previous.cursor.since : ""]);
    const cursor: SourceCursor = {
      sourceKind: "github",
      sourceInstanceId: this.config.instanceId,
      stream,
      cursor: {
        ...(response.etag ? { etag: response.etag } : {}),
        ...(response.lastModified ? { lastModified: response.lastModified } : {}),
        ...(since ? { since } : {}),
        ...extraCursor,
      },
      updatedAt: this.now().toISOString(),
    };
    this.store.setSourceCursor(cursor);
  }

  private recordError(accumulator: PollAccumulator, stream: string, error: unknown): void {
    const githubError = error instanceof GitHubHttpError ? error : null;
    accumulator.errors.push({
      stream,
      kind: githubError?.kind ?? "protocol",
      message: error instanceof Error ? error.message : String(error),
      retryAt: githubError?.retryAt ?? null,
    });
  }
}

function readCollectionItems<T>(data: unknown, itemsKey?: string): T[] | null {
  if (Array.isArray(data)) return data as T[];
  if (itemsKey === undefined || data === null || typeof data !== "object") return null;
  const wrapped = (data as Record<string, unknown>)[itemsKey];
  return Array.isArray(wrapped) ? (wrapped as T[]) : null;
}

function trackedPullRequests(value: unknown): GitHubPullRequest[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.number !== "number" ||
      typeof record.headSha !== "string" ||
      typeof record.htmlUrl !== "string" ||
      typeof record.state !== "string" ||
      typeof record.updatedAt !== "string"
    ) return [];
    return [{
      id: record.number,
      number: record.number,
      title: "",
      body: null,
      state: record.state,
      merged_at: null,
      html_url: record.htmlUrl,
      created_at: record.updatedAt,
      updated_at: record.updatedAt,
      user: null,
      head: { sha: record.headSha, ref: "" },
      base: { sha: "", ref: "" },
    }];
  });
}

function latestTimestamp(values: string[]): string | null {
  let latest: number | null = null;
  let latestValue: string | null = null;
  for (const value of values) {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) continue;
    if (latest === null || parsed > latest) {
      latest = parsed;
      latestValue = value;
    }
  }
  return latestValue;
}
