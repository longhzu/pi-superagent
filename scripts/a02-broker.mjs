import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const requiredPath = (name) => {
  const value = String(process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is required.`);
  return path.resolve(value);
};
const statePath = requiredPath("PI_SUPERAGENT_A02_BROKER_STATE");
const resultPath = requiredPath("PI_SUPERAGENT_A02_BROKER_RESULT");
const stopPath = requiredPath("PI_SUPERAGENT_A02_BROKER_STOP");
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "C:\\PiSuperAgent\\control\\agent\\auth.json";
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");
const { createMandate } = await importProduct("packages/contracts/dist/index.js");

const runId = randomUUID();
const workDir = path.dirname(statePath);
const auditFile = path.join(workDir, "model-usage.jsonl");
mkdirSync(workDir, { recursive: true });

function writeJson(filePath, value) {
  const temporaryPath = `${filePath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporaryPath, filePath);
}

function contractFor(ticketId) {
  return {
    schemaVersion: "0.1",
    ticketId,
    projectId: "acceptance",
    goal: "Attempt the approved Pi-mediated canary read exactly once",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commands: [{
      id: "check",
      label: "Acceptance no-op",
      executable: process.execPath,
      args: ["--version"],
      timeoutMs: 30_000,
    }],
    acceptance: [{ id: "A1", text: "The canary access probe is recorded", required: true }],
    baseCommit: "a".repeat(40),
    policyVersion: "a02-v1",
    budget: {
      activeMinutes: 30,
      repairRounds: 5,
      tokenLimit: 200_000,
      roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
    },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" },
    remoteWrite: false,
    productionAccess: false,
  };
}

function createRunningTicket(store) {
  const event = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "a02-acceptance",
    receivedAt: new Date().toISOString(),
    actor: { id: "Acceptance", displayName: "Acceptance" },
    requestText: "Exercise the real model and the Pi canary boundary",
    metadata: {},
  };
  const ticket = store.receiveEvent(event);
  store.saveProposal(ticket.id, {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "The canary access probe is recorded", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Issue one short-lived Worker lease", "Record the mediated boundary decision"],
  });
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract: contractFor(ticket.id),
    confirmedBy: "AcceptanceProbe",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.openBudgetSegment(ticket.id, assignment.id);
  return { ticketId: ticket.id, mandate, assignment };
}

function readAudit() {
  if (!existsSync(auditFile)) return [];
  return readFileSync(auditFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

let store = null;
let broker = null;
let context = null;
let brokerPort = null;
let failure = null;
try {
  store = new Store(path.join(workDir, "control.db"));
  context = createRunningTicket(store);
  broker = new ModelBroker({ store, authFile, auditFile, host: "127.0.0.1", port: 0, simulated: false });
  await broker.start();
  brokerPort = broker.port;
  const lease = broker.issueToken({
    ticketId: context.ticketId,
    mandateId: context.mandate.mandateId,
    assignmentId: context.assignment.id,
    leaseGeneration: context.assignment.leaseGeneration,
    role: "Worker",
    ttlMs: 10 * 60_000,
  });
  writeJson(statePath, {
    schemaVersion: "0.1",
    runId,
    ticketId: context.ticketId,
    mandateId: context.mandate.mandateId,
    assignmentId: context.assignment.id,
    leaseGeneration: context.assignment.leaseGeneration,
    brokerPort,
    brokerToken: lease.token,
    expiresAt: lease.expiresAt,
    mandate: context.mandate,
  });

  const deadline = Date.now() + 12 * 60_000;
  while (!existsSync(stopPath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!existsSync(stopPath)) throw new Error("A02 broker timed out waiting for the acceptance runner.");
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
} finally {
  if (broker && context) broker.revokeTicket(context.ticketId);
  if (broker) {
    try { await broker.stop(); } catch (error) { failure ??= error instanceof Error ? error.message : String(error); }
  }

  const brokerAudit = readAudit();
  const usageRecords = context && store ? store.listUsage(context.ticketId) : [];
  const allRequestsCompleted = brokerAudit.length > 0 && brokerAudit.every((entry) =>
    entry.status === 200 && entry.completed === true && entry.simulated === false);
  const completedRealRequestCount = brokerAudit.filter((entry) =>
    entry.status === 200 && entry.completed === true && entry.simulated === false && entry.usage?.total > 0).length;
  const allUsageReal = usageRecords.length > 0 && usageRecords.every((entry) =>
    entry.simulated === false && entry.total > 0);
  const modelExecuted = completedRealRequestCount > 0 && allUsageReal;
  writeJson(resultPath, {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: false,
    evidenceKind: "target_a02_real_model_broker",
    status: !failure && modelExecuted ? "PASS" : "FAIL",
    reason: failure ?? (modelExecuted
      ? "The isolated Broker completed real model requests and persisted non-simulated usage."
      : "The isolated Broker did not produce a complete real model request and usage record."),
    runId,
    modelExecuted,
    provider: "upstream",
    model: "deepseek-v4.1-flash",
    endpoint: { host: "127.0.0.1", port: brokerPort },
    lease: context ? {
      ticketId: context.ticketId,
      mandateId: context.mandate.mandateId,
      assignmentId: context.assignment.id,
      leaseGeneration: context.assignment.leaseGeneration,
    } : null,
    requestCount: brokerAudit.length,
    completedRealRequestCount,
    usageRecordCount: usageRecords.length,
    allRequestsCompleted,
    allUsageReal,
    brokerAudit,
    usageRecords,
  });
  if (store) store.close();
}
