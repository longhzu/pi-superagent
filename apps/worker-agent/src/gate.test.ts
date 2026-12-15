import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalJson, createMandate, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { commandEnvironmentDigest, evaluateToolCall, tokenizeCommand, type GateContext } from "./gate.js";
import { piToolsForRole } from "./rpc.js";

const outsidePath = process.platform === "win32" ? "C:/outside.txt" : "/outside.txt";

function fixture(): GateContext {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-gate-"));
  mkdirSync(path.join(root, "src"));
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: "T-1", projectId: "demo", goal: "Implement a safe test feature", audience: "Operators",
    includedScope: ["src"], excludedScope: ["remote"], allowedRoots: ["src"],
    commands: [{ id: "test", label: "Test", executable: process.execPath, args: ["--test"], timeoutMs: 30000 }],
    acceptance: [{ id: "A1", text: "Tests pass", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: "M-1", contract, confirmedBy: "Administrator", confirmedAt: "2026-11-17T00:00:00Z" });
  return {
    root, mandate, allowedRoots: ["src"], approvalHash: mandate.approvalHash, assignmentId: "A-1", leaseGeneration: 1,
    commandRuntime: [{ commandId: "test", executablePath: process.execPath, executableSha256: "", cwd: root, environmentDigest: "b".repeat(64), scriptDigest: "", scriptPaths: [] }],
  };
}

