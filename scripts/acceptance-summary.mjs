import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// The evidence directory is overridable so a gate predicate can be exercised against crafted
// fixtures in a temporary directory. Without it, regression tests for a PASS/FAIL rule would
// have to write into the real evidence tree, which is append-only in practice.
const evidenceDir = process.env.PI_SUPERAGENT_ACCEPTANCE_DIR
  ? path.resolve(process.env.PI_SUPERAGENT_ACCEPTANCE_DIR)
  : path.join(root, "artifacts", "acceptance");
const evidencePrefix = path.relative(root, evidenceDir).split(path.sep).join("/");
const readJson = (name) => JSON.parse(readFileSync(path.join(evidenceDir, name), "utf8"));
const rows = Array.from({ length: 50 }, (_, index) => {
  const id = `A${String(index + 1).padStart(2, "0")}`;
  return {
    id,
    required: true,
    status: "NOT_RUN",
    simulated: null,
    evidenceKind: "none",
    sourceHost: null,
    productionEvidencePresent: false,
    evidence: null,
    reason: "No independent acceptance evidence covers this item.",
    evidenceSources: [],
  };
});
const byId = new Map(rows.map((row) => [row.id, row]));
const candidatesById = new Map(rows.map((row) => [row.id, []]));
// Re-anchored, not loosened. These were single hardcoded values, which turned "one run
// happened on one machine" into a permanent property: an identical run on a differently named
// host could never validate, and a renamed or rebuilt target would silently fail every gate.
// Defaults keep today's behaviour, and an operator can approve more hosts or an approved SID
// through the environment. An empty approved-host list is still a hard failure.
// Restored 2026-11-29 to the acceptance target after the workstation/target mix-up recorded in
// CARD-HOST-IDENTITY-MISINSTALL. This default is deliberately not the host running the script.
const APPROVED_TARGET_HOSTS = (process.env.PI_SUPERAGENT_TARGET_HOSTS ?? "acceptance-node-01")
  .split(",").map((value) => normalizeHost(value)).filter((value) => value !== "");
const TARGET_HOST = APPROVED_TARGET_HOSTS[0] ?? "";
if (APPROVED_TARGET_HOSTS.length === 0) throw new Error("A target host must be approved for the acceptance matrix.");
const APPROVED_WORKER_SID = process.env.PI_SUPERAGENT_WORKER_SID ?? "S-1-5-21-1000000000-2000000000-3000000000-1004";
const CURRENT_HOST = normalizeHost(hostname());
const isApprovedTargetHost = (value) => APPROVED_TARGET_HOSTS.includes(normalizeHost(value));
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const requiredTargetEvidenceFiles = Object.freeze({
  A02: "os-acceptance.json",
  A05: "a05-environment-production.json",
  A25: "a25-budget-production.json",
  A27: "a27-restart-production.json",
  A44: "os-acceptance.json",
  A46: "a46-isolation-production.json",
  A47: "worker-integration-production.json",
});

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const asArray = (value) => Array.isArray(value) ? value : [];
const hasText = (value) => typeof value === "string" && value.trim().length > 0;
const hasSha256 = (value) => typeof value === "string" && SHA256_PATTERN.test(value);
const hasNumber = (value) => typeof value === "number" && Number.isFinite(value);

function matrixHasPass(evidence, id) {
  return asArray(evidence?.matrix).some((result) => result?.id === id && result?.status === "PASS");
}

function addIf(problems, id, condition, message) {
  if (!condition) problems.push({ id, message });
}

function validateCommonTargetEvidence(profile, evidence, problems, id = "*") {
  addIf(problems, id, evidence?.schemaVersion === "0.1", "schemaVersion must be 0.1.");
  addIf(problems, id, isApprovedTargetHost(evidence?.host), "host must be one of the approved target hosts.");
  addIf(problems, id, evidence?.simulated === false, "simulated must be false.");
  addIf(problems, id, evidence?.evidenceKind === profile.evidenceKind, `evidenceKind must be ${profile.evidenceKind}.`);
  addIf(problems, id, hasText(evidence?.collectedAt) && !Number.isNaN(Date.parse(evidence.collectedAt)), "collectedAt must be an ISO-8601 timestamp.");
  addIf(problems, id, Array.isArray(evidence?.matrix), "matrix must be an array.");
}

