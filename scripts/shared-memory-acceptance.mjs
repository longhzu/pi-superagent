#!/usr/bin/env node
// Shared Hindsight bank acceptance.
//
// Exercises the compiled shared-memory stack (apps/server/dist/memory/shared-memory.js +
// hindsight-port.js) against the real Hindsight HTTP API. It creates the dedicated shared bank
// (pi-superagent-shared) when absent, writes an assistant document and executor documents into the
// same bank for two synthetic projects, proves the same bank is readable by both roles, proves
// project-tag isolation (no cross-project answer), verifies role/context/tags on the stored units,
// proves fail-closed behaviour, and deletes only the documents it wrote. Nothing here is simulated,
// no credential is read or written, and the evidence records statuses, ids, counts and digests only.
//
// Usage:
//   node scripts/shared-memory-acceptance.mjs --help
//   PI_SUPERAGENT_HINDSIGHT_URL=http://10.20.30.12:18888 node scripts/shared-memory-acceptance.mjs
//
// Optional:
//   PI_SUPERAGENT_HINDSIGHT_SHARED_BANK            bank id (default pi-superagent-shared)
//   PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS             request timeout (default 60000)
//   PI_SUPERAGENT_HINDSIGHT_SHARED_ACCEPTANCE_DIR  evidence base dir override

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const baseUrl = (process.env.PI_SUPERAGENT_HINDSIGHT_URL ?? "").replace(/\/+$/, "");
const bankId = process.env.PI_SUPERAGENT_HINDSIGHT_SHARED_BANK ?? "pi-superagent-shared";
const timeoutMs = Number(process.env.PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS ?? 60000);
const evidenceBase = process.env.PI_SUPERAGENT_HINDSIGHT_SHARED_ACCEPTANCE_DIR
  ?? path.join(root, "verification", "reports", "evidence", "shared-memory");

function help() {
  console.log(`Shared Hindsight bank acceptance

Usage:
  PI_SUPERAGENT_HINDSIGHT_URL=http://host:port node scripts/shared-memory-acceptance.mjs

Env:
  PI_SUPERAGENT_HINDSIGHT_URL                    required; the Hindsight API base URL
  PI_SUPERAGENT_HINDSIGHT_SHARED_BANK            default pi-superagent-shared
  PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS             default 60000
  PI_SUPERAGENT_HINDSIGHT_SHARED_ACCEPTANCE_DIR  evidence output override

Exit 0 seals checks.json + SHA256SUMS.txt under
verification/reports/evidence/shared-memory/<runId>/. Exit 1 prints the failing checks and writes nothing.`);
}

function fail(message) { console.error(`FAIL: ${message}`); process.exit(1); }

function runId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

