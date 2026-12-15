import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
  decideLarkOutcome,
  isPublicLarkOrigin,
  resolveLarkInputs,
  type LarkCapabilities,
} from "./lark-acceptance-harness.js";

function capabilities(overrides: Partial<LarkCapabilities> = {}): LarkCapabilities {
  return {
    transport: "lark-api",
    apiOrigin: "https://open.feishu.cn",
    approvedApiOrigin: "https://open.feishu.cn",
    apiOriginApproved: true,
    productionApiOrigin: true,
    realRequestsDispatched: 1,
    realResponsesReceived: 1,
    realWritesObserved: 0,
    fixtureRequests: 0,
    fixtureWrites: 0,
    humanApprovalObserved: false,
    realExternalSourceExecuted: true,
    ...overrides,
  };
}

describe("decideLarkOutcome", () => {
  it("refuses PASS for a fixture even when every count looks real", () => {
    const outcome = decideLarkOutcome({
      capabilities: capabilities({ transport: "fixture", apiOrigin: "https://lark-fixture.invalid", apiOriginApproved: false, productionApiOrigin: false }),
      failureReason: null,
      notRunReason: null,
      writesAttempted: false,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.equal(outcome.simulated, true);
    assert.match(outcome.notRunReason ?? "", /loopback Feishu stand-in/);
  });

  it("refuses PASS when no real response was observed even in real mode", () => {
    const outcome = decideLarkOutcome({
      capabilities: capabilities({ realExternalSourceExecuted: false, realResponsesReceived: 0 }),
      failureReason: null,
      notRunReason: null,
      writesAttempted: false,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.match(outcome.notRunReason ?? "", /No real Feishu request\/response pair/);
  });

  it("refuses PASS for a loopback or private origin claiming to be live", () => {
    for (const origin of ["http://127.0.0.1:8099", "https://localhost", "http://10.20.30.5"]) {
      const outcome = decideLarkOutcome({
        capabilities: capabilities({ apiOrigin: origin, productionApiOrigin: isPublicLarkOrigin(origin), apiOriginApproved: origin === "https://open.feishu.cn" }),
        failureReason: null,
        notRunReason: null,
        writesAttempted: false,
      });
      assert.equal(outcome.status, "NOT_RUN", origin);
    }
  });

  it("refuses PASS for a write without an observed human approval", () => {
    const outcome = decideLarkOutcome({
      capabilities: capabilities(),
      failureReason: null,
      notRunReason: null,
      writesAttempted: true,
    });
    assert.equal(outcome.status, "NOT_RUN");
    assert.match(outcome.notRunReason ?? "", /without an approval/);
  });

  it("reports FAIL rather than NOT_RUN when the scenario itself broke", () => {
    const outcome = decideLarkOutcome({
      capabilities: capabilities(),
      failureReason: "cursor did not resume",
      notRunReason: null,
      writesAttempted: false,
    });
    assert.equal(outcome.status, "FAIL");
  });

  it("allows PASS only with a real public origin, observed responses and an approved write", () => {
    const outcome = decideLarkOutcome({
      capabilities: capabilities({ humanApprovalObserved: true }),
      failureReason: null,
      notRunReason: null,
      writesAttempted: true,
    });
    assert.equal(outcome.status, "PASS");
    assert.equal(outcome.simulated, false);
  });
});

describe("resolveLarkInputs", () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lark-harness-"));

  it("marks every missing input by name instead of failing silently", () => {
    const resolved = resolveLarkInputs({}, rootDir);
    assert.equal(resolved.mode, "absent");
    assert.ok(resolved.missing.some((entry) => entry.startsWith("PI_SUPERAGENT_LARK_APP_ID_ENV")));
    assert.ok(resolved.missing.includes("PI_SUPERAGENT_LARK_CHAT_ID"));
    assert.ok(resolved.missing.includes("PI_SUPERAGENT_LARK_HOME"));
  });

  it("rejects a credential value passed where a variable NAME belongs", () => {
    const resolved = resolveLarkInputs({
      PI_SUPERAGENT_LARK_APP_ID_ENV: "cli_realappid",
      PI_SUPERAGENT_LARK_APP_SECRET_ENV: "super-secret-value",
      PI_SUPERAGENT_LARK_CHAT_ID: "oc_chat",
      PI_SUPERAGENT_LARK_PROJECT_ID: "p",
      PI_SUPERAGENT_LARK_HOME: path.join(rootDir, "home"),
      PI_SUPERAGENT_LARK_APPROVED_ROOT: rootDir,
    }, rootDir);
    assert.equal(resolved.mode, "absent");
    assert.ok(resolved.missing.some((entry) => entry.includes("must be a environment variable NAME")
      || entry.includes("must be a variable NAME")));
  });

  it("keeps the fixture rehearsal separate from a real run", () => {
    const rehearsal = resolveLarkInputs({ PI_SUPERAGENT_M3_LOCAL_FIXTURE: "1" }, rootDir);
    assert.equal(rehearsal.mode, "fixture-rehearsal");
    assert.deepEqual(rehearsal.missing, []);
  });
});

describe("isPublicLarkOrigin", () => {
  it("accepts only an https public host", () => {
    assert.equal(isPublicLarkOrigin("https://open.feishu.cn"), true);
    assert.equal(isPublicLarkOrigin("http://open.feishu.cn"), false);
    assert.equal(isPublicLarkOrigin("https://192.168.50.5"), false);
    assert.equal(isPublicLarkOrigin(null), false);
    assert.equal(isPublicLarkOrigin("not a url"), false);
  });
});
