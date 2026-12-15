import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { afterAll, describe, it } from "vitest";
import type { SourceEvent } from "@superagent/contracts";
import { Store } from "../store/store.js";
import {
  estimateRequestTokens,
  PolicyError,
  roleTokenLimit,
  TOKEN_ESTIMATION,
  tokenEstimationProfile,
  type TokenEstimation,
} from "./policy.js";

const dirs: string[] = [];
afterAll(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

// Path arithmetic, spelled out because the first two attempts got it wrong and the guard reported
// "0 files examined" instead of passing quietly - which is exactly the behaviour it was written to have.
// This file lives at <repo>/apps/server/src/domain, so domain -> src -> server -> apps -> repo is four up.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..", "..");
const scannedExists = existsSync(join(repoRoot, "apps/server/src"));

describe("calibration is per model and carries its source", () => {
  it("returns the measured factor for the calibrated model, with a non-empty provenance", () => {
    const profile = tokenEstimationProfile("qwen3.8-flash");
    assert.equal(profile.calibrated, true);
    // Pinned on purpose: a silent edit to a fence constant should fail a test, not just change behaviour.
    assert.equal(profile.tokensPerCharacter, 0.5672);
    assert.match(profile.provenance, /model-usage-audits-combined\.jsonl/, "the figure has to name the artifact it came from");
    assert.match(profile.provenance, /derivation\.txt/);
    // The old 1.7521 came from one 6,000-character probe that counted new tokens while settlement counts
    // cached context. Two things must hold about the replacement: it is smaller than the mis-scaled figure, and
    // it is not cut down to the Worker-only mean, which would start under-reserving real calls.
    assert.ok(profile.tokensPerCharacter < 1.752114736027543, "the recalibration direction must not be accidental");
    assert.ok(profile.tokensPerCharacter > 0.2, "cutting to the Worker-only observation would under-reserve Router calls");
    assert.ok(TOKEN_ESTIMATION.fallback.tokensPerCharacter > profile.tokensPerCharacter,
      "an uncalibrated model must still be charged more than the calibrated one");
    assert.match(profile.provenance, /Reviewer|unmeasured/i, "the role that has never been admitted must be named in the provenance");
  });

  it("falls back to the stricter factor for an uncalibrated model", () => {
    const profile = tokenEstimationProfile("some-model-nobody-measured");
    assert.equal(profile.calibrated, false);
    assert.equal(profile.tokensPerCharacter, TOKEN_ESTIMATION.fallback.tokensPerCharacter);
    // The fallback must be harder on the requester than the number it replaces, so that missing calibration
    // cannot become a way to widen a budget.
    assert.equal(TOKEN_ESTIMATION.fallback.tokensPerCharacter > 1 / 3, true,
      "the fallback has to be stricter than the old divide-by-three, not looser");
  });

  it("refuses a calibration with no provenance", () => {
    const broken: TokenEstimation = {
      ...TOKEN_ESTIMATION,
      byModel: { "mystery/model": { tokensPerCharacter: 2, provenance: "   " } },
    };
    assert.throws(() => tokenEstimationProfile("mystery/model", broken), PolicyError);
  });

  it("refuses a non-positive or non-finite factor instead of pricing a request at nothing", () => {
    for (const tokensPerCharacter of [0, -1, Number.NaN]) {
      const broken: TokenEstimation = {
        ...TOKEN_ESTIMATION,
        byModel: { "bad/model": { tokensPerCharacter, provenance: "deliberately invalid" } },
      };
      assert.throws(() => tokenEstimationProfile("bad/model", broken), PolicyError, `factor ${tokensPerCharacter}`);
    }
  });
});

describe("the reservation follows the calibration", () => {
  const body = 6_000;
  const oldPromptShare = Math.ceil(body / 3);
  const defaultOutput = TOKEN_ESTIMATION.outputReserveDefaultTokens;
  const calibratedRate = TOKEN_ESTIMATION.byModel["qwen3.8-flash"]!.tokensPerCharacter;

  it("prices the prompt at the calibrated rate, whatever that rate currently is", () => {
    const estimate = estimateRequestTokens({ bodyCharacters: body, requestedMaxTokens: null, model: "qwen3.8-flash" });
    const promptShare = estimate - defaultOutput;
    assert.equal(promptShare, Math.ceil(body * calibratedRate));
    // Derived from the declared constant rather than a memorised number, so editing policy.ts moves this
    // assertion instead of silently passing. Rounding both sides the same way, because comparing a rounded
    // quotient to an exact quotient is how this assertion failed the first time it ran.
    const measured = Math.round((promptShare / oldPromptShare) * 100) / 100;
    const derived = Math.round((calibratedRate / (1 / 3)) * 100) / 100;
    assert.equal(measured, derived);
    assert.equal(measured, 1.7);
  });

  it("bounds the output allowance rather than trusting the request", () => {
    const small = estimateRequestTokens({ bodyCharacters: 0, requestedMaxTokens: 10, model: "qwen3.8-flash" });
    const huge = estimateRequestTokens({ bodyCharacters: 0, requestedMaxTokens: 9_999_999, model: "qwen3.8-flash" });
    assert.equal(small, 10);
    assert.equal(huge, TOKEN_ESTIMATION.outputReserveMaxTokens);
  });

  it("never returns zero, which would reserve nothing and admit anything", () => {
    assert.equal(estimateRequestTokens({ bodyCharacters: 0, requestedMaxTokens: null, model: "any" }) >= 1, true);
  });

  it("refuses a body character count that is not a non-negative integer", () => {
    assert.throws(() => estimateRequestTokens({ bodyCharacters: -5, requestedMaxTokens: 8, model: "any" }), PolicyError);
    assert.throws(() => estimateRequestTokens({ bodyCharacters: 1.5, requestedMaxTokens: 8, model: "any" }), PolicyError);
  });
});

describe("overshoot is booked in full and stops the next request", () => {
  function openStore(): Store {
    const directory = mkdtempSync(join(tmpdir(), "psa-overshoot-"));
    dirs.push(directory);
    return new Store(join(directory, "control.db"));
  }
  function ticket(store: Store): { id: string; mandateId: string | null } {
    const event: SourceEvent = {
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Exercise overshoot accounting against the reservation", metadata: {},
    };
    return { id: store.receiveEvent(event).id, mandateId: null };
  }

  it("records the actual spend unchanged and emits an overshoot event", () => {
    const store = openStore();
    try {
      const { id } = ticket(store);
      const reservation = store.reserveUsage({ ticketId: id, mandateId: null, role: "Reviewer", amount: 1_000 });
      store.settleUsageReservation(reservation, {
        role: "Reviewer", ticketId: id, mandateId: null, assignmentId: null, agentNodeId: null,
        requestId: randomUUID(), attempt: 1, input: 9_000, output: 1_000, cacheRead: 0, cacheWrite: 0,
        total: 10_000, simulated: false, createdAt: new Date().toISOString(),
      });
      const usage = store.listUsage(id);
      assert.equal(usage.length, 1, "one record, not clamped and not split");
      assert.equal(usage[0]?.total, 10_000, "the ledger shows what was actually spent");
      const events = store.listEvents(id).filter((event) => event.type === "usage_overshoot");
      assert.equal(events.length, 1);
      assert.deepEqual(
        { reserved: events[0]?.data?.reserved, actual: events[0]?.data?.actual, delta: events[0]?.data?.delta },
        { reserved: 1_000, actual: 10_000, delta: 9_000 },
      );
    } finally {
      store.close();
    }
  });

  it("refuses the next reservation once the role ceiling is breached", () => {
    const store = openStore();
    try {
      const { id } = ticket(store);
      const ceiling = roleTokenLimit("Reviewer");
      const reservation = store.reserveUsage({ ticketId: id, mandateId: null, role: "Reviewer", amount: ceiling - 1_000 });
      store.settleUsageReservation(reservation, {
        role: "Reviewer", ticketId: id, mandateId: null, assignmentId: null, agentNodeId: null,
        requestId: randomUUID(), attempt: 1, input: ceiling + 10_000, output: 0, cacheRead: 0, cacheWrite: 0,
        total: ceiling + 10_000, simulated: false, createdAt: new Date().toISOString(),
      });
      assert.equal(store.getTask(id).state, "BUDGET_EXHAUSTED", "the fence closes once usage reaches the ceiling");
      assert.throws(
        () => store.reserveUsage({ ticketId: id, mandateId: null, role: "Reviewer", amount: 1 }),
        /TOKEN_BUDGET_EXHAUSTED/,
        "no next request may be sent after the breach",
      );
      assert.equal(store.listUsage(id).at(-1)?.total, ceiling + 10_000, "the breach itself stays on the books");
    } finally {
      store.close();
    }
  });
});

describe("the retired formula cannot come back", () => {
  // The divide-by-three estimate survived for months partly because nothing stopped a second file from
  // writing it out again. The S22 harness had its own copy; this guard is what keeps the next one from
  // arriving as a surprise. It reads shipped source and harness scripts, and fails if it cannot look.
  const FORMULA = /body\.length\s*\/\s*3|length\s*\/\s*3\)/;
  const scanRoots = ["apps/server/src", "apps/worker-agent/src", "scripts"];
  function sources(dir: string): string[] {
    const absolute = join(repoRoot, dir);
    if (!existsSync(absolute)) return [];
    const out: string[] = [];
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== "dist") walk(full);
          continue;
        }
        if (/\.(ts|mjs|js)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) out.push(full);
      }
    };
    walk(absolute);
    return out;
  }

  it("leaves the estimator declared in exactly one module", () => {
    const offenders: string[] = [];
    let examined = 0;
    for (const dir of scanRoots) {
      for (const file of sources(dir)) {
        examined += 1;
        const text = readFileSync(file, "utf8");
        const lines = text.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? "";
          if (line.trim().startsWith("//") || line.trim().startsWith("*")) continue;
          // The offender has to be locatable, so it is reported relative to the repository, not the reverse:
          // the first version printed "..\..\941", which named nothing.
          if (FORMULA.test(line)) offenders.push(`${relative(repoRoot, file).split("\\").join("/")}:${index + 1}`);
        }
      }
    }
    assert.equal(
      examined > 100,
      true,
      `only ${examined} files were examined from ${repoRoot} (exists=${scannedExists}); the guard is not looking`,
    );
    assert.deepEqual(offenders, [], `the divide-by-three estimate must not be rewritten anywhere (${offenders.join(", ")})`);
  });
});

