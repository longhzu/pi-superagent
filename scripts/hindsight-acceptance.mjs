#!/usr/bin/env node
// Hindsight integration acceptance.
//
// Exercises the compiled provider (apps/server/dist/memory/hindsight-port.js) against the real
// Hindsight HTTP API the operator pointed it at. It creates the dedicated bank when absent, retains
// one note per synthetic project, proves recall is scoped by project tag (no cross-project answer),
// reads the units back, and deletes what it wrote. Nothing here is simulated, no credential is read
// or written, and the evidence records statuses, ids, counts and digests only.
//
// Usage:
//   node scripts/hindsight-acceptance.mjs --help
//   PI_SUPERAGENT_HINDSIGHT_URL=http://10.20.30.12:18888 node scripts/hindsight-acceptance.mjs
//
// Optional:
//   PI_SUPERAGENT_HINDSIGHT_BANK            bank id (default pi-superagent)
//   PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS      request timeout (default 60000 for this run)
//   PI_SUPERAGENT_HINDSIGHT_ACCEPTANCE_DIR  evidence base dir override

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const baseUrl = (process.env.PI_SUPERAGENT_HINDSIGHT_URL ?? "").replace(/\/+$/, "");
const bankId = process.env.PI_SUPERAGENT_HINDSIGHT_BANK ?? "pi-superagent";
const timeoutMs = Number(process.env.PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS ?? 60000);
const evidenceBase = process.env.PI_SUPERAGENT_HINDSIGHT_ACCEPTANCE_DIR
  ?? path.join(root, "verification", "reports", "evidence", "hindsight");

function help() {
  console.log(`Hindsight integration acceptance

Usage:
  PI_SUPERAGENT_HINDSIGHT_URL=http://host:port node scripts/hindsight-acceptance.mjs

Env:
  PI_SUPERAGENT_HINDSIGHT_URL        required; the Hindsight API base URL
  PI_SUPERAGENT_HINDSIGHT_BANK       default pi-superagent
  PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS default 60000
  PI_SUPERAGENT_HINDSIGHT_ACCEPTANCE_DIR  evidence output override

Exit 0 seals checks.json + SHA256SUMS.txt under
verification/reports/evidence/hindsight/<runId>/. Exit 1 prints the failing checks and writes nothing.`);
}

function fail(message) { console.error(`FAIL: ${message}`); process.exit(1); }

function runId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