describe("Mandate gate", () => {
  it("fails closed without a mandate but keeps read tools", () => {
    assert.equal(evaluateToolCall(null, "write", { path: "src/a.ts" }).action, "block");
    assert.equal(evaluateToolCall(null, "bash", { command: "git status" }).action, "block");
    assert.equal(evaluateToolCall(null, "read", { path: "src/a.ts" }).action, "allow");
  });

  it("uses the AgentNode root subset instead of the full Mandate root set", () => {
    const context = fixture();
    mkdirSync(path.join(context.root, "src", "private"), { recursive: true });
    const narrowed = { ...context, allowedRoots: ["src/private"] };
    assert.equal(evaluateToolCall(narrowed, "write", { path: "src/public.txt" }).action, "block");
    assert.equal(evaluateToolCall(narrowed, "write", { path: "src/private/allowed.txt" }).action, "allow");
  });
  it("enforces roots and sensitive paths", () => {
    const context = fixture();
    assert.equal(evaluateToolCall(context, "write", { path: "src/a.ts" }).action, "allow");
    assert.equal(evaluateToolCall(context, "write", { path: "../outside" }).action, "block");
    assert.equal(evaluateToolCall(context, "read", { path: ".env" }).action, "block");
    assert.equal(evaluateToolCall(context, "bash", { command: "Get-Content .env" }).action, "block");
  });
  it("fails closed with a stable digest when path resolution errors", () => {
    const context = fixture();
    context.root = path.join(context.root, "missing");
    const input = { path: "src/a.ts" };
    const decision = evaluateToolCall(context, "read", input);
    assert.equal(decision.action, "block");
    assert.equal(decision.reason, "Tool gate evaluation failed; action blocked.");
    assert.equal(decision.inputDigest, createHash("sha256").update(canonicalJson({ toolName: "read", input })).digest("hex"));
  });
  it("hard-denies remote, Git mutation and deploy even with confirmation available", () => {
    const context = fixture();
    for (const command of [
      "git push origin main", "git reset --hard HEAD", "git add src/a.ts", "git commit -m x",
      "npm publish", "gh pr create", "Invoke-WebRequest https://example.com", "curl https://example.com",
    ]) {
      assert.equal(evaluateToolCall(context, "bash", { command }).action, "block", command);
    }
  });
  it("exposes no write, shell or network tools to a read-only Agent", () => {
    const tools = piToolsForRole("Worker", "read_only");
    assert.equal(tools, "read,grep,find,ls,delegate_agent,agent_status,cancel_agent");
    assert.doesNotMatch(tools, /write|edit|powershell|shell|fetch|network/i);
    assert.doesNotMatch(tools, /start_background_job|background_job_status|stop_background_job/);
    const coordinatorTools = piToolsForRole("Worker", "read_only", "coordinator");
    assert.equal(
      coordinatorTools,
      "read,grep,find,ls,submit_team_plan,team_status,request_revision,request_finalization,cancel_agent",
    );
    assert.doesNotMatch(coordinatorTools, /write|edit|powershell|shell|fetch|network/i);
    assert.doesNotMatch(coordinatorTools, /delegate_agent|agent_status|start_background_job|background_job_status|stop_background_job/);
    const writeTools = piToolsForRole("Worker", "worker");
    const shellTool = process.platform === "win32" ? "powershell" : "bash";
    assert.equal(writeTools, `read,${shellTool},edit,write,grep,find,ls,delegate_agent,agent_status,cancel_agent,start_background_job,background_job_status,stop_background_job`);
    assert.match(writeTools, /delegate_agent/);
    assert.match(writeTools, /start_background_job/);
    assert.throws(() => piToolsForRole("Worker", "worker", "coordinator"), /read-only/);
  });
  it("allows the coordinator TeamPlan tools through the lease-bound control boundary", () => {
    const context = fixture();
    for (const toolName of [
      "submit_team_plan", "team_status", "request_revision", "request_finalization",
    ]) {
      assert.equal(evaluateToolCall(context, toolName, {}).action, "allow", toolName);
    }
  });
  it("hard-denies dynamic evaluation, link creation and external shell reads", () => {
    const context = fixture();
    const blocked = [
      "node -e \"require('fs').writeFileSync('src/a.ts','x')\"",
      `node -p "require('fs').readFileSync('${outsidePath}','utf8')"`,
      `python -c "open('${outsidePath}').read()"`,
      `powershell -Command Get-Content ${outsidePath}`,
      `New-Item -ItemType Junction -Path src/link -Target ${outsidePath}`,
      `Copy-Item src/a.ts ${outsidePath}`,
      `type ${outsidePath}`,
      `Get-Content ${outsidePath}`,
    ];
    for (const command of blocked) assert.equal(evaluateToolCall(context, "powershell", { command }).action, "block", command);
    assert.equal(evaluateToolCall(context, "powershell", { command: "Get-Content src/a.ts" }).action, "allow");
    assert.equal(evaluateToolCall(context, "bash", { command: "git status" }).action, "allow");
  });
  it("matches exact approved argv and pauses on drift", async () => {
    const context = fixture();
    const approved = `"${process.execPath}" --test`;
    const executableSha256 = (await import("node:crypto")).createHash("sha256").update((await import("node:fs")).readFileSync(process.execPath)).digest("hex");
    context.commandRuntime[0]!.executableSha256 = executableSha256;
    context.commandRuntime[0]!.scriptDigest = (await import("node:crypto")).createHash("sha256").digest("hex");
    context.commandRuntime[0]!.environmentDigest = commandEnvironmentDigest(context.mandate.contract.commands[0]!);
    assert.equal(evaluateToolCall(context, "bash", { command: approved }).action, "allow");
    assert.equal(evaluateToolCall(context, "bash", { command: `${approved} extra` }).action, "confirm");
    assert.equal(evaluateToolCall(context, "bash", { command: `${approved}; git status` }).action, "confirm");
    context.commandRuntime[0]!.executableSha256 = "0".repeat(64);
    assert.equal(evaluateToolCall(context, "bash", { command: "node --test" }).action, "confirm");
  });
  it("parses fixed argv and rejects unclosed quotes", () => {
    assert.deepEqual(tokenizeCommand('node "script file.mjs" --test'), ["node", "script file.mjs", "--test"]);
    assert.equal(tokenizeCommand('node "broken'), null);
  });
});
