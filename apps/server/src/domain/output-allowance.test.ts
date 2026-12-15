import assert from "node:assert/strict";
import type { ModelRole } from "@superagent/contracts";
import type { OutputAllowanceRule } from "./policy.js";
import { describe, it } from "vitest";
import { estimateRequestTokens, reservedOutputAllowance, TOKEN_ESTIMATION } from "./policy.js";

// The broker clamps a forwarded request to `reservedOutputAllowance`, and the fence prices the reservation with
// the same function. If the two ever disagree, the cap is theatre: the caller is charged for one amount of
// output and permitted another. That is exactly how a call asking 300 tokens settled 1,218 on 2026-11-30, so
// the relationship below is what this file exists to hold in place.
describe("reserved output allowance", () => {
  const cases: Array<{ requested: number | null | undefined; expected: number }> = [
    { requested: 300, expected: 300 },
    { requested: 1, expected: 1 },
    { requested: 0, expected: 1 },
    { requested: -5, expected: 1 },
    { requested: 999_999, expected: TOKEN_ESTIMATION.outputReserveMaxTokens },
    { requested: null, expected: TOKEN_ESTIMATION.outputReserveDefaultTokens },
    { requested: undefined, expected: TOKEN_ESTIMATION.outputReserveDefaultTokens },
  ];

  it("floors at one token and clamps at the declared reserve ceiling", () => {
    for (const item of cases) {
      assert.equal(reservedOutputAllowance(item.requested), item.expected, `requested=${String(item.requested)}`);
    }
  });

  it("is the same allowance the reservation estimate charges", () => {
    const floor = estimateRequestTokens({ bodyCharacters: 1_000, requestedMaxTokens: 1, model: "uncalibrated-model" });
    for (const item of cases) {
      const estimate = estimateRequestTokens({
        // The estimate's input type is number | null; an absent value means "the caller asked nothing", which
        // is the same case as null for the allowance, so it is normalised rather than widening the contract.
        bodyCharacters: 1_000, requestedMaxTokens: item.requested ?? null, model: "uncalibrated-model",
      });
      assert.equal(
        estimate - floor,
        reservedOutputAllowance(item.requested) - 1,
        `estimate must move by exactly the allowance for requested=${String(item.requested)}`,
      );
    }
  });

  it("refuses a negative or fractional body size rather than pricing a guess", () => {
    assert.throws(() => estimateRequestTokens({ bodyCharacters: -1, requestedMaxTokens: 10, model: "m" }));
    assert.throws(() => estimateRequestTokens({ bodyCharacters: 1.5, requestedMaxTokens: 10, model: "m" }));
  });

  // Operator rulings 2026-12-01 and 2026-12-02. Measured on the live acceptance plane: Router proposals were cut
  // at the character backstop four times (16,388 / 16,399 / 16,407 against ceil(4096*4), then 32,781 against
  // ceil(8192*4)), and each cut stream carried no usage event, so the system-budget fuse tripped and switched
  // persistentRouter off. The durable proposal path is now declared at 16,384 output tokens, backstop 65,536.
  //
  // The rule is keyed on role *and* system category on purpose. The first attempt at this change floored every
  // role=Router call, and the Source semantic evaluator also runs as role=Router - asking 1,600 and normally
  // priced at 1,600 - so a role-wide floor would have inflated routine event classification about fivefold
  // against a 100,000 token daily system budget. That is my own over-reach, recorded and corrected here.
  it("raises only the durable Router proposal path to its declared allowance", () => {
    const rule = TOKEN_ESTIMATION.outputCallRules["Router:router"];
    assert.ok(rule, "the proposal path must declare a rule");
    assert.equal(rule.floorTokens, 16_384);
    assert.equal(rule.maxTokens, 16_384);
    assert.ok(rule.provenance.includes("router-audit-lines.jsonl"), "the figure must name the artifact it came from");
    assert.equal(reservedOutputAllowance(4_096, TOKEN_ESTIMATION, "Router", "router"), 16_384,
      "the proposal path asking the old number is raised to the declared allowance");
    assert.equal(reservedOutputAllowance(null, TOKEN_ESTIMATION, "Router", "router"), 16_384,
      "asking nothing cannot drop the proposal path below its declared allowance");
    assert.equal(reservedOutputAllowance(99_999, TOKEN_ESTIMATION, "Router", "router"), 16_384,
      "and asking everything cannot exceed it either");
  });

  it("leaves every other call shape on the historical arithmetic, byte for byte", () => {
    // These are the exact figures the pre-ruling code produced. If any of them moves, the change stopped being
    // scoped and this table is the thing that says so.
    const unchanged: Array<[number | null | undefined, number]> = [
      [300, 300], [1, 1], [0, 1], [-5, 1], [4_096, 4_096], [8_192, 8_192],
      [9_000, 8_192], [999_999, 8_192], [null, 2_048], [undefined, 2_048],
    ];
    const shapes: Array<[string, ModelRole | undefined, string | null | undefined]> = [
      ["Worker task", "Worker", null],
      ["Reviewer task", "Reviewer", null],
      ["Worker in a router category", "Worker", "router"],
      ["Reviewer in a router category", "Reviewer", "router"],
      ["Router without a category (task scope)", "Router", null],
      ["Router in the source classification category", "Router", "source_router"],
      ["Router in an unknown category", "Router", "something_else"],
      ["No role at all", undefined, undefined],
    ];
    for (const [label, role, systemCategory] of shapes) {
      for (const [requested, expected] of unchanged) {
        assert.equal(reservedOutputAllowance(requested, TOKEN_ESTIMATION, role, systemCategory), expected,
          `${label} requested=${String(requested)}`);
      }
    }
    // The Source evaluator's real ask stays where it was measured, rather than being swept up by the rule.
    assert.equal(reservedOutputAllowance(1_600, TOKEN_ESTIMATION, "Router", "source_router"), 1_600);
  });

  it("prices the reservation at the same allowance the broker will enforce, and only for the ruled path", () => {
    const body = 3_944;
    const proposal = estimateRequestTokens({
      bodyCharacters: body, requestedMaxTokens: 4_096, model: "m", role: "Router", systemCategory: "router",
    });
    const classification = estimateRequestTokens({
      bodyCharacters: body, requestedMaxTokens: 1_600, model: "m", role: "Router", systemCategory: "source_router",
    });
    const worker = estimateRequestTokens({
      bodyCharacters: body, requestedMaxTokens: 4_096, model: "m", role: "Worker",
    });
    assert.equal(proposal - worker, 16_384 - 4_096, "the proposal reservation grows by exactly the rule delta");
    assert.equal(classification, worker - 4_096 + 1_600, "the classification reservation is untouched by the rule");
  });

  it("refuses a rule that cannot be audited", () => {
    const base = TOKEN_ESTIMATION.outputCallRules["Router:router"];
    assert.ok(base);
    const withRule = (rule: OutputAllowanceRule): typeof TOKEN_ESTIMATION => ({
      ...TOKEN_ESTIMATION,
      outputCallRules: Object.freeze({ "Router:router": Object.freeze(rule) }),
    });
    const ask = (rule: OutputAllowanceRule) =>
      reservedOutputAllowance(10, withRule(rule), "Router", "router");
    assert.throws(() => ask({ ...base, floorTokens: 0 }), /positive integer/);
    assert.throws(() => ask({ ...base, floorTokens: 1.5 }), /positive integer/);
    assert.throws(() => ask({ ...base, floorTokens: 2, maxTokens: 1 }), /at or above its floor/);
    assert.throws(() => ask({ ...base, provenance: "   " }), /where the figure came from/);
    // A well-formed rule is a clamp with both ends honoured, not a suggestion.
    const clamp = (requested: number) =>
      reservedOutputAllowance(requested, withRule({ ...base, floorTokens: 64, maxTokens: 128 }), "Router", "router");
    assert.equal(clamp(10), 64, "below the floor it rises");
    assert.equal(clamp(96), 96, "inside the band it follows the request");
    assert.equal(clamp(4_096), 128, "above the ceiling it stops");
  });
});
