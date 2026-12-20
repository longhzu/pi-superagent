import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalJson, sha256, type Assignment, type CheckRun, type CommandTemplate, type Mandate, type ProjectPolicy, type ReviewerReport } from "@superagent/contracts";
import type { SuperAgentConfig } from "../config.js";
import type { Store } from "../store/store.js";
import type { WorkspaceManager } from "../workspace/workspace-manager.js";
import type { WorkerControl } from "../worker/worker-client.js";
import type { ModelBroker } from "../broker/model-broker.js";
import { deliveryVerificationCommands, evidenceForPrompt, executionEvidenceForPrompt, parseReviewerReport, validateReviewerReport, type ReviewerSalvageAudit } from "./reviewer.js";
import { evaluateRepairRound, normalizeFailureSignature } from "../domain/usage.js";
import { assertProfileEnabled, profileSnapshot } from "../models/profile-registry.js";
import type { MemoryFacade } from "../memory/semantic-memory.js";
import type { SharedMemoryLike } from "../memory/shared-memory.js";
import { cleanGitEnv, runGit } from "../workspace/git.js";

const exec = promisify(execFile);
function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 3))}...`;
}

export class DeliveryService {
  private readonly finalizing = new Set<string>();
  private readonly reviewRetries = new Set<string>();
  constructor(
    private readonly config: SuperAgentConfig,
    private readonly store: Store,
    private readonly workspaces: WorkspaceManager,
    private readonly worker: WorkerControl,
    private readonly broker: ModelBroker,
    private readonly memory: MemoryFacade | null = null,
    private readonly sharedMemory: SharedMemoryLike | null = null,
  ) {}

  async begin(ticketId: string, stop: () => Promise<void>): Promise<void> {
    if (this.finalizing.has(ticketId)) return;
    this.finalizing.add(ticketId);
    try {
      const task = this.store.getTask(ticketId);
      const mandate = task.mandate;
      const assignment = task.activeAssignmentId ? this.store.getAssignment(task.activeAssignmentId) : null;
      if (!mandate || !assignment) throw new Error("Finalization requires a Mandate and active Assignment.");
      const project = this.config.projects.find((item) => item.id === task.projectId);
      if (!project) throw new Error("Project policy disappeared.");
      this.store.updateTask(ticketId, { state: "VERIFYING" });
      this.store.updateAssignment(assignment.id, { state: "VERIFYING" });
      await stop();
      this.broker.revokeTicket(ticketId);
      this.store.closeActiveBudgetSegments(ticketId, "worker_stopped_for_finalization");
      this.store.invalidateEvidence(ticketId);
      const candidate = await this.workspaces.createCandidate(mandate, project);
      this.store.updateAssignment(assignment.id, { workspaceDigest: candidate.workspaceDigest });
      this.store.appendEvent(ticketId, { type: "candidate_commit", message: "Clean final clone and candidate commit created.", data: { finalHead: candidate.finalHead, finalTree: candidate.finalTree, changed: candidate.changed, deleted: candidate.deleted } });
      const bindingEvidence: unknown[] = [];
      const verificationCommands = deliveryVerificationCommands(mandate.contract);
      let allPassed = verificationCommands.length > 0;
      for (const command of verificationCommands) {
        const checkRunId = randomUUID();
        const verificationPath = await this.workspaces.createVerification(ticketId, candidate.finalHead, checkRunId);
        const runtimePath = path.join(this.config.controlDir, "exports", ticketId, `runtime-${checkRunId}.json`);
        writeFileSync(runtimePath, `${canonicalJson(this.workspaces.runtimeManifest([command], verificationPath))}\n`, { encoding: "utf8", mode: 0o600 });
        const operationId = randomUUID();
        this.store.beginOperation({ id: operationId, kind: "verify", ticketId, assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration });
        this.store.markOperation(operationId, "DISPATCHED");
        let result;
        try {
          result = await this.worker.verify({
            operationId, ticketId, assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration,
            workerSlot: assignment.workerSlot ?? "worker-1",
            approvalHash: mandate.approvalHash, checkRunId, commandId: command.id, workspacePath: verificationPath,
            mandatePath: path.join(this.config.controlDir, "exports", ticketId, "mandate.json"), commandRuntimePath: runtimePath,
            finalHead: candidate.finalHead, finalTree: candidate.finalTree,
            powerShellExecutable: this.config.powerShellExecutable, workerHome: this.config.workerHome, workerEnvironment: this.config.workerEnvironment,
          });
          this.store.markOperation(operationId, "ACKNOWLEDGED", { ...result, output: undefined });
        } catch (error) {
          this.store.markOperation(operationId, "UNKNOWN", { error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
        const logPath = path.join(this.config.evidenceDir, ticketId, `${checkRunId}.log`);
        mkdirSync(path.dirname(logPath), { recursive: true });
        writeFileSync(logPath, result.output, { encoding: "utf8", mode: 0o600 });
        const logSha256 = sha256(result.output);
        const run: CheckRun = {
          id: checkRunId, ticketId, assignmentId: assignment.id, finalHead: candidate.finalHead, finalTree: candidate.finalTree,
          commandId: command.id, status: result.status, exitCode: result.exitCode, logPath, logSha256,
          startedAt: result.startedAt, endedAt: result.endedAt,
        };
        this.store.recordCheckRun(run);
        this.store.recordEvidence({ id: randomUUID(), ticketId, kind: "verification_log", path: logPath, sha256: logSha256, finalHead: candidate.finalHead, finalTree: candidate.finalTree, checkRunId, valid: true, createdAt: new Date().toISOString() });
        this.store.appendEvent(ticketId, {
          type: "verification_result",
          level: result.status === "PASS" && result.exitCode === 0 ? "success" : "error",
          message: `Final verification ${command.id} recorded as ${result.status}.`,
          data: {
            checkRunId, commandId: command.id, status: result.status, exitCode: result.exitCode,
            finalHead: candidate.finalHead, finalTree: candidate.finalTree, runtimeDigest: result.runtimeDigest,
          },
        });
        bindingEvidence.push({ baseCommit: mandate.contract.baseCommit, finalHead: candidate.finalHead, finalTree: candidate.finalTree, contractHash: mandate.contractHash, policyVersion: mandate.policyVersion, runtimeDigest: result.runtimeDigest, checkRunId, status: result.status });
        if (result.status !== "PASS" || result.exitCode !== 0) allPassed = false;
      }
      const evidencePath = path.join(this.config.evidenceDir, ticketId, `${candidate.finalHead}-evidence.json`);
      mkdirSync(path.dirname(evidencePath), { recursive: true });
      writeFileSync(evidencePath, `${canonicalJson(bindingEvidence)}\n`, { encoding: "utf8", mode: 0o600 });
      this.store.recordEvidence({ id: randomUUID(), ticketId, kind: "bound_verification", path: evidencePath, sha256: sha256(readFileSync(evidencePath)), finalHead: candidate.finalHead, finalTree: candidate.finalTree, checkRunId: null, valid: true, createdAt: new Date().toISOString() });
      this.store.appendEvent(ticketId, {
        type: "delivery_evidence_bound",
        level: "success",
        message: "Final verification evidence bound to the immutable final HEAD/tree.",
        data: {
          finalHead: candidate.finalHead, finalTree: candidate.finalTree,
          checkRunIds: bindingEvidence.map((item) => (item as { checkRunId?: string }).checkRunId).filter(Boolean),
        },
      });
      if (!allPassed) {
        const failedRuns = this.store.listCheckRuns(ticketId, candidate.finalHead).filter((run) => run.assignmentId === assignment.id);
        const failureSummary = failedRuns.map((run) => `${run.commandId}: ${run.status} exit=${run.exitCode ?? "null"}\n${readFileSync(run.logPath, "utf8")}`).join("\n").slice(0, 12000);
        const progressDigest = sha256(canonicalJson({
          workspaceDigest: candidate.workspaceDigest,
          checks: failedRuns.map((run) => ({ commandId: run.commandId, status: run.status, exitCode: run.exitCode })),
          normalizedFailure: normalizeFailureSignature(failureSummary),
        }));
        const decision = evaluateRepairRound({
          round: this.store.listRepairAttempts(ticketId).length,
          error: failureSummary,
          progressDigest,
          previous: this.store.getLatestRepairAttempt(ticketId),
          maxRounds: mandate.contract.budget.repairRounds,
        });
        const attempt = this.store.recordRepairAttempt({
          ticketId, assignmentId: assignment.id, finalHead: candidate.finalHead,
          failureSignature: decision.failureSignature, progressDigest, failureSummary,
        });
        const exhausted = attempt.round >= mandate.contract.budget.repairRounds;
        const state = decision.allowRepair ? "QUEUED" : exhausted ? "BUDGET_EXHAUSTED" : "FAILED";
        this.store.updateTask(ticketId, {
          state, activeAssignmentId: null,
          failureReason: decision.allowRepair
            ? `Verification failed; repair round ${attempt.round + 1} is queued.`
            : decision.reason,
        });
        this.store.updateAssignment(assignment.id, { state: decision.allowRepair ? "STOPPED" : state });
        this.store.appendEvent(ticketId, {
          type: decision.allowRepair ? "repair_queued" : "repair_stopped",
          level: decision.allowRepair ? "warn" : "error",
          message: decision.allowRepair ? `Repair round ${attempt.round + 1} queued after failed verification.` : decision.reason!,
          data: { failedRound: attempt.round, nextRepairRound: decision.allowRepair ? attempt.round + 1 : null, finalHead: candidate.finalHead, failureSignature: decision.failureSignature, progressDigest },
        });
        return;
      }
      const diff = await this.workspaces.finalDiff(ticketId, mandate.contract.baseCommit, candidate.finalHead);
      await this.dispatchReview(ticketId, {
        ticketId, mandate, assignment,
        finalHead: candidate.finalHead, finalTree: candidate.finalTree,
        verificationCommands, diff,
      });
    } catch (error) {
      const assignmentId = this.store.getTask(ticketId).activeAssignmentId;
      this.store.invalidateEvidence(ticketId);
      this.store.updateTask(ticketId, { state: "FAILED", activeAssignmentId: null, failureReason: error instanceof Error ? error.message : String(error) });
      if (assignmentId) this.store.updateAssignment(assignmentId, { state: "FAILED" });
      this.store.appendEvent(ticketId, { type: "delivery_failed", level: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.finalizing.delete(ticketId);
    }
  }

  private async dispatchReview(ticketId: string, input: {
    ticketId: string; mandate: Mandate; assignment: Assignment;
    finalHead: string; finalTree: string; verificationCommands: CommandTemplate[]; diff: string;
    attempt?: number;
  }): Promise<void> {
    const { mandate, assignment, finalHead, finalTree, verificationCommands, diff } = input;
    const attempt = input.attempt ?? 1;
    const reviewPrompt = JSON.stringify({
      instruction: "Independently review only. All required evidence is supplied here: do not call tools and return the report in this first response. Return one syntactically valid JSON ReviewerReport with every array and object closed, no markdown, comments, or trailing commas. Return only the schema fields; never echo executionEvidence or other prompt material back as report keys. Do not invent execution evidence; NOT_RUN remains NOT_RUN. Only deliveryVerificationCommandIds require final CheckRuns; use executionEvidence for background Jobs, delegated Agents, and driver-attested acceptance checks.",
      schema: { schemaVersion: "0.1", ticketId, finalHead, finalTree, checkRunIds: this.store.listCheckRuns(ticketId, finalHead).filter((run) => run.assignmentId === assignment.id).map((run) => run.id), overall: "PASS|FAIL|NOT_RUN", acceptance: mandate.contract.acceptance.map((item) => ({ id: item.id, status: "PASS|FAIL|NOT_RUN", reason: "specific evidence" })), issues: [{ severity: "low|medium|high", path: "optional", detail: "specific issue" }] },
      contract: mandate.contract,
      deliveryVerificationCommandIds: verificationCommands.map((command) => command.id),
      diff,
      evidence: evidenceForPrompt(this.store, ticketId, finalHead, assignment.id),
      executionEvidence: executionEvidenceForPrompt(this.store, ticketId),
      ...(attempt > 1 ? { retryNotice: "The previous response was not parseable JSON. Re-review the same evidence independently and return the complete report with every delimiter closed. Do not shorten the reasons to fit; close the JSON." } : {}),
    });
    assertProfileEnabled(this.config.reviewerProfile, this.store.getFeatureFlags());
    const reviewerProfile = profileSnapshot(this.config.reviewerProfile);
    const token = this.broker.issueToken({
      ticketId, mandateId: mandate.mandateId, assignmentId: assignment.id,
      leaseGeneration: assignment.leaseGeneration, role: "Reviewer",
    });
    const operationId = randomUUID();
    this.store.beginOperation({ id: operationId, kind: "review", ticketId, assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration });
    this.store.updateTask(ticketId, { state: "REVIEWING" });
    this.store.updateAssignment(assignment.id, { state: "REVIEWING" });
    this.store.markOperation(operationId, "DISPATCHED");
    this.store.appendEvent(ticketId, {
      type: "review_dispatched",
      message: "Read-only Reviewer session dispatched against bound evidence.",
      data: {
        operationId, finalHead, finalTree,
        executor: reviewerProfile.executorKind, profileId: reviewerProfile.profileId,
        resolvedModelId: reviewerProfile.resolvedModelId, metered: reviewerProfile.metered,
        ...(attempt > 1 ? { attempt } : {}),
      },
    });
    try {
      const verificationPath = this.workspaces.verificationPath(ticketId, this.store.listCheckRuns(ticketId, finalHead).filter((run) => run.assignmentId === assignment.id)[0]!.id);
      await this.workspaces.lockVerificationForReview(verificationPath);
      const response = await this.worker.review({
        operationId, ticketId, assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration, approvalHash: mandate.approvalHash,
        workerSlot: assignment.workerSlot ?? "worker-1",
        executor: reviewerProfile.executorKind, profileId: reviewerProfile.profileId, profile: reviewerProfile,
        workspacePath: verificationPath, mandatePath: path.join(this.config.controlDir, "exports", ticketId, "mandate.json"),
        commandRuntimePath: path.join(this.config.controlDir, "exports", ticketId, "commands.json"), brokerToken: token.token, brokerPort: this.broker.port,
        soulPath: this.config.soulPath, gateExtensionPath: this.config.gateExtensionPath, piCliPath: this.config.piCliPath,
        nodeExecutable: this.config.nodeExecutable, powerShellExecutable: this.config.powerShellExecutable, workerHome: this.config.workerHome,
        codexCliPath: this.config.codexCliPath, codexHomePath: this.config.codexHomePath,
        workerEnvironment: this.config.workerEnvironment,
        prompt: reviewPrompt,
      });
      this.store.markOperation(operationId, "ACKNOWLEDGED", response);
    } catch (error) {
      this.store.markOperation(operationId, "UNKNOWN", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  // The re-review reuses the first dispatch verbatim: same bound evidence, same read-only Reviewer
  // profile, same Mandate and lease. Only a fresh broker token and operation id are issued.
  private async redispatchReview(ticketId: string): Promise<void> {
    const task = this.store.getTask(ticketId);
    const mandate = task.mandate;
    const assignment = task.activeAssignmentId ? this.store.getAssignment(task.activeAssignmentId) : null;
    if (!mandate || !assignment) throw new Error("Re-review requires a bound Mandate and Assignment.");
    const runs = this.store.listCheckRuns(ticketId).filter((run) => run.assignmentId === assignment.id);
    const latest = runs.at(-1);
    if (!latest) throw new Error("Re-review has no raw checks.");
    await this.workspaces.assertFinalUnchanged(ticketId, latest.finalHead, latest.finalTree, assignment.workspaceDigest ?? undefined);
    await this.worker.stop({
      operationId: randomUUID(), ticketId, assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration,
      workerSlot: assignment.workerSlot ?? "worker-1",
    });
    const diff = await this.workspaces.finalDiff(ticketId, mandate.contract.baseCommit, latest.finalHead);
    await this.dispatchReview(ticketId, {
      ticketId, mandate, assignment,
      finalHead: latest.finalHead, finalTree: latest.finalTree,
      verificationCommands: deliveryVerificationCommands(mandate.contract), diff, attempt: 2,
    });
  }

  async complete(ticketId: string, assistantText: string): Promise<void> {
    const task = this.store.getTask(ticketId);
    const assignment = task.activeAssignmentId ? this.store.getAssignment(task.activeAssignmentId) : null;
    if (!assignment || !task.mandate) throw new Error("Review completion has no bound Assignment/Mandate.");
    const runs = this.store.listCheckRuns(ticketId);
    const latest = runs.at(-1);
    if (!latest) throw new Error("Review completion has no raw checks.");
    try {
      await this.workspaces.assertFinalUnchanged(ticketId, latest.finalHead, latest.finalTree, assignment.workspaceDigest ?? undefined);
      const salvageAudit: ReviewerSalvageAudit = { strippedKeys: [], closedDelimiters: [] };
      let report: ReviewerReport;
      try {
        report = parseReviewerReport(assistantText, salvageAudit);
      } catch (error) {
        // A report that cannot be parsed at all is a transport defect, not a verdict. Re-ask the
        // same read-only Reviewer once against the same bound evidence rather than failing a
        // delivery whose checks already passed. The retry never edits the model's answer.
        if (this.reviewRetries.has(ticketId)) throw error;
        this.reviewRetries.add(ticketId);
        this.store.appendEvent(ticketId, {
          type: "review_report_unparseable",
          level: "warn",
          message: `Reviewer report could not be parsed; one re-review requested: ${error instanceof Error ? error.message : String(error)}`,
          data: { finalHead: latest.finalHead, finalTree: latest.finalTree, attempt: 1 },
        });
        await this.redispatchReview(ticketId);
        return;
      }
      this.store.appendEvent(ticketId, {
        type: "review_report_received",
        message: "Structured read-only Reviewer report received.",
        data: {
          finalHead: report.finalHead, finalTree: report.finalTree, checkRunIds: report.checkRunIds, overall: report.overall,
          ...(salvageAudit.strippedKeys.length > 0 ? { strippedEchoKeys: salvageAudit.strippedKeys } : {}),
          ...(salvageAudit.closedDelimiters?.length ? { closedDelimiters: salvageAudit.closedDelimiters } : {}),
          ...(this.reviewRetries.has(ticketId) ? { reviewAttempt: 2 } : {}),
        },
      });
      this.store.saveReviewReport(report);
      const verdict = validateReviewerReport({ store: this.store, contract: task.mandate.contract, report, finalHead: latest.finalHead, finalTree: latest.finalTree, assignmentId: assignment.id });
      if (!verdict.delivered) throw new Error(verdict.reasons.join(" "));
      this.broker.revokeTicket(ticketId);
      // A full-access Ticket is the only kind allowed to write remotely. Publishing happens after every
      // gate and the read-only Reviewer have passed, and a configured step that fails keeps the Ticket
      // from being recorded as delivered. Capability comes from the verified Mandate, never from input.
      if (task.mandate.contract.remoteWrite === true && task.mandate.contract.productionAccess === true) {
        const project = this.config.projects.find((item) => item.id === task.projectId);
        if (!project) throw new Error("Project policy disappeared before remote publish.");
        await this.publishFullAccess(ticketId, project);
      }
      this.store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null, failureReason: null });
      this.store.updateAssignment(assignment.id, { state: "DELIVERED" });
      this.store.appendEvent(ticketId, { type: "delivered", level: "success", message: "Control plane validated evidence and read-only Reviewer report.", data: { finalHead: latest.finalHead, finalTree: latest.finalTree } });
      // P0-021: the authoritative delivery fact enters the unified work-item stream with safe
      // references only; the query path reads this and never re-runs checks.
      this.store.recordDeliveryFact({
        ticketId, kind: "delivered",
        finalHead: latest.finalHead, finalTree: latest.finalTree,
        sourceId: `delivery:${ticketId}:${latest.finalHead}:${latest.finalTree}`,
      });
      // Best-effort and last: the Ticket is already delivered, and an optional memory write must never
      // change that verdict. The method records its own skip/retain event and never throws.
      await this.retainDelivered(ticketId, latest.finalHead, latest.finalTree, report.overall);
    } catch (error) {
      this.store.invalidateEvidence(ticketId);
      this.store.updateTask(ticketId, { state: "FAILED", activeAssignmentId: null, failureReason: error instanceof Error ? error.message : String(error) });
      this.store.updateAssignment(assignment.id, { state: "FAILED" });
      this.store.appendEvent(ticketId, {
        type: "review_failed",
        level: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      // P0-021: a failed finalization invalidates the prior delivery evidence; record it.
      this.store.recordDeliveryFact({
        ticketId, kind: "delivery_invalidated",
        finalHead: latest.finalHead, finalTree: latest.finalTree,
        sourceId: `delivery:${ticketId}:${latest.finalHead}:${latest.finalTree}:invalidated`,
      });
    }
  }

  /**
   * The operator-configured remote half of a full-access delivery. No shell is ever invoked: the push is a
   * git argv and the publish step is an execFile argv, both from the protected project file. Output and
   * environment values are deliberately not written to events or evidence.
   */
  private async publishFullAccess(ticketId: string, project: ProjectPolicy): Promise<void> {
    if (!project.pushBranch && !project.publishCommand) {
      this.store.appendEvent(ticketId, {
        type: "full_access_publish_skipped", level: "warn",
        message: "Full-access delivery has no push branch or publish command configured; remote publish was skipped.",
        data: { projectId: project.id },
      });
      return;
    }
    const workspace = this.workspaces.finalPath(ticketId);
    if (project.pushBranch) {
      try {
        // The workspace clone deliberately drops origin, so resolve the operator-configured remote
        // address from the project source checkout and push to it explicitly. Credentials travel only
        // through the protected project file environment, never through argv or event data.
        const remoteUrl = await runGit(this.config.gitExecutable, project.sourcePath,
          ["-C", project.sourcePath, "remote", "get-url", "origin"], cleanGitEnv());
        if (!remoteUrl) throw new Error("The project source has no origin remote.");
        await runGit(this.config.gitExecutable, workspace,
          ["-C", workspace, "push", remoteUrl, `HEAD:refs/heads/${project.pushBranch}`],
          { ...cleanGitEnv(), ...(project.pushEnv ?? {}) });
        this.store.appendEvent(ticketId, {
          type: "full_access_push", level: "success",
          message: `Pushed the verified delivery to origin/${project.pushBranch}.`,
          data: { projectId: project.id, branch: project.pushBranch },
        });
      } catch (error) {
        // A git failure message can echo the remote URL (which may embed a token); record only the exit status.
        const code = (error as { code?: number | string }).code;
        throw new Error(`Remote push to origin/${project.pushBranch} failed (${code === undefined ? "unknown exit" : `exit ${code}`}); the remote address and output are not recorded.`);
      }
    }
    if (project.publishCommand) {
      const { executable, args, timeoutMs, env } = project.publishCommand;
      try {
        await exec(executable, args, {
          cwd: workspace, env: { ...process.env, ...env }, timeout: timeoutMs,
          windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "utf8",
        });
        this.store.appendEvent(ticketId, {
          type: "full_access_publish", level: "success",
          message: "Configured publish command completed after verified delivery.",
          data: { projectId: project.id, executable },
        });
      } catch (error) {
        // The raw message can contain argv or output; only the exit status is recorded.
        const code = (error as { code?: number | string }).code;
        throw new Error(`Publish command failed (${code === undefined ? "unknown exit" : `exit ${code}`}); credentials and output are not recorded.`);
      }
    }
  }

  /**
   * Writes a short, non-secret delivery summary into the semantic memory bank when the hindsight flag is
   * on and a provider is configured. The summary is derived from control-plane state only; it carries no
   * credential, prompt, argv or log. One deterministic source reference (the ticket id) means a repeated
   * delivery of the same Ticket addresses the same provider document rather than a new one.
   */
  private async retainDelivered(ticketId: string, finalHead: string, finalTree: string, overall: string): Promise<void> {
    if (this.memory === null) return;
    try {
      if (!this.store.getFeatureFlags().hindsight) return;
      const task = this.store.getTask(ticketId);
      const summary = [
        `Ticket ${task.id} in project ${task.projectId} was delivered.`,
        `Request: ${clipText(task.requestText, 600)}`,
        `Final commit ${finalHead.slice(0, 12)}, tree ${finalTree.slice(0, 12)}.`,
        `Reviewer overall: ${overall}.`,
        `Delivered at ${new Date().toISOString()}.`,
      ].join("\n");
      const outcome = await this.memory.retain({
        projectId: task.projectId, ticketId: task.id, dataCategory: "task", summary, sourceRefId: task.id,
      });
      if (outcome.record) {
        this.store.appendEvent(ticketId, {
          type: "semantic_memory_retained", level: "info",
          message: "Delivered summary retained in the semantic memory bank.",
          data: { provider: "hindsight", externalId: outcome.record.externalId, projectId: task.projectId },
        });
      } else {
        this.store.appendEvent(ticketId, {
          type: "semantic_memory_retain_skipped", level: "warn",
          message: `Delivered summary was not retained: ${clipText(outcome.reason ?? "provider unavailable", 300)}`,
          data: { provider: "hindsight", available: outcome.available, projectId: task.projectId },
        });
      }
      if (this.sharedMemory) {
        try {
          const shared = await this.sharedMemory.retain({
            projectId: task.projectId, ticketId: task.id, role: "executor", dataCategory: "task",
            summary, sourceRefId: task.id,
          });
          if (shared.record) {
            this.store.appendEvent(ticketId, {
              type: "shared_memory_retained", level: "info",
              message: "Delivered summary retained in the shared memory bank.",
              data: { provider: "hindsight-shared", externalId: shared.record.externalId, projectId: task.projectId, role: "executor" },
            });
          } else {
            this.store.appendEvent(ticketId, {
              type: "shared_memory_retain_skipped", level: "warn",
              message: `Delivered summary was not retained in the shared bank: ${clipText(shared.reason ?? "provider unavailable", 300)}`,
              data: { provider: "hindsight-shared", available: shared.available, projectId: task.projectId, role: "executor" },
            });
          }
        } catch (error) {
          this.store.appendEvent(ticketId, {
            type: "shared_memory_retain_skipped", level: "warn",
            message: `Delivered summary was not retained in the shared bank: ${clipText(error instanceof Error ? error.message : String(error), 300)}`,
            data: { provider: "hindsight-shared", projectId: task.projectId, role: "executor" },
          });
        }
      }
    } catch (error) {
      try {
        this.store.appendEvent(ticketId, {
          type: "semantic_memory_retain_skipped", level: "warn",
          message: `Delivered summary was not retained: ${clipText(error instanceof Error ? error.message : String(error), 300)}`,
        });
      } catch { /* the delivered verdict already stands; a failed audit note must not undo it */ }
    }
  }

  async auditDelivered(): Promise<void> {
    for (const task of this.store.listTasks().filter((item) => item.state === "DELIVERED")) {
      try {
        const detail = this.store.getTask(task.id);
        const assignment = this.store.getLatestAssignment(detail.id);
        const report = this.store.getReviewReport(detail.id);
        if (!assignment?.workspaceDigest || !report || !detail.mandate) throw new Error("Delivered Ticket lost its bound Assignment, Mandate or Reviewer report.");
        await this.workspaces.assertFinalUnchanged(detail.id, report.finalHead, report.finalTree, assignment.workspaceDigest);
        const verdict = validateReviewerReport({ store: this.store, contract: detail.mandate.contract, report, finalHead: report.finalHead, finalTree: report.finalTree, assignmentId: assignment.id });
        if (!verdict.delivered) throw new Error(`Delivered evidence is no longer valid: ${verdict.reasons.join(" ")}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const assignment = this.store.getLatestAssignment(task.id);
        // P0-021: read the bound report BEFORE invalidation marks it invalid, so the
        // invalidation fact keeps the candidate references it withdraws.
        const withdrawnReport = this.store.getReviewReport(task.id);
        this.broker.revokeTicket(task.id);
        this.store.invalidateEvidence(task.id);
        this.store.updateTask(task.id, { state: "FAILED", activeAssignmentId: null, failureReason: reason });
        if (assignment) this.store.updateAssignment(assignment.id, { state: "FAILED" });
        this.store.appendEvent(task.id, { type: "delivery_invalidated", level: "error", message: reason });
        this.store.recordDeliveryFact({
          ticketId: task.id, kind: "delivery_invalidated",
          finalHead: withdrawnReport?.finalHead ?? null, finalTree: withdrawnReport?.finalTree ?? null,
          sourceId: `delivery:${task.id}:${withdrawnReport?.finalHead ?? "unknown"}:audit-invalidated`,
        });
      }
    }
  }
}