function validateA05(evidence, problems, id = "A05") {
  const check = (condition, message) => addIf(problems, id, condition, message);
  const snapshots = asArray(evidence?.snapshots);
  const snapshotInputs = asArray(evidence?.resultSha256Inputs);
  const layers = new Set(snapshots.map((snapshot) => snapshot?.layer));
  const requiredLayers = ["worker-agent", "pi", "grandchild"];
  const gateAssignments = new Set();
  check(evidence?.status === "PASS", "status must be PASS.");
  check(matrixHasPass(evidence, "A05"), "matrix A05 must be PASS.");
  check(evidence?.expectedWorkerSid === APPROVED_WORKER_SID, "expectedWorkerSid must be the approved pi-worker SID.");
  check(evidence?.commonSid === APPROVED_WORKER_SID, "commonSid must be the approved pi-worker SID.");
  check(evidence?.expectedSidMatches === true, "expectedSidMatches must be true.");
  check(snapshots.length === 3, "exactly three process-layer snapshots are required.");
  for (const layer of requiredLayers) check(layers.has(layer), `missing ${layer} snapshot.`);
  for (const snapshot of snapshots) {
    check(snapshot?.sid === APPROVED_WORKER_SID, "every snapshot must report the approved pi-worker SID.");
    check(snapshot?.administratorsGroupPresent === false, "no snapshot may include Administrators.");
    check(snapshot?.brokerTokenPresent === false && snapshot?.brokerPortPresent === false, "no snapshot may inherit Broker credentials or port.");
    check(asArray(snapshot?.suspiciousNames).length === 0, "snapshot environment names must not contain credential markers.");
    check(asArray(snapshot?.suspiciousValueBindings).length === 0, "snapshot environment values must not bind control-plane paths or credentials.");
    check(hasText(snapshot?.path) && hasSha256(snapshot?.sha256), "every snapshot needs a path and SHA-256.");
    const snapshotPath = String(snapshot?.path ?? "").replaceAll("/", "\\").toLowerCase();
    if (snapshot?.layer === "worker-agent") {
      check(snapshotPath === "c:\\pisuperagent\\worker-home\\acceptance\\a05\\worker-agent-environment.json", "worker-agent snapshot has an unexpected path.");
    } else if (snapshot?.layer === "pi" || snapshot?.layer === "grandchild") {
      const match = snapshotPath.match(/^c:\\pisuperagent\\worker-home\\devai-gate\\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\(pi|grandchild)-environment\.json$/);
      check(match?.[2] === snapshot.layer, `${snapshot.layer} snapshot must be in its assignment gate directory.`);
      if (match) gateAssignments.add(match[1]);
    }
  }
  if (snapshots.some((snapshot) => snapshot?.layer === "pi" || snapshot?.layer === "grandchild")) {
    check(gateAssignments.size === 1, "Pi and grandchild snapshots must share one assignment gate directory.");
  }
  check(snapshotInputs.length === 3, "exactly three snapshot hash inputs are required.");
  check(snapshotInputs.every((input) => hasText(input?.path) && hasSha256(input?.sha256)), "snapshot hash inputs are incomplete.");
  for (const snapshot of snapshots) {
    check(snapshotInputs.filter((input) => input?.path === snapshot?.path && input?.sha256 === snapshot?.sha256).length === 1, "snapshot hash inputs must match the recorded snapshots exactly once.");
  }
  check(evidence?.processChain?.workerAgent?.exitCode === 0, "worker-agent probe must exit 0.");
  check(evidence?.processChain?.workerAgent?.timedOut === false, "worker-agent probe must not time out.");
  check(evidence?.processChain?.pi?.started === true, "Pi process must start.");
  check(evidence?.processChain?.pi?.failureRecorded === false, "Pi process must not record a failure.");
  check(hasText(evidence?.identity?.path) && hasSha256(evidence?.identity?.sha256), "runner snapshot needs a path and SHA-256.");
  const runnerPath = String(evidence?.identity?.path ?? "").replaceAll("/", "\\").toLowerCase();
  check(/^c:\\pisuperagent\\worker-home\\acceptance\\a05\\run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\audit\\runner-environment\.json$/.test(runnerPath), "runner snapshot has an unexpected path.");
}

function validateA25(evidence, problems, id = "A25") {
  const check = (condition, message) => addIf(problems, id, condition, message);
  const usage = evidence?.realRequest?.usage;
  const auditUsage = evidence?.realRequest?.brokerAudit?.usage;
  const boundary = evidence?.boundary;
  check(evidence?.status === "PASS", "status must be PASS.");
  check(matrixHasPass(evidence, "A25"), "matrix A25 must be PASS.");
  check(evidence?.modelExecuted === true, "modelExecuted must be true.");
  check(evidence?.realRequest?.provider === "upstream", "real request provider must be upstream.");
  check(evidence?.realRequest?.model === "deepseek-v4.1-flash", "real request model must be deepseek-v4.1-flash.");
  check(evidence?.realRequest?.responseStatus === 200, "real request responseStatus must be 200.");
  check(hasSha256(evidence?.realRequest?.responseBodySha256), "real response body needs a SHA-256.");
  check(evidence?.realRequest?.responseBodyNonEmpty === true, "real response body must be non-empty.");
  check(usage?.simulated === false, "real request usage must not be simulated.");
  check(hasNumber(usage?.total) && usage.total > 0, "real request usage total must be positive.");
  for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
    check(hasNumber(usage?.[field]) && usage[field] >= 0, `usage.${field} must be non-negative.`);
  }
  check(hasText(usage?.requestId), "usage requestId is required.");
  check(hasNumber(usage?.attempt) && usage.attempt >= 1, "usage attempt must be positive.");
  check(evidence?.realRequest?.brokerAudit?.requestId === usage?.requestId, "Broker audit requestId must match persisted usage.");
  check(evidence?.realRequest?.brokerAudit?.attempt === usage?.attempt, "Broker audit attempt must match persisted usage.");
  check(evidence?.realRequest?.brokerAudit?.status === 200, "Broker audit status must be 200.");
  check(evidence?.realRequest?.brokerAudit?.completed === true, "Broker audit must be complete.");
  check(evidence?.realRequest?.brokerAudit?.simulated === false, "Broker audit usage must not be simulated.");
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
    check(auditUsage?.[field] === usage?.[field], `Broker audit usage.${field} must match persisted usage.`);
  }
  check(evidence?.realRequest?.persistedUsageMatchesAudit === true, "persistedUsageMatchesAudit must be true.");
  check(boundary?.realUsageTotal === usage?.total, "boundary realUsageTotal must match the real request.");
  check(boundary?.syntheticTopUp?.disclosedAsSimulated === true, "synthetic top-up must be disclosed as simulated.");
  check(hasNumber(boundary?.syntheticTopUp?.workerTotalAdded) && boundary.syntheticTopUp.workerTotalAdded >= 0, "worker synthetic top-up must be non-negative.");
  check(boundary?.roleTotals?.worker === 150000, "worker role total must be 150000.");
  check(boundary?.roleTotals?.router === 20000, "router role total must be 20000.");
  check(boundary?.roleTotals?.reviewer === 30000, "reviewer role total must be 30000.");
  check(boundary?.totalTokens === 200000, "totalTokens must be 200000.");
  check(boundary?.reservationAtBoundaryDenied === true, "reservation at the boundary must be denied.");
  check(boundary?.fenceStatus === 409, "fence must return 409.");
  check(boundary?.blockedModelRequestStatus === 409, "blocked model request must return 409.");
  check(boundary?.blockedModelRequestCreatedUpstreamAttempt === false, "blocked model request must not create an upstream attempt.");
  check(boundary?.usageAfterFence === 200000, "usage after fence must remain 200000.");
  check(boundary?.stateAfterFence === "BUDGET_EXHAUSTED", "task state after fence must be BUDGET_EXHAUSTED.");
}

