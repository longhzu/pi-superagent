import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import type {
  ProjectPolicy,
  ReviewerReport,
  SourceEvent,
  SourceInboxEvent,
  TaskContract,
  TaskProposal,
} from "@superagent/contracts";
import { createMandate } from "@superagent/contracts";
import { Store } from "../store/store.js";
import {
  SourceDecisionProcessor,
  type SourceSemanticDecision,
  type SourceSemanticEvaluationInput,
  type SourceSemanticEvaluator,
} from "./source-decision-processor.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const project: ProjectPolicy = {
  id: "source-project",
  name: "Source project",
  sourcePath: "/tmp/source-project",
  policyVersion: "test",
  allowedRoots: ["."],
  commands: [],
  activeMinutes: 10,
  repairRounds: 0,
  tokenLimit: 200000,
};

const acceptingDecision: SourceSemanticDecision = {
  action: "PROPOSE_TICKET",
  confidence: 0.92,
  rationale: "The event describes actionable work.",
  goal: "Handle the source event.",
  suggestedReply: null,
  evaluator: "fixture",
};

class StubEvaluator implements SourceSemanticEvaluator {
  readonly inputs: SourceSemanticEvaluationInput[] = [];

  constructor(
    private readonly outcomes: Array<SourceSemanticDecision | Error>,
  ) {}

  async evaluate(input: SourceSemanticEvaluationInput): Promise<SourceSemanticDecision> {
    this.inputs.push(input);
    const outcome = this.outcomes.shift();
    if (!outcome) throw new Error("No semantic fixture outcome left.");
    if (outcome instanceof Error) throw outcome;
    return {
      ...outcome,
      action: input.thread ? "LINK_THREAD" : outcome.action,
    };
  }
}

