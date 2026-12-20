import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { buildStopPreview } from "./stop-preview.js";
import { executeStopFurtherDispatch } from "./stop-execution.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-exec-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const session = store.openAssistantSession({
    scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
  });
  return { store, source: new LocalPanelSource(store), sessionId: session.id };
}

describe("execute stop further dispatch (P1-008)", () => {
  it("cancels undispatched steps and keeps in-flight Tickets running", () => {
    const { store, source, sessionId } = fixture();
    store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [
        { stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] },
        { stepKey: "s2", title: "Two", instruction: "Do two of the work.", purpose: "implementation", dependsOn: ["s1"] },
      ],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    // One in-flight ticket on the item.
    const t = source.submit({ projectId: "demo", requestText: "In-flight request with enough length", actor: "Administrator", eventId: "e1" });
    store.updateTask(t.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step' WHERE ticket_id=?").run(item.id, revision.revision, t.ticketId);

    const preview = buildStopPreview(store, { itemId: item.id })!;
    const confirmation = store.confirmStop({
      itemId: item.id, revision: revision.revision, mode: "stopFurtherDispatch",
      ticketIds: preview.inFlightTickets.map((x) => x.ticketId), confirmToken: preview.confirmToken, actor: "Administrator",
    });
    const result = executeStopFurtherDispatch(store, confirmation, "Administrator");
    assert.equal(result.ok, true);
    assert.equal(result.stillRunning, 1, "the in-flight Ticket keeps running");
    assert.equal(result.fullyCancelled, false, "not fully cancelled while something is in flight");
    assert.equal(result.cancelledSteps, 2, "both undispatched steps lost dispatch eligibility");
    // The plan is cancelled but the in-flight Ticket is not deleted.
    assert.equal(store.getTask(t.ticketId).state, "RUNNING");
  });

  it("marks the item fully cancelled only when nothing is in flight", () => {
    const { store, source, sessionId } = fixture();
    store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [{ stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] }],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    const preview = buildStopPreview(store, { itemId: item.id })!;
    const confirmation = store.confirmStop({
      itemId: item.id, revision: revision.revision, mode: "stopFurtherDispatch",
      ticketIds: preview.inFlightTickets.map((x) => x.ticketId), confirmToken: preview.confirmToken, actor: "Administrator",
    });
    const result = executeStopFurtherDispatch(store, confirmation, "Administrator");
    assert.equal(result.ok, true);
    assert.equal(result.stillRunning, 0);
    assert.equal(result.fullyCancelled, true, "nothing in flight and no undispatched steps left");
  });

  it("a replay performs zero additional actions", () => {
    const { store, source, sessionId } = fixture();
    store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [{ stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] }],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    const preview = buildStopPreview(store, { itemId: item.id })!;
    const confirmation = store.confirmStop({
      itemId: item.id, revision: revision.revision, mode: "stopFurtherDispatch",
      ticketIds: preview.inFlightTickets.map((x) => x.ticketId), confirmToken: preview.confirmToken, actor: "Administrator",
    });
    executeStopFurtherDispatch(store, confirmation, "Administrator");
    const eventsAfterFirst = store.listWorkItemEvents({ itemId: item.id, kind: "stop_further_dispatch" }).length;
    executeStopFurtherDispatch(store, confirmation, "Administrator");
    const eventsAfterSecond = store.listWorkItemEvents({ itemId: item.id, kind: "stop_further_dispatch" }).length;
    assert.equal(eventsAfterFirst, eventsAfterSecond, "the unique source id makes a replay append nothing");
  });

  it("a stale confirmation is rejected and returns a fresh preview count", () => {
    const { store, source, sessionId } = fixture();
    store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [{ stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] }],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    const preview = buildStopPreview(store, { itemId: item.id })!;
    const confirmation = store.confirmStop({
      itemId: item.id, revision: revision.revision, mode: "stopFurtherDispatch",
      ticketIds: preview.inFlightTickets.map((x) => x.ticketId), confirmToken: preview.confirmToken, actor: "Administrator",
    });
    // A new in-flight ticket appears, changing the preview token.
    const t = source.submit({ projectId: "demo", requestText: "New in-flight request with enough length", actor: "Administrator", eventId: "e2" });
    store.updateTask(t.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step' WHERE ticket_id=?").run(item.id, revision.revision, t.ticketId);
    const result = executeStopFurtherDispatch(store, confirmation, "Administrator");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "stale_confirmation");
  });

  it("a different actor cannot execute the confirmation", () => {
    const { store, source, sessionId } = fixture();
    store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [{ stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] }],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    const preview = buildStopPreview(store, { itemId: item.id })!;
    const confirmation = store.confirmStop({
      itemId: item.id, revision: revision.revision, mode: "stopFurtherDispatch",
      ticketIds: preview.inFlightTickets.map((x) => x.ticketId), confirmToken: preview.confirmToken, actor: "Administrator",
    });
    const result = executeStopFurtherDispatch(store, confirmation, "someone-else");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "confirmation_actor_mismatch");
  });
});