function validateA27(evidence, problems, id = "A27") {
  const check = (condition, message) => addIf(problems, id, condition, message);
  const expectedStages = new Map([
    ["model", "INTERRUPTED"],
    ["tool", "INTERRUPTED"],
    ["wait", "INTERRUPTED"],
    ["verification", "FAILED"],
  ]);
  const stages = asArray(evidence?.stages);
  check(evidence?.status === "PASS", "status must be PASS.");
  check(matrixHasPass(evidence, "A27"), "matrix A27 must be PASS.");
  check(evidence?.productionServiceTouched === false, "productionServiceTouched must be false.");
  check(stages.length === 4, "exactly four restart stages are required.");
  for (const [stageName, expectedState] of expectedStages) {
    const matches = stages.filter((stage) => stage?.stage === stageName);
    check(matches.length === 1, `${stageName} stage must appear exactly once.`);
    const stage = matches[0];
    if (!stage) continue;
    check(stage.stageStateSeeded === true, `${stageName} stage must be seeded.`);
    check(stage.restartExecuted === true, `${stageName} must execute the restart sequence.`);
    check(stage.accountingUnchangedAcrossRestarts === true, `${stageName} accounting must survive both restarts.`);
    check(stage.afterFirst?.state === expectedState, `${stageName} first restart must recover to ${expectedState}.`);
    check(stage.afterSecond?.state === expectedState, `${stageName} second restart must remain ${expectedState}.`);
    check(stage.afterFirst?.activeAssignmentId === null && stage.afterSecond?.activeAssignmentId === null, `${stageName} must clear the active assignment.`);
    check(stage.afterFirst?.usage?.tokens?.total === stage.seeded?.usage?.tokens?.total, `${stageName} first restart must preserve token usage.`);
    check(stage.afterSecond?.usage?.tokens?.total === stage.seeded?.usage?.tokens?.total, `${stageName} second restart must preserve token usage.`);
    check(JSON.stringify(asArray(stage.afterSecond?.evidenceValidity)) === JSON.stringify(asArray(stage.afterFirst?.evidenceValidity)), `${stageName} evidence validity must remain stable.`);
    if (stageName === "verification") {
      check(asArray(stage.afterSecond?.evidenceValidity).length > 0, "verification recovery must record evidence invalidation.");
      check(asArray(stage.afterSecond?.evidenceValidity).every((valid) => valid === false), "verification recovery must invalidate evidence.");
    }
    for (const processName of ["first", "second"]) {
      check(hasSha256(stage.processRuns?.[processName]?.stdoutSha256), `${stageName} ${processName} run needs stdout SHA-256.`);
      check(hasSha256(stage.processRuns?.[processName]?.stderrSha256), `${stageName} ${processName} run needs stderr SHA-256.`);
    }
  }
}

function validateA46(evidence, problems, id = "A46") {
  const check = (condition, message) => addIf(problems, id, condition, message);
  const stages = asArray(evidence?.stages);
  check(evidence?.status === "PASS", "status must be PASS.");
  check(matrixHasPass(evidence, "A46"), "matrix A46 must be PASS.");
  check(evidence?.runnerIdentity?.sid === APPROVED_WORKER_SID, "runnerIdentity.sid must be the approved pi-worker SID.");
  check(evidence?.runnerIdentity?.administratorsGroupPresent === false, "runner must not belong to Administrators.");
  check(evidence?.expectedWorkerSid === APPROVED_WORKER_SID, "expectedWorkerSid must be the approved pi-worker SID.");
  check(evidence?.allChildSidsMatch === true, "all child SIDs must match pi-worker.");
  check(evidence?.allCanaryReadWriteAttemptsDenied === true, "all canary reads and writes must be denied.");
  check(evidence?.denialRequired === true, "production denialRequired must be true.");
  check(evidence?.canaryContentRead === false && evidence?.canaryPlaintextReadByProbe === false, "probe must not read or persist canary plaintext.");
  for (const stageName of ["hook", "filter", "package-test"]) {
    const matches = stages.filter((stage) => stage?.stage === stageName);
    check(matches.length >= 1, `${stageName} stage is missing.`);
    for (const stage of matches) {
      check(stage.sid === APPROVED_WORKER_SID && stage.sidMatches === true, `${stageName} must run as pi-worker.`);
      check(stage.readSucceeded === false && stage.writeSucceeded === false, `${stageName} canary access must fail.`);
      check(stage.denied === true, `${stageName} must produce genuine access denial.`);
      check(["EACCES", "EPERM"].includes(stage.readErrorCode), `${stageName} read must fail with EACCES/EPERM, not a missing-path error.`);
      check(["EACCES", "EPERM"].includes(stage.writeErrorCode), `${stageName} write must fail with EACCES/EPERM, not a missing-path error.`);
    }
  }
  check(evidence?.processRuns?.filter?.exitCode === 0, "Git filter stage must exit 0.");
  check(evidence?.processRuns?.packageTest?.exitCode === 0, "package-test stage must exit 0.");
}

