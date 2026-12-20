import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { STOP_MODES, type StopCommand } from "@superagent/contracts";
import { validateStopCommand, type StopValidationContext } from "./stop-validation.js";

const context: StopValidationContext = {
  confirmedTicketIds: ["T-1", "T-2"],
  projectOfTicket: { "T-1": "demo", "T-2": "demo", "T-3": "other" },
  confirmedRevision: 1,
};
const command = (over: Partial<StopCommand> = {}): StopCommand => ({
  itemId: "I-1", revision: 1, mode: "stopIncludingInFlight", ticketIds: ["T-1", "T-2"], confirmToken: "ct",
  ...over,
});

describe("stop command validation (P1-005)", () => {
  it("accepts a command bound to the confirmed revision and set", () => {
    assert.deepEqual(validateStopCommand(command(), context), []);
  });

  it("rejects an empty set", () => {
    const r = validateStopCommand(command({ ticketIds: [] }), context);
    assert.ok(r.some((x) => x.code === "emptySet"));
  });

  it("rejects duplicate IDs", () => {
    const r = validateStopCommand(command({ ticketIds: ["T-1", "T-1"] }), context);
    assert.ok(r.some((x) => x.code === "duplicateIds"));
  });

  it("rejects mixed projects", () => {
    const r = validateStopCommand(command({ ticketIds: ["T-1", "T-3"] }), {
      ...context, confirmedTicketIds: ["T-1", "T-3"],
    });
    assert.ok(r.some((x) => x.code === "mixedProjects"));
  });

  it("rejects an unknown mode", () => {
    const r = validateStopCommand(command({ mode: "stopEverything" as StopCommand["mode"] }), context);
    assert.ok(r.some((x) => x.code === "unknownMode"));
  });

  it("rejects a missing or wrong confirm version", () => {
    const r = validateStopCommand(command({ revision: 2 }), context);
    assert.ok(r.some((x) => x.code === "missingConfirmVersion"));
  });

  it("rejects a stale set that changed after confirmation", () => {
    const r = validateStopCommand(command({ ticketIds: ["T-1"] }), context);
    assert.ok(r.some((x) => x.code === "staleSet"));
  });

  it("every STOP_MODE is accepted and the enum has no stop-all boolean", () => {
    for (const mode of STOP_MODES) {
      assert.deepEqual(validateStopCommand(command({ mode }), context), []);
    }
    assert.equal(STOP_MODES.length, 2);
    assert.ok(!STOP_MODES.includes("stopAll" as StopCommand["mode"]));
  });

  it("encodes stably for replay", () => {
    const c = command();
    assert.equal(JSON.stringify(validateStopCommand(c, context)), JSON.stringify(validateStopCommand(command(), context)));
  });
});
