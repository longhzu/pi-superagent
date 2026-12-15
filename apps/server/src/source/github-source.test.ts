import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import type { ProjectPolicy } from "@superagent/contracts";
import type { GitHubSourceConfig } from "./external-source-config.js";
import { GitHubHttpError, type GitHubPage, type GitHubPageRequest, type GitHubReader } from "./github-client.js";
import { GitHubSource } from "./github-source.js";
import {
  SourceDecisionProcessor,
  type SourceSemanticDecision,
  type SourceSemanticEvaluationInput,
  type SourceSemanticEvaluator,
} from "./source-decision-processor.js";
import type {
  GitHubCheckRun,
  GitHubIssue,
  GitHubPullRequest,
  GitHubReview,
} from "./github-normalizer.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const config: GitHubSourceConfig = {
  kind: "github",
  instanceId: "test-org/test-repo",
  repository: "test-org/test-repo",
  tokenEnv: "PI_SUPERAGENT_GITHUB_TOKEN",
  apiBaseUrl: "https://api.github.com",
  pollIntervalMs: 60_000,
  initialLookbackMinutes: 1_440,
  perPage: 50,
  maxPages: 5,
  maxPullRequestsPerPoll: 25,
};

const project: ProjectPolicy = {
  id: "test-project",
  name: "Test project",
  sourcePath: "/tmp/test-project",
  policyVersion: "test",
  allowedRoots: ["."],
  commands: [],
  activeMinutes: 10,
  repairRounds: 0,
  tokenLimit: 200000,
};

class AcceptingSemanticEvaluator implements SourceSemanticEvaluator {
  readonly inputs: SourceSemanticEvaluationInput[] = [];

  async evaluate(input: SourceSemanticEvaluationInput): Promise<SourceSemanticDecision> {
    this.inputs.push(input);
    return {
      action: input.thread ? "LINK_THREAD" : "PROPOSE_TICKET",
      confidence: 0.95,
      rationale: "Fixture event is relevant.",
      goal: "Handle fixture event.",
      suggestedReply: null,
      evaluator: "fixture",
    };
  }
}

function decisionProcessor(store: Store): SourceDecisionProcessor {
  return new SourceDecisionProcessor(store, new AcceptingSemanticEvaluator(), [project]);
}

const issue: GitHubIssue = {
  id: 1,
  number: 7,
  title: "Issue fixture",
  body: "Please fix this.",
  state: "open",
  html_url: "https://github.com/test-org/test-repo/issues/7",
  created_at: "2026-11-24T07:00:00Z",
  updated_at: "2026-11-24T08:00:00Z",
  user: { id: 10, login: "reporter" },
};
const pull: GitHubPullRequest = {
  id: 2,
  number: 17,
  title: "PR fixture",
  body: "PR body",
  state: "open",
  draft: false,
  merged_at: null,
  html_url: "https://github.com/test-org/test-repo/pull/17",
  created_at: "2026-11-24T07:00:00Z",
  updated_at: "2026-11-24T08:00:00Z",
  user: { id: 11, login: "author" },
  head: { sha: "a".repeat(40), ref: "feature" },
  base: { sha: "b".repeat(40), ref: "main" },
};
const review: GitHubReview = {
  id: 3,
  state: "CHANGES_REQUESTED",
  body: "Please add a failure-path test.",
  html_url: "https://github.com/test-org/test-repo/pull/17#review-3",
  submitted_at: "2026-11-24T08:10:00Z",
  commit_id: "a".repeat(40),
  user: { id: 12, login: "reviewer" },
};
const check: GitHubCheckRun = {
  id: 4,
  name: "test",
  status: "completed",
  conclusion: "failure",
  head_sha: "a".repeat(40),
  completed_at: "2026-11-24T08:20:00Z",
};

class FixtureReader implements GitHubReader {
  readonly requests: GitHubPageRequest[] = [];
  constructor(private readonly failIssues = false) {}

  async getPage<T>(input: GitHubPageRequest): Promise<GitHubPage<T>> {
    this.requests.push(input);
    const path = new URL(input.pathOrUrl, "https://api.github.com").pathname;
    if (this.failIssues && path.endsWith("/issues")) {
      throw new GitHubHttpError("transient", "fixture 503", 503, null);
    }
    const data = path.endsWith("/issues")
      ? [issue]
      : path.endsWith("/pulls")
        ? [pull]
        : path.endsWith("/reviews")
          ? [review]
          : path.endsWith("/check-runs")
            ? [check]
            : [];
    return {
      status: 200,
      data: data as T,
      etag: "\"fixture\"",
      lastModified: null,
      nextUrl: null,
      rateLimitRemaining: 100,
      rateLimitResetAt: null,
    };
  }
}

class NotModifiedReader implements GitHubReader {
  readonly requests: GitHubPageRequest[] = [];

  async getPage<T>(input: GitHubPageRequest): Promise<GitHubPage<T>> {
    this.requests.push(input);
    return {
      status: 304,
      data: null,
      etag: input.conditional?.etag ?? null,
      lastModified: input.conditional?.lastModified ?? null,
      nextUrl: null,
      rateLimitRemaining: 100,
      rateLimitResetAt: null,
    };
  }
}

function fixture(): { store: Store; now: () => Date } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-github-source-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  let tick = Date.parse("2026-11-24T09:00:00.000Z");
  return {
    store,
    now: () => {
      const value = new Date(tick);
      tick += 1_000;
      return value;
    },
  };
}

