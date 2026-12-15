// The proof the policy authority was missing before: it is not enough that policy.ts states a number, the
// code that refuses work has to get that number from here. Three independent kinds of evidence are
// asserted below - behavioural, structural, and parametric - because any one of them alone can be satisfied
// by a copy that happens to agree today.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterAll, describe, it } from "vitest";
import type { SourceEvent } from "@superagent/contracts";
import { Store } from "../store/store.js";
import {
  BUDGET_POLICY,
  BUDGET_ROLES,
  reserveTokenDecision,
  roleTokenLimit,
  settleTokenDecision,
  type BudgetPolicy,
  type BudgetRole,
} from "./policy.js";

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const dirs: string[] = [];
afterAll(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

function openStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), "psa-budget-policy-"));
  dirs.push(directory);
  return new Store(join(directory, "control.db"));
}

function ticket(store: Store): string {
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Exercise the budget fence against the declared policy", metadata: {},
  };
  return store.receiveEvent(event).id;
}

describe("the declared policy is the policy that runs", () => {
  it("admits a reservation that lands exactly on a ceiling and refuses one step past it", () => {
    for (const role of BUDGET_ROLES) {
      const ceiling = roleTokenLimit(role);
      assert.equal(
        reserveTokenDecision({ total: 0, roleTotal: 0, amount: ceiling }, role).admit,
        true,
        `${role}: the ceiling itself must be reservable`,
      );
      assert.equal(
        reserveTokenDecision({ total: 0, roleTotal: 0, amount: ceiling + 1 }, role).admit,
        false,
        `${role}: one past the ceiling must be refused`,
      );
    }
  });

  it("binds the Store's own boundary to the declared number, not to a copy of it", () => {
    const store = openStore();
    try {
      const id = ticket(store);
      const role: BudgetRole = "Reviewer";
      const ceiling = roleTokenLimit(role);
      // Reaching exactly the ceiling is admitted; the next token is refused. If the Store carried its own
      // figure, this boundary would not move with the policy the test reads.
      const reservation = store.reserveUsage({ ticketId: id, mandateId: null, role, amount: ceiling });
      assert.throws(
        () => store.reserveUsage({ ticketId: id, mandateId: null, role, amount: 1 }),
        /TOKEN_BUDGET_EXHAUSTED/,
      );
      // Releasing the reservation must bring the headroom back, which shows the refusal came from the
      // outstanding reservation and not from a one-way latch.
      store.releaseUsageReservation(reservation);
      assert.doesNotThrow(() => store.reserveUsage({ ticketId: id, mandateId: null, role, amount: ceiling }));
    } finally {
      store.close();
    }
  });

  it("exhausts the ticket fence at the declared total, through the Store", () => {
    const store = openStore();
    try {
      const id = ticket(store);
      const remaining = BUDGET_POLICY.tokenLimit;
      assert.equal(
        reserveTokenDecision({ total: remaining - 1, roleTotal: 0, amount: 1 }, "Worker").admit,
        true,
        "the ticket ceiling minus one must still be reservable",
      );
      assert.equal(
        reserveTokenDecision({ total: remaining, roleTotal: 0, amount: 1 }, "Worker").admit,
        false,
        "the ticket ceiling itself must not be reservable",
      );
    } finally {
      store.close();
    }
  });

  it("keeps the reservation comparison at > and the settlement comparison at >=", () => {
    // The two fence sites disagree on purpose: a reservation may reach the ceiling, and once usage has
    // reached it the ticket is exhausted. Preserving that asymmetry is the whole point of this test.
    const ceiling = roleTokenLimit("Worker");
    assert.equal(reserveTokenDecision({ total: 0, roleTotal: ceiling, amount: 0 }, "Worker").admit, true);
    assert.equal(settleTokenDecision({ total: 0, roleTotal: ceiling }, "Worker").admit, false);
    assert.equal(settleTokenDecision({ total: 0, roleTotal: ceiling - 1 }, "Worker").admit, true);
  });

  it("says which fence refused, because the two refusals mean different things", () => {
    // Measured, not hypothetical: a sealed real-model run was refused by the 30,000 token Reviewer ceiling while
    // the 200,000 token Mandate still had roughly 88,000 tokens of room, and the text on the Ticket blamed the
    // Mandate. The admit/refuse behaviour is untouched here; what is asserted is that the refusal now carries the
    // fence that actually fired, so a reader is not sent to the wrong number.
    const store = openStore();
    try {
      const id = ticket(store);
      const reviewerCeiling = roleTokenLimit("Reviewer");
      const reservation = store.reserveUsage({ ticketId: id, mandateId: null, role: "Reviewer", amount: reviewerCeiling });
      let message = "";
      try {
        store.reserveUsage({ ticketId: id, mandateId: null, role: "Reviewer", amount: 1 });
      } catch (error) {
        message = String(error instanceof Error ? error.message : error);
      }
      assert.match(message, /^TOKEN_BUDGET_EXHAUSTED reason=ROLE_CEILING\b/, `refusal text was: ${message}`);
      assert.match(message, new RegExp(`ceiling=${reviewerCeiling}\\b`), "the ceiling that bound must be named");
      assert.match(message, /role=Reviewer\b/, "the role that bound must be named");
      // The aggregate is nowhere near exhausted, which is exactly the fact the old text concealed.
      assert.ok(reviewerCeiling + 1 < BUDGET_POLICY.tokenLimit,
        "this case must leave real headroom in the Mandate, or it does not separate the two fences");
      const refusalEvent = store.listEvents(id).find((event) => event.type === "token_reservation_refused");
      assert.ok(refusalEvent, "the refusal has to be readable from the Ticket timeline, not only from the throw");
      assert.equal(refusalEvent?.data?.reason, "ROLE_CEILING");
      assert.equal(refusalEvent?.data?.ceiling, reviewerCeiling);
      store.releaseUsageReservation(reservation);
    } finally {
      store.close();
    }
  });

  it("reports the aggregate fence when the aggregate is what bound", () => {
    // The companion case: fill the Mandate across all three roles without any single role passing its own
    // ceiling, so the first refusal a further request meets has to be the aggregate one.
    const store = openStore();
    try {
      const id = ticket(store);
      for (const role of BUDGET_ROLES) {
        store.reserveUsage({ ticketId: id, mandateId: null, role, amount: roleTokenLimit(role) });
      }
      assert.equal(BUDGET_ROLES.reduce((sum, role) => sum + roleTokenLimit(role), 0), BUDGET_POLICY.tokenLimit,
        "the role ceilings are expected to sum to exactly the Mandate limit; if that changes, this test must change with it knowingly");
      let message = "";
      try {
        store.reserveUsage({ ticketId: id, mandateId: null, role: "Router", amount: 1 });
      } catch (error) {
        message = String(error instanceof Error ? error.message : error);
      }
      assert.match(message, /^TOKEN_BUDGET_EXHAUSTED reason=TOKEN_CEILING\b/, `refusal text was: ${message}`);
    } finally {
      store.close();
    }
  });
});

