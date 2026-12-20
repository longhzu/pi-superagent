import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { buildStopPreview } from "./stop-preview.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-preview-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const session = store.openAssistantSession({
    scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
  });
  return { store, source: new LocalPanelSource(store), sessionId: session.id };
}

function submit(source: LocalPanelSource, eventId: string, projectId = "demo") {
  return source.submit({ projectId, requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
}

describe("stop preview (P1-006)", () => {
  it("lists real in-flight Tickets and undispatched steps, never the first active ticket only", () => {
    const { store, source, sessionId } = fixture();
    const plan = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Plan", summary: "s",
      steps: [
        { stepKey: "s1", title: "One", instruction: "Do one of the work.", purpose: "implementation", dependsOn: [] },
        { stepKey: "s2", title: "Two", instruction: "Do two of the work.", purpose: "implementation", dependsOn: ["s1"] },
        { stepKey: "s3", title: "Three", instruction: "Do three of the work.", purpose: "verification", dependsOn: ["s2"] },
      ],
    });
    const item = store.listWorkItemsByProject("demo").find((i) => i.title === "Plan")!;
    const revision = store.latestWorkItemRevision(item.id)!;
    // Dispatch two in-flight tickets and leave one step undispatched.
    const a = submit(source, "a");
    store.updateTask(a.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step' WHERE ticket_id=?").run(item.id, revision.revision, a.ticketId);
    const b = submit(source, "b");
    store.updateTask(b.ticketId, { state: "VERIFYING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step' WHERE ticket_id=?").run(item.id, revision.revision, b.ticketId);

    const preview = buildStopPreview(store, { itemId: item.id });
    assert.ok(preview);
    assert.equal(preview!.itemId, item.id);
    assert.equal(preview!.inFlightTickets.length, 2, "both in-flight Tickets are listed");
    assert.deepEqual(preview!.inFlightTickets.map((t) => t.state).sort(), ["RUNNING", "VERIFYING"]);
    assert.equal(preview!.undispatchedStepIds.length, 3, "all three plan steps are undispatched");
    assert.ok(preview!.canConfirm);
    assert.ok(preview!.confirmToken.length >= 32);
  });

  it("excludes completed, cancelled and waiting Tickets from in-flight", () => {
    const { store, source } = fixture();
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const item = reg.item;
    const revision = store.latestWorkItemRevision(item.id)!;
    const done = submit(source, "done");
    store.updateTask(done.ticketId, { state: "DELIVERED" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?").run(item.id, revision.revision, done.ticketId);
    const cancelled = submit(source, "cancelled");
    store.updateTask(cancelled.ticketId, { state: "CANCELLED" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?").run(item.id, revision.revision, cancelled.ticketId);
    const waiting = submit(source, "waiting");
    store.updateTask(waiting.ticketId, { state: "WAITING_USER" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?").run(item.id, revision.revision, waiting.ticketId);

    const preview = buildStopPreview(store, { itemId: item.id });
    assert.equal(preview!.inFlightTickets.length, 0, "delivered/cancelled/waiting are not in-flight");
    assert.equal(preview!.canConfirm, false, "nothing to stop");
  });

  it("returns null for an unknown item", () => {
    const { store } = fixture();
    assert.equal(buildStopPreview(store, { itemId: "missing" }), null);
  });

  it("produces a stable confirmToken for the same set and a different one for a changed set", () => {
    const { store, source } = fixture();
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const item = reg.item;
    const revision = store.latestWorkItemRevision(item.id)!;
    const a = submit(source, "a");
    store.updateTask(a.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?").run(item.id, revision.revision, a.ticketId);
    const first = buildStopPreview(store, { itemId: item.id })!;
    const second = buildStopPreview(store, { itemId: item.id })!;
    assert.equal(first.confirmToken, second.confirmToken, "the same set yields a stable token");
    const b = submit(source, "b");
    store.updateTask(b.ticketId, { state: "RUNNING" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?").run(item.id, revision.revision, b.ticketId);
    const third = buildStopPreview(store, { itemId: item.id })!;
    assert.notEqual(third.confirmToken, first.confirmToken, "a changed set yields a new token");
  });
});
