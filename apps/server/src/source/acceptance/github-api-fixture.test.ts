import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createMandate,
  type ProjectPolicy,
  type TaskContract,
  type TaskProposal,
} from "@superagent/contracts";
import { describe, it } from "vitest";
import { GitHubClient } from "../github-client.js";
import { GitHubSource } from "../github-source.js";
import { GitHubOutboxDispatcher } from "../github-outbox-dispatcher.js";
import type { ExternalSourcesConfig, GitHubSourceConfig } from "../external-source-config.js";
import {
  SourceDecisionProcessor,
  type SourceSemanticEvaluator,
} from "../source-decision-processor.js";
import { Store } from "../../store/store.js";
import { GitHubApiFixture } from "./github-api-fixture.js";

const repository = "acceptance-org/m3-fixture";
const headSha = "a".repeat(40);

const demoProject: ProjectPolicy = {
  id: "demo",
  name: "Fixture demo project",
  sourcePath: "source",
  policyVersion: "m3-fixture",
  allowedRoots: ["src"],
  commands: [],
  activeMinutes: 30,
  repairRounds: 5,
  tokenLimit: 200_000,
};

function newStore(): Store {
  const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "m3-fixture-")), "control.db"));
  store.setFeatureFlag("externalSources", true);
  return store;
}

function sourceConfig(overrides: Partial<GitHubSourceConfig> = {}): GitHubSourceConfig {
  return {
    kind: "github",
    instanceId: repository,
    repository,
    tokenEnv: "PI_SUPERAGENT_FIXTURE_TOKEN",
    apiBaseUrl: "https://github-fixture.invalid",
    pollIntervalMs: 60_000,
    initialLookbackMinutes: 1_440,
    perPage: 30,
    maxPages: 3,
    maxPullRequestsPerPoll: 10,
    ...overrides,
  };
}

function externalSourcesConfig(sources: GitHubSourceConfig[]): ExternalSourcesConfig {
  return { schemaVersion: "0.1", enabled: true, sources };
}

class FixedEvaluator implements SourceSemanticEvaluator {
  readonly seen: string[] = [];
  constructor(private readonly action: "PROPOSE_TICKET" | "LINK_THREAD" | "IGNORE" = "PROPOSE_TICKET") {}
  async evaluate(input: { event: { id: string } }) {
    this.seen.push(input.event.id);
    return {
      action: this.action,
      confidence: 0.9,
      rationale: "Fixture deterministic decision.",
      goal: "Handle the fixture event.",
      suggestedReply: null,
      evaluator: "acceptance:fixture",
    };
  }
}

function buildSource(
  store: Store,
  fixture: GitHubApiFixture,
  evaluator: SourceSemanticEvaluator | null = null,
): GitHubSource {
  const reader = new GitHubClient({ token: fixture.token, apiBaseUrl: fixture.apiBaseUrl, fetchImpl: fixture.fetch });
  return new GitHubSource(store, sourceConfig(), reader, () => new Date(), evaluator === null
    ? null
    : new SourceDecisionProcessor(store, evaluator, [demoProject], () => new Date()));
}

