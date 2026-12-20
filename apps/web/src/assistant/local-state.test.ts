import { describe, expect, it } from "vitest";
import {
  clearDraftIfUnchanged, createLocalStateStore, localStateKey, persistLocalState, restoreLocalState,
  updateLocalState,
} from "./local-state";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, value); },
  } as Storage;
}

describe("local-state keys (P0-061)", () => {
  it("never contains secrets and separates actor, project and session", () => {
    const key = localStateKey({ actor: "Administrator", projectId: "orders", sessionId: "ASM-1" });
    expect(key).toContain("Administrator");
    expect(key).toContain("project:orders");
    expect(key).toContain("session:ASM-1");
    expect(key).not.toContain("csrf");
    expect(localStateKey({ actor: "Administrator", projectId: "orders" }))
      .not.toBe(localStateKey({ actor: "Administrator", projectId: "other" }));
  });
});

describe("local-state store (P0-061)", () => {
  it("round-trips focus, draft and reading position", () => {
    const store = createLocalStateStore(memoryStorage());
    expect(store.degraded).toBe(false);
    persistLocalState(store, "k", { focusId: "W-1", draft: "草稿", seenSeq: 3 });
    expect(restoreLocalState(store, "k")).toEqual({ focusId: "W-1", draft: "草稿", seenSeq: 3 });
  });

  it("merges partial updates so the chat draft and home position cannot erase each other", () => {
    const store = createLocalStateStore(memoryStorage());
    persistLocalState(store, "k", { focusId: "W-1", draft: "unsent", seenSeq: 4 });
    updateLocalState(store, "k", { seenSeq: 7 });
    updateLocalState(store, "k", { draft: "new draft" });
    expect(restoreLocalState(store, "k")).toEqual({ focusId: "W-1", draft: "new draft", seenSeq: 7 });
  });

  it("clears a sent draft only when no newer text replaced it", () => {
    const store = createLocalStateStore(memoryStorage());
    persistLocalState(store, "k", { focusId: "W-1", draft: "send me", seenSeq: 2 });
    expect(clearDraftIfUnchanged(store, "k", "something else")).toBe(false);
    expect(restoreLocalState(store, "k").draft).toBe("send me");
    expect(clearDraftIfUnchanged(store, "k", "send me")).toBe(true);
    expect(restoreLocalState(store, "k")).toEqual({ focusId: "W-1", draft: "", seenSeq: 2 });

    updateLocalState(store, "k", { draft: "typed while sending" });
    expect(clearDraftIfUnchanged(store, "k", "send me")).toBe(false);
    expect(restoreLocalState(store, "k").draft).toBe("typed while sending");
  });

  it("degrades to memory when storage throws", () => {
    const broken = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    } as unknown as Storage;
    const store = createLocalStateStore(broken);
    expect(store.degraded).toBe(true);
    persistLocalState(store, "k", { focusId: "W-2", draft: "x", seenSeq: 0 });
    expect(restoreLocalState(store, "k").focusId).toBe("W-2");
  });

  it("degrades when storage is unavailable entirely", () => {
    const store = createLocalStateStore(null);
    expect(store.degraded).toBe(true);
    expect(restoreLocalState(store, "missing")).toEqual({ focusId: null, draft: "", seenSeq: 0 });
  });

  it("treats corrupted storage as empty, never throws", () => {
    const storage = memoryStorage();
    storage.setItem("bad", "{not json");
    const store = createLocalStateStore(storage);
    expect(restoreLocalState(store, "bad")).toEqual({ focusId: null, draft: "", seenSeq: 0 });
  });

  it("clear removes the entry", () => {
    const storage = memoryStorage();
    const store = createLocalStateStore(storage);
    persistLocalState(store, "k", { focusId: "W-1", draft: "d", seenSeq: 1 });
    store.clear("k");
    expect(restoreLocalState(store, "k")).toEqual({ focusId: null, draft: "", seenSeq: 0 });
  });

  it("a full restart restores, a cleared session does not", () => {
    const storage = memoryStorage();
    const first = createLocalStateStore(storage);
    persistLocalState(first, "session-1", { focusId: "W-9", draft: "half-written", seenSeq: 4 });
    // Reopen: the same storage restores.
    const second = createLocalStateStore(storage);
    expect(restoreLocalState(second, "session-1").draft).toBe("half-written");
    // Logout clears.
    second.clear("session-1");
    const third = createLocalStateStore(storage);
    expect(restoreLocalState(third, "session-1").draft).toBe("");
  });
});