async function ensureBank() {
  const listed = await fetch(`${baseUrl}/v1/default/banks`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!listed.ok) throw new Error(`GET /v1/default/banks answered HTTP ${listed.status}.`);
  const body = await listed.json();
  const banks = Array.isArray(body?.banks) ? body.banks : [];
  if (banks.some((bank) => bank?.bank_id === bankId)) return { existed: true };
  const created = await fetch(`${baseUrl}/v1/default/banks/${encodeURIComponent(bankId)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      name: "Pi SuperAgent",
      mission: "Project delivery memory for the Pi SuperAgent control panel: remember delivered tickets, accepted work and verified decisions per project so future assistant conversations can cite them. Never store credentials, prompts or customer secrets.",
    }),
  });
  if (!created.ok) throw new Error(`PUT /v1/default/banks/${bankId} answered HTTP ${created.status}.`);
  return { existed: false };
}

async function main() {
  if (process.argv.includes("--help")) { help(); return; }
  if (!baseUrl) fail("PI_SUPERAGENT_HINDSIGHT_URL is required (e.g. http://10.20.30.12:18888).");
  if (!/^https?:\/\//.test(baseUrl)) fail("PI_SUPERAGENT_HINDSIGHT_URL must be an absolute http(s) URL.");
  const distPort = path.join(root, "apps", "server", "dist", "memory", "hindsight-port.js");
  if (!existsSync(distPort)) fail("apps/server/dist/memory/hindsight-port.js is missing; run npm run build first.");
  const { HindsightSemanticMemoryPort } = await import(new URL(`file://${distPort.replaceAll("\\", "/")}`).href);

  const nonce = randomBytes(6).toString("hex");
  const projectA = `hindsight-acceptance-a-${nonce}`;
  const projectB = `hindsight-acceptance-b-${nonce}`;
  const markerA = `pi-superagent-acceptance-marker-a-${nonce}`;
  const markerB = `pi-superagent-acceptance-marker-b-${nonce}`;
  const port = new HindsightSemanticMemoryPort({ baseUrl, bankId, timeoutMs });

  const startedAt = new Date().toISOString();
  const checks = [];
  const check = (id, passed, detail) => {
    checks.push({ id, status: passed ? "PASS" : "FAIL", detail });
    console.log(`${passed ? "PASS" : "FAIL"} ${id}: ${detail}`);
  };

  const bank = await ensureBank();
  check("bank", true, bank.existed ? `bank ${bankId} already existed` : `bank ${bankId} created`);

  const health = await port.health();
  check("health", health.available, `provider=${health.provider} available=${health.available} reason=${health.reason ?? "none"}`);

  // The note is written as a project-tagged document, exactly through the port the assistant uses.
  const noteA = `The Pi SuperAgent acceptance marker for project ${projectA} is "${markerA}". This note proves project-scoped recall.`;
  const noteB = `The Pi SuperAgent acceptance marker for project ${projectB} is "${markerB}". This note proves project-scoped recall.`;
  const recordA = await port.retain({ projectId: projectA, ticketId: `T-acceptance-a-${nonce}`, dataCategory: "task", summary: noteA, sourceRefId: `acceptance-a-${nonce}` });
  check("retain-a", recordA !== null, recordA ? `read back document ${recordA.externalId}` : "the provider did not confirm the write by reading it back");
  const recordB = await port.retain({ projectId: projectB, ticketId: `T-acceptance-b-${nonce}`, dataCategory: "task", summary: noteB, sourceRefId: `acceptance-b-${nonce}` });
  check("retain-b", recordB !== null, recordB ? `read back document ${recordB.externalId}` : "the provider did not confirm the write by reading it back");
  if (!recordA || !recordB) throw new Error("retain did not produce a confirmed document; recall scoping cannot be judged.");

  // Give the provider a moment to make the retained units recallable. Extraction is synchronous, but
  // the index can lag by a moment; retry the same read a few times rather than a second write.
  const recallUntil = async (projectId, marker) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const records = await port.recall({ projectId, query: marker, limit: 5 });
      if (records.some((record) => record.summary.includes(marker)) || attempt === 5) return records;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return [];
  };
  const recallA = await recallUntil(projectA, markerA);
  const recallB = await recallUntil(projectB, markerB);
  const leaksA = recallA.filter((record) => record.summary.includes(markerB)).length;
  const leaksB = recallB.filter((record) => record.summary.includes(markerA)).length;
  check("recall-a", recallA.some((record) => record.summary.includes(markerA)) && leaksA === 0,
    `project-a records=${recallA.length} own-marker=${recallA.some((record) => record.summary.includes(markerA))} foreign=${leaksA}`);
  check("recall-b", recallB.some((record) => record.summary.includes(markerB)) && leaksB === 0,
    `project-b records=${recallB.length} own-marker=${recallB.some((record) => record.summary.includes(markerB))} foreign=${leaksB}`);

  // Read the units back the same way the port confirms a retain, and inspect their project tags.
  const listed = await fetch(`${baseUrl}/v1/default/banks/${encodeURIComponent(bankId)}/memories/list?document_id=${encodeURIComponent(recordA.externalId)}&limit=20`, { signal: AbortSignal.timeout(timeoutMs) });
  const listedBody = listed.ok ? await listed.json() : null;
  const items = Array.isArray(listedBody?.items) ? listedBody.items : [];
  const tagged = items.filter((item) => Array.isArray(item?.tags) && item.tags.includes(projectA)).length;
  check("read-back-tags", listed.ok && items.length > 0 && tagged === items.length,
    `items=${items.length} tagged-with-${projectA}=${tagged}`);

  const removalA = await port.remove(recordA.externalId);
  const removalB = await port.remove(recordB.externalId);
  check("remove-a", removalA.verified, `verified=${removalA.verified} unitsRemaining=${removalA.evidence.unitsRemainingAfterReadBack}`);
  check("remove-b", removalB.verified, `verified=${removalB.verified} unitsRemaining=${removalB.evidence.unitsRemainingAfterReadBack}`);

  const endedAt = new Date().toISOString();
  const allPassed = checks.every((item) => item.status === "PASS");
  if (!allPassed) throw new Error(`Hindsight acceptance failed ${checks.filter((item) => item.status !== "PASS").length} check(s); nothing was sealed.`);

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
    service: { baseUrl, bankId, bankCreated: !bank.existed, health },
    projects: { a: projectA, b: projectB },
    documents: { a: recordA.externalId, b: recordB.externalId },
    recall: {
      a: { count: recallA.length, ownMarker: recallA.some((record) => record.summary.includes(markerA)), foreign: leaksA },
      b: { count: recallB.length, ownMarker: recallB.some((record) => record.summary.includes(markerB)), foreign: leaksB },
    },
    cleanup: { a: removalA.verified, b: removalB.verified },
    checks,
  };
  const checksPath = path.join(directory, "checks.json");
  writeFileSync(checksPath, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: "utf8" });
  const digest = createHash("sha256").update(readFileSync(checksPath)).digest("hex");
  writeFileSync(path.join(directory, "SHA256SUMS.txt"), `${digest}  checks.json\n`, { encoding: "utf8" });
  console.log(`HINDSIGHT_ACCEPTANCE=PASS run=${id} checks=${checks.length} evidence=${path.relative(root, checksPath)} sha256=${digest}`);
}

main().catch((error) => {
  console.error(`HINDSIGHT_ACCEPTANCE=FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