// R2 recalibration guard. The constant in policy.ts is only honest while it still covers the calls it was
// derived from: lower it and the fence under-reserves real traffic, raise it back and S26/S27/S29 are blocked by
// a mis-scaled number again. So the bound is recomputed from the sealed audits instead of restated here.
describe("the declared calibration is the one the sealed evidence supports", () => {
  const declared = TOKEN_ESTIMATION.byModel["qwen3.8-flash"]!.tokensPerCharacter;
  const outLow = TOKEN_ESTIMATION.outputReserveDefaultTokens;
  const outHigh = TOKEN_ESTIMATION.outputReserveMaxTokens;

  it("under-reserves no call in the sealed broker audits", () => {
    const auditPath = resolve(repoRoot, "verification/reports/evidence/q23-coefficient/model-usage-audits-combined.jsonl");
    const lines = readFileSync(auditPath, "utf8").split(/\r?\n/).filter((line) => line.trim());
    let worst = 0;
    let observed = 0;
    for (const line of lines) {
      const record = JSON.parse(line) as {
        reservationEstimate?: number; usage?: { total?: number };
        estimationTokensPerCharacter?: number; model?: string;
      };
      const estimate = record.reservationEstimate ?? 0;
      const settled = record.usage?.total ?? 0;
      if (!estimate || !settled) continue;
      if (record.model && record.model !== "qwen3.8-flash") continue;
      // Recover the body with the coefficient that was actually in force when that call was priced, which the
      // audit records per row. Using the currently declared figure instead would make this circular: lower the
      // constant and the inferred body grows to match it, so the check could never fail.
      const pricedAt = record.estimationTokensPerCharacter ?? 0;
      if (pricedAt <= 0) continue;
      // From est = body * p + o, a replacement d covers the call when d >= p * (s - o) / (est - o). The output
      // allowance was not recorded; the expression is worst at the smallest legal o, so that is what is used.
      if (estimate <= outLow) continue;
      const needed = pricedAt * (settled - outLow) / (estimate - outLow);
      observed += 1;
      worst = Math.max(worst, needed);
    }
    assert.ok(observed > 90, `expected most of the 104 sealed calls, saw ${observed}; the guard is not reading`);
    assert.ok(declared >= worst,
      `declared ${declared} would under-reserve an observed call whose required rate is ${worst.toFixed(4)}`);
    assert.ok(declared < 1, "declared rate is back at the mis-scaled magnitude the recalibration removed");
    // The guard must not be so loose that the old constant also passes it, or it proves nothing about the change.
    assert.ok(1.752114736027543 > worst * 2,
      `sample no longer discriminates: worst required ${worst.toFixed(4)} is close to the superseded figure`);
  });

  it("states where the figure came from and keeps those artifacts readable", () => {
    const profile = tokenEstimationProfile("qwen3.8-flash");
    assert.match(profile.provenance, /ec4889094c76/, "must name the sealed audit set it came from");
    assert.match(profile.provenance, /d33a30c93ccd/, "must name the corrected derivation");
    // The flawed first derivation stays on disk and stays acknowledged in the provenance, so a reader can see the
    // correction happened rather than being told the number fell out of the sky.
    assert.match(profile.provenance, /ec343c4bb817/, "the superseded derivation must remain acknowledged");
    assert.match(profile.provenance, /unmeasured|extrapolation/i, "the Reviewer gap has to be stated in the provenance");
    const dir = resolve(repoRoot, "verification/reports/evidence/q23-coefficient");
    for (const name of ["derivation.txt", "derivation-corrected.txt", "model-usage-audits-combined.jsonl"]) {
      assert.ok(existsSync(resolve(dir, name)), `${name} must still be sealed where the provenance points`);
      assert.ok(existsSync(resolve(dir, `${name}.sha256`)), `${name}.sha256 sidecar must exist`);
    }
  });
});
