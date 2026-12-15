#!/usr/bin/env node
// Gates S49 and S50, exercised for real instead of asserted false.
//
// The previous driver carried `dependency("Panel machine and job view", false, ...)`: a hardcoded false, so the
// gate could never be satisfied no matter what the Panel grew, and it would still have reported NOT_RUN after the
// surfaces were built. That is the same shape of defect as a check that exits 0 while asserting nothing, only
// inverted - it can never exit non-zero either, it just guarantees a permanent NOT_RUN.
//
// This driver starts an isolated ControlPlane on loopback under its own home and exercises the Panel the way the
// operator's browser would: login, read the machine and slot view, read the Agent/Job tree, then act on an
// incident through the audited route and confirm the event landed. No model call is needed, and no pre-existing
// port, database or deployment is touched.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMandate } from "../packages/contracts/dist/index.js";
import { runDirectory } from "./harness-env.mjs";
import { printGate, runGate } from "./m4-gate-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const productRoot = path.resolve(here, "..");
// One gate per process. Running both against a single plane made the evidence wrong in two ways at once: the
// AgentNode S49 seeds to prove "a slot reads as occupied" then made S50's "no slot is falsely busy" fail, and the
// store refused a second Assignment on the same slot outright. A fresh plane per gate is also the only way each
// sealed artifact can describe the state it claims.
const gate = process.argv[2] === "S50" ? "S50" : "S49";
const panelPort = Number(process.env.PI_SUPERAGENT_S49_PORT ?? (gate === "S49" ? "4391" : "4401"));
const brokerPort = panelPort + 1;
const runRoot = runDirectory({
  env: process.env,
  label: gate,
  variable: "PI_SUPERAGENT_S49_RUN_DIR",
  fallback: () => path.join(tmpdir(), `psa-${gate.toLowerCase()}`, `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`),
});

