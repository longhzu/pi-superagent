import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { buildOverallAcceptanceSpec } from "./overall-acceptance.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-acc-freeze-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedItemWithStep(store: Store, source: LocalPanelSource, eventId: string) {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${eventId}`, title: `t-${eventId}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ticket = source.submit({ projectId: "demo", requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id=? WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, `step-${eventId}`, ticket.ticketId);
  return { itemId: reg.item.id, revision: revision.revision, ticketId: ticket.ticketId };
}

describe("overall acceptance freeze (P1-013)", () => {
  it("freezes the candidate set once and re-verification reads the same version", () => {
    const { store, source } = fixture();
    const { itemId, revision } = seedItemWithStep(store, source, "a");
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const first = store.freezeOverallAcceptance({ itemId, revision, candidateJson: JSON.stringify(spec.candidates) });
    const second = store.freezeOverallAcceptance({ itemId, revision, candidateJson: JSON.stringify(spec.candidates) });
    assert.equal(second.id, first.id, "the frozen version is not mutated by a second freeze");
    const read = store.getOverallAcceptanceFreeze(itemId, revision);
    assert.equal(read?.id, first.id);
    assert.deepEqual(JSON.parse(read!.candidateJson), spec.candidates);
  });

  it("freezing while the plan changes keeps the frozen version unchanged", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const frozen = store.freezeOverallAcceptance({ itemId, revision, candidateJson: JSON.stringify(spec.candidates) });
    // The plan changes after the freeze: a new ticket is added.
    const extra = source.submit({ projectId: "demo", requestText: "An extra request with enough length", actor: "Administrator", eventId: "extra" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id=? WHERE ticket_id=?")
      .run(itemId, revision, "step-extra", extra.ticketId);
    const laterSpec = buildOverallAcceptanceSpec(store, itemId);
    assert.ok(laterSpec.candidates.length > spec.candidates.length, "the live set grew");
    // The frozen version still reflects the pre-change set.
    const read = store.getOverallAcceptanceFreeze(itemId, revision)!;
    assert.deepEqual(JSON.parse(read.candidateJson), spec.candidates);
    assert.equal(read.id, frozen.id);
  });

  it("an invalidated ticket does not change the frozen candidate set", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const frozen = store.freezeOverallAcceptance({ itemId, revision, candidateJson: JSON.stringify(spec.candidates) });
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    const read = store.getOverallAcceptanceFreeze(itemId, revision)!;
    assert.equal(read.id, frozen.id, "the frozen version survives invalidation");
    assert.deepEqual(JSON.parse(read.candidateJson), spec.candidates);
  });

  it("an item without a revision has no frozen version", () => {
    const { store } = fixture();
    assert.equal(store.getOverallAcceptanceFreeze("W-missing", 1), null);
  });
});