function fixture(): Store {
  const directory = mkdtempSync(join(tmpdir(), "superagent-source-decision-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return store;
}

function sourceEvent(input: {
  id: string;
  eventType?: string;
  actor?: string;
  threadKey?: string;
  body?: string;
}): SourceInboxEvent {
  return {
    id: input.id,
    sourceKind: "github",
    sourceInstanceId: "test-org/test-repo",
    externalEventId: input.id,
    externalThreadKey: input.threadKey ?? "issue:7",
    eventType: input.eventType ?? "issue.updated",
    dedupKey: `dedup:${input.id}`,
    receivedAt: "2026-11-24T10:00:00.000Z",
    actor: { id: input.actor ?? "42", displayName: input.actor ?? "reporter" },
    title: "Issue #7: actionable request",
    body: input.body ?? "Please investigate and fix the reported failure.",
    repositoryHint: "test-org/test-repo",
    metadata: { repository: "test-org/test-repo", untrustedSourceText: true },
    payloadDigest: "a".repeat(64),
  };
}

function registerObserve(store: Store, filter: Record<string, unknown> = {}): void {
  store.registerSourceRuntime({
    sourceKind: "github",
    sourceInstanceId: "test-org/test-repo",
    mode: "observe",
    filter: { targetProjectId: project.id, ...filter },
  });
}

const parentProposal: TaskProposal = {
  goal: "Fix the reported failure", audience: "Users", includedScope: ["src"], excludedScope: [],
  allowedRoots: ["src"], commandIds: ["check"],
  acceptance: [{ id: "A1", text: "The check passes", required: true }],
  risks: [], ambiguities: [], steps: ["Edit", "Check"],
};

/** A parent Ticket with an approved Mandate and a passing Reviewer report on a GitHub thread. */
function deliveredParent(store: Store, threadKey: string): { ticketId: string; threadId: string } {
  const localEvent: SourceEvent = {
    id: `local-${threadKey}`,
    sourceKind: "local_panel",
    sourceInstanceId: project.id,
    receivedAt: "2026-11-24T09:00:00.000Z",
    actor: { id: "operator", displayName: "operator" },
    requestText: "Original external work",
    metadata: {},
  };
  const ticket = store.receiveEvent(localEvent);
  store.saveProposal(ticket.id, parentProposal);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: project.id, goal: parentProposal.goal,
    audience: parentProposal.audience, includedScope: [...parentProposal.includedScope],
    excludedScope: [], allowedRoots: [...parentProposal.allowedRoots],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
    acceptance: parentProposal.acceptance.map((item) => ({ ...item })),
    baseCommit: "a".repeat(40), policyVersion: "test",
    budget: {
      activeMinutes: 10, repairRounds: 0, tokenLimit: 200000,
      roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 },
    },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  store.saveContractAndQueue(createMandate({
    mandateId: `mandate-${ticket.id}`, contract, confirmedBy: "Administrator", confirmedAt: "2026-11-24T09:05:00.000Z",
  }));
  const report: ReviewerReport = {
    schemaVersion: "0.1", ticketId: ticket.id, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
    checkRunIds: [], overall: "PASS",
    acceptance: [{ id: "A1", status: "PASS", reason: "The check passed." }], issues: [],
  };
  store.saveReviewReport(report);
  const thread = store.getThreadByTicket(ticket.id);
  store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?, external_key=? WHERE id=?`)
    .run("test-org/test-repo", threadKey, thread.id);
  return { ticketId: ticket.id, threadId: thread.id };
}

function releaseAuto(store: Store, filter: Record<string, unknown> = {}): void {
  registerObserve(store, filter);
  store.setFeatureFlag("externalSources", true);
  const requiredGateIds = ["S43", "S44", "S45", "S46", "S47", "S48"];
  store.recordReleaseApproval({
    id: "release-auto-fixture",
    scope: "source-auto:github:test-org/test-repo",
    requiredGateIds,
    evidence: requiredGateIds.map((gateId) => ({
      gateId,
      evidencePath: `/fixture/${gateId}.json`,
      sha256: "a".repeat(64),
    })),
    approver: "Administrator",
    verifyFiles: false,
  });
  store.setSourceMode("github", "test-org/test-repo", "auto");
}

describe("source two-stage decision processor", () => {
  it("rejects an ignored actor before invoking the semantic evaluator", async () => {
    const store = fixture();
    registerObserve(store, { ignoredActors: ["dependabot[bot]"] });
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-ignored", actor: "dependabot[bot]" }));
    const semantic = new StubEvaluator([]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.observed, 1);
    assert.equal(result.ignored, 1);
    assert.equal(semantic.inputs.length, 0);
    const observation = store.listSourceObservations()[0];
    assert.equal(observation?.programDecision.ruleId, "actor.ignored");
    assert.equal(observation?.semanticDecision, null);
    assert.equal(store.listTasks().length, 0);
    assert.equal(store.listOutboxMessages().length, 0);
  });

  it("persists program and semantic audits without creating a Ticket or Outbox", async () => {
    const store = fixture();
    registerObserve(store);
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-accepted" }));
    const semantic = new StubEvaluator([acceptingDecision]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.observed, 1);
    assert.equal(semantic.inputs.length, 1);
    const observation = store.listSourceObservations()[0];
    assert.equal(observation?.wouldAccept, true);
    assert.equal(observation?.wouldCreateTicket, true);
    assert.equal(observation?.proposedAction, "would_propose_ticket");
    assert.equal(observation?.programDecision.ruleId, "program.accepted");
    assert.equal(observation?.semanticDecision?.action, "PROPOSE_TICKET");
    assert.equal(observation?.targetProjectId, project.id);
    assert.equal(store.listTasks().length, 0);
    assert.equal(store.listOutboxMessages().length, 0);
  });

  it("binds follow-up feedback to the existing Thread and Ticket without mutating them", async () => {
    const store = fixture();
    registerObserve(store);
    const localEvent: SourceEvent = {
      id: "local-event",
      sourceKind: "local_panel",
      sourceInstanceId: project.id,
      receivedAt: "2026-11-24T09:00:00.000Z",
      actor: { id: "operator", displayName: "operator" },
      requestText: "Create the original external task fixture.",
      metadata: {},
    };
    const ticket = store.receiveEvent(localEvent);
    const thread = store.getThreadByTicket(ticket.id);
    store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?,
      external_key='pull_request:17' WHERE id=?`)
      .run("test-org/test-repo", thread.id);
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review",
      eventType: "pull_request.review.changes_requested",
      threadKey: "pull_request:17",
    }));
    const semantic = new StubEvaluator([{
      ...acceptingDecision,
      action: "LINK_THREAD",
      rationale: "The review feedback belongs to the existing PR Thread.",
    }]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.observed, 1);
    const observation = store.listSourceObservations()[0];
    assert.equal(observation?.targetThreadId, thread.id);
    assert.equal(observation?.targetTicketId, ticket.id);
    assert.equal(observation?.proposedAction, "would_create_follow_up");
    assert.equal(store.listTasks().length, 1);
    assert.equal(store.listFollowUpLinks().length, 0);
  });

  it("records a semantic failure and retries the persisted event on the next drain", async () => {
    const store = fixture();
    registerObserve(store);
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-retry" }));
    const semantic = new StubEvaluator([
      new Error("fixture model unavailable"),
      acceptingDecision,
    ]);
    const processor = new SourceDecisionProcessor(store, semantic, [project]);

    const failed = await processor.processPending("github", "test-org/test-repo");

    assert.equal(failed.observed, 0);
    assert.equal(failed.errors[0]?.stage, "semantic");
    assert.equal(store.listSourceObservations().length, 0);
    assert.equal(store.listSourceEvaluationFailures().length, 1);

    const recovered = await processor.processPending("github", "test-org/test-repo");

    assert.equal(recovered.observed, 1);
    assert.equal(store.listSourceObservations().length, 1);
  });

  it("does not act on semantic confidence below the configured threshold", async () => {
    const store = fixture();
    registerObserve(store, { minimumConfidence: 0.8 });
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-low-confidence" }));
    const semantic = new StubEvaluator([{ ...acceptingDecision, confidence: 0.4 }]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.observed, 1);
    assert.equal(result.ignored, 1);
    const observation = store.listSourceObservations()[0];
    assert.equal(observation?.wouldAccept, false);
    assert.equal(observation?.wouldCreateTicket, false);
    assert.equal(observation?.proposedAction, "would_hold_low_confidence");
  });

  it("drains events persisted in off mode after an explicit transition to observe", async () => {
    const store = fixture();
    store.registerSourceRuntime({
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      mode: "off",
      filter: { targetProjectId: project.id },
    });
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-off" }));
    store.setSourceMode("github", "test-org/test-repo", "observe");
    const semantic = new StubEvaluator([acceptingDecision]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.observed, 1);
    assert.equal(store.listSourceObservations().length, 1);
  });

  it("acts on an observed event once after release to auto and preserves observation", async () => {
    const store = fixture();
    registerObserve(store);
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-promote" }));
    const first = new StubEvaluator([acceptingDecision]);
    await new SourceDecisionProcessor(store, first, [project]).processPending("github", "test-org/test-repo");
    releaseAuto(store);

    const second = new StubEvaluator([acceptingDecision]);
    const result = await new SourceDecisionProcessor(store, second, [project])
      .processPending("github", "test-org/test-repo");
    const replay = await new SourceDecisionProcessor(store, second, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.evaluated, 1);
    assert.equal(result.createdTickets, 1);
    assert.equal(replay.evaluated, 0);
    assert.equal(store.listSourceObservations().length, 1);
    assert.equal(store.listSourceActions().length, 1);
    const ticket = store.listTasks()[0];
    assert.ok(ticket);
    assert.equal(ticket.state, "DRAFT");
    assert.equal(store.listOutboxMessages().length, 0);
  });

  it("records IGNORE, HOLD, and CLARIFY without inventing Tickets", async () => {
    const store = fixture();
    releaseAuto(store, { ignoredActors: ["dependabot[bot]"], minimumConfidence: 0.8 });
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-auto-ignore", actor: "dependabot[bot]" }));
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-auto-hold" }));
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-auto-clarify" }));
    const semantic = new StubEvaluator([
      { ...acceptingDecision, confidence: 0.4 },
      { ...acceptingDecision, action: "CLARIFY", confidence: 0.9 },
    ]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.evaluated, 3);
    assert.equal(result.acted, 3);
    assert.equal(result.ignored, 1);
    assert.equal(store.listTasks().length, 0);
    assert.deepEqual(store.listSourceActions().map((action) => action.action).sort(), [
      "CLARIFY", "HOLD", "IGNORE",
    ]);
  });

  it("routes DELIVER_FOLLOW_UP to the existing Ticket instead of creating a second Ticket", async () => {
    const store = fixture();
    releaseAuto(store);
    const localEvent = {
      id: "local-follow-up-source",
      sourceKind: "local_panel" as const,
      sourceInstanceId: project.id,
      receivedAt: "2026-11-24T09:00:00.000Z",
      actor: { id: "operator", displayName: "operator" },
      requestText: "Create the original external Thread.",
      metadata: {},
    };
    const ticket = store.receiveEvent(localEvent);
    const thread = store.getThreadByTicket(ticket.id);
    store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?, external_key='issue:7' WHERE id=?`)
      .run("test-org/test-repo", thread.id);
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-existing-thread" }));
    const semantic = new StubEvaluator([{ ...acceptingDecision, action: "LINK_THREAD" }]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.deliveredFollowUps, 1);
    const inputs = store.listInputs({ ticketId: ticket.id });
    assert.equal(store.listTasks().length, 1);
    assert.equal(store.listSourceActions()[0]?.action, "DELIVER_FOLLOW_UP");
    assert.equal(inputs.length, 2);
    assert.ok(inputs.some((item) => item.dedupKey === `input:${ticket.id}:source:event-existing-thread`));
    assert.equal(store.listFollowUpLinks().length, 0);
  });

  it("stops auto processing when the persistent release approval is revoked", async () => {
    const store = fixture();
    releaseAuto(store);
    store.ingestSourceInboxEvent(sourceEvent({ id: "event-revoked-auto" }));
    store.revokeReleaseApproval({
      id: "release-auto-fixture",
      actor: "Administrator",
      reason: "Acceptance evidence was withdrawn.",
    });
    const semantic = new StubEvaluator([]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.evaluated, 0);
    assert.equal(result.acted, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.stage, "release");
    assert.equal(semantic.inputs.length, 0);
    assert.equal(store.listTasks().length, 0);
  });

  it("creates a Follow-up Ticket with the inherited scope proposal under auto", async () => {
    const store = fixture();
    releaseAuto(store);
    const parent = deliveredParent(store, "pull_request:17");
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review-create-follow-up",
      eventType: "pull_request.review.changes_requested",
      threadKey: "pull_request:17",
      body: "Please add a regression test for the follow-up path.",
    }));
    const semantic = new StubEvaluator([{
      ...acceptingDecision, action: "LINK_THREAD",
      goal: "Add the regression test requested in review",
    }]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.acted, 1);
    assert.equal(result.createdFollowUpTickets, 1);
    assert.equal(result.errors.length, 0);
    assert.equal(store.listTasks().length, 2);
    const followUp = store.listTasks().find((task) => task.id !== parent.ticketId);
    assert.ok(followUp);
    const detail = store.getTask(followUp.id);
    assert.equal(detail.proposal?.goal, "Add the regression test requested in review");
    assert.deepEqual(detail.proposal?.allowedRoots, parentProposal.allowedRoots);
    assert.deepEqual(detail.proposal?.commandIds, parentProposal.commandIds);
    assert.equal(followUp.state, "AWAITING_CONFIRMATION", "an inherited proposal still requires a human confirmation");
    assert.equal(detail.mandate, null, "auto never confirms a Follow-up Mandate");
    assert.equal(store.listSourceActions()[0]?.action, "CREATE_FOLLOW_UP");
    const links = store.listFollowUpLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0]?.parentTicketId, parent.ticketId);
    assert.equal(links[0]?.followUpTicketId, followUp.id);
    assert.equal(links[0]?.externalEventId, "event-review-create-follow-up");
    assert.equal(store.listOutboxMessages().length, 0);
  });

  it("appends later review feedback to the active Follow-up instead of opening a second one", async () => {
    const store = fixture();
    releaseAuto(store);
    const parent = deliveredParent(store, "pull_request:17");
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review-active-first",
      eventType: "pull_request.review.changes_requested",
      threadKey: "pull_request:17",
    }));
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review-active-second",
      eventType: "pull_request.review.approved",
      threadKey: "pull_request:17",
    }));
    const semantic = new StubEvaluator([
      { ...acceptingDecision, action: "LINK_THREAD" },
      { ...acceptingDecision, action: "LINK_THREAD" },
      { ...acceptingDecision, action: "LINK_THREAD" },
    ]);

    const processor = new SourceDecisionProcessor(store, semantic, [project]);

    const first = await processor.processPending("github", "test-org/test-repo");
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review-active-third",
      eventType: "check_run.failure",
      threadKey: "pull_request:17",
    }));
    const second = await processor.processPending("github", "test-org/test-repo");

    assert.equal(first.createdFollowUpTickets, 1);
    assert.equal(first.deliveredFollowUps, 1);
    assert.equal(second.deliveredFollowUps, 1);
    assert.equal(second.createdFollowUpTickets, 0);
    assert.equal(store.listTasks().length, 2, "a second active Follow-up Ticket must not be opened");
    const followUp = store.listTasks().find((task) => task.id !== parent.ticketId)!;
    assert.deepEqual(
      store.listSourceActions().map((action) => action.action).sort(),
      ["CREATE_FOLLOW_UP", "DELIVER_FOLLOW_UP", "DELIVER_FOLLOW_UP"],
    );
    const links = store.listFollowUpLinks(parent.ticketId);
    assert.equal(links.length, 3);
    assert.ok(links.every((link) => link.followUpTicketId === followUp.id));
    assert.equal(new Set(links.map((link) => link.externalEventId)).size, 3);
    const inputs = store.listInputs({ ticketId: followUp.id });
    assert.ok(inputs.some((item) => item.dedupKey === `input:${followUp.id}:source:event-review-active-second`));
    assert.ok(inputs.some((item) => item.dedupKey === `input:${followUp.id}:source:event-review-active-third`));
    assert.equal(store.getTask(parent.ticketId).state, "QUEUED", "the parent Ticket is not revived");
  });

  it("holds review feedback while the parent has no passing review evidence", async () => {
    const store = fixture();
    releaseAuto(store);
    const localEvent: SourceEvent = {
      id: "local-undelivered-parent",
      sourceKind: "local_panel",
      sourceInstanceId: project.id,
      receivedAt: "2026-11-24T09:00:00.000Z",
      actor: { id: "operator", displayName: "operator" },
      requestText: "Work that has not been verified yet",
      metadata: {},
    };
    const ticket = store.receiveEvent(localEvent);
    const thread = store.getThreadByTicket(ticket.id);
    store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?, external_key=? WHERE id=?`)
      .run("test-org/test-repo", "pull_request:18", thread.id);
    store.ingestSourceInboxEvent(sourceEvent({
      id: "event-review-undelivered",
      eventType: "pull_request.review.changes_requested",
      threadKey: "pull_request:18",
    }));
    const semantic = new StubEvaluator([{ ...acceptingDecision, action: "LINK_THREAD" }]);

    const result = await new SourceDecisionProcessor(store, semantic, [project])
      .processPending("github", "test-org/test-repo");

    assert.equal(result.acted, 1);
    assert.equal(result.createdFollowUpTickets, 0);
    assert.equal(result.errors.length, 0, "an unmet Follow-up precondition is a decision, not a routing error");
    assert.equal(store.listTasks().length, 1);
    assert.equal(store.listFollowUpLinks().length, 0);
    assert.equal(store.listSourceActions()[0]?.action, "HOLD");
    assert.ok(store.listSourceActions()[0]?.rationale.includes("passing Reviewer report"));
  });
});