const children = [];
let cookie = "";
let csrf = "";
let baseUrl = "";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(label, probe, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch { /* not yet */ }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function call(method, url, body) {
  const headers = { origin: baseUrl, host: `127.0.0.1:${panelPort}`, "x-superagent-protocol": "0.2" };
  if (cookie) headers.cookie = cookie;
  // content-type is required for Fastify to parse the JSON body at all; omitting it made every POST answer 400,
  // and the failure then cascaded into a SQLite bind error on an undefined ticket id.
  if (method !== "GET") { headers["x-csrf-token"] = csrf; headers["content-type"] = "application/json"; }
  const response = await fetch(`${baseUrl}${url}`, {
    method, headers, signal: AbortSignal.timeout(20_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 200) }; }
  return { status: response.status, json, headers: response.headers };
}

const controlHome = path.join(runRoot, "control-home");
let planeReady = false;
let planeFailure = "";
// Module level because the gate reason needs it even when startPlane threw before returning.
let panelError = "";

/** Starts the isolated plane once and logs in. Idempotent, because both gates share one plane. */
async function startPlane() {
  mkdirSync(runRoot, { recursive: true });
  const workerHome = path.join(runRoot, "worker-home");
  const sourcePath = path.join(runRoot, "source");
  const socketPath = path.join(runRoot, "panel.sock");
  const projectsPath = path.join(runRoot, "projects.yaml");
  mkdirSync(path.join(sourcePath, "src"), { recursive: true });
  mkdirSync(path.join(workerHome, "agent"), { recursive: true });
  // The ControlPlane reads this file at boot and exits without it. These gates issue no model call, so the
  // content is a self-describing placeholder rather than a borrowed secret: it can never be mistaken for a
  // live credential in an artifact, and the broker would reject it the moment anything tried to use it.
  mkdirSync(path.join(controlHome, "control", "agent"), { recursive: true });
  writeFileSync(path.join(controlHome, "control", "agent", "auth.json"),
    JSON.stringify({ upstream: { type: "api_key", key: "NOT-A-REAL-CREDENTIAL-panel-surface-probe" } }), { mode: 0o600 });
  writeFileSync(path.join(sourcePath, "src", "calc.js"), "export function add(a, b) { return a + b; }\n");
  // Conditional so a retry over the same run directory cannot fail on "nothing to commit", and so a repo left
  // half-made by a previous attempt is completed rather than re-initialised.
  if (!existsSync(path.join(sourcePath, ".git"))) {
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: sourcePath });
  }
  execFileSync("git", ["config", "user.name", "S49 Fixture"], { cwd: sourcePath });
  execFileSync("git", ["config", "user.email", "s49@localhost"], { cwd: sourcePath });
  if (execFileSync("git", ["status", "--porcelain"], { cwd: sourcePath, encoding: "utf8" }).trim()) {
    execFileSync("git", ["add", "src/calc.js"], { cwd: sourcePath });
    execFileSync("git", ["commit", "-m", "fixture"], { cwd: sourcePath });
  }
  writeFileSync(projectsPath, [
    "schemaVersion: \"0.1\"", "projects:", "- id: s49-demo", "  name: S49 Demo",
    `  sourcePath: ${JSON.stringify(sourcePath)}`, "  policyVersion: s49-v1", "  allowedRoots: [\"src\"]",
    "  commands:", "  - id: node-test", "    label: Node tests", `    executable: ${JSON.stringify(process.execPath)}`,
    // tokenLimit is validated to exactly the budget-policy value. The first draft set 50000 and the plane
    // refused to boot at all, which surfaced only as "timed out waiting for Panel health".
    "    args: [\"--test\"]", "    timeoutMs: 60000", "  activeMinutes: 10", "  repairRounds: 1", "  tokenLimit: 200000", "",
  ].join("\n"), { mode: 0o600 });

  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    PI_SUPERAGENT_HOME: controlHome, PI_SUPERAGENT_PROJECTS: projectsPath,
    PI_SUPERAGENT_PORT: String(panelPort), PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_WORKER_PIPE: socketPath, PI_SUPERAGENT_WORKER_SLOTS: "2",
    PI_SUPERAGENT_WORKER_HOME: workerHome, PI_SUPERAGENT_ROOT: productRoot,
    PI_SUPERAGENT_SIMULATED: "1", PI_SUPERAGENT_NODE: process.execPath,
  };
  baseUrl = `http://127.0.0.1:${panelPort}`;
  const panel = spawn(process.execPath, [path.join(productRoot, "apps/server/dist/index.js")],
    { cwd: productRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(panel);
  panel.stderr.on("data", (chunk) => { panelError = (panelError + chunk).slice(-4_000); });

  await waitFor("Panel health", async () => (await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => null))?.ok === true);
  const secret = readFileSync(path.join(controlHome, "control", "panel", "bootstrap.secret"), "utf8").trim();
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST", headers: { origin: baseUrl, host: `127.0.0.1:${panelPort}`, "content-type": "application/json" },
    body: JSON.stringify({ secret }), signal: AbortSignal.timeout(15_000),
  });
  if (loginResponse.status !== 200) {
    throw new Error(`Panel login failed with HTTP ${loginResponse.status}; stderr: ${panelError.slice(0, 400)}`);
  }
  cookie = String(loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
  csrf = (await loginResponse.json()).csrf;
  // The bootstrap credential is a file on disk this fixture created; it is removed as soon as the session exists.
  rmSync(path.join(controlHome, "control", "panel", "bootstrap.secret"), { force: true });
}

