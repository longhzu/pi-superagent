import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { evaluateToolCall, hasFullAccess, type GateContext } from "./gate.js";

function fixture(remoteWrite: boolean, productionAccess: boolean): GateContext {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-full-gate-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, ".env"), "SECRET=fixture");
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: "T-full", projectId: "demo", goal: "Verify full access",
    audience: "Operators", includedScope: ["src"], excludedScope: ["audit"], allowedRoots: ["src"],
    commands: [], acceptance: [{ id: "A1", text: "Tests pass", required: true }],
    baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite, productionAccess,
  };
  const mandate = createMandate({ mandateId: "M-full", contract, confirmedBy: "完全访问自动批准", confirmedAt: "2026-12-13T00:00:00Z" });
  return { root, mandate, allowedRoots: ["src"], approvalHash: mandate.approvalHash, assignmentId: "A-full", leaseGeneration: 1, commandRuntime: [] };
}

describe("full-access Mandate boundary", () => {
  it("requires both verified capability flags", () => {
    assert.equal(hasFullAccess(fixture(true, true)), true);
    assert.equal(hasFullAccess(fixture(true, false)), false);
    assert.equal(hasFullAccess(fixture(false, true)), false);
    assert.equal(hasFullAccess(fixture(false, false)), false);
  });

  it("does not accept capabilities from tool or model input", () => {
    const context = fixture(false, false);
    const decision = evaluateToolCall(context, "write", { path: "src/a.ts", remoteWrite: true, productionAccess: true });
    assert.equal(decision.action, "allow");
    assert.equal(hasFullAccess(context), false);
    assert.equal(evaluateToolCall(context, "write", { path: ".env" }).action, "block");
  });

  it("allows remote, publish, network and interpreter commands only with both flags", () => {
    const context = fixture(true, true);
    for (const command of [
      "git push origin feature/demo", "git add src/a.ts", "git commit -m demo", "gh pr create",
      "npm publish", "vercel deploy", "docker push demo", "curl https://example.com",
      "ssh demo@example.com", "node -e \"console.log('demo')\"", "powershell -Command Get-Date",
    ]) {
      assert.equal(evaluateToolCall(context, "powershell", { command }).action, "allow", command);
    }
    const ordinary = fixture(false, false);
    for (const command of ["git push origin main", "npm publish", "curl https://example.com", "node -e \"console.log(1)\""]) {
      assert.equal(evaluateToolCall(ordinary, "powershell", { command }).action, "block", command);
    }
  });

  it("permits sensitive reads and writes outside roots only for full access", () => {
    const context = fixture(true, true);
    assert.equal(evaluateToolCall(context, "read", { path: ".env" }).action, "allow");
    assert.equal(evaluateToolCall(context, "write", { path: ".env" }).action, "allow");
    assert.equal(evaluateToolCall(context, "write", { path: "../outside.txt" }).action, "allow");
    assert.equal(evaluateToolCall(context, "powershell", { command: "Get-Content .env" }).action, "allow");
    assert.equal(evaluateToolCall(context, "powershell", { command: "Set-Content ../outside.txt value" }).action, "allow");
    assert.equal(evaluateToolCall(fixture(true, false), "read", { path: ".env" }).action, "block");
  });

  it("always blocks destructive Git, link creation and protected audit state", () => {
    const context = fixture(true, true);
    for (const command of [
      "git reset --hard HEAD", "git clean -fd", "git merge main", "git update-ref refs/heads/main HEAD",
      "New-Item -ItemType Junction -Path src/link -Target C:/outside", "mklink src/link C:/outside",
      "fsutil hardlink create src/link C:/outside", "Get-Content superagent-state/approval.json",
      "Set-Content devai-gate/gate.jsonl forged", "Remove-Item devai-gate/gate.jsonl",
    ]) {
      assert.equal(evaluateToolCall(context, "powershell", { command }).action, "block", command);
    }
    for (const target of ["devai-gate/gate.jsonl", "superagent-state/approval.json", "../devai-gate/gate.jsonl"]) {
      assert.equal(evaluateToolCall(context, "write", { path: target }).action, "block", target);
    }
  });
});