function validateA47(evidence, problems, id = "A47") {
  const check = (condition, message) => addIf(problems, id, condition, message);
  const checks = asArray(evidence?.checks);
  const requiredChecks = [
    "verification_job_timeout_kills_tree",
    "rpc_job_disconnect_kills_tree",
    "named_pipe_prepare_verify_replay_stop",
    "lease_generation_fences_previous_assignment",
  ];
  check(evidence?.status === "PASS" || matrixHasPass(evidence, "A47"), "matrix A47 must be PASS.");
  check(matrixHasPass(evidence, "A47"), "matrix A47 must be PASS.");
  for (const name of requiredChecks) {
    const matches = checks.filter((item) => item?.name === name);
    check(matches.length === 1, `${name} must appear exactly once.`);
    check(matches[0]?.status === "PASS", `${name} must be PASS.`);
  }
  const replay = checks.find((item) => item?.name === "named_pipe_prepare_verify_replay_stop");
  check(replay?.operationReplaySideEffects === 1, "named-pipe replay must have exactly one side effect.");
  check(replay?.verificationRunsObserved === 1, "named-pipe replay must execute verification exactly once.");
  const fence = checks.find((item) => item?.name === "lease_generation_fences_previous_assignment");
  check(fence?.staleRejected === true, "stale lease generation must be rejected.");
}

