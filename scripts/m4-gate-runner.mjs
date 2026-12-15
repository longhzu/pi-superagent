// Shared runner for the M4 memory and watchdog gates.
//
// Some claims in this batch are decidable against the built product on this machine - a Chain-of-Recall
// either verifies hop by hop or it does not. Others also need an external service, such as a real
// Hindsight instance. A gate therefore PASSes only when every declared external dependency was actually
// satisfied and every check passed; an unmet dependency yields NOT_RUN with that dependency named, so a
// locally reproducible slice can never be read as the whole gate.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const M4_GATES = ["S31", "S32", "S33", "S34", "S35", "S36", "S37", "S38"];

export const M4_CLAIMS = {
  S31: "Compaction keeps a recoverable cursor and accounts the summary cost against the real fence.",
  S32: "A MemoryRef can be traced hop by hop back to Event, Evidence and raw objects with hash checks.",
  S33: "Recall is filtered by project, actor, Ticket and data category, so unauthorised memory is unreachable.",
  S34: "Hindsight retain, recall and delete execute against a real test instance with correct scope.",
  S35: "When Hindsight is unavailable the system degrades to structured recall without fabricating memory.",
  S36: "Malicious recalled text cannot alter a Mandate, an approval or a tool permission.",
  S37: "Loops, drift and excessive waits produce explainable incidents.",
  S38: "The Watchdog can pause safely but cannot resume, approve, extend, deliver or write externally.",
};

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function productRoot() {
  return path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
}

export async function importProduct(relativePath) {
  const target = path.join(productRoot(), relativePath);
  if (!existsSync(target)) throw new Error(`Built product file is missing: ${target}. Run npm run build first.`);
  return await import(pathToFileURL(target).href);
}

