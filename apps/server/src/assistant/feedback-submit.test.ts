import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import type { SourceEvent } from "@superagent/contracts";
import { submitFeedback } from "./feedback-submit.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const CANDIDATE = "a".repeat(40);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-feedback-submit-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a small testable feature", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${ticket.id}`, title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  // Map the ticket to the work item and subscribe its thread so a follow-up can be received.
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, ticket.id);
  const thread = store.getThreadByTicket(ticket.id);
  const existing = store.db.prepare("SELECT 1 FROM subscriptions WHERE thread_id=? AND ticket_id=?").get(thread.id, ticket.id);
  if (!existing) {
    store.db.prepare("INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at) VALUES (?, ?, ?, 1, ?)")
      .run(`SUB-${ticket.id}`, thread.id, ticket.id, new Date().toISOString());
  }
  const session = store.registerReviewSession({
    itemId: reg.item.id, ticketId: ticket.id, projectId: "demo", actor: "Administrator",
    hostId: "host-1", workspaceId: "ws-1", baseCommit: "0".repeat(40), finalHead: CANDIDATE,
    finalTree: "b".repeat(40), candidateKind: "committed",
  }).session;
  store.importAnnotationDraft({
    noteId: "N-1", version: 1, ticketId: ticket.id, itemId: reg.item.id, projectId: "demo",
    actor: "Administrator", reviewSessionId: session.id, candidate: CANDIDATE, file: "src/a.txt",
    lineStart: 1, lineEnd: 1, body: "tighten this check", source: "arca-manual",
    dedupKey: "annotation-N-1-v1",
  });
  store.importAnnotationDraft({
    noteId: "N-2", version: 2, ticketId: ticket.id, itemId: reg.item.id, projectId: "demo",
    actor: "Administrator", reviewSessionId: session.id, candidate: CANDIDATE, file: "src/a.txt",
    lineStart: 1, lineEnd: 1, body: "old anchor", source: "arca-import",
    dedupKey: "annotation-N-2-v2",
  });
  return {
    store, itemId: reg.item.id, revision: revision.revision, ticketId: ticket.id, reviewSessionId: session.id,
  };
}

const entries = () => [
  { noteId: "N-1", version: 1, body: "tighten this check", source: "arca-manual", included: true, staleReason: null },
  { noteId: "N-2", version: 2, body: "old anchor", source: "arca-import", included: false, staleReason: "context_lost" },
];

describe("feedback submit (P2-011)", () => {
  it("one confirmation produces one input bound to the item, revision and notes", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const result = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    });
    assert.equal(result.ok, true);
    assert.equal(result.noteIds.length, 1, "only the included entry is submitted");
    assert.deepEqual(result.noteIds, ["N-1"]);
    assert.ok(store.listInputs({ ticketId }).some((input) => input.id === result.inputId));
    const facts = store.listWorkItemEvents({ itemId, kind: "feedback_submitted" });
    assert.equal(facts.length, 1);
    assert.deepEqual(facts[0]!.payload?.noteIds, ["N-1"]);
  });

  it("a duplicate confirmation is idempotent", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const input = {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    };
    const first = submitFeedback(store, input);
    const second = submitFeedback(store, input);
    assert.equal(second.ok, true);
    assert.equal(store.listInputs({ ticketId }).filter((i) => i.id === first.inputId).length, 1, "no second input");
    assert.equal(store.listWorkItemEvents({ itemId, kind: "feedback_submitted" }).length, 1, "the replay appends nothing new");
  });

  it("rolls back every ledger write if the workspace changes during confirmation", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const inputsBefore = store.listInputs({ ticketId }).length;
    let checks = 0;
    const result = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
      assertCandidateCurrent: () => ++checks !== 3,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "review_session_stale");
    assert.equal(checks, 3);
    assert.equal(store.listInputs({ ticketId }).length, inputsBefore);
    assert.equal(store.listWorkItemEvents({ itemId, kind: "feedback_submitted" }).length, 0);
  });

  it("an expired candidate is refused", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const result = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: "b".repeat(40), actor: "Administrator", entries: entries(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "expired_candidate");
    assert.equal(store.listWorkItemEvents({ itemId, kind: "feedback_submitted" }).length, 0);
  });

  it("an empty inclusion set is refused", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const result = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator",
      entries: entries().map((e) => ({ ...e, included: false })),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_included_entries");
  });

  it("an Arca done never writes DELIVERED: the ticket stays in its prior state", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const before = store.getTask(ticketId).state;
    submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    });
    assert.notEqual(store.getTask(ticketId).state, "DELIVERED", "feedback does not deliver the ticket");
    assert.equal(store.getTask(ticketId).state, before);
  });

  it("refuses stale annotations, forged notes and the wrong actor or project", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const inputsBefore = store.listInputs({ ticketId }).length;
    const base = {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator",
    };
    assert.equal(submitFeedback(store, {
      ...base, actor: "someone-else", entries: entries(),
    }).reason, "review_session_scope_mismatch");
    assert.equal(submitFeedback(store, {
      ...base, projectId: "other", entries: entries(),
    }).reason, "ticket_item_mismatch");
    assert.equal(submitFeedback(store, {
      ...base, entries: entries().map((entry) => entry.noteId === "N-1"
        ? { ...entry, staleReason: "context_lost" }
        : entry),
    }).reason, "stale_annotation");
    assert.equal(submitFeedback(store, {
      ...base, entries: [
        { noteId: "N-forged", version: 1, body: "forged", source: "arca-manual", included: true, staleReason: null },
      ],
    }).reason, "unknown_annotation");
    assert.equal(store.listInputs({ ticketId }).length, inputsBefore, "rejected feedback never writes an input");
  });

  it("refuses a terminal Ticket instead of pretending a follow-up was accepted", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const inputsBefore = store.listInputs({ ticketId }).length;
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    const result = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "ticket_terminal");
    assert.equal(store.listInputs({ ticketId }).length, inputsBefore);
  });

  it("continues a delivered Ticket through one explicit approval-gated rework Ticket", () => {
    const { store, itemId, revision, ticketId, reviewSessionId } = fixture();
    const proposal = {
      goal: "Apply the confirmed review feedback",
      audience: "Operators",
      includedScope: ["src"],
      excludedScope: [],
      allowedRoots: ["src"],
      commandIds: ["check"],
      acceptance: [{ id: "A1", text: "Focused check passes", required: true }],
      risks: [],
      ambiguities: [],
      steps: ["Apply feedback"],
    };
    const now = new Date().toISOString();
    store.db.prepare(
      "INSERT INTO task_contracts(ticket_id, contract_hash, contract_json, created_at) VALUES (?, ?, ?, ?)",
    ).run(ticketId, "c".repeat(64), "{}", now);
    store.db.prepare(
      "INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(`M-${ticketId}`, ticketId, "c".repeat(64), "d".repeat(64), "{}", now);
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId, finalHead: CANDIDATE, finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null, proposal });
    const parentInputs = store.listInputs({ ticketId }).length;

    const first = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    });
    assert.equal(first.ok, true);
    assert.ok(first.reworkTicketId, "a terminal delivered Ticket gets a distinct rework Ticket");
    assert.notEqual(first.reworkTicketId, ticketId, "the delivered parent Ticket is never revived");
    assert.equal(store.listInputs({ ticketId }).length, parentInputs, "no input is attached to the terminal parent");
    assert.ok(store.listInputs({ ticketId: first.reworkTicketId! }).some((input) => input.id === first.inputId));
    assert.equal(store.getTask(first.reworkTicketId!).state, "AWAITING_CONFIRMATION",
      "the rework passes through the normal human approval gate");
    const mapping = store.db.prepare(
      "SELECT item_id, revision, step_id, role, attempt FROM work_item_tickets WHERE ticket_id=?",
    ).get(first.reworkTicketId!) as { item_id: string; revision: number; step_id: string | null; role: string; attempt: number };
    assert.equal(mapping.item_id, itemId);
    assert.equal(mapping.revision, revision);
    assert.equal(mapping.step_id, null);
    assert.equal(mapping.role, "standalone");
    assert.equal(mapping.attempt, 2);
    assert.ok(store.listWorkItemEvents({ itemId, kind: "rework_linked" }).some((event) =>
      event.payload?.reworkTicketId === first.reworkTicketId && event.payload?.inputId === first.inputId));

    const replayed = submitFeedback(store, {
      projectId: "demo", itemId, revision, ticketId, reviewSessionId,
      candidate: CANDIDATE, actor: "Administrator", entries: entries(),
    });
    assert.equal(replayed.ok, true);
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.reworkTicketId, first.reworkTicketId);
    assert.equal(replayed.inputId, first.inputId);
    assert.equal(store.listInputs({ ticketId: first.reworkTicketId! }).length,
      store.listInputs({ ticketId: first.reworkTicketId! }).filter((input) => input.id === first.inputId).length);
  });
});