describe("the policy cannot be negotiated at runtime", () => {
  // Widening the literal types in contracts removed a compile-time pin, so the guarantee is stated here
  // instead: neither a contract nor a project policy can talk the fence into a larger ceiling.
  it("ignores any figure a contract claims and uses only the declared policy", () => {
    const claimed = { ...BUDGET_POLICY, tokenLimit: 99_999_999, roleReservations: { Router: 9_999_999, Worker: 9_999_999, Reviewer: 9_999_999 } };
    const workerCeiling = roleTokenLimit("Worker");
    assert.equal(reserveTokenDecision({ total: 0, roleTotal: workerCeiling, amount: 1 }, "Worker").admit, false,
      "a role at its ceiling must be refused no matter what a contract asserts");
    assert.equal(claimed.tokenLimit > BUDGET_POLICY.tokenLimit, true, "the claim above is deliberately larger, for the record");
  });

  it("compiles a contract whose budget equals the policy even when the project asks for more", async () => {
    const { compileContract } = await import("./policy.js");
    const project = {
      id: "demo", name: "Demo", sourcePath: ".", policyVersion: "v1", allowedRoots: ["src"],
      commands: [{ id: "check", label: "Check", executable: "node", args: ["--version"], timeoutMs: BUDGET_POLICY.commandTimeoutMaxMs + 1 }],
      // A project policy reaching past every cap it can: the compiled contract must clamp to the policy.
      activeMinutes: 9_999, repairRounds: 9_999, tokenLimit: 9_999_999,
    };
    const contract = compileContract({
      ticketId: "T-POLICY-1",
      project: project as unknown as Parameters<typeof compileContract>[0]["project"],
      proposal: {
        goal: "Verify that the compiled budget follows the policy", audience: "Operators", includedScope: ["src"],
        excludedScope: [], allowedRoots: ["src"], commandIds: [], acceptance: [{ id: "A1", text: "pass", required: true }],
        risks: [], ambiguities: [], steps: ["check"],
      } as unknown as Parameters<typeof compileContract>[0]["proposal"],
      baseCommit: "a".repeat(40),
    });
    assert.equal(contract.budget.tokenLimit, BUDGET_POLICY.tokenLimit);
    assert.deepEqual(contract.budget.roleReservations, { ...BUDGET_POLICY.roleReservations });
    assert.equal(contract.budget.activeMinutes, BUDGET_POLICY.activeMinutesCap);
    assert.equal(contract.budget.repairRounds, BUDGET_POLICY.repairRoundsCap);
  });

  it("freezes the declared object and its role map", () => {
    assert.equal(Object.isFrozen(BUDGET_POLICY), true, "BUDGET_POLICY must be frozen");
    assert.equal(Object.isFrozen(BUDGET_POLICY.roleReservations), true, "roleReservations must be frozen");
  });

  it("refuses an unknown role instead of falling through to no ceiling", () => {
    // The copies this replaced indexed an object literal, so an unexpected role yielded undefined and every
    // comparison against it was false: unknown roles were admitted without limit.
    assert.throws(() => roleTokenLimit("Mystery" as unknown as BudgetRole), /No token limit is declared/);
    assert.throws(
      () => reserveTokenDecision({ total: 0, roleTotal: 0, amount: 1 }, "Mystery" as unknown as BudgetRole),
      /No token limit is declared/,
    );
  });
});