async function main({ check, dependency, summarize }) {
  if (process.platform === "win32") {
    // Ruling four: Windows acceptance work is frozen pending the real target machine, so the Windows half of
    // these gates is declared unmet rather than skipped or passed. The Linux half is what this driver proves.
    dependency("Windows acceptance target frozen", false,
      "S49/S50 Windows halves are frozen pending the real workstation machine; the Linux half is what this run proves");
    return {};
  }
  dependency("an isolated ControlPlane answers and the Panel login succeeds", planeReady,
    planeReady ? `logged in at ${baseUrl}` : (planeFailure || `plane did not come up; stderr: ${panelError.slice(0, 300)}`));
  if (!planeReady) return {};

  // S49: machines, slots and the Agent/Job tree, read live.
  // Opened once here because both the S49 tree seed and the S50 incident writes need it, and closed in the
  // finally block below.
  const { Store } = await import(`file://${path.join(productRoot, "apps/server/dist/store/store.js")}`);
  const store = new Store(path.join(controlHome, "data", "control.db"));
  const machines = await call("GET", "/api/machines");
  check("the Panel reports the machine the plane runs on and its loopback bind",
    machines.status === 200 && typeof machines.json?.local?.hostname === "string"
    && machines.json.local.boundHost === "127.0.0.1", JSON.stringify(machines.json?.local ?? {}).slice(0, 200));
  check("every configured Worker slot is listed and none is falsely busy",
    Array.isArray(machines.json?.slots) && machines.json.slots.length === 2
    && machines.json.slots.every((slot) => slot.busy === false), JSON.stringify(machines.json?.slots ?? []).slice(0, 240));
  check("the Panel says plainly whether remote machines are enrolled at all",
    machines.json?.daemonEnrolmentEnabled === false && Array.isArray(machines.json.daemons)
    && machines.json.daemons.length === 0, JSON.stringify({ enabled: machines.json?.daemonEnrolmentEnabled }).slice(0, 120));

  const created = await call("POST", "/api/tasks", { projectId: "s49-demo", requestText: "Show a live Agent and Job tree in the Panel surface" });
  const ticketId = created.json?.ticket?.id;
  check("a Ticket can be created through the same Panel API the browser uses", created.status === 202 && Boolean(ticketId),
    `${created.status} ${String(ticketId)}`);
  // Panel submission is checked as far as it goes without a model: POST must be accepted (202) and the Ticket
  // must appear in the read surface. Going further would need the Router to produce a proposal, which needs a
  // live credential - that is S02/S11 territory, not the Panel-surface claim S49 makes. Saying so here is the
  // honest version of not silently dropping the check.
  const listedTasks = await call("GET", "/api/tasks");
  check("the submitted Ticket appears in the Panel read surface",
    listedTasks.status === 200 && (listedTasks.json?.tasks ?? []).some((task) => task.id === ticketId),
    `count=${listedTasks.json?.tasks?.length ?? 0}`);

  // The live tree is S49's claim. S50 is about incidents, approvals and Outbox, so it must not seed an
  // AgentNode: doing so made the slot read as occupied and turned S50's own read into a failure of S49's fixture.
  if (gate === "S49") {
  const seed = store.receiveEvent({
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "s49-demo",
    receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Occupy a worker slot so the Panel tree has something live to show", metadata: {},
  });
  // saveContractAndQueue refuses a DRAFT Ticket: the store requires a compiled proposal and the
  // AWAITING_CONFIRMATION state first, which is exactly what the Router would have produced. Saving it directly
  // keeps this gate about the Panel surface rather than about routing.
  store.saveProposal(seed.id, {
    goal: "Hold a slot", audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commandIds: ["node-test"], acceptance: [{ id: "A1", text: "passes", required: true }],
    risks: [], ambiguities: [], steps: ["Run"],
  });
  const seededMandate = createMandate({
    mandateId: randomUUID(), ticketId: seed.id,
    contract: {
      schemaVersion: "0.1", ticketId: seed.id, projectId: "s49-demo", goal: "Hold a slot", audience: "Operators",
      includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
      commands: [{ id: "node-test", label: "t", executable: process.execPath, args: ["--test"], timeoutMs: 60_000 }],
      acceptance: [{ id: "A1", text: "passes", required: true }],
      baseCommit: "a".repeat(40), policyVersion: "s49-v1",
      budget: { activeMinutes: 10, repairRounds: 1, tokenLimit: 200_000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "unreachable-in-this-gate" }, remoteWrite: false, productionAccess: false,
    },
    confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(seededMandate);
  const seededAssignment = store.createAssignment(seed.id, seededMandate.mandateId, "worker-2");
  // createAssignment leaves the Ticket in PREPARING and the Assignment in PREPARING; the Job seed refuses that
  // with JOB_PARENT_NOT_ACTIVE. The dispatch path advances both once the worker is live (scheduler.ts:278-280),
  // so the seed follows the same order instead of inventing a shortcut: Ticket RUNNING, Assignment RUNNING,
  // root AgentNode RUNNING. active_assignment_id was set by createAssignment itself.
  store.updateTask(seed.id, { state: "RUNNING", failureReason: null });
  store.updateAssignment(seededAssignment.id, { state: "RUNNING" });
  const seededAgent = store.createAgentNode({
    ticketId: seed.id, parentAgentId: null, parentAssignmentId: seededAssignment.id, workerSlot: "worker-2",
    mode: "write", depth: 0, leaseGeneration: seededAssignment.leaseGeneration, goal: "Hold worker-2", allowedRoots: ["src"],
  });
  store.updateAgentNode(seededAgent.id, { state: "RUNNING" });
  store.createBackgroundJob({
    ticketId: seed.id, agentNodeId: seededAgent.id, assignmentId: seededAssignment.id, workerSlot: "worker-2",
    commandId: "node-test", commandDigest: "d".repeat(64), logPath: path.join(runRoot, "job.log"),
    timeoutAt: new Date(Date.now() + 60_000).toISOString(),
  });

  const agents = await call("GET", "/api/agents");
  check("the Agent and Job tree is readable with live state",
    agents.status === 200 && (agents.json?.agents ?? []).some((agent) => agent.id === seededAgent.id && agent.state === "RUNNING")
    && (agents.json?.jobs ?? []).some((job) => job.agentNodeId === seededAgent.id),
    `agents=${agents.json?.agents?.length ?? 0} jobs=${agents.json?.jobs?.length ?? 0}`);
  const machinesAfter = await call("GET", "/api/machines");
  check("a live AgentNode shows its Worker slot as occupied",
    (machinesAfter.json?.slots ?? []).some((slot) => slot.slot === "worker-2" && slot.busy === true
      && slot.agentNodeId === seededAgent.id),
    JSON.stringify(machinesAfter.json?.slots ?? []).slice(0, 260));
  } else {
    const agents = await call("GET", "/api/agents");
    check("the Agent and Job tree endpoint is reachable for the operations view",
      agents.status === 200 && Array.isArray(agents.json?.agents) && Array.isArray(agents.json?.jobs),
      `agents=${agents.json?.agents?.length ?? 0} jobs=${agents.json?.jobs?.length ?? 0}`);
  }

  // S50: an incident must be visible and operable, with the action audited.
  try {
    const incident = store.createIncident({
      ticketId, kind: "STALL", severity: "high", summary: "S50 probe incident",
      safePaused: false, snapshotDigest: "c".repeat(64),
    });
    const listed = await call("GET", "/api/incidents?status=OPEN");
    check("the Panel lists the open incident", listed.status === 200
      && (listed.json?.incidents ?? []).some((entry) => entry.id === incident.id), String(listed.json?.incidents?.length ?? 0));

    const acknowledged = await call("POST", `/api/incidents/${incident.id}/acknowledge`, {});
    check("acknowledging an incident from the Panel succeeds and changes its status",
      acknowledged.status === 200 && acknowledged.json?.incident?.status === "ACKNOWLEDGED", String(acknowledged.status));

    const events = (await call("GET", `/api/tasks/${ticketId}/events`)).json?.events ?? [];
    const audit = events.filter((entry) => entry.type === "incident_acknowledged");
    check("the acknowledgement is audited exactly once on the Ticket timeline", audit.length === 1
      && audit[0].data?.incidentId === incident.id, JSON.stringify(audit.map((entry) => entry.type)).slice(0, 200));

    const repeat = await call("POST", `/api/incidents/${incident.id}/acknowledge`, {});
    const afterEvents = (await call("GET", `/api/tasks/${ticketId}/events`)).json?.events ?? [];
    check("repeating the action does not forge a second decision",
      repeat.status === 200 && afterEvents.filter((entry) => entry.type === "incident_acknowledged").length === 1,
      String(afterEvents.filter((entry) => entry.type === "incident_acknowledged").length));

    const outbox = await call("GET", "/api/outbox");
    check("Outbox actions are reachable from the Panel with an empty-but-valid ledger",
      outbox.status === 200 && Array.isArray(outbox.json?.messages), String(outbox.json?.messages?.length ?? "none"));
    summarize({ panelPort, runRoot, slots: machines.json?.slots?.length ?? 0 });
  } finally {
    store.close();
  }
  return {};
}

// One isolated plane serves both gates; ensurePlane is idempotent so a second runGate call reuses it rather
// than colliding on the same loopback port.
async function ensurePlane() {
  if (planeReady) return;
  try {
    await startPlane();
    planeReady = true;
  } catch (error) {
    // Kept rather than swallowed: a gate that cannot start its plane must say why in its own reason field.
    planeFailure = error instanceof Error ? error.message : String(error);
  }
}

const CLAIMS = {
  S49: "The Panel shows the machine, Agent and Job tree with live state.",
  S50: "Incidents, approvals and Outbox actions are operable from the Panel with full audit.",
};
try {
  const result = await runGate(gate, CLAIMS[gate], async (context) => { await ensurePlane(); return main(context); },
    { evidenceDir: process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR, filePrefix: "m5" });
  console.log(printGate(gate, result));
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
} finally {
  for (const child of children) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  if (process.env.PI_SUPERAGENT_S49_KEEP !== "1") rmSync(runRoot, { recursive: true, force: true });
}
