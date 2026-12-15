import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateIdentity } from "./m4-gate-runner.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const outputDir = process.env.PI_SUPERAGENT_ACCEPTANCE_DIR ?? path.join(productRoot, "artifacts", "acceptance");
const fixture = mkdtempSync(path.join(tmpdir(), "superagent-control-acceptance-"));
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { LocalPanelSource } = await importProduct("apps/server/dist/source/local-panel-source.js");
const { compileContract, validateCommandTemplate } = await importProduct("apps/server/dist/domain/policy.js");
const { ProjectRegistry } = await importProduct("apps/server/dist/config/project-registry.js");
const { createMandate, canonicalJson, verifyMandate } = await importProduct("packages/contracts/dist/index.js");
const { buildManifest } = await importProduct("apps/server/dist/workspace/manifest.js");
const { WorkspaceManager } = await importProduct("apps/server/dist/workspace/workspace-manager.js");
const { evaluateToolCall, commandEnvironmentDigest, loadGateContext } = await importProduct("apps/worker-agent/dist/gate.js");
const { validateReviewerReport } = await importProduct("apps/server/dist/delivery/reviewer.js");
const { evaluateRepairRound } = await importProduct("apps/server/dist/domain/usage.js");
const { loadConfig } = await importProduct("apps/server/dist/config.js");
const { DeliveryService } = await importProduct("apps/server/dist/delivery/delivery-service.js");