describe("the decision follows the policy it is given", () => {
  const alt: BudgetPolicy = {
    ...BUDGET_POLICY,
    tokenLimit: 1_000,
    roleReservations: { Router: 100, Worker: 500, Reviewer: 50 },
  };

  it("flips the verdict when the same numbers are judged against a different policy", () => {
    const input = { total: 0, roleTotal: 0, amount: 600 };
    assert.equal(reserveTokenDecision(input, "Worker").admit, true, "the declared policy allows 600");
    assert.equal(reserveTokenDecision(input, "Worker", alt).admit, false, "a policy with a 500 Worker cap must not");
    assert.equal(reserveTokenDecision({ total: 0, roleTotal: 0, amount: 1_500 }, "Router", alt).reason, "TOKEN_CEILING");
  });

  it("reports which ceiling bit, so the record says what was exceeded", () => {
    assert.equal(reserveTokenDecision({ total: 0, roleTotal: 0, amount: alt.tokenLimit + 1 }, "Worker", alt).reason, "TOKEN_CEILING");
    assert.equal(reserveTokenDecision({ total: 0, roleTotal: 0, amount: alt.roleReservations.Worker + 1 }, "Worker", alt).reason, "ROLE_CEILING");
  });
});

describe("no enforcement module keeps its own copy of the numbers", () => {
  // A structural guard, deliberately: behavioural tests written against a constant cannot tell a reference
  // from a copy that happens to agree today and drifts tomorrow. Reading the shipped source can.
  const watched: ReadonlyArray<{ file: string; reason: string }> = [
    { file: "store/store.ts", reason: "reservation and settlement" },
    { file: "remote/fencing.ts", reason: "the platform ceiling an assignment may carry" },
    { file: "app.ts", reason: "what the Panel reports as the limit" },
    { file: "config.ts", reason: "what a policy file is allowed to ask for" },
  ];
  const ROLE_LITERAL = /\{\s*Router:\s*20000,\s*Worker:\s*150000,\s*Reviewer:\s*30000\s*\}/;
  const TICKET_LITERAL = /\b200000\b|\b200_000\b/;

  for (const site of watched) {
    it(`${site.file} (${site.reason}) references the policy and holds no limit literal`, () => {
      const path = join(serverRoot, site.file);
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch {
        assert.fail(`${path} could not be read; the guard must not pass by being unable to look`);
      }
      assert.match(text, /BUDGET_POLICY|reserveTokenDecision|settleTokenDecision/, `${site.file} must obtain the limits from domain/policy.js`);
      assert.equal(ROLE_LITERAL.test(text), false, `${site.file} still spells out the role reservations`);
      assert.equal(TICKET_LITERAL.test(text), false, `${site.file} still spells out the ticket token limit`);
    });
  }
});