describe("GitHub source poller", () => {
  it("ingests issue, PR, review, and CI events once and retains independent cursors", async () => {
    const { store, now } = fixture();
    const reader = new FixtureReader();
    const source = new GitHubSource(store, config, reader, now);

    const first = await source.poll();
    const replay = await source.poll();

    assert.equal(first.received, 4);
    assert.equal(first.errors.length, 0);
    assert.equal(replay.duplicate, 4);
    assert.equal(store.listSourceInboxEvents({ sourceKind: "github", sourceInstanceId: config.instanceId }).length, 4);
    assert.deepEqual(
      store.listSourceCursors("github", config.instanceId).map((cursor) => cursor.stream).sort(),
      ["checks:17:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "issues", "pull_requests", "reviews:17"],
    );
  });

  it("writes observe decisions without creating Tickets or proposals", async () => {
    const { store, now } = fixture();
    store.registerSourceRuntime({
      sourceKind: "github",
      sourceInstanceId: config.instanceId,
      mode: "observe",
      filter: { targetProjectId: project.id },
    });
    const source = new GitHubSource(store, config, new FixtureReader(), now, decisionProcessor(store));
    const result = await source.poll();

    assert.equal(result.received, 4);
    assert.equal(result.observed, 4);
    assert.equal(store.listSourceObservations().length, 4);
    assert.equal(store.listTasks().length, 0);
    assert.equal(store.listOutboxMessages().length, 0);
  });

  it("repairs a missing observe record on duplicate replay without double counting", async () => {
    const { store, now } = fixture();
    store.registerSourceRuntime({
      sourceKind: "github",
      sourceInstanceId: config.instanceId,
      mode: "observe",
      filter: { targetProjectId: project.id },
    });
    const source = new GitHubSource(store, config, new FixtureReader(), now, decisionProcessor(store));

    await source.poll();
    store.db.exec("DELETE FROM source_observations WHERE source_event_id IN (SELECT id FROM source_inbox_events ORDER BY id LIMIT 1)");
    assert.equal(store.listSourceObservations().length, 3);

    const replay = await source.poll();

    assert.equal(replay.duplicate, 4);
    assert.equal(replay.observed, 1);
    assert.equal(store.listSourceObservations().length, 4);
    assert.equal(store.listSourceInboxEvents().length, 4);
  });

  it("drains events persisted in off mode after a later 304 poll in observe mode", async () => {
    const { store, now } = fixture();
    store.registerSourceRuntime({
      sourceKind: "github",
      sourceInstanceId: config.instanceId,
      mode: "off",
      filter: { targetProjectId: project.id },
    });
    await new GitHubSource(store, config, new FixtureReader(), now, decisionProcessor(store)).poll();
    assert.equal(store.listSourceObservations().length, 0);

    store.setSourceMode("github", config.instanceId, "observe");
    const result = await new GitHubSource(
      store,
      config,
      new NotModifiedReader(),
      now,
      decisionProcessor(store),
    ).poll();

    assert.equal(result.status, "not_modified");
    assert.equal(result.observed, 4);
    assert.equal(store.listSourceObservations().length, 4);
    assert.equal(store.listTasks().length, 0);
  });

  it("uses tracked PRs to poll reviews and checks even when the PR list returns 304", async () => {
    const { store, now } = fixture();
    await new GitHubSource(store, config, new FixtureReader(), now).poll();
    const reader = new NotModifiedReader();
    const result = await new GitHubSource(store, config, reader, now).poll();

    assert.equal(result.status, "not_modified");
    assert.equal(result.errors.length, 0);
    const issueRequest = reader.requests.find((request) => request.pathOrUrl.startsWith("/repos/test-org/test-repo/issues"));
    const pullRequest = reader.requests.find((request) => request.pathOrUrl.startsWith("/repos/test-org/test-repo/pulls?"));
    assert.equal(issueRequest?.conditional?.etag, "\"fixture\"");
    assert.equal(pullRequest?.conditional?.etag, "\"fixture\"");
    assert.ok(reader.requests.some((request) => request.pathOrUrl.includes("/pulls/17/reviews")));
    assert.ok(reader.requests.some((request) => request.pathOrUrl.includes("/commits/") && request.pathOrUrl.includes("/check-runs")));
  });

  it("does not advance a stream cursor when GitHub fails", async () => {
    const { store, now } = fixture();
    const previous = store.setSourceCursor({
      sourceKind: "github",
      sourceInstanceId: config.instanceId,
      stream: "issues",
      cursor: { etag: "\"before\"", since: "2026-11-24T08:30:00Z" },
      updatedAt: now().toISOString(),
    });
    const source = new GitHubSource(store, config, new FixtureReader(true), now);
    const result = await source.poll();

    assert.equal(result.status, "partial");
    assert.ok(result.errors.some((error) => error.stream === "issues" && error.kind === "transient"));
    assert.deepEqual(store.getSourceCursor("github", config.instanceId, "issues").cursor, previous.cursor);
  });

  it("requires the credential to be injected through the configured environment variable", () => {
    const { store } = fixture();
    assert.throws(
      () => GitHubSource.fromConfig(store, config, {} as NodeJS.ProcessEnv),
      /requires credential environment PI_SUPERAGENT_GITHUB_TOKEN/,
    );
  });
});
