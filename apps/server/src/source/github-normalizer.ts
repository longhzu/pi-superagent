import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  sha256,
  type SourceInboxEvent,
} from "@superagent/contracts";

export interface GitHubUser {
  id?: number;
  login: string;
}

export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: GitHubUser | null;
  pull_request?: Record<string, unknown>;
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  merged_at?: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  user: GitHubUser | null;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

export interface GitHubReview {
  id: number;
  state: string;
  body: string | null;
  html_url: string;
  submitted_at?: string | null;
  commit_id?: string | null;
  user: GitHubUser | null;
}

export interface GitHubCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  html_url?: string | null;
  details_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

const MAX_TITLE_LENGTH = 500;
const MAX_BODY_LENGTH = 100_000;

function normalizeUser(user: GitHubUser | null): { id: string; displayName: string } {
  if (!user) return { id: "github-unknown", displayName: "Unknown GitHub actor" };
  return { id: String(user.id ?? user.login), displayName: user.login.slice(0, 200) };
}

function clip(value: string | null | undefined, maximum: number): string {
  return (value ?? "").slice(0, maximum);
}

function eventIdentity(input: {
  repository: string;
  externalEventId: string;
  eventType: string;
}): string {
  return sha256(canonicalJson(input));
}

function buildEvent(input: {
  repository: string;
  externalEventId: string;
  externalThreadKey: string;
  eventType: string;
  receivedAt: string;
  actor: GitHubUser | null;
  title: string;
  body: string | null;
  metadata: Record<string, unknown>;
  rawPayload: unknown;
}): SourceInboxEvent {
  const digest = sha256(canonicalJson(input.rawPayload));
  const dedupKey = eventIdentity({
    repository: input.repository,
    externalEventId: input.externalEventId,
    eventType: input.eventType,
  });
  return {
    id: randomUUID(),
    sourceKind: "github",
    sourceInstanceId: input.repository,
    externalEventId: input.externalEventId,
    externalThreadKey: input.externalThreadKey,
    eventType: input.eventType,
    dedupKey,
    receivedAt: input.receivedAt,
    actor: normalizeUser(input.actor),
    title: clip(input.title, MAX_TITLE_LENGTH),
    body: clip(input.body, MAX_BODY_LENGTH),
    repositoryHint: input.repository,
    metadata: {
      ...input.metadata,
      repository: input.repository,
      payloadDigest: digest,
      untrustedSourceText: true,
    },
    payloadDigest: digest,
  };
}

export function normalizeGitHubIssue(
  issue: GitHubIssue,
  repository: string,
  receivedAt = new Date().toISOString(),
): SourceInboxEvent {
  return buildEvent({
    repository,
    externalEventId: `issue:${issue.number}:updated:${issue.updated_at}`,
    externalThreadKey: `issue:${issue.number}`,
    eventType: "issue.updated",
    receivedAt,
    actor: issue.user,
    title: `Issue #${issue.number}: ${issue.title}`,
    body: issue.body,
    metadata: {
      stream: "issues",
      issueNumber: issue.number,
      state: issue.state,
      url: issue.html_url,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
    },
    rawPayload: issue,
  });
}

export function normalizeGitHubPullRequest(
  pullRequest: GitHubPullRequest,
  repository: string,
  receivedAt = new Date().toISOString(),
): SourceInboxEvent {
  const headSha = pullRequest.head.sha;
  return buildEvent({
    repository,
    externalEventId: `pull_request:${pullRequest.number}:updated:${pullRequest.updated_at}`,
    externalThreadKey: `pull_request:${pullRequest.number}`,
    eventType: "pull_request.updated",
    receivedAt,
    actor: pullRequest.user,
    title: `PR #${pullRequest.number}: ${pullRequest.title}`,
    body: pullRequest.body,
    metadata: {
      stream: "pull_requests",
      pullRequestNumber: pullRequest.number,
      headSha,
      headRef: pullRequest.head.ref,
      baseSha: pullRequest.base.sha,
      baseRef: pullRequest.base.ref,
      state: pullRequest.state,
      draft: pullRequest.draft === true,
      mergedAt: pullRequest.merged_at ?? null,
      url: pullRequest.html_url,
      createdAt: pullRequest.created_at,
      updatedAt: pullRequest.updated_at,
    },
    rawPayload: pullRequest,
  });
}

export function normalizeGitHubReview(
  review: GitHubReview,
  input: { repository: string; pullRequestNumber: number; pullRequestUrl: string; receivedAt?: string },
): SourceInboxEvent {
  const submittedAt = review.submitted_at ?? "";
  const reviewState = review.state.toLowerCase();
  return buildEvent({
    repository: input.repository,
    externalEventId: `review:${review.id}:${reviewState}:${review.commit_id ?? ""}:${submittedAt}`,
    externalThreadKey: `pull_request:${input.pullRequestNumber}`,
    eventType: `pull_request.review.${reviewState}`,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
    actor: review.user,
    title: `PR #${input.pullRequestNumber} review: ${review.state}`,
    body: review.body,
    metadata: {
      stream: "reviews",
      pullRequestNumber: input.pullRequestNumber,
      pullRequestUrl: input.pullRequestUrl,
      reviewId: review.id,
      reviewState: review.state,
      commitId: review.commit_id ?? null,
      submittedAt: review.submitted_at ?? null,
      url: review.html_url,
    },
    rawPayload: review,
  });
}

export function normalizeGitHubCheckRun(
  checkRun: GitHubCheckRun,
  input: { repository: string; pullRequestNumber: number; pullRequestUrl: string; receivedAt?: string },
): SourceInboxEvent {
  const result = checkRun.conclusion ?? checkRun.status.toLowerCase();
  return buildEvent({
    repository: input.repository,
    externalEventId: `check_run:${checkRun.id}:${checkRun.status}:${checkRun.conclusion ?? ""}:${checkRun.completed_at ?? ""}`,
    externalThreadKey: `pull_request:${input.pullRequestNumber}`,
    eventType: `check_run.${result}`,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
    actor: null,
    title: `PR #${input.pullRequestNumber} check ${checkRun.name}: ${result}`,
    body: null,
    metadata: {
      stream: "checks",
      pullRequestNumber: input.pullRequestNumber,
      pullRequestUrl: input.pullRequestUrl,
      checkRunId: checkRun.id,
      checkName: checkRun.name,
      status: checkRun.status,
      conclusion: checkRun.conclusion,
      headSha: checkRun.head_sha,
      startedAt: checkRun.started_at ?? null,
      completedAt: checkRun.completed_at ?? null,
      url: checkRun.html_url ?? checkRun.details_url ?? null,
    },
    rawPayload: checkRun,
  });
}
