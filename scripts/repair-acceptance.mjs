import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const outputDir = process.env.PI_SUPERAGENT_ACCEPTANCE_DIR ?? path.join(productRoot, "artifacts", "acceptance");
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { createMandate } = await importProduct("packages/contracts/dist/index.js");
const { loadConfig } = await importProduct("apps/server/dist/config.js");
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
const { DeliveryService } = await importProduct("apps/server/dist/delivery/delivery-service.js");
const { Scheduler } = await importProduct("apps/server/dist/scheduler/scheduler.js");

function git(repository, args) {
  const result = spawnSync(process.env.PI_SUPERAGENT_GIT ?? "git", ["-C", repository, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.status !== 0) throw new Error(result.stderr || `Git failed: ${args.join(" ")}`);
  return result.stdout.trim();
}

async function runCase(mode) {
  const root = mkdtempSync(path.join(tmpdir(), `superagent-repair-${mode}-`));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  mkdirSync(path.join(source, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "pending\n");
  writeFileSync(path.join(source, "scripts", "verify.js"), "console.error('verification rejected candidate'); process.exit(1);\n");
  writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
  git(source, ["init"]);
  git(source, ["config", "user.name", "Acceptance"]);
  git(source, ["config", "user.email", "acceptance@localhost"]);
  git(source, ["add", "src/a.txt", "scripts/verify.js"]);
  git(source, ["commit", "-m", "base"]);
  const baseCommit = git(source, ["rev-parse", "HEAD"]);
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var"), PI_SUPERAGENT_GIT: process.env.PI_SUPERAGENT_GIT ?? "git", PI_SUPERAGENT_NODE: process.execPath } });
  const store = new Store(path.join(root, "var", "data", "control.db"));
  try {
    const event = { id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "acceptance", receivedAt: new Date().toISOString(), actor: { id: "Acceptance", displayName: "Acceptance" }, requestText: `Exercise ${mode} repair control`, metadata: {} };
    const ticket = store.receiveEvent(event);
    const proposal = { goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Repair", "Check"] };
    store.saveProposal(ticket.id, proposal);
    const project = { id: "acceptance", name: "Acceptance", sourcePath: source, policyVersion: "repair-v1", allowedRoots: ["src"], commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["scripts/verify.js"], timeoutMs: 30000 }], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 };
    config.projects.push(project);
    const contract = { schemaVersion: "0.1", ticketId: ticket.id, projectId: project.id, goal: proposal.goal, audience: proposal.audience, includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: project.commands, acceptance: proposal.acceptance, baseCommit, policyVersion: project.policyVersion, budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } }, model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
    store.saveContractAndQueue(mandate);
    let repairWrites = 0;
    const repairPrompts = [];
    const worker = {
      async prepare() { return { acknowledged: true }; },
      async start(input) {
        if (input.resumeSessionPath) {
          assert.ok(input.prompt, "repair must include failed verification context");
          repairPrompts.push(JSON.parse(input.prompt));
          if (mode === "progress") {
            repairWrites++;
            writeFileSync(path.join(input.workspacePath, "src", "a.txt"), `repair-${repairWrites}\n`);
          }
        }
        return { acknowledged: true };
      },
      async stop() { return { acknowledged: true }; },
      async status(input) {
        return { assignmentId: input.assignmentId, leaseGeneration: input.leaseGeneration, state: "COMPLETED", sessionPath: `fixture-session-${input.assignmentId}.jsonl`, sessionCursor: "1", pendingActions: [], assistantText: "Fixture Worker settled.", error: null };
      },
      async verify(input) {
        const command = project.commands.find((item) => item.id === input.commandId);
        const result = spawnSync(command.executable, command.args, { cwd: input.workspacePath, encoding: "utf8", windowsHide: true, timeout: command.timeoutMs });
        const content = readFileSync(path.join(input.workspacePath, "src", "a.txt"), "utf8").trim();
        return { checkRunId: input.checkRunId, commandId: input.commandId, status: "FAIL", exitCode: 1, output: mode === "progress" ? `distinct failure for ${content}\n${result.stderr}` : `same failure\n${result.stderr}`, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), runtimeDigest: "fixture-runtime" };
      },
      async review() { throw new Error("Reviewer must not be reached by a failing repair fixture."); },
      async answerPendingAction() { throw new Error("Unexpected PendingAction."); },
    };
    const broker = { port: 4318, issueToken: () => ({ token: "fixture-token-that-is-not-a-credential" }), revokeTicket: () => {} };
    const workspaces = new WorkspaceManager(config);
    const delivery = new DeliveryService(config, store, workspaces, worker, broker);
    const scheduler = new Scheduler(config, store, worker, broker, workspaces, delivery);
    const terminal = mode === "progress" ? "BUDGET_EXHAUSTED" : "FAILED";
    for (let tick = 0; tick < 40 && store.getTask(ticket.id).state !== terminal; tick++) await scheduler.tick();
    scheduler.stop();
    const before = {
      state: store.getTask(ticket.id).state,
      assignments: Number(store.db.prepare("SELECT COUNT(*) AS count FROM assignments WHERE ticket_id=?").get(ticket.id).count),
      checks: store.listCheckRuns(ticket.id).length,
      repairAttempts: store.listRepairAttempts(ticket.id).length,
      repairWrites,
    };
    await scheduler.tick();
    await scheduler.tick();
    const after = { state: store.getTask(ticket.id).state, assignments: Number(store.db.prepare("SELECT COUNT(*) AS count FROM assignments WHERE ticket_id=?").get(ticket.id).count), checks: store.listCheckRuns(ticket.id).length, repairAttempts: store.listRepairAttempts(ticket.id).length, repairWrites };
    if (mode === "progress") {
      assert.equal(before.state, "BUDGET_EXHAUSTED", JSON.stringify(store.listEvents(ticket.id)));
      assert.deepEqual([before.assignments, before.checks, before.repairAttempts, before.repairWrites], [6, 6, 6, 5]);
      assert.equal(store.getUsage(ticket.id).repairRounds, 5);
      assert.equal(repairPrompts.length, 5);
    } else {
      assert.equal(before.state, "FAILED", JSON.stringify(store.listEvents(ticket.id)));
      assert.deepEqual([before.assignments, before.checks, before.repairAttempts, before.repairWrites], [2, 2, 2, 0]);
      assert.match(store.getTask(ticket.id).failureReason, /without progress/);
      assert.equal(repairPrompts.length, 1);
    }
    assert.deepEqual(after, before, "terminal Ticket must not start another modification or verification");
    return { ticketId: ticket.id, before, after, repairRounds: store.getUsage(ticket.id).repairRounds, repairPromptRounds: repairPrompts.map((prompt) => prompt.instruction), finalState: after.state };
  } finally {
    store.close();
  }
}

mkdirSync(outputDir, { recursive: true });
const results = [];
for (const [id, mode] of [["A24", "progress"], ["A26", "no-progress"]]) {
  const startedAt = new Date().toISOString();
  try {
    results.push({ id, status: "PASS", startedAt, endedAt: new Date().toISOString(), detail: await runCase(mode) });
  } catch (error) {
    results.push({ id, status: "FAIL", startedAt, endedAt: new Date().toISOString(), detail: { error: error instanceof Error ? error.message : String(error) } });
  }
}
const evidence = { schemaVersion: "0.1", collectedAt: new Date().toISOString(), productRoot, evidenceKind: "scheduler_delivery_integration_fixture", simulated: true, modelExecuted: false, matrix: results.map(({ id, status }) => ({ id, status })), results };
const evidencePath = path.join(outputDir, "repair-acceptance.json");
writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
writeFileSync(`${evidencePath}.sha256`, `${createHash("sha256").update(readFileSync(evidencePath)).digest("hex")}\n`);
console.log(JSON.stringify(evidence, null, 2));
if (results.some((result) => result.status === "FAIL")) process.exitCode = 1;
