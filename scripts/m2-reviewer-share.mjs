#!/usr/bin/env node
// Measure the Reviewer role share with real broker calls on a small fixture.
//
// Why this exists: the role ceilings in apps/server/src/domain/policy.ts are 20,000 Router / 150,000 Worker /
// 30,000 Reviewer, and they sum to exactly the 200,000 Mandate limit. Three gate rows (S26, S27, S29) stop at
// a refused reservation, and the Reviewer share had never once been exercised by an admitted call - so the
// number was unmeasured. The operator authorised one or two real Reviewer calls to fix that, and explicitly
// not a ceiling change. This script spends calls and reports; it changes no policy value, and the ceiling it
// quotes is imported from the single authority rather than copied.
//
// Honest limits of the measurement, stated up front:
//   - the prompt is a representative review payload (a unified diff plus an acceptance checklist), not a
//     review of a real tree, so absolute token counts are an order of magnitude rather than a workload;
//   - settlement still depends on the model's own caching behaviour, and one measurement is one sample;
//   - the suggested share is arithmetic on the observed peak, and it stays a suggestion until the operator
//     approves a change to policy.ts.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runDirectory } from "./harness-env.mjs";

// import.meta.url's pathname is "/C:/..." on Windows and would resolve to the wrong root, so the URL goes
// through the platform-aware helper.
const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "";
const model = process.env.PI_SUPERAGENT_MODEL ?? "";
const calls = Math.min(2, Math.max(1, Number(process.env.PI_SUPERAGENT_REVIEWER_CALLS ?? 2)));
const OUT_VARIABLE = "PI_SUPERAGENT_REVIEWER_RUN_DIR";

/**
 * Smallest role share that would have admitted every observed call: the settled amount plus the reservation
 * the next similarly shaped call would have had to make. Rounded up to the nearest thousand because a role
 * ceiling is a planning number, not a measurement to be quoted to five significant figures.
 */
export function minimumAdmittingShare(samples, reservationOf) {
  let needed = 0;
  for (const sample of samples) {
    needed = Math.max(needed, sample.total + reservationOf(sample));
  }
  return Math.max(1, Math.ceil(needed / 1000) * 1000);
}

function git(args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot, encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  } catch {
    return "";
  }
}

function reviewPrompt(sizeKb, seed) {
  const header = `Review request ${seed}. Read the unified diff and answer with a short verdict per acceptance item.`;
  const checklist = [
    "A1 the change is scoped to the named files",
    "A2 tests cover the behavioural change",
    "A3 no security assertion was weakened",
  ].map((item) => `- [ ] ${item}`).join("\n");
  let body = "";
  while (body.length < sizeKb * 1024) {
    body += `@@ -${body.length},${12 + (body.length % 7)} @@\n- old(${body.length}) removed line\n+ new(${body.length}) added line with context for token estimation\n`;
  }
  return `${header}\n\n${checklist}\n\nDiff:\n\`\`\`diff\n${body.slice(0, sizeKb * 1024)}\n\`\`\`\n`;
}