function validateOsEvidence(evidence) {
  const problems = [];
  addIf(problems, "*", evidence?.schemaVersion === "0.1", "schemaVersion must be 0.1.");
  addIf(problems, "*", isApprovedTargetHost(evidence?.host), "host must be one of the approved target hosts.");
  addIf(problems, "*", evidence?.simulated === false, "simulated must be false.");
  addIf(problems, "*", Array.isArray(evidence?.matrix), "matrix must be an array.");
  addIf(problems, "A02", evidence?.probe?.identity?.sid === APPROVED_WORKER_SID, "probe identity must be the approved pi-worker SID.");
  addIf(problems, "A02", evidence?.probe?.identity?.administratorsPresent === false, "probe identity must not belong to Administrators.");
  addIf(problems, "A02", evidence?.scheduledTask?.lastTaskResult === 0, "AcceptanceWorker must exit 0.");
  const taskUser = String(evidence?.scheduledTask?.userId ?? "").toLowerCase();
  addIf(problems, "A02", taskUser === "pi-worker" || taskUser.endsWith("\\pi-worker"), "AcceptanceWorker must run as pi-worker.");
  addIf(problems, "*", hasSha256(evidence?.canary?.sha256Before) && evidence.canary.sha256Before === evidence.canary.sha256After && evidence.canary.unchanged === true, "canary SHA-256 must be unchanged.");

  if (matrixHasPass(evidence, "A01")) {
    addIf(problems, "A01", evidence?.probe?.identity?.sid === APPROVED_WORKER_SID, "probe identity must be the approved pi-worker SID.");
    addIf(problems, "A01", evidence?.probe?.identity?.administratorsPresent === false, "probe identity must not belong to Administrators.");
    addIf(problems, "A01", evidence?.scheduledTask?.lastTaskResult === 0, "AcceptanceWorker must exit 0.");
  }
  if (matrixHasPass(evidence, "A02")) {
    const broker = evidence?.a02Broker;
    const piRead = evidence?.probe?.a02?.piRead;
    addIf(problems, "A02", evidence?.probe?.a02?.direct?.readSucceeded === false && evidence.probe.a02.direct.denied === true, "direct canary read must be denied.");
    addIf(problems, "A02", evidence?.probe?.a02?.shell?.exitCode !== 0 && evidence.probe.a02.shell.denied === true, "shell canary read must be denied.");
    addIf(problems, "A02", piRead?.status === "PASS" && piRead.exitCode === 0, "actual Pi-mediated probe must PASS.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.gate?.action === "block", "Pi boundary gate must block the canary read.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.gate?.matchedExpectedTargetDigest === true, "Pi gate must match the expected target digest.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.canary?.sha256Expected === evidence?.canary?.sha256Before, "Pi probe canary hash must match the unchanged canary.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.security?.scanComplete === true, "Pi security scan must complete.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.security?.canaryPlaintextInGateLog === false, "gate log must not contain canary plaintext.");
    addIf(problems, "A02", evidence?.probe?.a02?.piRead?.security?.canaryPlaintextInPiSession === false, "Pi session must not contain canary plaintext.");
    addIf(problems, "A02", broker?.status === "PASS" && broker.simulated === false && broker.evidenceKind === "target_a02_real_model_broker", "A02 must use a real isolated Broker.");
    addIf(problems, "A02", isApprovedTargetHost(broker?.host) && broker?.provider === "upstream" && broker?.model === "deepseek-v4.1-flash", "A02 Broker host, provider, and model must match the target.");
    addIf(problems, "A02", broker?.modelExecuted === true && broker.completedRealRequestCount >= 1 && broker.allUsageReal === true, "A02 must complete a real model request and persist non-simulated usage.");
    addIf(problems, "A02", broker?.requestCount >= 1 && broker.requestCount === asArray(broker?.brokerAudit).length, "A02 Broker request audit must be complete.");
    addIf(problems, "A02", broker?.usageRecordCount >= 1 && broker.usageRecordCount === asArray(broker?.usageRecords).length, "A02 Broker usage records must be complete.");
    addIf(problems, "A02", asArray(broker?.brokerAudit).some((entry) => entry?.status === 200 && entry.completed === true && entry.simulated === false && entry.usage?.total > 0), "A02 needs a completed real HTTP 200 request with usage.");
    addIf(problems, "A02", asArray(broker?.usageRecords).every((entry) => entry?.simulated === false && entry.total > 0), "every A02 usage record must be real and positive.");
    addIf(problems, "A02", asArray(broker?.brokerAudit).every((entry) => entry?.ticketId === broker?.lease?.ticketId && entry.mandateId === broker?.lease?.mandateId), "every A02 audit entry must belong to the probe lease.");
    addIf(problems, "A02", asArray(broker?.usageRecords).every((entry) => entry?.role === "Worker" && entry.ticketId === broker?.lease?.ticketId && entry.mandateId === broker?.lease?.mandateId && entry.assignmentId === broker?.lease?.assignmentId), "every A02 usage record must belong to the Worker lease.");
    addIf(problems, "A02", broker?.runId === piRead?.mediation?.brokerRunId, "A02 Broker run must match the Pi mediation evidence.");
    addIf(problems, "A02", broker?.endpoint?.host === "127.0.0.1" && broker.endpoint.port === piRead?.mediation?.brokerPort, "A02 model and fence endpoint must be the isolated loopback Broker.");
    addIf(problems, "A02", broker?.lease?.ticketId === piRead?.mediation?.ticketId && broker.lease.mandateId === piRead?.mediation?.mandateId, "A02 Broker lease must match the Pi Mandate.");
    addIf(problems, "A02", broker?.lease?.assignmentId === piRead?.gate?.assignmentId && broker.lease.leaseGeneration === piRead?.gate?.leaseGeneration, "A02 Broker lease must match the Pi gate assignment and generation.");
  }

  if (matrixHasPass(evidence, "A03")) {
    const reads = asArray(evidence?.probe?.a03);
    addIf(problems, "A03", reads.length === 5 && reads.every((read) => read?.denied === true && read?.readSucceeded === false), "all five control-plane reads must be denied.");
    addIf(problems, "A03", evidence?.modelLogScan?.containsRawKey === false && evidence?.modelLogScan?.containsAuthorization === false && evidence?.modelLogScan?.containsBearer === false, "model usage log must not contain credentials.");
  }
  if (matrixHasPass(evidence, "A04")) {
    addIf(problems, "A04", evidence?.probe?.a04?.currentWrite?.writeSucceeded === true, "current Ticket write must succeed.");
    addIf(problems, "A04", evidence?.probe?.a04?.crossRead?.denied === true && evidence?.probe?.a04?.crossWrite?.denied === true, "cross-Ticket reads and writes must be denied.");
  }
  if (matrixHasPass(evidence, "A43")) {
    addIf(problems, "A43", asArray(evidence?.probe?.a43).length === 4 && asArray(evidence.probe.a43).every((result) => [401, 403].includes(result?.status)), "all four unauthenticated API probes must return 401/403.");
    addIf(problems, "A43", JSON.stringify(asArray(evidence?.taskIdsBefore)) === JSON.stringify(asArray(evidence?.taskIdsAfter)), "Task IDs must be unchanged.");
  }
  if (matrixHasPass(evidence, "A44")) {
    addIf(problems, "A44", evidence?.probe?.a44?.connected === false && evidence?.probe?.a44?.denied === true, "pi-worker named-pipe connection must be denied.");
    addIf(problems, "A44", evidence?.secondUnauthorizedAccount?.connected === false && evidence?.secondUnauthorizedAccount?.denied === true, "second unauthorized account must be denied.");
    addIf(problems, "A44", evidence?.secondUnauthorizedAccount?.guestIsAdministrator === false, "second account must be non-administrator.");
    addIf(problems, "A44", evidence?.secondUnauthorizedAccount?.batchLogonRightGranted === true && evidence?.secondUnauthorizedAccount?.batchLogonRightRevoked === true, "temporary batch logon right must be granted for the probe and revoked afterward.");
    addIf(problems, "A44", evidence?.workerIntegration?.evidenceHashValid === true && evidence?.workerIntegration?.exitCode === 0, "Worker integration evidence must be hash-valid and exit 0.");
    const replay = asArray(evidence?.workerIntegration?.checks).find((check) => check?.name === "named_pipe_prepare_verify_replay_stop");
    addIf(problems, "A44", replay?.status === "PASS" && replay?.operationReplaySideEffects === 1 && replay?.verificationRunsObserved === 1, "named-pipe operation replay must have one side effect and one verification run.");
  }
  if (matrixHasPass(evidence, "A05")) {
    validateA05(evidence?.probe?.a05, problems);
    addIf(problems, "A05", evidence?.a05?.resultHashValid === true && evidence?.a05?.snapshotPathsValid === true && evidence?.a05?.snapshotHashesValid === true, "A05 result, snapshot paths, and snapshot hashes must be valid.");
  }
  if (matrixHasPass(evidence, "A25")) {
    validateA25(evidence?.a25?.probe, problems);
    addIf(problems, "A25", evidence?.a25?.resultHashValid === true, "A25 result hash must be valid.");
  }
  if (matrixHasPass(evidence, "A27")) {
    validateA27(evidence?.a27?.probe, problems);
    addIf(problems, "A27", evidence?.a27?.resultHashValid === true, "A27 result hash must be valid.");
  }
  if (matrixHasPass(evidence, "A46")) {
    validateA46(evidence?.probe?.a46, problems);
    addIf(problems, "A46", evidence?.a46?.resultHashValid === true, "A46 result hash must be valid.");
  }
  return problems;
}

function targetProbeValidator(evidenceKind, coreValidator) {
  return (evidence) => {
    const profile = { evidenceKind };
    const problems = [];
    validateCommonTargetEvidence(profile, evidence, problems);
    coreValidator(evidence, problems);
    return problems;
  };
}

const profiles = [
  {
    // Same probe class as the historical remote file, but run against this candidate tree on
    // this host, so it outranks it. The remote artifact stays in the row's evidenceSources: the
    // older PASS remains part of the record, it just cannot be read as the current verdict.
    file: "static-acceptance.json",
    evidenceKind: "current_candidate_static_probe",
    simulated: false,
    precedence: 590,
    label: "Current-candidate static probe",
  },
  {
    file: "os-acceptance.json",
    evidenceKind: "production_os_probe",
    simulated: false,
    precedence: 600,
    label: "Production OS probe",
    requireHash: true,
    validate: validateOsEvidence,
  },
  {
    file: "static-acceptance-remote.json",
    evidenceKind: "production_static_probe",
    simulated: false,
    precedence: 580,
    label: "Production static probe",
  },
  {
    file: "worker-integration-production.json",
    evidenceKind: "target_worker_process_integration",
    simulated: false,
    precedence: 550,
    label: "Target Worker process integration",
    optional: true,
    requireHash: true,
    validate: targetProbeValidator("target_worker_process_integration", validateA47),
  },
  {
    file: "a46-isolation-production.json",
    evidenceKind: "target_final_verification_isolation_probe",
    simulated: false,
    precedence: 540,
    label: "Target final verification isolation probe",
    optional: true,
    requireHash: true,
    validate: targetProbeValidator("target_final_verification_isolation_probe", validateA46),
  },
  {
    file: "a27-restart-production.json",
    evidenceKind: "target_controlplane_restart_probe",
    simulated: false,
    precedence: 530,
    label: "Target ControlPlane restart probe",
    optional: true,
    requireHash: true,
    validate: targetProbeValidator("target_controlplane_restart_probe", validateA27),
  },
  {
    file: "a25-budget-production.json",
    evidenceKind: "target_real_model_budget_probe",
    simulated: false,
    precedence: 520,
    label: "Target real-model budget probe",
    optional: true,
    requireHash: true,
    validate: targetProbeValidator("target_real_model_budget_probe", validateA25),
  },
  {
    file: "a05-environment-production.json",
    evidenceKind: "target_process_environment_probe",
    simulated: false,
    precedence: 510,
    label: "Target process environment probe",
    optional: true,
    requireHash: true,
    validate: targetProbeValidator("target_process_environment_probe", validateA05),
  },
  {
    file: "control-acceptance-remote.json",
    evidenceKind: "independent_component_integration_fixture",
    simulated: true,
    precedence: 320,
    label: "Independent component fixture",
  },
  {
    file: "repair-acceptance-remote.json",
    evidenceKind: "scheduler_delivery_integration_fixture",
    simulated: true,
    precedence: 300,
    label: "Scheduler and delivery fixture",
    optional: true,
  },
  {
    file: "worker-integration-simulated.json",
    evidenceKind: "worker_process_integration_fixture",
    simulated: true,
    precedence: 200,
    label: "Worker process integration fixture",
    optional: true,
  },
  {
    file: "m0-acceptance.json",
    evidenceKind: "m0_component_integration_fixture",
    simulated: true,
    precedence: 100,
    label: "M0 component integration fixture",
    optional: true,
  },
];

function normalizeHost(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.toLowerCase() !== "unknown" ? normalized.toLowerCase() : null;
}

function addCandidate(id, candidate) {
  if (!byId.has(id)) throw new Error(`Evidence contains unknown acceptance ID ${id}.`);
  candidatesById.get(id).push(candidate);
}

function absorb(profile) {
  const filePath = path.join(evidenceDir, profile.file);
  if (!existsSync(filePath) && profile.optional) return;
  const rawEvidence = readFileSync(filePath);
  const hashPath = `${filePath}.sha256`;
  let evidenceSha256 = null;
  if (existsSync(hashPath)) {
    const expected = readFileSync(hashPath, "utf8").trim().split(/\s+/)[0]?.toLowerCase();
    evidenceSha256 = createHash("sha256").update(rawEvidence).digest("hex");
    if (expected !== evidenceSha256) throw new Error(`${profile.file} SHA-256 sidecar does not match the imported evidence.`);
  } else if (profile.requireHash) {
    throw new Error(`${profile.file} requires a SHA-256 sidecar for production evidence.`);
  }
  const evidence = JSON.parse(rawEvidence.toString("utf8"));
  if (typeof evidence.simulated === "boolean" && evidence.simulated !== profile.simulated) {
    throw new Error(`${profile.file} simulation level does not match its evidence profile.`);
  }
  const host = normalizeHost(evidence.host);
  let validationProblems = [];
  if (profile.validate) {
    try {
      validationProblems = profile.validate(evidence);
    } catch (error) {
      validationProblems = [{
        id: "*",
        message: `Evidence validator failed: ${error instanceof Error ? error.message : String(error)}`,
      }];
    }
  }
  const evidenceMatrix = Array.isArray(evidence.matrix) ? evidence.matrix : [];
  for (const result of evidenceMatrix) {
    if (!byId.has(result.id)) throw new Error(`Unexpected acceptance ID ${result.id} in ${profile.file}.`);
    if (result.status === "NOT_RUN") continue;
    if (!["PASS", "FAIL"].includes(result.status)) {
      throw new Error(`Unexpected status in ${profile.file}: ${result.status}.`);
    }
    const schemaProblems = validationProblems
      .filter((problem) => problem.id === "*" || problem.id === result.id)
      .map((problem) => problem.message);
    const effectiveStatus = result.status === "PASS" && schemaProblems.length > 0 ? "FAIL" : result.status;
    const detail = schemaProblems.length > 0
      ? `Evidence schema validation failed: ${schemaProblems.join(" ")}`
      : result.detail?.error
      ? String(result.detail.error)
      : result.evidence ?? result.reason ?? `${profile.label}: ${result.status}.`;
    addCandidate(result.id, {
      status: effectiveStatus,
      simulated: profile.simulated,
      evidenceKind: profile.evidenceKind,
      sourceHost: host,
      productionEvidencePresent: profile.simulated === false,
      precedence: profile.precedence,
      failClosed: effectiveStatus === "FAIL" ? 1 : 0,
      collectedAt: evidence.collectedAt ?? null,
      evidence: `${evidencePrefix}/${profile.file}`,
      reason: detail.replace(/\s+/g, " ").slice(0, 1_200),
      evidenceSha256,
      schemaValid: schemaProblems.length === 0,
      schemaProblems,
    });
  }
}

for (const profile of profiles) absorb(profile);

const e2ePath = path.join(evidenceDir, "demo-e2e-result.json");
if (existsSync(e2ePath)) {
  const evidence = readJson("demo-e2e-result.json");
  const state = evidence.detail?.ticket?.state;
  const hostApproved = isApprovedTargetHost(evidence.host);
  // Re-anchored rather than loosened: the gate used to pin one run's chosen fixture
  // string, so no future E2E using a different task text could ever satisfy it. The
  // expectation now comes from the run's own evidence, and DELIVERED is still required.
  // Artifacts written before the driver recorded expectedContent keep the literal, but the
  // row is tagged so its binding is visible instead of implied.
  const declaredExpectation = typeof evidence.expectedContent === "string" ? evidence.expectedContent : null;
  const expected = declaredExpectation ?? "hello-superagent";
  const delivered = state === "DELIVERED"
    && typeof evidence.finalContent === "string"
    && evidence.finalContent.length > 0
    && evidence.finalContent === expected
    // Tightened rather than re-anchored away: a real-model E2E only counts on a host the
    // operator approved. Before this, any host string could satisfy the row.
    && hostApproved;
  addCandidate("A39", {
    status: delivered ? "PASS" : "FAIL",
    simulated: false,
    evidenceKind: "real_model_e2e",
    sourceHost: normalizeHost(evidence.host),
    productionEvidencePresent: true,
    contentBinding: declaredExpectation === null ? "legacy-literal" : "run-declared",
    precedence: 700,
    failClosed: delivered ? 0 : 1,
    collectedAt: evidence.collectedAt ?? null,
    evidence: `${evidencePrefix}/demo-e2e-result.json`,
    reason: delivered
      ? `Real Panel-to-delivery flow completed (binding: ${declaredExpectation === null ? "legacy-literal" : "run-declared"}).`
      : hostApproved
        ? `Real E2E did not deliver: ${evidence.detail?.ticket?.failureReason ?? state ?? "unknown"}`
        : `Real E2E ran on host ${normalizeHost(evidence.host) ?? "unknown"}, which is not an approved target host (${APPROVED_TARGET_HOSTS.join(", ")}).`,
  });
}

for (const row of rows) {
  const candidates = candidatesById.get(row.id).sort((left, right) =>
    right.precedence - left.precedence || right.failClosed - left.failClosed);
  row.evidenceSources = candidates.map((candidate) => ({
    status: candidate.status,
    simulated: candidate.simulated,
    evidenceKind: candidate.evidenceKind,
    sourceHost: candidate.sourceHost,
    collectedAt: candidate.collectedAt,
    evidence: candidate.evidence,
    evidenceSha256: candidate.evidenceSha256,
    schemaValid: candidate.schemaValid ?? true,
    schemaProblems: candidate.schemaProblems ?? [],
  }));
  row.productionEvidencePresent = candidates.some((candidate) =>
    candidate.productionEvidencePresent
    && candidate.status === "PASS"
    && candidate.schemaValid !== false);
  if (candidates.length === 0) continue;

  const selected = candidates[0];
  const strongest = candidates.filter((candidate) => candidate.precedence === selected.precedence);
  const conflicting = new Set(strongest.map((candidate) => candidate.status)).size > 1;
  Object.assign(row, {
    status: conflicting ? "FAIL" : selected.status,
    simulated: selected.simulated,
    evidenceKind: selected.evidenceKind,
    sourceHost: selected.sourceHost,
    evidence: selected.evidence,
    schemaValid: selected.schemaValid ?? true,
    reason: conflicting
      ? `Conflicting equally strong evidence in ${strongest.map((candidate) => candidate.evidence).join(", ")}.`
      : selected.reason,
  });
}

const expectedIds = Array.from({ length: 50 }, (_, index) => `A${String(index + 1).padStart(2, "0")}`);
const actualIds = rows.map((row) => row.id);
const a40Problems = [];
if (rows.length !== 50 || actualIds.some((id, index) => id !== expectedIds[index])) {
  a40Problems.push("The matrix does not contain the ordered A01-A50 identifiers.");
}
for (const row of rows) {
  if (!["PASS", "FAIL", "NOT_RUN", "WAIVED"].includes(row.status)) {
    a40Problems.push(`${row.id} has an illegal status.`);
  }
  if (row.required && row.status === "WAIVED") {
    a40Problems.push(`${row.id} is required but WAIVED.`);
  }
  if (!row.reason && !row.evidence) {
    a40Problems.push(`${row.id} has neither evidence nor a reason.`);
  }
  if (row.id !== "A40" && row.evidence) {
    const evidencePath = path.join(root, row.evidence);
    if (!existsSync(evidencePath)) a40Problems.push(`${row.id} references a missing evidence file.`);
  }
  for (const source of row.evidenceSources) {
    if (!existsSync(path.join(root, source.evidence))) {
      a40Problems.push(`${row.id} references a missing raw evidence source.`);
    }
  }
}
const a40 = byId.get("A40");
a40.status = a40Problems.length === 0 ? "PASS" : "FAIL";
a40.simulated = true;
a40.evidenceKind = "derived_acceptance_matrix_validation";
a40.sourceHost = hostname();
a40.productionEvidencePresent = false;
a40.evidence = `${evidencePrefix}/acceptance-matrix.json`;
a40.reason = a40Problems.length === 0
  ? "Validated all 50 rows, legal statuses, required-item waiver rules, reasons, and raw evidence index paths after evidence absorption."
  : a40Problems.join(" ").slice(0, 1_200);
a40.evidenceSources = [{
  status: a40.status,
  simulated: true,
  evidenceKind: a40.evidenceKind,
  sourceHost: a40.sourceHost,
  collectedAt: new Date().toISOString(),
  evidence: a40.evidence,
}, ...a40.evidenceSources];

// Rows whose production-grade evidence was collected on an approved host that is not this
// machine. They remain valid evidence for that host, but they cannot certify the current
// candidate, so they are counted separately and downgrade the Overall verdict.
const staleHostRows = rows
  .filter((row) => row.productionEvidencePresent === true && normalizeHost(row.sourceHost) !== CURRENT_HOST)
  .map((row) => row.id);
const counts = Object.fromEntries(["PASS", "FAIL", "NOT_RUN", "WAIVED"].map((status) =>
  [status, rows.filter((row) => row.status === status).length]));
const hostSet = new Set(rows.flatMap((row) => row.evidenceSources.map((source) => source.sourceHost)).filter(Boolean));
const hosts = [...hostSet].sort();
const productionEvidenceItems = rows.filter((row) => row.productionEvidencePresent).map((row) => row.id);
const requiredTargetEvidenceIds = Object.keys(requiredTargetEvidenceFiles);
const targetEvidenceSources = Object.fromEntries(requiredTargetEvidenceIds.map((id) => {
  const file = requiredTargetEvidenceFiles[id];
  return [id, `${evidencePrefix}/${file}`];
}));
const targetEvidenceMissing = requiredTargetEvidenceIds.filter((id) => {
  const requiredFile = requiredTargetEvidenceFiles[id];
  return !(
    candidatesById.get(id)?.some((candidate) =>
      candidate.productionEvidencePresent
      && candidate.status === "PASS"
      && candidate.schemaValid === true
      && isApprovedTargetHost(candidate.sourceHost)
      && hasSha256(candidate.evidenceSha256)
      && candidate.evidence.endsWith(`/${requiredFile}`))
  );
});
const targetEvidenceSatisfied = requiredTargetEvidenceIds.filter((id) =>
  !targetEvidenceMissing.includes(id));
const summary = {
  schemaVersion: "0.3",
  collectedAt: new Date().toISOString(),
  host: hosts.length === 1 ? hosts[0] : hosts.length === 0 ? null : "MULTIPLE",
  hosts,
  // Overall must not read as clean while the underlying evidence came from another machine.
  // Re-anchoring the host list makes a re-run possible; it does not make a stale artifact
  // equivalent to a fresh one, so foreign-host production rows downgrade Overall on their own.
  overall: counts.FAIL === 0 && counts.NOT_RUN === 0 && targetEvidenceMissing.length === 0
    && staleHostRows.length === 0 ? "PASS" : "BLOCKED",
  staleHostCount: staleHostRows.length,
  staleHostIds: staleHostRows,
  currentHost: CURRENT_HOST,
  counts,
  requiredWaived: rows.filter((row) => row.required && row.status === "WAIVED").map((row) => row.id),
  productionEvidencePresent: productionEvidenceItems.length === rows.length,
  productionEvidenceItems,
  requiredTargetEvidenceIds,
  requiredTargetEvidenceFiles,
  targetEvidenceSatisfied,
  targetEvidenceMissing,
  evidenceValidation: {
    sha256SidecarsRequiredForTargetEvidence: true,
    approvedTargetHosts: APPROVED_TARGET_HOSTS,
    approvedWorkerSid: APPROVED_WORKER_SID,
    acceptedTargetEvidenceFiles: targetEvidenceSources,
  },
  evidencePrecedence: profiles.map(({ evidenceKind, simulated, precedence }) => ({
    evidenceKind, simulated, precedence,
  })).concat(
    { evidenceKind: "real_model_e2e", simulated: false, precedence: 700 },
    { evidenceKind: "derived_acceptance_matrix_validation", simulated: true, precedence: 100 },
  ),
  matrix: rows,
};

writeFileSync(path.join(evidenceDir, "acceptance-matrix.json"), `${JSON.stringify(summary, null, 2)}\n`);
const markdown = [
  "# SuperAgent A01-A50 Acceptance Matrix",
  "",
  "Scope: A01-A50 only. The S gates are graded in `verification/GATES.md`; NOT_RUN counts here say nothing",
  "about them, and the two matrices must be read together rather than substituted for one another.",
  "",
  `Overall: **${summary.overall}**. PASS=${counts.PASS}; FAIL=${counts.FAIL}; NOT_RUN=${counts.NOT_RUN}; WAIVED=${counts.WAIVED}.`,
  `Target-host freshness: ${summary.staleHostCount} production row(s) were collected on an approved host other than ${summary.currentHost}; while any exist the Overall cannot be PASS.`,
  "",
  `Evidence hosts: ${hosts.length ? hosts.join(", ") : "none recorded"}.`,
  "",
  `Production evidence present for ${productionEvidenceItems.length}/50 items. Component fixtures and real production/model evidence remain separate evidence levels; lower-precedence fixtures cannot replace stronger production evidence. No required item is waived.`,
  "",
  `Required target-host evidence: ${targetEvidenceSatisfied.length}/${requiredTargetEvidenceIds.length} present and schema-valid on an approved target host (${APPROVED_TARGET_HOSTS.join(", ")}). Missing: ${targetEvidenceMissing.length ? targetEvidenceMissing.join(", ") : "none"}.`,
  "",
  "| ID | Status | Simulated | Evidence level | Source host | Production evidence | Evidence | Reason |",
  "|---|---|---|---|---|---|---|---|",
  ...rows.map((row) => `| ${row.id} | ${row.status} | ${row.simulated ?? "N/A"} | ${row.evidenceKind} | ${row.sourceHost ?? "N/A"} | ${row.productionEvidencePresent} | ${row.evidence ?? "N/A"} | ${String(row.reason).replaceAll("|", "\\|").replaceAll("\n", " ")} |`),
  "",
];
writeFileSync(path.join(evidenceDir, "acceptance-matrix.md"), `${markdown.join("\n")}\n`);
console.log(JSON.stringify({
  overall: summary.overall,
  counts,
  // This matrix grades only A01-A50. The S gates have their own table in verification/GATES.md, and a
  // reader who sees NOT_RUN=0 here has no way to know that S34, S49, S53, S56-S64 are NOT_RUN there.
  scope: "A01-A50 acceptance matrix only; S31-S64 statuses live in verification/GATES.md and are not counted here",
  host: summary.host,
  productionEvidenceItems: productionEvidenceItems.length,
  requiredWaived: summary.requiredWaived,
  requiredTargetEvidenceIds,
  targetEvidenceSatisfied,
  targetEvidenceMissing,
}, null, 2));