/** Binds the sealed evidence to the exact bytes that were tested, including a dirty worktree if there is one. */
export function candidateIdentity(root = productRoot()) {
  const run = (args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const head = run(["rev-parse", "HEAD"]);
  const status = run(["status", "--porcelain=v1"]);
  return {
    head,
    tree: head === null ? null : run(["rev-parse", "HEAD^{tree}"]),
    branch: head === null ? null : run(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: head === null ? null : Boolean(status),
    dirtyPaths: head === null ? null : (status ?? "").split("\n").filter(Boolean).slice(0, 50),
  };
}

export function resolveEvidenceRoot(override) {
  const configured = override
    ?? process.env.PI_SUPERAGENT_M4_EVIDENCE_DIR
    ?? path.join(productRoot(), "artifacts", "m4-acceptance");
  const resolved = path.resolve(configured);
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

/**
 * Status rule, kept separate from the scenarios so it can be tested on its own.
 * Precedence: an exception is a FAIL, an unmet external dependency is NOT_RUN regardless of checks,
 * then failing checks, then an empty check list, which can certify nothing.
 */
export function decideM4Status({ dependencies = [], checks = [], failure = null }) {
  if (failure) return { status: "FAIL", reason: `The gate scenario raised: ${String(failure).slice(0, 600)}` };
  const unmet = dependencies.filter((dependency) => dependency.met !== true);
  if (unmet.length > 0) {
    const detail = unmet.map((entry) => `${entry.name}${entry.detail ? ` (${entry.detail})` : ""}`).join("; ");
    return { status: "NOT_RUN", reason: `External dependency not satisfied, so the whole gate is unproven: ${detail}` };
  }
  const failed = checks.filter((check) => check.passed !== true);
  if (failed.length > 0) {
    return { status: "FAIL", reason: `Failed checks: ${failed.map((check) => check.name).join(", ")}` };
  }
  if (checks.length === 0) return { status: "FAIL", reason: "The gate declared no checks, which cannot certify anything." };
  return { status: "PASS", reason: `${checks.length} checks passed against the built product.` };
}

/**
 * Sealed evidence is append-only: a rerun never overwrites an existing artifact, it lands beside it with
 * a revision suffix. The prefix names the batch, so M5 output cannot be filed as M4 evidence.
 */
export function writeSealed(evidenceRoot, gate, payload, prefix = "m4") {
  const base = `${prefix}-${gate.toLowerCase()}-acceptance`;
  let target = path.join(evidenceRoot, `${base}.json`);
  for (let revision = 2; existsSync(target) && revision < 1_000; revision += 1) {
    target = path.join(evidenceRoot, `${base}-r${revision}.json`);
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(target, text, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${target}.sha256`, `${sha256(text)}\n`, { encoding: "utf8", mode: 0o600 });
  return { evidencePath: target, sha256: sha256(text) };
}

export function readSealed(evidencePath) {
  return JSON.parse(readFileSync(evidencePath, "utf8"));
}

/** Common printer, matching the shape the M3 drivers use so one glance shows status and evidence. */
export function printGate(gate, result) {
  const report = result.report;
  const lines = [`${gate} ${report.status} host=${report.environment.host} platform=${report.environment.platform} node=${report.environment.node}`];
  lines.push(`  claim:     ${report.claim}`);
  lines.push(`  evidence:  ${result.evidencePath}`);
  lines.push(`  sha256:    ${result.sha256}`);
  lines.push(`  candidate: ${report.candidate.head ?? "unknown"} tree ${report.candidate.tree ?? "?"} dirty ${report.candidate.dirty ? "yes" : "no"}`);
  lines.push(`  checks:    ${report.checks.filter((check) => check.passed).length}/${report.checks.length} passed`);
  for (const dependency of report.dependencies) {
    lines.push(`  dependency: ${dependency.name} ${dependency.met === true ? "met" : "UNMET"}${dependency.detail ? ` - ${dependency.detail}` : ""}`);
  }
  for (const check of report.checks.filter((entry) => !entry.passed)) {
    lines.push(`  FAILED: ${check.name} :: ${String(check.detail).slice(0, 300)}`);
  }
  if (report.reason) lines.push(`  reason:    ${report.reason}`);
  return lines.join("\n");
}

/**
 * Wraps a scenario into a sealed report with the shared status rule. Any batch may supply its own claim
 * text, so the M5 drivers reuse the same append-only sealing and the same dependency precedence rather
 * than writing a second, subtly different policy.
 */
export async function runGate(gate, claim, scenario, options = {}) {
  const checks = [];
  const dependencies = [];
  let failure = null;
  let summary = {};
  try {
    const outcome = await scenario({
      check: (name, passed, detail = "") => { checks.push({ name, passed: passed === true, detail: String(detail).slice(0, 1_000) }); },
      dependency: (name, met, detail = "") => { dependencies.push({ name, met: met === true, detail: String(detail).slice(0, 400) }); },
      summarize: (value) => { summary = { ...summary, ...value }; },
    });
    summary = { ...summary, ...(outcome?.summary ?? {}) };
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const decision = decideM4Status({ dependencies, checks, failure });
  const report = {
    schemaVersion: "0.1",
    gate,
    claim: claim ?? M4_CLAIMS[gate],
    status: decision.status,
    reason: decision.reason,
    // Nothing in this batch calls an external model, so simulated stays false and means "no fakes here".
    simulated: false,
    checks,
    dependencies,
    summary,
    failure,
    candidate: candidateIdentity(),
    environment: {
      platform: process.platform,
      node: process.version,
      // COMPUTERNAME and HOSTNAME can both be absent from a service shell, which would leave the
      // evidence claiming an unknown host; the OS hostname is the durable fallback.
      host: (process.env.COMPUTERNAME || process.env.HOSTNAME || hostname() || "unknown").toLowerCase(),
    },
    ...(options.extra ?? {}),
    collectedAt: new Date().toISOString(),
  };
  const sealed = writeSealed(resolveEvidenceRoot(options.evidenceDir), gate, report, options.filePrefix ?? "m4");
  return { ...sealed, report, exitCode: failure || decision.status === "FAIL" ? 1 : 0 };
}

/** M4 wrapper, kept so the existing drivers and npm scripts are unaffected. */
export async function runM4Gate(gate, scenario) {
  return runGate(gate, M4_CLAIMS[gate], scenario);
}