async function main() {
  const runDir = runDirectory({
    env: process.env,
    variable: OUT_VARIABLE,
    fallback: () => mkdtempSync(path.join(tmpdir(), "psa-revshare-")),
    label: "m2-reviewer-share",
  });
  mkdirSync(runDir, { recursive: true });
  const outputPath = path.join(runDir, "reviewer-share.json");
  if (existsSync(outputPath)) throw new Error(`m2-reviewer-share refuses to overwrite ${outputPath}`);

  const candidate = {
    head: git(["rev-parse", "HEAD"]),
    tree: git(["rev-parse", "HEAD^{tree}"]),
    dirty: git(["status", "--porcelain"]).length > 0,
    dirtyPaths: git(["status", "--porcelain"]).split(/\r?\n/).filter(Boolean).slice(0, 40),
  };
  const missing = [];
  if (!authFile) missing.push("PI_SUPERAGENT_AUTH_FILE must name an existing broker credential file.");
  else if (!existsSync(authFile)) missing.push("PI_SUPERAGENT_AUTH_FILE points at a file that does not exist.");
  if (!model) missing.push("PI_SUPERAGENT_MODEL must name the model the credential admits; without it upstream answers 403.");
  if (candidate.dirty) missing.push("the worktree is dirty, so a measurement here could not be bound to a clean candidate.");

  const { Store } = await import(pathToFileURL(path.join(repoRoot, "apps/server/dist/store/store.js")).href);
  const { ModelBroker } = await import(pathToFileURL(path.join(repoRoot, "apps/server/dist/broker/model-broker.js")).href);
  const { createMandate } = await import(pathToFileURL(path.join(repoRoot, "packages/contracts/dist/index.js")).href);
  const policy = await import(pathToFileURL(path.join(repoRoot, "apps/server/dist/domain/policy.js")).href);
  const { BUDGET_POLICY, estimateRequestTokens, roleTokenLimit, tokenEstimationProfile } = policy;
  // The calibration is read from the single authority, per model, with its provenance. Nothing here restates
  // a coefficient, which is the mistake the earlier scripts made.
  const profile = tokenEstimationProfile(model);

  const record = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    platform: process.platform,
    node: process.version,
    candidate,
    model,
    // Read from the single authority, never restated here.
    ceilings: {
      ...Object.fromEntries(Object.entries(BUDGET_POLICY.roleReservations).map(([role, value]) => [role, roleTokenLimit(role)])),
      tokenLimit: BUDGET_POLICY.tokenLimit,
    },
    estimation: {
      model,
      tokensPerCharacter: profile.tokensPerCharacter,
      calibrated: profile.calibrated,
      provenance: profile.provenance,
    },
    simulated: false,
    evidenceKind: "real_model_reviewer_share_measurement",
    calls,
    samples: [],
    missingInputs: missing,
  };

  if (missing.length > 0) {
    record.status = "NOT_RUN";
    record.reason = missing.join(" ");
  } else {
    const root = mkdtempSync(path.join(tmpdir(), "psa-revstore-"));
    const store = new Store(path.join(root, "control.db"));
    const broker = new ModelBroker({
      store, authFile, auditFile: path.join(root, "model-usage.jsonl"), port: 0, simulated: false,
    });
    await broker.start();
    try {
      const ticket = store.receiveEvent({
        id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "reviewer-share",
        receivedAt: new Date().toISOString(), actor: { id: "Acceptance", displayName: "Acceptance" },
        requestText: "Measure the Reviewer role share with real calls", metadata: {},
      });
      // The contract can only be bound while the Ticket awaits confirmation, which is what a compiled proposal
      // puts it in. Skipping this step failed with "Invalid approval state: DRAFT" - the fence working, and my
      // script being wrong rather than the product.
      store.saveProposal(ticket.id, {
        goal: "Measure the Reviewer role share on a small fixture",
        audience: "Operators",
        includedScope: ["src"],
        excludedScope: [],
        allowedRoots: ["src"],
        commandIds: ["check"],
        acceptance: [{ id: "A1", text: "Reviewer share measured", required: true }],
        risks: [],
        ambiguities: [],
        steps: ["Send bounded Reviewer requests", "Read the settled totals back from usage records"],
      });
      const contract = {
        schemaVersion: "0.1", ticketId: ticket.id, projectId: "reviewer-share",
        goal: "Measure the Reviewer role share on a small fixture", audience: "Operators",
        includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
        commands: [{ id: "check", label: "Version check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
        acceptance: [{ id: "A1", text: "Reviewer share measured", required: true }],
        baseCommit: "a".repeat(40),
        policyVersion: "reviewer-share-v1",
        budget: {
          activeMinutes: 30, repairRounds: 5,
          tokenLimit: BUDGET_POLICY.tokenLimit, roleReservations: { ...BUDGET_POLICY.roleReservations },
        },
        model: { provider: "upstream", name: model },
        remoteWrite: false, productionAccess: false,
      };
      const mandate = createMandate({
        mandateId: randomUUID(), contract, confirmedBy: "Acceptance", confirmedAt: new Date().toISOString(),
      });
      store.saveContractAndQueue(mandate);
      const assignment = store.createAssignment(ticket.id, mandate.mandateId);
      store.updateAssignment(assignment.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
      store.openBudgetSegment(ticket.id, assignment.id);
      // The fence admits a Reviewer call only while the ticket is in REVIEWING, so the state is set through the
      // store rather than by bypassing anything.
      store.updateTask(ticket.id, { state: "REVIEWING" });

      const token = broker.issueToken({
        ticketId: ticket.id, mandateId: mandate.mandateId, assignmentId: assignment.id,
        leaseGeneration: assignment.leaseGeneration, role: "Reviewer", ttlMs: 5 * 60_000,
      }).token;
      const base = `http://127.0.0.1:${broker.port}`;
      for (let index = 0; index < calls; index += 1) {
        const sizeKb = 4 + index * 4;
        const prompt = reviewPrompt(sizeKb, index + 1);
        const started = Date.now();
        const response = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            model, messages: [{ role: "user", content: prompt }], max_tokens: 300, temperature: 0, stream: false,
          }),
          signal: AbortSignal.timeout(180_000),
        });
        const text = await response.text();
        const usage = store.listUsage(ticket.id);
        const mine = usage.filter((row) => row.role === "Reviewer");
        const last = mine[mine.length - 1];
        record.samples.push({
          index: index + 1,
          promptChars: prompt.length,
          // Exactly the reservation the fence would compute for this body, not an approximation of it.
          estimatedReservation: estimateRequestTokens({
            bodyCharacters: JSON.stringify({
              model, messages: [{ role: "user", content: prompt }], max_tokens: 300, temperature: 0, stream: false,
            }).length,
            requestedMaxTokens: 300,
            model,
          }),
          httpStatus: response.status,
          elapsedMs: Date.now() - started,
          settled: last ? {
            input: last.input, output: last.output, cacheRead: last.cacheRead, cacheWrite: last.cacheWrite, total: last.total,
            simulated: last.simulated,
          } : null,
          responseBytes: text.length,
        });
        if (!response.ok) {
          record.status = "NOT_RUN";
          record.reason = `The broker answered HTTP ${response.status} on call ${index + 1}; the upstream response body is not recorded.`;
          break;
        }
        if (!last) {
          record.status = "NOT_RUN";
          record.reason = `Call ${index + 1} produced no persisted Reviewer usage record.`;
          break;
        }
      }
      const settledSamples = record.samples.filter((sample) => sample.settled && !sample.settled.simulated);
      record.reviewerSettledTotal = settledSamples.reduce((sum, sample) => sum + sample.settled.total, 0);
      record.reviewerPeakTotal = settledSamples.reduce((max, sample) => Math.max(max, sample.settled.total), 0);
      record.suggestedShare = settledSamples.length === record.calls && record.calls > 0
        ? minimumAdmittingShare(
          settledSamples.map((sample) => ({ total: sample.settled.total, estimatedReservation: sample.estimatedReservation })),
          (sample) => sample.estimatedReservation,
        )
        : null;
      record.suggestionIsNotApproved = true;
      if (!record.status) record.status = settledSamples.length === record.calls ? "MEASURED" : "NOT_RUN";
    } finally {
      await broker.stop?.();
      store.close();
    }
  }

  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  writeFileSync(outputPath, serialized, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${outputPath}.sha256`, `${createHash("sha256").update(serialized).digest("hex")}\n`, "utf8");
  console.log(JSON.stringify({ status: record.status, samples: record.samples.length, reviewerSettledTotal: record.reviewerSettledTotal, suggestedShare: record.suggestedShare, outputPath }, null, 2));
  process.exitCode = record.status === "MEASURED" ? 0 : record.status === "NOT_RUN" ? 2 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