async function main() {
  if (process.argv.includes("--help")) { help(); return; }
  if (!baseUrl) fail("PI_SUPERAGENT_HINDSIGHT_URL is required (e.g. http://10.20.30.12:18888).");
  if (!/^https?:\/\//.test(baseUrl)) fail("PI_SUPERAGENT_HINDSIGHT_URL must be an absolute http(s) URL.");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(bankId)) fail("PI_SUPERAGENT_HINDSIGHT_SHARED_BANK is not a valid bank id.");
  const distPort = path.join(root, "apps", "server", "dist", "memory", "hindsight-port.js");
  const distShared = path.join(root, "apps", "server", "dist", "memory", "shared-memory.js");
  if (!existsSync(distPort) || !existsSync(distShared)) fail("apps/server/dist memory modules are missing; run npm run build first.");
  const { HindsightSemanticMemoryPort } = await import(new URL(`file://${distPort.replaceAll("\\", "/")}`).href);
  const { SharedMemory } = await import(new URL(`file://${distShared.replaceAll("\\", "/")}`).href);

  const nonce = randomBytes(6).toString("hex");
  const projectA = `shared-acceptance-a-${nonce}`;
  const projectB = `shared-acceptance-b-${nonce}`;
  const ticketA = `T-shared-a-${nonce}`;
  const ticketB = `T-shared-b-${nonce}`;
  const markerAssistantA = `shared-acceptance-assistant-${nonce}`;
  const markerExecutorA = `shared-acceptance-executor-${nonce}`;
  const markerExecutorB = `shared-acceptance-executor-b-${nonce}`;
  const port = new HindsightSemanticMemoryPort({ baseUrl, bankId, timeoutMs });
  const shared = new SharedMemory(port, bankId);

  const startedAt = new Date().toISOString();
  const checks = [];
  const check = (id, passed, detail) => {
    checks.push({ id, status: passed ? "PASS" : "FAIL", detail });
    console.log(`${passed ? "PASS" : "FAIL"} ${id}: ${detail}`);
  };

  // Reachability probe first: an unreachable service seals a blocked NOT_RUN bundle instead of a
  // misleading failure, and never pretends the checks ran.
  let reachable = true;
  let probeError = null;
  try {
    const probe = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)) });
    if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
  } catch (error) {
    reachable = false;
    probeError = error instanceof Error ? error.message : String(error);
  }
  if (!reachable) {
    const reason = `Hindsight service unreachable (${probeError}); the live round trip cannot be observed.`;
    const ids = [
      "bank", "health", "retain-assistant-a", "retain-executor-a", "retain-executor-b", "role-document-ids",
      "readback-assistant-a", "readback-executor-a", "readback-executor-b",
      "recall-project-a-both-roles", "recall-project-b-isolated", "recall-requires-project", "fail-closed-disabled",
      "remove-assistant-a", "remove-executor-a", "remove-executor-b",
    ];
    for (const id of ids) { checks.push({ id, status: "NOT_RUN", detail: reason }); }
    const endedAt = new Date().toISOString();
    const candidate = (() => {
      try {
        const head = execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
        const dirty = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }).trim() !== "";
        return dirty ? `${head}+dirty` : head;
      } catch { return "unknown"; }
    })();
    const id = runId();
    const directory = path.join(evidenceBase, id);
    mkdirSync(directory, { recursive: true });
    const bundle = {
      schemaVersion: "0.1", runId: id, startedAt, endedAt, candidate, status: "NOT_RUN_BLOCKED",
      service: { baseUrl, bankId, reachable: false, reason },
      checks,
    };
    const checksPath = path.join(directory, "checks.json");
    writeFileSync(checksPath, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: "utf8" });
    const digest = createHash("sha256").update(readFileSync(checksPath)).digest("hex");
    writeFileSync(path.join(directory, "SHA256SUMS.txt"), `${digest}  checks.json\n`, { encoding: "utf8" });
    console.log(`SHARED_MEMORY_ACCEPTANCE=NOT_RUN_BLOCKED run=${id} reason=${reason} evidence=${path.relative(root, checksPath)} sha256=${digest}`);
    return;
  }

  const bank = await port.ensureBank();
  check("bank", true, bank.created ? `bank ${bankId} created` : `bank ${bankId} already existed`);

  const health = await shared.health();
  check("health", health.provider === "hindsight-shared" && health.available === true,
    `provider=${health.provider} available=${health.available} reason=${health.reason ?? "none"}`);

  // One assistant document and one executor document for project A, one executor document for project B.
  const noteAssistantA = `The Pi SuperAgent shared assistant plan marker for project ${projectA} is "${markerAssistantA}".`;
  const noteExecutorA = `The Pi SuperAgent shared executor delivery marker for project ${projectA} is "${markerExecutorA}".`;
  const noteExecutorB = `The Pi SuperAgent shared executor delivery marker for project ${projectB} is "${markerExecutorB}".`;
  const assistantA = await shared.retain({
    projectId: projectA, role: "assistant", dataCategory: "task", summary: noteAssistantA, sourceRefId: `plan-${nonce}`,
  });
  check("retain-assistant-a", assistantA.available && assistantA.record !== null,
    assistantA.record ? `document=${assistantA.record.externalId}` : `reason=${assistantA.reason ?? "none"}`);
  const executorA = await shared.retain({
    projectId: projectA, ticketId: ticketA, role: "executor", dataCategory: "task", summary: noteExecutorA, sourceRefId: `ticket-${nonce}`,
  });
  check("retain-executor-a", executorA.available && executorA.record !== null,
    executorA.record ? `document=${executorA.record.externalId}` : `reason=${executorA.reason ?? "none"}`);
  const executorB = await shared.retain({
    projectId: projectB, ticketId: ticketB, role: "executor", dataCategory: "task", summary: noteExecutorB, sourceRefId: `ticket-b-${nonce}`,
  });
  check("retain-executor-b", executorB.available && executorB.record !== null,
    executorB.record ? `document=${executorB.record.externalId}` : `reason=${executorB.reason ?? "none"}`);
  if (!assistantA.record || !executorA.record || !executorB.record) {
    throw new Error("retain did not produce confirmed documents; isolation cannot be judged.");
  }

  const assistantDoc = assistantA.record.externalId;
  const executorDoc = executorA.record.externalId;
  const executorBDoc = executorB.record.externalId;
  check("role-document-ids",
    assistantDoc.includes(`-assistant-plan-${nonce}`) && executorDoc.includes(`-executor-ticket-${nonce}`) && assistantDoc !== executorDoc,
    `assistant=${assistantDoc} executor=${executorDoc}`);

  const listItems = async (documentId) => {
    const response = await fetch(
      `${baseUrl}/v1/default/banks/${encodeURIComponent(bankId)}/memories/list?document_id=${encodeURIComponent(documentId)}&limit=20`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    const body = response.ok ? await response.json() : null;
    return { ok: response.ok, items: Array.isArray(body?.items) ? body.items : [] };
  };
  const readback = async (id, documentId, projectId, role, expectedContextPrefix) => {
    const { ok, items } = await listItems(documentId);
    const tagged = items.filter((item) => Array.isArray(item?.tags) && item.tags.includes(projectId) && item.tags.includes(role)).length;
    const contextOk = items.some((item) => typeof item?.context === "string" && item.context.startsWith(expectedContextPrefix));
    check(id, ok && items.length > 0 && tagged === items.length && contextOk,
      `items=${items.length} tagged-with-project-and-${role}=${tagged} context-prefix=${expectedContextPrefix}`);
  };
  await readback("readback-assistant-a", assistantDoc, projectA, "assistant", `${projectA}/assistant/task`);
  await readback("readback-executor-a", executorDoc, projectA, "executor", `${projectA}/executor/task/${ticketA}`);
  await readback("readback-executor-b", executorBDoc, projectB, "executor", `${projectB}/executor/task/${ticketB}`);

  // Recall through the shared wrapper: both roles in the same bank are readable for their project,
  // and neither project sees the other project's document.
  const recallUntil = async (projectId, requiredMarkers, forbiddenMarkers) => {
    let last = { records: [], available: false, reason: null };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      last = await shared.recall({ projectId, query: `shared-acceptance-${nonce}`, limit: 5 });
      const summaries = last.records.map((record) => record.summary);
      const hasAll = requiredMarkers.every((marker) => summaries.some((summary) => summary.includes(marker)));
      const leaked = forbiddenMarkers.some((marker) => summaries.some((summary) => summary.includes(marker)));
      if (last.available && hasAll && !leaked) return last;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return last;
  };
  const recallA = await recallUntil(projectA, [markerAssistantA, markerExecutorA], [markerExecutorB]);
  const summariesA = recallA.records.map((record) => record.summary);
  const leaksIntoA = summariesA.filter((summary) => summary.includes(markerExecutorB)).length;
  check("recall-project-a-both-roles",
    recallA.available && summariesA.some((s) => s.includes(markerAssistantA)) && summariesA.some((s) => s.includes(markerExecutorA)) && leaksIntoA === 0,
    `records=${recallA.records.length} assistant-visible=${summariesA.some((s) => s.includes(markerAssistantA))} executor-visible=${summariesA.some((s) => s.includes(markerExecutorA))} foreign=${leaksIntoA}`);

  const recallB = await recallUntil(projectB, [markerExecutorB], [markerAssistantA, markerExecutorA]);
  const summariesB = recallB.records.map((record) => record.summary);
  const leakedFromA = summariesB.filter((summary) => summary.includes(markerAssistantA) || summary.includes(markerExecutorA)).length;
  check("recall-project-b-isolated",
    recallB.available && summariesB.some((s) => s.includes(markerExecutorB)) && leakedFromA === 0,
    `records=${recallB.records.length} own-visible=${summariesB.some((s) => s.includes(markerExecutorB))} foreign=${leakedFromA}`);

  // Fail-closed: a missing project is refused, and a disabled shared memory never calls the provider.
  const unscoped = await shared.recall({ projectId: "   ", query: "anything" });
  check("recall-requires-project", unscoped.available === false && /requires a project/i.test(String(unscoped.reason)),
    `available=${unscoped.available} reason=${unscoped.reason ?? "none"}`);
  const disabled = new SharedMemory(port, bankId, () => false);
  const disabledRetain = await disabled.retain({
    projectId: projectA, role: "assistant", dataCategory: "task", summary: "never written", sourceRefId: `disabled-${nonce}`,
  });
  const disabledRecall = await disabled.recall({ projectId: projectA, query: "anything" });
  check("fail-closed-disabled",
    disabledRetain.available === false && disabledRetain.record === null && disabledRecall.available === false,
    `retain-available=${disabledRetain.available} recall-available=${disabledRecall.available} reason=${disabledRetain.reason ?? "none"}`);

  const removalAssistant = await port.remove(assistantDoc);
  const removalExecutor = await port.remove(executorDoc);
  const removalExecutorB = await port.remove(executorBDoc);
  check("remove-assistant-a", removalAssistant.verified,
    `verified=${removalAssistant.verified} unitsRemaining=${removalAssistant.evidence.unitsRemainingAfterReadBack}`);
  check("remove-executor-a", removalExecutor.verified,
    `verified=${removalExecutor.verified} unitsRemaining=${removalExecutor.evidence.unitsRemainingAfterReadBack}`);
  check("remove-executor-b", removalExecutorB.verified,
    `verified=${removalExecutorB.verified} unitsRemaining=${removalExecutorB.evidence.unitsRemainingAfterReadBack}`);

  const endedAt = new Date().toISOString();
  const allPassed = checks.every((item) => item.status === "PASS");
  if (!allPassed) throw new Error(`Shared-memory acceptance failed ${checks.filter((item) => item.status !== "PASS").length} check(s); nothing was sealed.`);

  const candidate = (() => {
    try {
      const head = execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
      const dirty = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" }).trim() !== "";
      return dirty ? `${head}+dirty` : head;
    } catch { return "unknown"; }
  })();

  const id = runId();
  const directory = path.join(evidenceBase, id);
  mkdirSync(directory, { recursive: true });
  const bundle = {
    schemaVersion: "0.1", runId: id, startedAt, endedAt, candidate,
    service: { baseUrl, bankId, bankCreated: bank.created, health },
    projects: { a: projectA, b: projectB },
    documents: { assistantA: assistantDoc, executorA: executorDoc, executorB: executorBDoc },
    recall: {
      a: { count: recallA.records.length, assistantVisible: summariesA.some((s) => s.includes(markerAssistantA)), executorVisible: summariesA.some((s) => s.includes(markerExecutorA)), foreign: leaksIntoA },
      b: { count: recallB.records.length, ownVisible: summariesB.some((s) => s.includes(markerExecutorB)), foreign: leakedFromA },
    },
    cleanup: {
      assistantA: removalAssistant.verified, executorA: removalExecutor.verified, executorB: removalExecutorB.verified,
    },
    checks,
  };
  const checksPath = path.join(directory, "checks.json");
  writeFileSync(checksPath, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: "utf8" });
  const digest = createHash("sha256").update(readFileSync(checksPath)).digest("hex");
  writeFileSync(path.join(directory, "SHA256SUMS.txt"), `${digest}  checks.json\n`, { encoding: "utf8" });
  console.log(`SHARED_MEMORY_ACCEPTANCE=PASS run=${id} checks=${checks.length} evidence=${path.relative(root, checksPath)} sha256=${digest}`);
}

main().catch((error) => {
  console.error(`SHARED_MEMORY_ACCEPTANCE=FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