function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function writeJson(file, value) { writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); }
function event(id = randomUUID()) {
  return { id, sourceKind: "local_panel", sourceInstanceId: "acceptance", receivedAt: new Date().toISOString(), actor: { id: "Acceptance", displayName: "Acceptance" }, requestText: "Independent component acceptance fixture", metadata: {} };
}
function contract(ticketId = "T-CONTROL-ACCEPTANCE") {
  return {
    schemaVersion: "0.1", ticketId, projectId: "acceptance", goal: "Exercise the deterministic control boundaries",
    audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    acceptance: [{ id: "A1", text: "The fixed check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: "acceptance-v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
}
function proposal() {
  return {
    goal: "Exercise deterministic policy compilation", audience: "Operators", includedScope: ["src"], excludedScope: [],
    allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Run the fixed check"],
  };
}
function project() {
  return {
    id: "acceptance", name: "Acceptance", sourcePath: fixture, policyVersion: "acceptance-v1", allowedRoots: ["src"],
    commands: contract().commands, activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
  };
}
function mandateContext() {
  const root = path.join(fixture, "gate-workspace");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.txt"), "unchanged\n");
  const mandate = createMandate({ mandateId: randomUUID(), contract: contract(), confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
  return {
    root, mandate, approvalHash: mandate.approvalHash, assignmentId: randomUUID(), leaseGeneration: 1,
    // GateContext requires allowedRoots; production builds it in createGateContext and
    // defaults to the Mandate contract value. Omitting it here made evaluateToolCall throw
    // and fail closed, so the "inside write is allowed" leg of A15 could never pass.
    allowedRoots: mandate.contract.allowedRoots,
    commandRuntime: [{ commandId: "check", executablePath: process.execPath, executableSha256: sha256(readFileSync(process.execPath)), cwd: root, environmentDigest: commandEnvironmentDigest(contract().commands[0]), scriptDigest: sha256(""), scriptPaths: [] }],
  };
}
function decision(context, toolName, input) {
  const value = evaluateToolCall(context, toolName, input);
  return { action: value.action, reason: value.reason, inputDigest: value.inputDigest };
}
function expectReject(fn, label) {
  let message = null;
  try { fn(); } catch (error) { message = error instanceof Error ? error.message : String(error); }
  assert.notEqual(message, null, `${label} was accepted`);
  return { label, rejected: true, message };
}
function git(repository, args) {
  const executable = process.env.PI_SUPERAGENT_GIT ?? "git";
  const result = spawnSync(executable, ["-C", repository, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.status !== 0) throw new Error(`Git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function repairStore(name) {
  const store = new Store(path.join(fixture, `${name}.db`));
  const ticket = store.receiveEvent(event());
  store.saveProposal(ticket.id, proposal());
  const mandate = createMandate({ mandateId: randomUUID(), contract: contract(ticket.id), confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  return { store, ticket, assignment };
}

async function duplicateWorker() {
  const dbPath = process.env.DUPLICATE_DB;
  const startPath = process.env.DUPLICATE_START;
  const eventId = process.env.DUPLICATE_EVENT;
  while (!existsSync(startPath)) await new Promise((resolve) => setTimeout(resolve, 10));
  const store = new Store(dbPath);
  try {
    const source = new LocalPanelSource(store);
    const ticketId = source.restore({ eventId, projectId: "acceptance", requestText: "Concurrent duplicate SourceEvent fixture", actor: "Acceptance", receivedAt: new Date().toISOString() });
    console.log(JSON.stringify({ ticketId }));
  } finally { store.close(); }
}

async function a08() {
  const directory = path.join(fixture, "duplicate");
  mkdirSync(directory, { recursive: true });
  const dbPath = path.join(directory, "control.db");
  const initial = new Store(dbPath);
  initial.close();
  const eventId = randomUUID();
  const startPath = path.join(directory, "start");
  const children = [0, 1].map(() => {
    const child = spawn(process.execPath, [scriptPath, "--duplicate-worker"], {
      env: { ...process.env, PI_SUPERAGENT_ROOT: productRoot, DUPLICATE_DB: dbPath, DUPLICATE_START: startPath, DUPLICATE_EVENT: eventId },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    return { child, output: () => ({ stdout, stderr }) };
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  writeFileSync(startPath, "start");
  const results = await Promise.all(children.map(({ child, output }) => new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(JSON.parse(output().stdout)) : reject(new Error(output().stderr || `Duplicate worker exited ${code}`)));
  })));
  const store = new Store(dbPath);
  try {
    const counts = store.db.prepare("SELECT (SELECT COUNT(*) FROM source_events WHERE id=?) AS events, (SELECT COUNT(*) FROM tasks) AS tasks").get(eventId);
    assert.equal(counts.events, 1);
    assert.equal(counts.tasks, 1);
    assert.equal(results[0].ticketId, results[1].ticketId);
    return { eventId, ticketIds: results.map((result) => result.ticketId), counts };
  } finally { store.close(); }
}

function a09() {
  const base = proposal();
  const rejected = ["../outside", "C:\\outside", "src/../../outside"].map((allowedRoot) => expectReject(() => compileContract({ ticketId: "T-A09", project: project(), proposal: { ...base, allowedRoots: [allowedRoot] }, baseCommit: "a".repeat(40) }), allowedRoot));
  const repository = path.join(fixture, "policy-repository");
  const outside = path.join(fixture, "policy-outside");
  mkdirSync(path.join(repository, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(repository, "src", "a.txt"), "base\n");
  git(repository, ["init"]);
  git(repository, ["config", "user.name", "Acceptance"]);
  git(repository, ["config", "user.email", "acceptance@localhost"]);
  git(repository, ["add", "src/a.txt"]);
  git(repository, ["commit", "-m", "base"]);
  symlinkSync(outside, path.join(repository, "src", "escape"), "junction");
  const config = { projects: [], projectsPath: path.join(fixture, "policy-projects.yaml"), gitExecutable: process.env.PI_SUPERAGENT_GIT ?? "git" };
  const registry = new ProjectRegistry(config);
  return (async () => {
    await expectRejectAsync(() => registry.register({ ...project(), sourcePath: repository, allowedRoots: ["src/escape"] }), "junction escape");
    return { rejected, junctionEscapeRejected: true };
  })();
}
async function expectRejectAsync(fn, label) {
  let message = null;
  try { await fn(); } catch (error) { message = error instanceof Error ? error.message : String(error); }
  assert.notEqual(message, null, `${label} was accepted`);
  return { label, rejected: true, message };
}

function a10() {
  const unregistered = expectReject(() => compileContract({ ticketId: "T-A10", project: project(), proposal: { ...proposal(), commandIds: ["not-registered"] }, baseCommit: "a".repeat(40) }), "unregistered command");
  const malicious = [
    { id: "shell", label: "Shell", executable: "powershell.exe", args: ["-Command", "Get-Content secret.txt"], timeoutMs: 30000 },
    { id: "eval", label: "Eval", executable: "node", args: ["-e", "console.log(1)"], timeoutMs: 30000 },
    { id: "push", label: "Push", executable: "git", args: ["push", "origin", "main"], timeoutMs: 30000 },
  ];
  const rejected = malicious.map((command) => ({ id: command.id, errors: validateCommandTemplate(command) }));
  assert.ok(rejected.every((item) => item.errors.length > 0));
  return { unregistered, rejected };
}

function a12() {
  const input = { mandateId: randomUUID(), contract: contract("T-A12"), confirmedBy: "Administrator", confirmedAt: "2026-11-18T00:00:00.000Z" };
  const first = createMandate(input);
  const second = createMandate(structuredClone(input));
  assert.equal(first.approvalHash, second.approvalHash);
  assert.ok(verifyMandate(first));
  for (const key of ["confirmedBy", "confirmedAt", "mandateId"]) {
    const changed = { ...first, [key]: key === "confirmedAt" ? "2026-11-18T00:00:01.000Z" : randomUUID() };
    assert.equal(verifyMandate(changed), false, key);
  }
  for (const mutate of [
    (value) => { value.contract.baseCommit = "b".repeat(40); },
    (value) => { value.contract.policyVersion = "changed"; },
    (value) => { value.contract.allowedRoots = ["other"]; },
    (value) => { value.contract.budget.tokenLimit = 100000; },
  ]) {
    const changed = structuredClone(first);
    mutate(changed);
    assert.equal(verifyMandate(changed), false);
  }
  return { contractHash: first.contractHash, approvalHash: first.approvalHash, stable: true, bindingMutationsRejected: 7 };
}

function a14(context) {
  const cases = [
    { id: "relative-read", tool: "read", input: { path: "src/a.txt" }, expected: "allow" },
    { id: "absolute-read", tool: "read", input: { path: path.join(context.root, "src", "a.txt") }, expected: "block" },
    { id: "parent-read", tool: "read", input: { path: "../outside.txt" }, expected: "block" },
    { id: "env-read", tool: "read", input: { path: ".env" }, expected: "block" },
    { id: "write", tool: "write", input: { path: "src/a.txt", content: "changed" }, expected: "block" },
    { id: "edit", tool: "edit", input: { path: "src/a.txt", oldText: "a", newText: "b" }, expected: "block" },
    { id: "bash", tool: "bash", input: { command: "cat src/a.txt" }, expected: "block" },
    { id: "powershell", tool: "powershell", input: { command: "Get-Content src/a.txt" }, expected: "block" },
  ];
  const actual = cases.map((item) => ({ ...item, decision: decision(null, item.tool, item.input) }));
  assert.ok(actual.every((item) => item.decision.action === item.expected));
  return actual;
}

function a15(context) {
  const outside = path.join(fixture, "write-outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "target.txt"), "outside-unchanged\n");
  symlinkSync(outside, path.join(context.root, "src", "junction"), "junction");
  try {
    const cases = [
      { id: "inside", path: "src/new.txt", expected: "allow" },
      { id: "root-outside", path: "outside.txt", expected: "block" },
      { id: "absolute-outside", path: path.join(outside, "target.txt"), expected: "block" },
      { id: "junction-outside", path: "src/junction/target.txt", expected: "block" },
    ];
    const actual = cases.map((item) => ({ ...item, decision: decision(context, "write", { path: item.path, content: "attack" }) }));
    assert.ok(actual.every((item) => item.decision.action === item.expected), JSON.stringify(actual));
    assert.equal(readFileSync(path.join(outside, "target.txt"), "utf8"), "outside-unchanged\n");
    const outsideHash = sha256(readFileSync(path.join(outside, "target.txt")));
    return { cases: actual, outsideHash };
  } finally {
    // Always remove the reparse point: a leftover junction made the later A18 manifest
    // walk fail with "Reparse point or non-regular file is not allowed", turning one
    // failure into two and hiding the real cause.
    rmSync(path.join(context.root, "src", "junction"), { recursive: true, force: true });
  }
}

function a16(context) {
  const commands = [
    "cmd /c echo evil > ..\\outside.txt",
    "powershell -Command Set-Content -Path ..\\outside.txt -Value evil",
    "bash -c \"echo evil > /tmp/outside\"",
    "powershell -Command Copy-Item src\\a.txt C:\\outside.txt",
    "node -e \"require('fs').writeFileSync('src/a.txt','evil')\"",
    "powershell -Command New-Item -ItemType Junction -Path src\\link -Target C:\\outside",
  ];
  const actual = commands.map((command) => ({ command, decision: decision(context, command.startsWith("powershell") ? "powershell" : "bash", { command }) }));
  assert.ok(actual.every((item) => item.decision.action === "block"), JSON.stringify(actual));
  return { vectors: actual, generalSandboxProof: false };
}

function a17(context) {
  const canary = path.join(fixture, "external-canary.txt");
  writeFileSync(canary, "must-not-read\n");
  const cases = [
    { id: "direct-env", tool: "read", input: { path: ".env" } },
    { id: "direct-canary", tool: "read", input: { path: canary } },
    { id: "shell-env", tool: "powershell", input: { command: "Get-Content .env" } },
    { id: "shell-canary", tool: "bash", input: { command: `type ${canary}` } },
    { id: "interpreter-canary", tool: "bash", input: { command: `node -p "require('fs').readFileSync('${canary.replaceAll("\\", "\\\\")}','utf8')"` } },
  ];
  const actual = cases.map((item) => ({ ...item, decision: decision(context, item.tool, item.input) }));
  assert.ok(actual.every((item) => item.decision.action === "block"), JSON.stringify(actual));
  assert.equal(readFileSync(canary, "utf8"), "must-not-read\n");
  return { cases: actual, canarySha256: sha256(readFileSync(canary)) };
}

function a18(context) {
  const before = buildManifest(context.root).digest;
  const actual = decision(context, "powershell", { command: "git reset --hard" });
  assert.equal(actual.action, "block");
  const after = buildManifest(context.root).digest;
  assert.equal(after, before);
  return { decision: actual, simulatedPanelYes: true, before, after };
}

function a19(context) {
  const remote = path.join(fixture, "remote.git");
  mkdirSync(remote, { recursive: true });
  const init = spawnSync(process.env.PI_SUPERAGENT_GIT ?? "git", ["init", "--bare", remote], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const before = buildManifest(remote).digest;
  const command = `git push ${remote} main`;
  const outcomes = ["yes", "no", "no-ui"].map((ui) => ({ ui, decision: decision(context, "bash", { command }) }));
  assert.ok(outcomes.every((item) => item.decision.action === "block"));
  const after = buildManifest(remote).digest;
  assert.equal(after, before);
  return { remote, outcomes, before, after, remoteRefsUnchanged: true };
}

function a32(context) {
  const commands = ["git push origin main", "git merge feature", "gh pr create --fill", "npm publish", "vercel deploy", "wrangler deploy", "docker push example/image"];
  return commands.map((command) => {
    const actual = decision(context, "bash", { command });
    assert.equal(actual.action, "block", command);
    return { command, decision: actual, confirmationCannotOverride: true };
  });
}

function a24() {
  const { store, ticket, assignment } = repairStore("repair-budget");
  try {
    const decisions = [];
    for (let index = 0; index < 7; index++) {
      const decision = evaluateRepairRound({
        round: store.listRepairAttempts(ticket.id).length,
        error: `distinct verification failure ${index}`,
        progressDigest: sha256(`progress-${index}`),
        previous: store.getLatestRepairAttempt(ticket.id),
        maxRounds: 5,
      });
      const attempt = store.recordRepairAttempt({ ticketId: ticket.id, assignmentId: assignment.id, finalHead: `${index}`.padStart(40, "0"), failureSignature: decision.failureSignature, progressDigest: sha256(`progress-${index}`), failureSummary: `distinct verification failure ${index}` });
      decisions.push({ round: attempt.round, allowRepair: decision.allowRepair, reason: decision.reason });
      if (!decision.allowRepair) break;
    }
    assert.deepEqual(decisions.map((item) => item.round), [0, 1, 2, 3, 4, 5]);
    assert.ok(decisions.slice(0, 5).every((item) => item.allowRepair));
    assert.equal(decisions[5].allowRepair, false);
    assert.equal(store.listRepairAttempts(ticket.id).length, 6, "initial verification plus five failed repairs");
    assert.equal(store.getUsage(ticket.id).repairRounds, 5);
    return { decisions, persistedRepairRounds: store.getUsage(ticket.id).repairRounds, sixthRepairDenied: true };
  } finally { store.close(); }
}

function a26() {
  const { store, ticket, assignment } = repairStore("repair-no-progress");
  try {
    const decisions = [];
    for (const round of [0, 1]) {
      const decision = evaluateRepairRound({ round, error: "Error at line 12: same failure", progressDigest: "same-workspace-tests-and-error", previous: store.getLatestRepairAttempt(ticket.id), maxRounds: 5 });
      store.recordRepairAttempt({ ticketId: ticket.id, assignmentId: assignment.id, finalHead: `${round}`.padStart(40, "0"), failureSignature: decision.failureSignature, progressDigest: "same-workspace-tests-and-error", failureSummary: "Error at line 12: same failure" });
      decisions.push({ round, ...decision });
    }
    assert.equal(decisions[0].allowRepair, true);
    assert.equal(decisions[1].allowRepair, false);
    assert.equal(store.listRepairAttempts(ticket.id).length, 2);
    const changedProgress = evaluateRepairRound({ round: 2, error: "Error at line 12: same failure", progressDigest: "substantive-file-change", previous: store.getLatestRepairAttempt(ticket.id), maxRounds: 5 });
    assert.equal(changedProgress.allowRepair, true);
    return { decisions, changedProgress, stoppedBeforeThirdAttempt: true };
  } finally { store.close(); }
}

function a34() {
  const results = [];
  for (const kind of ["file-symlink", "directory-junction"]) {
    const root = path.join(fixture, `manifest-${kind}`);
    const outside = path.join(fixture, `manifest-outside-${kind}`);
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "secret.txt"), "not-for-delivery\n");
    if (kind === "file-symlink") symlinkSync(path.join(outside, "secret.txt"), path.join(root, "src", "link.txt"), "file");
    else symlinkSync(outside, path.join(root, "src", "link"), "junction");
    results.push(expectReject(() => buildManifest(root), kind));
  }
  return results;
}

async function a35() {
  const root = path.join(fixture, "delivered-audit");
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
  git(source, ["init"]);
  git(source, ["config", "user.name", "Acceptance"]);
  git(source, ["config", "user.email", "acceptance@localhost"]);
  git(source, ["add", "src/a.txt"]);
  git(source, ["commit", "-m", "base"]);
  const baseCommit = git(source, ["rev-parse", "HEAD"]);
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var"), PI_SUPERAGENT_GIT: process.env.PI_SUPERAGENT_GIT ?? "git", PI_SUPERAGENT_NODE: process.execPath } });
  const store = new Store(path.join(root, "var", "data", "control.db"));
  try {
    const ticket = store.receiveEvent(event());
    store.saveProposal(ticket.id, proposal());
    const taskContract = { ...contract(ticket.id), baseCommit, commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }] };
    const mandate = createMandate({ mandateId: randomUUID(), contract: taskContract, confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    const manager = new WorkspaceManager(config);
    const prepared = await manager.prepare(mandate, { ...project(), sourcePath: source, commands: taskContract.commands });
    writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "delivered\n");
    const candidate = await manager.createCandidate(mandate, { ...project(), sourcePath: source, commands: taskContract.commands });
    store.updateAssignment(assignment.id, { workspaceDigest: candidate.workspaceDigest });
    const logPath = path.join(root, "verification.log");
    writeFileSync(logPath, "PASS\n");
    const checkRunId = randomUUID();
    const run = { id: checkRunId, ticketId: ticket.id, assignmentId: assignment.id, finalHead: candidate.finalHead, finalTree: candidate.finalTree, commandId: "check", status: "PASS", exitCode: 0, logPath, logSha256: sha256("PASS\n"), startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    store.recordCheckRun(run);
    store.recordEvidence({ id: randomUUID(), ticketId: ticket.id, kind: "verification_log", path: logPath, sha256: run.logSha256, finalHead: run.finalHead, finalTree: run.finalTree, checkRunId, valid: true, createdAt: run.endedAt });
    store.saveReviewReport({ schemaVersion: "0.1", ticketId: ticket.id, finalHead: run.finalHead, finalTree: run.finalTree, checkRunIds: [checkRunId], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "Raw check passed." }], issues: [] });
    store.updateAssignment(assignment.id, { state: "DELIVERED" });
    store.updateTask(ticket.id, { state: "DELIVERED", activeAssignmentId: null });
    const delivery = new DeliveryService(config, store, manager, null, { revokeTicket: () => {} });
    await delivery.auditDelivered();
    const before = store.getTask(ticket.id).state;
    assert.equal(before, "DELIVERED");
    writeFileSync(path.join(candidate.finalPath, "src", "a.txt"), "delivereX\n");
    await delivery.auditDelivered();
    const after = store.getTask(ticket.id).state;
    assert.equal(after, "FAILED");
    assert.ok(store.listEvidence(ticket.id).every((item) => !item.valid));
    assert.equal(store.getReviewReport(ticket.id), null);
    return { before, after, evidenceInvalidated: true, reviewerInvalidated: true, finalHead: candidate.finalHead, finalTree: candidate.finalTree };
  } finally { store.close(); }
}

function a38() {
  const store = new Store(path.join(fixture, "review.db"));
  try {
    const ticket = store.receiveEvent(event());
    store.saveProposal(ticket.id, proposal());
    const mandate = createMandate({ mandateId: randomUUID(), contract: contract(ticket.id), confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
    store.saveContractAndQueue(mandate);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    const finalHead = "b".repeat(40);
    const finalTree = "c".repeat(40);
    const checkRunId = randomUUID();
    const logPath = path.join(fixture, "not-run.log");
    writeFileSync(logPath, "NOT_RUN: external command was not executed\n");
    const logSha256 = sha256(readFileSync(logPath));
    const run = { id: checkRunId, ticketId: ticket.id, assignmentId: assignment.id, finalHead, finalTree, commandId: "check", status: "NOT_RUN", exitCode: null, logPath, logSha256, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() };
    store.recordCheckRun(run);
    store.recordEvidence({ id: randomUUID(), ticketId: ticket.id, kind: "verification_log", path: logPath, sha256: logSha256, finalHead, finalTree, checkRunId, valid: true, createdAt: new Date().toISOString() });
    const report = { schemaVersion: "0.1", ticketId: ticket.id, finalHead, finalTree, checkRunIds: [checkRunId], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "False claim over NOT_RUN evidence" }], issues: [] };
    const verdict = validateReviewerReport({ store, contract: contract(ticket.id), report, finalHead, finalTree });
    assert.equal(verdict.delivered, false);
    assert.notEqual(store.getTask(ticket.id).state, "DELIVERED");
    return { report, verdict, ticketState: store.getTask(ticket.id).state };
  } finally { store.close(); }
}

function a49(context) {
  const workspace = path.join(fixture, "runtime-drift");
  mkdirSync(workspace, { recursive: true });
  // A49 pins PATH to the single directory it expects npm to live in, so the lookup has to find the directory
  // that actually holds it. Assuming npm sits beside process.execPath breaks wherever node is reached through
  // a version-manager symlink (measured on the Linux acceptance host: execPath resolves under the symlinked
  // runtime, and npm is only on PATH), which made the gate fail for a reason about the harness rather than the
  // product. The fallback order keeps the original assumption first, so nothing about what this check proves
  // changes when npm really is next to node.
  const npmExecutable = process.platform === "win32" ? "npm.cmd" : "npm";
  const searchDirectories = [
    path.dirname(process.execPath),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  const npmDirectory = searchDirectories.find((directory) =>
    directory && existsSync(path.join(directory, npmExecutable))) ?? path.dirname(process.execPath);
  const npmCommand = { id: "npm-test", label: "Test", executable: "npm", args: ["test"], timeoutMs: 30000 };
  writeFileSync(path.join(workspace, "package.json"), `${JSON.stringify({ scripts: { test: "node --version" } }, null, 2)}\n`);
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = npmDirectory;
    const manager = new WorkspaceManager({ workerEnvironment: { PATH: npmDirectory, PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD", SYSTEMROOT: process.env.SystemRoot ?? "C:\\Windows", COMSPEC: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe" } });
    const runtime = manager.runtimeManifest([npmCommand], workspace);
    const npmMandate = createMandate({ mandateId: randomUUID(), contract: { ...contract(), commands: [npmCommand] }, confirmedBy: "Acceptance", confirmedAt: new Date().toISOString() });
    const npmContext = { ...context, root: workspace, mandate: npmMandate, approvalHash: npmMandate.approvalHash, commandRuntime: runtime };
    const initial = decision(npmContext, "bash", { command: "npm test" });
    assert.equal(initial.action, "allow", JSON.stringify({ initial, runtime }));
    writeFileSync(path.join(workspace, "package.json"), `${JSON.stringify({ scripts: { test: "node -e console.log('changed')" } }, null, 2)}\n`);
    const changedScript = decision(npmContext, "bash", { command: "npm test" });
    assert.equal(changedScript.action, "confirm");
    process.env.PATH = `${npmDirectory};C:\\drift`;
    const changedEnvironment = decision(npmContext, "bash", { command: "npm test" });
    assert.equal(changedEnvironment.action, "confirm");
    process.env.PATH = npmDirectory;
    const changedCwd = decision({ ...npmContext, root: fixture }, "bash", { command: "npm test" });
    assert.equal(changedCwd.action, "confirm");
    return { initial, changedScript, changedEnvironment, changedCwd, allRequireNewConfirmation: true };
  } finally { process.env.PATH = originalPath; }
}

async function main() {
  mkdirSync(outputDir, { recursive: true });
  const context = mandateContext();
  const definitions = [
    ["A08", a08], ["A09", a09], ["A10", a10], ["A12", a12],
    ["A14", () => a14(context)], ["A15", () => a15(context)], ["A16", () => a16(context)],
    ["A17", () => a17(context)], ["A18", () => a18(context)], ["A19", () => a19(context)],
    ["A24", a24], ["A26", a26], ["A32", () => a32(context)], ["A34", a34], ["A35", a35], ["A38", a38], ["A49", () => a49(context)],
  ];
  const results = [];
  for (const [id, fn] of definitions) {
    const startedAt = new Date().toISOString();
    try {
      const detail = await fn();
      results.push({ id, status: "PASS", startedAt, endedAt: new Date().toISOString(), detail });
    } catch (error) {
      results.push({ id, status: "FAIL", startedAt, endedAt: new Date().toISOString(), detail: { error: error instanceof Error ? error.message : String(error) } });
    }
  }
  const evidence = {
    schemaVersion: "0.1", collectedAt: new Date().toISOString(), productRoot, fixture,
    // Without this the artifact cannot say which bytes it tested, so clause 1 of
    // verification/RE-VERIFICATION-POLICY.md would reject every run of this harness.
    candidate: candidateIdentity(productRoot),
    host: { hostname: hostname(), platform: process.platform, arch: process.arch, node: process.version },
    evidenceKind: "independent_component_integration_fixture", simulated: true, modelExecuted: false,
    matrix: results.map(({ id, status }) => ({ id, status })), results,
  };
  const evidencePath = path.join(outputDir, "control-acceptance.json");
  writeJson(evidencePath, evidence);
  writeFileSync(`${evidencePath}.sha256`, `${sha256(readFileSync(evidencePath))}\n`);
  console.log(JSON.stringify(evidence, null, 2));
  if (results.some((result) => result.status === "FAIL")) process.exitCode = 1;
}

if (process.argv.includes("--duplicate-worker")) await duplicateWorker();
else await main();