/** Approved Ticket whose Thread is a GitHub Issue, ready for a targeted Outbox action. */
function approvedIssueTicket(store: Store, issueNumber: number) {
  const sourceEvent = {
    id: randomUUID(),
    sourceKind: "local_panel" as const,
    sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Implement the acceptance fixture change",
    metadata: {},
  };
  const ticket = store.receiveEvent(sourceEvent);
  const taskProposal: TaskProposal = {
    goal: "Implement the acceptance fixture change", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"],
    acceptance: [{ id: "A1", text: "The check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Edit", "Check"],
  };
  store.saveProposal(ticket.id, taskProposal);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: taskProposal.goal,
    audience: taskProposal.audience, includedScope: taskProposal.includedScope, excludedScope: [],
    allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
    acceptance: taskProposal.acceptance, baseCommit: headSha, policyVersion: "m3-fixture",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const thread = store.getThreadByTicket(ticket.id);
  store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?, external_key=? WHERE id=?`)
    .run(repository, `issue:${issueNumber}`, thread.id);
  const task = store.getTask(ticket.id);
  return { ticket, mandate, approvalHash: task.approvalHash ?? "" };
}

function commentMessage(store: Store, ticketId: string, issueNumber: number, body: string, key = randomUUID()) {
  return store.createOutboxMessage({
    ticketId,
    actionKind: "github.comment.create",
    payload: { body },
    target: {
      kind: "github_issue_comment",
      sourceKind: "github",
      sourceInstanceId: repository,
      externalThreadKey: `issue:${issueNumber}`,
      locator: `issue:${issueNumber}`,
    },
    idempotencyKey: key,
  });
}

function approveMessage(store: Store, message: ReturnType<Store["createOutboxMessage"]>, approvalHash: string) {
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  return store.approveOutboxMessage({
    id: message.id,
    payloadDigest: message.payloadDigest,
    approvalHash,
    approvedBy: "Acceptance Administrator",
    expiresAt,
  });
}

function buildDispatcher(store: Store, fixture: GitHubApiFixture): GitHubOutboxDispatcher {
  return new GitHubOutboxDispatcher(
    store,
    externalSourcesConfig([sourceConfig()]),
    { PI_SUPERAGENT_FIXTURE_TOKEN: fixture.token },
    { fetchImpl: fixture.fetch },
  );
}

describe("M3 acceptance GitHub fixture", () => {
  it("rejects requests without the configured fixture credential", async () => {
    const fixture = new GitHubApiFixture({ repository });
    const reader = new GitHubClient({ token: "wrong-token", apiBaseUrl: fixture.apiBaseUrl, fetchImpl: fixture.fetch });
    await assert.rejects(() => reader.getPage({ pathOrUrl: `/repos/${repository}/issues` }), /credential/i);
  });

  it("ingests issues, pull requests, reviews, and wrapped check runs through the real source", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const stamp = new Date(Date.parse(new Date().toISOString()) - 600_000).toISOString();
    fixture.addIssue({ number: 11, title: "Investigate flaky acceptance", body: "Please add a retry.", updatedAt: stamp });
    fixture.addPullRequest({ number: 12, title: "Fix acceptance flakiness", headSha, headRef: "fix/flaky", updatedAt: stamp });
    fixture.addReview(12, { id: 77, state: "CHANGES_REQUESTED", body: "Needs a regression test.", commitId: headSha, submittedAt: stamp });
    fixture.addCheckRun({ id: 88, headSha, name: "ci", status: "completed", conclusion: "success", completedAt: stamp });

    const source = buildSource(store, fixture);
    const first = await source.poll();
    assert.equal(first.status, "ok");
    // Issue 11, PR 12 (the Issues stream marks Pull Requests, so only the Pulls stream yields it),
    // one review, and one check run.
    assert.equal(first.received, 4);
    assert.equal(first.errors.length, 0);

    const events = store.listSourceInboxEvents({ sourceKind: "github", sourceInstanceId: repository });
    assert.ok(events.some((event) => event.eventType === "pull_request.review.changes_requested"));
    assert.ok(events.some((event) => event.eventType === "check_run.success"), "the wrapped Checks API response must normalize");

    const cursors = store.listSourceCursors("github", repository);
    assert.ok(cursors.some((cursor) => cursor.stream === "checks:12:" + headSha));
    assert.ok(cursors.every((cursor) => typeof cursor.cursor.etag === "string"));

    fixture.resetRequests();
    const second = await source.poll();
    assert.equal(second.status, "not_modified", "an unchanged repository must not re-ingest");
    assert.equal(second.received, 0);
    assert.equal(second.duplicate, 0);
    assert.ok(fixture.requests.length > 0);
    assert.ok(fixture.requests.every((request) => request.conditional), "every stream must be conditional");

    // A changed collection is re-read, and only the genuinely new event is accepted.
    fixture.addIssue({ number: 13, title: "Second acceptance issue", body: "New in the same repository.", updatedAt: new Date().toISOString() });
    const third = await source.poll();
    assert.equal(third.received, 1);
    assert.ok(third.duplicate >= 1, "the unchanged Issue 11 must return as a duplicate");
    assert.equal(third.status, "ok");
    assert.equal(store.listSourceInboxEvents({ sourceKind: "github" }).length, 5);
  });

  it("runs the decision processor over fixture events in observe mode", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const stamp = new Date(Date.now() - 600_000).toISOString();
    fixture.addIssue({ number: 21, title: "Observe mode rehearsal", body: " triage me ", updatedAt: stamp });
    store.registerSourceRuntime({
      sourceKind: "github",
      sourceInstanceId: repository,
      mode: "observe",
      filter: { targetProjectId: "demo" },
    });
    const evaluator = new FixedEvaluator();
    const source = buildSource(store, fixture, evaluator);
    const summary = await source.poll();
    assert.equal(summary.observed, 1);
    assert.equal(store.listSourceObservations(10)[0]?.proposedAction, "would_propose_ticket");
    assert.equal(store.listSourceActions(10).length, 0, "observe mode must not record auto actions");
    assert.equal(store.listTasks().length, 0, "observe mode must not create Tickets");
  });

  it("dispatches an approved comment and verifies the remote receipt", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 31);
    const body = "Pi SuperAgent verified the acceptance fixture change.";
    const message = approveMessage(store, commentMessage(store, ticket.id, 31, body), approvalHash);
    const dispatcher = buildDispatcher(store, fixture);

    const result = await dispatcher.dispatch(message.id);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(result.message.state, "SUCCEEDED");
    assert.equal(fixture.writes, 1);
    assert.equal(fixture.deliveredComments.length, 1);
    assert.equal(String(result.message.receipt?.externalId), `comment:${fixture.deliveredComments[0]!.id}`);

    const replay = await dispatcher.dispatch(message.id);
    assert.equal(replay.status, "ALREADY_SETTLED");
    assert.equal(fixture.writes, 1, "settled messages must never re-dispatch");
  });

  it("blocks a later session action until the earlier one settles", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 32);
    const first = approveMessage(store, commentMessage(store, ticket.id, 32, "First ordered action."), approvalHash);
    const second = approveMessage(store, commentMessage(store, ticket.id, 32, "Second ordered action."), approvalHash);
    const dispatcher = buildDispatcher(store, fixture);

    await assert.rejects(() => dispatcher.dispatch(second.id), /session ordering/i);
    assert.equal(fixture.writes, 0);
    await dispatcher.dispatch(first.id);
    await dispatcher.dispatch(second.id);
    assert.deepEqual(fixture.deliveredComments.map((comment) => comment.body), [
      "First ordered action.",
      "Second ordered action.",
    ]);
  });

  it("reconciles a delivered comment whose response was lost without a second write", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 33);
    const body = "Action delivered but the response never arrived.";
    const message = approveMessage(store, commentMessage(store, ticket.id, 33, body), approvalHash);
    fixture.fault({ method: "POST", pathIncludes: "/comments", status: 502, appliesWrite: true });
    const dispatcher = buildDispatcher(store, fixture);

    const result = await dispatcher.dispatch(message.id);
    assert.equal(result.status, "SUCCEEDED", "reconciliation must find the comment that already landed");
    assert.equal(result.message.state, "SUCCEEDED");
    assert.equal(fixture.writes, 1, "a lost response must not cause a second external write");
    assert.equal(fixture.deliveredComments.length, 1);
  });

  it("fails closed when GitHub rejects the approved write", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 34);
    const message = approveMessage(store, commentMessage(store, ticket.id, 34, "Rejected action."), approvalHash);
    fixture.fault({ method: "POST", pathIncludes: "/comments", status: 403 });
    const dispatcher = buildDispatcher(store, fixture);

    const result = await dispatcher.dispatch(message.id);
    assert.equal(result.status, "FAILED");
    assert.equal(fixture.writes, 0);
    assert.equal(store.getOutboxMessage(message.id).state, "FAILED");
  });

  it("keeps an unresolved transport failure UNKNOWN until manual reconciliation", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 35);
    const body = "Transport died after the request left the process.";
    const message = approveMessage(store, commentMessage(store, ticket.id, 35, body), approvalHash);
    fixture.fault({ method: "POST", pathIncludes: "/comments", transportFailure: true });
    const dispatcher = buildDispatcher(store, fixture);

    const result = await dispatcher.dispatch(message.id);
    assert.equal(result.status, "UNKNOWN");
    assert.equal(store.getOutboxMessage(message.id).state, "UNKNOWN");
    assert.equal(fixture.writes, 0);

    const settled = await dispatcher.reconcile(message.id);
    assert.equal(settled.status, "UNKNOWN", "no matching remote action means manual review, not a retry");
    assert.equal(fixture.writes, 0);
  });

  it("pushes an approved Git Ref only when the expected SHA still matches", async () => {
    const store = newStore();
    const fixture = new GitHubApiFixture({ repository });
    const { ticket, approvalHash } = approvedIssueTicket(store, 36);
    const ref = "refs/heads/release/acceptance";
    const previousSha = "d".repeat(40);
    const nextSha = "e".repeat(40);
    fixture.setRef(ref, previousSha);
    const message = approveMessage(store, store.createOutboxMessage({
      ticketId: ticket.id,
      actionKind: "github.git_ref.push",
      payload: { ref, sha: nextSha, expectedSha: previousSha },
      target: {
        kind: "github_git_ref",
        sourceKind: "github",
        sourceInstanceId: repository,
        externalThreadKey: `issue:36`,
        locator: `git_ref:${ref}`,
      },
      idempotencyKey: randomUUID(),
    }), approvalHash);
    const dispatcher = buildDispatcher(store, fixture);

    const result = await dispatcher.dispatch(message.id);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(fixture.readRef(ref), nextSha);

    const stale = approveMessage(store, store.createOutboxMessage({
      ticketId: ticket.id,
      actionKind: "github.git_ref.push",
      payload: { ref, sha: "f".repeat(40), expectedSha: previousSha },
      target: {
        kind: "github_git_ref",
        sourceKind: "github",
        sourceInstanceId: repository,
        externalThreadKey: "issue:36",
        locator: `git_ref:${ref}`,
      },
      idempotencyKey: randomUUID(),
    }), approvalHash);
    const staleResult = await dispatcher.dispatch(stale.id);
    assert.equal(staleResult.status, "FAILED", "a moved remote ref must fail closed");
    assert.equal(fixture.readRef(ref), nextSha);
  });
});
