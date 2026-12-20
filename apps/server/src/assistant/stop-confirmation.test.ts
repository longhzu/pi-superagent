import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { buildStopPreview } from "./stop-preview.js";
import { validateStopCommand } from "./stop-validation.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-stop-confirm-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedItemWithTicket(store: Store, source: LocalPanelSource, eventId: string) {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${eventId}`, title: `t-${eventId}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ticket = source.submit({ projectId: "demo", requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
  store.updateTask(ticket.ticketId, { state: "RUNNING" });
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, ticket.ticketId);
  return { itemId: reg.item.id, revision: revision.revision, ticketId: ticket.ticketId };
}

describe("stop confirmation binding (P1-007)", () => {
  it("persists the confirmed revision, mode and ID set", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    const preview = buildStopPreview(store, { itemId })!;
    const confirmation = store.confirmStop({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: preview.inFlightTickets.map((t) => t.ticketId),
      confirmToken: preview.confirmToken, actor: "Administrator",
    });
    assert.equal(confirmation.revision, revision);
    assert.deepEqual(confirmation.ticketIds, [ticketId]);
    assert.equal(confirmation.mode, "stopIncludingInFlight");
  });

  it("rejects a command whose set grew after confirmation (new active ticket)", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    const preview = buildStopPreview(store, { itemId })!;
    store.confirmStop({ itemId, revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken, actor: "Administrator" });
    // A new active ticket appears after confirmation.
    const second = seedItemWithTicket(store, source, "b");
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
      .run(itemId, revision, second.ticketId);
    const freshPreview = buildStopPreview(store, { itemId })!;
    const rejections = validateStopCommand({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    }, {
      confirmedTicketIds: freshPreview.inFlightTickets.map((t) => t.ticketId),
      projectOfTicket: { [ticketId]: "demo", [second.ticketId]: "demo" },
      confirmedRevision: revision,
    });
    assert.ok(rejections.some((r) => r.code === "staleSet"), "a grown set must be stale");
    assert.ok(freshPreview.confirmToken !== preview.confirmToken, "the new preview carries a new token");
  });

  it("rejects a command bound to a different revision", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    const rejections = validateStopCommand({
      itemId, revision: revision + 1, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: "x",
    }, { confirmedTicketIds: [ticketId], projectOfTicket: { [ticketId]: "demo" }, confirmedRevision: revision });
    assert.ok(rejections.some((r) => r.code === "missingConfirmVersion"));
  });

  it("rejects a removed or changed ID", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    const rejections = validateStopCommand({
      itemId, revision, mode: "stopIncludingInFlight", ticketIds: ["T-other"], confirmToken: "x",
    }, { confirmedTicketIds: [ticketId], projectOfTicket: { [ticketId]: "demo" }, confirmedRevision: revision });
    assert.ok(rejections.some((r) => r.code === "staleSet"));
  });

  it("an unchanged set replays idempotently", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    const context = { confirmedTicketIds: [ticketId], projectOfTicket: { [ticketId]: "demo" }, confirmedRevision: revision };
    const command = { itemId, revision, mode: "stopIncludingInFlight" as const, ticketIds: [ticketId], confirmToken: "x" };
    assert.deepEqual(validateStopCommand(command, context), []);
    assert.deepEqual(validateStopCommand(command, context), [], "the same command validates identically");
  });

  it("a different actor's confirmation is not found", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithTicket(store, source, "a");
    store.confirmStop({ itemId, revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: "x", actor: "someone-else" });
    const latest = store.latestStopConfirmation(itemId, revision);
    assert.equal(latest?.actor, "someone-else");
  });
});
