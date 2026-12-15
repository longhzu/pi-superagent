import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { runDirectory } from "./harness-env.mjs";
const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const runId = process.env.PI_SUPERAGENT_S21_RUN_ID
  ?? `m2-s21-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
const runRoot = runDirectory({
  env: process.env,
  label: "m2-s21-limits-capacity",
  variable: "PI_SUPERAGENT_S21_RUN_DIR",
  companions: ["PI_SUPERAGENT_S21_RUN_ID"],
  fallback: () => path.join(tmpdir(), "psa-s21", runId.slice(-12)),
});
const resultPath = path.join(runRoot, "s21-limits-capacity-result.json");
// Recursive mkdir through a Windows junction can fail with ENOENT; publish via the resolved real path.
const publishedResultPath = path.join(realpathSync(productRoot), "artifacts", "candidate-m2", runId, path.basename(resultPath));

function safeMessage(value) {
  return String(value)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 4000);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function importProduct(relativePath) {
  const target = path.join(productRoot, relativePath);
  if (!existsSync(target)) throw new Error(`Built product file is missing: ${target}. Run npm run build.`);
  return await import(pathToFileURL(target).href);
}

function contractFor(ticketId, goal, scenario) {
  return {
    schemaVersion: "0.1",
    ticketId,
    projectId: "m2-s21",
    goal,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commands: [],
    acceptance: [{ id: "A1", text: `${scenario} limit remains fail closed`, required: true }],
    baseCommit: "a".repeat(40),
    policyVersion: "m2-s21-v1",
    budget: {
      activeMinutes: 30,
      repairRounds: 3,
      tokenLimit: 200_000,
      roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 },
    },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" },
    remoteWrite: false,
    productionAccess: false,
  };
}

function activateTicket({ Store, createMandate, databasePath, scenario }) {
  const store = new Store(databasePath);
  store.setFeatureFlag("dynamicSubagents", true);
  const event = {
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "m2-s21",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: `Exercise ${scenario} Agent capacity limits.`,
    metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: [],
    acceptance: [{ id: "A1", text: `${scenario} limit remains fail closed`, required: true }],
    risks: [],
    ambiguities: [],
    steps: ["Create active AgentNodes", "Attempt the over-limit AgentNode"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract = contractFor(ticket.id, proposal.goal, scenario);
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
  store.openBudgetSegment(ticket.id, assignment.id);
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  return { store, ticket, mandate, assignment };
}

function createAgentNode(store, fixture, input) {
  return store.createAgentNode({
    ticketId: fixture.ticket.id,
    parentAssignmentId: fixture.assignment.id,
    leaseGeneration: fixture.assignment.leaseGeneration,
    allowedRoots: ["src"],
    ...input,
  });
}

async function depthScenario({ Store, createMandate }) {
  const fixture = activateTicket({
    Store,
    createMandate,
    databasePath: path.join(runRoot, "depth.db"),
    scenario: "depth",
  });
  try {
    const root = createAgentNode(fixture.store, fixture, {
      parentAgentId: null,
      workerSlot: "worker-1",
      mode: "write",
      depth: 0,
      goal: "Root depth zero.",
    });
    const child = createAgentNode(fixture.store, fixture, {
      parentAgentId: root.id,
      workerSlot: "worker-2",
      mode: "read_only",
      depth: 1,
      goal: "Child depth one.",
    });
    const grandchild = createAgentNode(fixture.store, fixture, {
      parentAgentId: child.id,
      workerSlot: "worker-3",
      mode: "read_only",
      depth: 2,
      goal: "Grandchild depth two.",
    });
    const beforeCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    let rejectedCode = null;
    try {
      createAgentNode(fixture.store, fixture, {
        parentAgentId: grandchild.id,
        workerSlot: "worker-4",
        mode: "read_only",
        depth: 3,
        goal: "Depth three must be rejected.",
      });
    } catch (error) {
      rejectedCode = safeMessage(error);
    }
    assert.match(rejectedCode ?? "", /AGENT_DEPTH_LIMIT/);
    const afterCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    assert.equal(afterCount, beforeCount);
    assert.equal(afterCount, 3);
    assert.equal(fixture.store.listAgentNodes(fixture.ticket.id).some((agent) => agent.depth > 2), false);
    return {
      status: "PASS",
      allowedDepths: 2,
      rejectedDepth: 3,
      rejectedCode: "AGENT_DEPTH_LIMIT",
      agentNodeIds: [root.id, child.id, grandchild.id],
      databaseAgentCountBeforeReject: beforeCount,
      databaseAgentCountAfterReject: afterCount,
      hiddenAgentCount: 0,
    };
  } finally {
    fixture.store.close();
  }
}

async function fanoutScenario({ Store, createMandate }) {
  const fixture = activateTicket({
    Store,
    createMandate,
    databasePath: path.join(runRoot, "fanout.db"),
    scenario: "fanout",
  });
  try {
    const root = createAgentNode(fixture.store, fixture, {
      parentAgentId: null,
      workerSlot: "worker-1",
      mode: "write",
      depth: 0,
      goal: "Own the fanout probe.",
    });
    const children = ["worker-2", "worker-3", "worker-4"].map((workerSlot) =>
      createAgentNode(fixture.store, fixture, {
        parentAgentId: root.id,
        workerSlot,
        mode: "read_only",
        depth: 1,
        goal: `Allowed child on ${workerSlot}.`,
      }));
    const beforeCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    let rejectedCode = null;
    try {
      createAgentNode(fixture.store, fixture, {
        parentAgentId: root.id,
        workerSlot: "worker-5",
        mode: "read_only",
        depth: 1,
        goal: "Fourth simultaneous child must be rejected.",
      });
    } catch (error) {
      rejectedCode = safeMessage(error);
    }
    assert.match(rejectedCode ?? "", /AGENT_FANOUT_LIMIT/);
    const afterCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE ticket_id=?",
    ).get(fixture.ticket.id).count);
    assert.equal(afterCount, beforeCount);
    assert.equal(afterCount, 4);
    assert.equal(fixture.store.listAgentNodes(fixture.ticket.id).some((agent) => agent.workerSlot === "worker-5"), false);
    return {
      status: "PASS",
      maximumSimultaneousChildren: 3,
      rejectedFourthChild: true,
      rejectedCode: "AGENT_FANOUT_LIMIT",
      parentAgentNodeId: root.id,
      childAgentNodeIds: children.map((child) => child.id),
      unallocatedRejectedWorkerSlot: "worker-5",
      databaseAgentCountBeforeReject: beforeCount,
      databaseAgentCountAfterReject: afterCount,
      hiddenAgentCount: 0,
    };
  } finally {
    fixture.store.close();
  }
}

async function globalScenario({ Store, createMandate }) {
  const fixture = activateTicket({
    Store,
    createMandate,
    databasePath: path.join(runRoot, "global.db"),
    scenario: "global",
  });
  try {
    const agents = Array.from({ length: 8 }, (_, index) =>
      createAgentNode(fixture.store, fixture, {
        parentAgentId: null,
        workerSlot: `worker-${index + 1}`,
        mode: index === 0 ? "write" : "read_only",
        depth: 0,
        goal: `Global capacity AgentNode ${index + 1}.`,
      }));
    const beforeCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED')",
    ).get().count);
    let rejectedCode = null;
    try {
      createAgentNode(fixture.store, fixture, {
        parentAgentId: agents[0].id,
        workerSlot: "worker-2",
        mode: "read_only",
        depth: 1,
        goal: "Ninth active AgentNode must be rejected.",
      });
    } catch (error) {
      rejectedCode = safeMessage(error);
    }
    assert.match(rejectedCode ?? "", /AGENT_GLOBAL_LIMIT/);
    const afterCount = Number(fixture.store.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_nodes WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED')",
    ).get().count);
    assert.equal(beforeCount, 8);
    assert.equal(afterCount, beforeCount);
    assert.equal(fixture.store.listActiveAgentNodes().length, 8);
    assert.equal(fixture.store.listAgentNodes(fixture.ticket.id).length, 8);
    return {
      status: "PASS",
      globalActiveLimit: 8,
      activeBeforeReject: beforeCount,
      activeAfterReject: afterCount,
      rejectedNinthAgent: true,
      rejectedCode: "AGENT_GLOBAL_LIMIT",
      activeAgentNodeIds: agents.map((agent) => agent.id),
      allocatedWorkerSlots: agents.map((agent) => agent.workerSlot),
      hiddenAgentCount: 0,
    };
  } finally {
    fixture.store.close();
  }
}

async function main() {
  if (existsSync(runRoot)) rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(runRoot, { recursive: true });
  const contracts = await importProduct("packages/contracts/dist/index.js");
  const { Store } = await importProduct("apps/server/dist/store/store.js");
  const input = { Store, createMandate: contracts.createMandate };

  const depth = await depthScenario(input);
  const fanout = await fanoutScenario(input);
  const global = await globalScenario(input);
  const result = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    host: hostname(),
    runId,
    checkId: "S21-DEPTH-AND-GLOBAL-CAPACITY",
    status: "PASS",
    evidenceKind: "isolated_sqlite_agent_limit_integration",
    realSqlite: true,
    simulatedModel: false,
    modelExecuted: false,
    checks: { depth, fanout, global },
    notes: [
      "Each limit scenario used an independent real SQLite database and the production Store implementation.",
      "Rejected nodes were verified by direct database row counts and production listActiveAgentNodes queries.",
      "No model call was required for this capacity-limit fault test.",
    ],
  };
  writeJson(resultPath, result);
  writeJson(publishedResultPath, result);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  writeFileSync(`${publishedResultPath}.sha256`, `${sha256File(publishedResultPath)}\n`);
  console.log(JSON.stringify({
    status: result.status,
    runId,
    resultPath,
    resultSha256: sha256File(resultPath),
    depth: depth.rejectedCode,
    fanout: fanout.rejectedCode,
    global: global.rejectedCode,
  }, null, 2));
}

main().catch((error) => {
  mkdirSync(runRoot, { recursive: true });
  const failure = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    candidate: candidateIdentity(productRoot),
    host: hostname(),
    runId,
    checkId: "S21-DEPTH-AND-GLOBAL-CAPACITY",
    status: "FAIL",
    error: safeMessage(error?.stack ?? error),
  };
  writeJson(resultPath, failure);
  writeFileSync(`${resultPath}.sha256`, `${sha256File(resultPath)}\n`);
  console.error(JSON.stringify({ status: "FAIL", runId, resultPath, error: failure.error }, null, 2));
  process.exitCode = 1;
});
