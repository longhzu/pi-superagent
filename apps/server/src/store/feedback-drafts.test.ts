import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-feedback-draft-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  return { store, itemId: reg.item.id };
}

const CANDIDATE = "a".repeat(40);

describe("feedback drafts (P2-010)", () => {
  it("saves a feedback draft and reads it back", () => {
    const { store, itemId } = fixture();
    const draft = store.saveFeedbackDraft({
      itemId, projectId: "demo", actor: "Administrator", candidate: CANDIDATE,
      entries: [{ noteId: "N-1", version: 1, body: "tighten this", source: "arca-manual", included: true, staleReason: null }],
    });
    assert.ok(draft.id.startsWith("FBD-"));
    assert.equal(draft.entries.length, 1);
    const read = store.getFeedbackDraft(draft.id);
    assert.equal(read?.entries[0]!.noteId, "N-1");
  });

  it("one draft per item+actor+candidate; saving again updates in place", () => {
    const { store, itemId } = fixture();
    const first = store.saveFeedbackDraft({
      itemId, projectId: "demo", actor: "Administrator", candidate: CANDIDATE,
      entries: [{ noteId: "N-1", version: 1, body: "a", source: "s", included: true, staleReason: null }],
    });
    const second = store.saveFeedbackDraft({
      itemId, projectId: "demo", actor: "Administrator", candidate: CANDIDATE,
      entries: [{ noteId: "N-1", version: 2, body: "b", source: "s", included: false, staleReason: "context_lost" }],
    });
    assert.equal(second.id, first.id, "the same item+actor+candidate reuses the draft");
    assert.equal(store.listFeedbackDrafts(itemId, "Administrator").length, 1);
    assert.equal(store.getFeedbackDraft(first.id)!.entries[0]!.version, 2);
  });

  it("edits preserve the annotation source and version", () => {
    const { store, itemId } = fixture();
    const draft = store.saveFeedbackDraft({
      itemId, projectId: "demo", actor: "Administrator", candidate: CANDIDATE,
      entries: [{ noteId: "N-1", version: 3, body: "edited", source: "arca-import", included: true, staleReason: null }],
    });
    assert.equal(draft.entries[0]!.source, "arca-import");
    assert.equal(draft.entries[0]!.version, 3);
  });

  it("drafts are isolated per actor and item", () => {
    const { store, itemId } = fixture();
    store.saveFeedbackDraft({
      itemId, projectId: "demo", actor: "Administrator", candidate: CANDIDATE,
      entries: [{ noteId: "N-1", version: 1, body: "a", source: "s", included: true, staleReason: null }],
    });
    assert.equal(store.listFeedbackDrafts(itemId, "someone-else").length, 0);
  });
});
