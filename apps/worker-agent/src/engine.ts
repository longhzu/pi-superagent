import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  verifyMandate,
  type ExecutorKind,
  type ExecutorProfileSnapshot,
  type ExecutorUsageSnapshot,
  type Mandate,
  type WorkerJobStatus,
  type WorkerPendingAction,
  type WorkerStatus,
} from "@superagent/contracts";
import { loadGateContext, resolveApprovedCommand } from "./gate.js";
import { forceTerminateProcessTree, scriptPath, verificationInvocation } from "./job-host.js";
import { OperationStore, WorkerPredispatchError, type WorkerRequest } from "./protocol.js";
import { clearPiAgentCredentials, preparePiAgentDirectory } from "./rpc.js";

/**
 * Write a state file so that a process killed at any instant leaves either the previous contents or the new
 * ones, never a half-written file.
 *
 * This is a durability fix, not a tidiness one. `persist()` used to `writeFileSync` straight onto the live
 * path, and a SIGKILL landing inside that write truncates the file to zero bytes. The reader above then
 * throws "Worker slot state is unreadable; refusing automatic recovery." - which is the correct fail-closed
 * behaviour, but it was being triggered by our own non-atomic write rather than by genuine corruption. In
 * practice that means a Worker could destroy its own recoverability simply by being killed at an unlucky
 * moment, which is exactly the scenario the restart gates exist to test. A measured instance: an S24 run on
 * 2026-11-29 left `worker-home/superagent-state/slots.json` at 0 bytes and the harness died on the parse.
 *
 * Same directory, so the rename is atomic; the mode is applied before the rename so the file is never briefly
 * readable with looser permissions than the final one.
 */
function writeStateAtomic(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    // A failed rename must not leave litter that a later run mistakes for state.
    try { if (existsSync(temporary)) unlinkSync(temporary); } catch { /* the original error is the one to surface */ }
    throw error;
  }
}
import { scopedWorkerEnvironment } from "./environment.js";
import { workspaceDigest } from "./workspace-digest.js";
import {
  createProtectedWorkspaceSnapshot,
  findProtectedWorkspaceViolations,
  type ProtectedWorkspaceSnapshot,
} from "./workspace-policy.js";
import { CodexRuntimeAdapter } from "./runtimes/codex-adapter.js";
import { PiRuntimeAdapter } from "./runtimes/pi-adapter.js";
import type { RuntimeCallbacks, WorkerRuntime } from "./runtimes/runtime-adapter.js";

interface Current {
  workerSlot: string;
  agentNodeId: string | null;
  agentMode: "worker" | "read_only";
  agentRole: "standard" | "coordinator";
  executor: ExecutorKind;
  profileId: string | null;
  profile: ExecutorProfileSnapshot | null;
  allowedRoots: string[];
  ticketId: string; assignmentId: string; leaseGeneration: number; approvalHash?: string;
  workspacePath: string; workspaceDigest: string; mandatePath: string; commandRuntimePath: string;
  state: WorkerStatus["state"]; role: "Worker" | "Reviewer";
  sessionPath: string | null; sessionCursor: string | null; pendingActions: WorkerPendingAction[];
  inputs: Array<{ id: string; body: string; state: "DELIVERED" | "OBSERVED" | "ACTED" }>;
  executorUsage: ExecutorUsageSnapshot | null;
  assistantText: string | null; error: string | null;
  standingApproval: StandingApproval | null;
}

interface StandingApproval {
  enabledAt: string;
  enabledBy: string;
  actionId: string;
  assignmentId: string;
  leaseGeneration: number;
  approvalHash: string;
  approvedActionIds: string[];
}

interface JobRecord {
  jobId: string;
  ticketId: string;
  assignmentId: string;
  agentNodeId: string | null;
  workerSlot: string;
  state: WorkerJobStatus["state"];
  pid: number | null;
  logPath: string;
  logSha256: string | null;
  exitCode: number | null;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
  requestPath: string;
}

export class WorkerEngine {
  private readonly currents = new Map<string, Current>();
  private readonly rpcs = new Map<string, WorkerRuntime>();
  private readonly piAgentDirectories = new Map<string, string>();
  private readonly workspaceSnapshots = new Map<string, ProtectedWorkspaceSnapshot>();
  private readonly slotsPath: string;
  private readonly legacyCurrentPath: string;
  private readonly jobsPath: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly jobChildren = new Map<string, ChildProcess>();
  constructor(private readonly workerHome: string, private readonly operations: OperationStore) {
    this.slotsPath = path.join(workerHome, "superagent-state", "slots.json");
    this.legacyCurrentPath = path.join(workerHome, "superagent-state", "current.json");
    this.jobsPath = path.join(workerHome, "superagent-state", "jobs.json");
    try {
      const stored = JSON.parse(readFileSync(this.slotsPath, "utf8")) as Record<string, Current>;
      for (const [slot, current] of Object.entries(stored)) {
        if (!/^worker-[1-8]$/.test(slot) || current.workerSlot !== slot) throw new Error("Worker slot state is invalid.");
        current.inputs ??= [];
        current.agentNodeId ??= null;
        current.agentMode ??= "worker";
        current.agentRole ??= "standard";
        current.executor ??= "pi";
        current.profileId ??= current.executor === "pi" ? "pi-legacy-worker" : null;
        current.profile ??= null;
        current.executorUsage ??= null;
        current.allowedRoots ??= [];
        current.standingApproval ??= null;
        this.currents.set(slot, current);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Worker slot state is unreadable; refusing automatic recovery.");
      try {
        const legacy = JSON.parse(readFileSync(this.legacyCurrentPath, "utf8")) as Current;
        legacy.workerSlot = "worker-1";
        legacy.inputs ??= [];
        legacy.agentNodeId ??= null;
        legacy.agentMode ??= "worker";
        legacy.agentRole ??= "standard";
        legacy.executor ??= "pi";
        legacy.profileId ??= "pi-legacy-worker";
        legacy.profile ??= null;
        legacy.executorUsage ??= null;
        legacy.allowedRoots ??= [];
        legacy.standingApproval ??= null;
        this.currents.set(legacy.workerSlot, legacy);
      } catch (legacyError) {
        if ((legacyError as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Legacy Worker state is unreadable; refusing automatic recovery.");
      }
    }
    let changed = false;
    for (const current of this.currents.values()) {
      // A standing approval belongs to one live Worker process and Assignment.
      if (current.standingApproval) {
        current.standingApproval = null;
        changed = true;
      }
      if (["PREPARING", "RUNNING", "WAITING_USER"].includes(current.state)) {
        current.state = "STOPPED";
        current.error = "Worker restarted; previous process effects require control-plane reconciliation.";
        changed = true;
      }
    }
    if (changed || this.currents.size > 0) this.persist();
    try {
      const storedJobs = JSON.parse(readFileSync(this.jobsPath, "utf8")) as Record<string, JobRecord>;
      for (const [id, job] of Object.entries(storedJobs)) {
        if (job.jobId !== id) throw new Error("Job state binding is invalid.");
        if (job.state === "RUNNING") {
          job.state = "FAILED";
          job.error = "Worker restarted while the Job outcome was unknown; it was not replayed.";
          job.endedAt = new Date().toISOString();
          job.logSha256 = existsSync(job.logPath) ? createHash("sha256").update(readFileSync(job.logPath)).digest("hex") : null;
        }
        this.jobs.set(id, job);
      }
      this.persistJobs();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Worker Job state is unreadable; refusing automatic recovery.");
    }
  }

  async handle(request: WorkerRequest): Promise<unknown> {
    if (request.type === "status") return this.status(request);
    const replay = this.operations.replay(request.operationId);
    if (replay) return replay;
    this.operations.begin(request.operationId);
    let response: unknown;
    try {
      switch (request.type) {
        case "prepare": response = await this.prepare(request); break;
        case "start": response = await this.start(request, "Worker"); break;
        case "review": response = await this.startReview(request); break;
        case "stop": response = await this.stop(request); break;
        case "deliverInput": response = await this.deliverInput(request); break;
        case "wakeAgent": response = await this.wakeAgent(request); break;
        case "answerPendingAction": response = await this.answer(request); break;
        case "verify": response = await this.verify(request); break;
        case "startJob": response = await this.startJob(request); break;
        case "jobStatus": response = await this.jobStatus(request); break;
        case "stopJob": response = await this.stopJob(request); break;
      }
    } catch (error) {
      if (error instanceof WorkerPredispatchError) {
        this.operations.failPredispatch(request.operationId, error.message);
      }
      throw error;
    }
    this.operations.complete(request.operationId, response);
    return response;
  }

  private async prepare(request: Extract<WorkerRequest, { type: "prepare" }>): Promise<{ acknowledged: true }> {
    const workerSlot = request.workerSlot ?? "worker-1";
    const occupied = this.currents.get(workerSlot);
    if (occupied && ["PREPARING", "RUNNING", "WAITING_USER"].includes(occupied.state)) throw new Error(`Worker slot ${workerSlot} is occupied.`);
    const mandate = JSON.parse(readFileSync(request.mandatePath, "utf8")) as Mandate;
    if (!verifyMandate(mandate) || mandate.ticketId !== request.ticketId) throw new Error("Mandate verification failed.");
    if (workspaceDigest(request.workspacePath) !== request.workspaceDigest) throw new Error("Workspace digest differs at prepare.");
    this.currents.set(workerSlot, {
      workerSlot,
      agentNodeId: request.agentNodeId ?? null,
      agentMode: request.agentMode ?? "worker",
      agentRole: request.agentRole ?? "standard",
      executor: request.executor ?? "pi",
      profileId: request.profileId ?? (request.executor === "codex" || request.executor === "claude" || request.executor === "opencode" ? null : "pi-legacy-worker"),
      profile: request.profile ?? null,
      allowedRoots: request.allowedRoots ?? mandate.contract.allowedRoots,
      ticketId: request.ticketId, assignmentId: request.assignmentId, leaseGeneration: request.leaseGeneration,
      workspacePath: request.workspacePath, workspaceDigest: request.workspaceDigest, mandatePath: request.mandatePath,
      commandRuntimePath: request.commandRuntimePath, state: "PREPARING", role: "Worker", sessionPath: null,
      sessionCursor: null, pendingActions: [], inputs: [], executorUsage: null, assistantText: null, error: null,
      standingApproval: null,
    });
    this.persist();
    return { acknowledged: true };
  }

  private async start(request: Extract<WorkerRequest, { type: "start" }>, role: "Worker"): Promise<{ acknowledged: true }> {
    const current = this.assertCurrent(request);
    this.assertRequestBinding(current, request);
    const mandate = this.loadContext(request.workspacePath, request.mandatePath, request.commandRuntimePath, request.approvalHash, request.assignmentId, request.leaseGeneration).mandate;
    if (workspaceDigest(request.workspacePath) !== current.workspaceDigest) throw new Error("Workspace changed before start.");
    this.workspaceSnapshots.set(
      current.workerSlot,
      createProtectedWorkspaceSnapshot(request.workspacePath, current.allowedRoots),
    );
    current.approvalHash = request.approvalHash;
    current.state = "RUNNING";
    current.role = role;
    current.pendingActions = [];
    current.inputs = [];
    current.executorUsage = null;
    current.error = null;
    current.standingApproval = null;
    this.persist();
    const rpc = this.createRuntime(request, role);
    this.rpcs.set(current.workerSlot, rpc);
    try {
      await rpc.start();
      await rpc.prompt(request.prompt ?? JSON.stringify({
        instruction: "Execute this approved TaskContract now. Stay within scope, use the gate, run selected verification, and report concrete results. Do not push, commit, deploy, or access production/credentials.",
        contract: mandate.contract,
      }));
    } catch (error) {
      await rpc.stop();
      if (this.rpcs.get(current.workerSlot) === rpc) this.rpcs.delete(current.workerSlot);
      this.releasePiAgentCredentials(current.workerSlot);
      this.workspaceSnapshots.delete(current.workerSlot);
      throw error;
    }
    current.sessionPath = rpc.sessionPath;
    this.persist();
    return { acknowledged: true };
  }

  private async startReview(request: Extract<WorkerRequest, { type: "review" }>): Promise<{ acknowledged: true }> {
    const existing = this.assertCurrent(request);
    this.loadContext(request.workspacePath, request.mandatePath, request.commandRuntimePath, request.approvalHash, request.assignmentId, request.leaseGeneration);
    const reviewerExecutor = request.executor ?? "pi";
    const reviewerProfileId = request.profileId ?? (reviewerExecutor === "pi" ? "pi-legacy-reviewer" : null);
    if (request.profile && (
      request.profile.purpose !== "reviewer" ||
      request.profile.executorKind !== reviewerExecutor ||
      request.profile.profileId !== reviewerProfileId
    )) {
      throw new Error("Reviewer profile snapshot does not match the requested execution binding.");
    }
    const current: Current = {
      ...existing, approvalHash: request.approvalHash, workspacePath: request.workspacePath,
      mandatePath: request.mandatePath, commandRuntimePath: request.commandRuntimePath,
      executor: reviewerExecutor, profileId: reviewerProfileId, profile: request.profile ?? null,
      state: "RUNNING", role: "Reviewer", pendingActions: [], assistantText: null, error: null,
      sessionPath: null, sessionCursor: null, inputs: [], executorUsage: null, standingApproval: null,
    };
    this.currents.set(current.workerSlot, current);
    this.workspaceSnapshots.set(
      current.workerSlot,
      createProtectedWorkspaceSnapshot(request.workspacePath, current.allowedRoots),
    );
    this.persist();
    const rpc = this.createRuntime(request, "Reviewer");
    this.rpcs.set(current.workerSlot, rpc);
    try {
      await rpc.start();
      await rpc.prompt(request.prompt);
    } catch (error) {
      await rpc.stop();
      if (this.rpcs.get(current.workerSlot) === rpc) this.rpcs.delete(current.workerSlot);
      this.releasePiAgentCredentials(current.workerSlot);
      this.workspaceSnapshots.delete(current.workerSlot);
      throw error;
    }
    return { acknowledged: true };
  }

  private createRuntime(request: Extract<WorkerRequest, { type: "start" | "review" }>, role: "Worker" | "Reviewer"): WorkerRuntime {
    const workerSlot = request.workerSlot ?? this.slotFor(request);
    const assignmentId = request.assignmentId;
    const leaseGeneration = request.leaseGeneration;
    const slotCurrent = (): Current | null => {
      const current = this.currents.get(workerSlot);
      return current?.assignmentId === assignmentId && current.leaseGeneration === leaseGeneration ? current : null;
    };
    const callbacks: RuntimeCallbacks = {
      onPendingAction: (action) => {
        const current = slotCurrent();
        if (!current || current.pendingActions.some((item) => item.id === action.id)) return;
        this.handleRuntimePendingAction(current, action, this.rpcs.get(workerSlot)!);
      },
      onTurnStart: () => {
        const current = slotCurrent();
        if (!current) return;
        let changed = false;
        for (const input of current.inputs) {
          if (input.state === "DELIVERED") { input.state = "OBSERVED"; changed = true; }
        }
        if (changed) this.persist();
      },
      onExecutorUsage: (usage) => {
        const current = slotCurrent();
        if (!current) return;
        current.executorUsage = usage;
        this.persist();
      },
      onSettled: (text) => {
        const current = slotCurrent();
        if (!current) return;
        for (const input of current.inputs) {
          if (input.state === "OBSERVED") input.state = "ACTED";
        }
        current.assistantText = text;
        current.sessionPath = this.rpcs.get(workerSlot)?.sessionPath ?? null;
        current.sessionCursor = this.rpcs.get(workerSlot)?.sessionCursor ?? null;
        const snapshot = this.workspaceSnapshots.get(workerSlot);
        const violations = snapshot ? findProtectedWorkspaceViolations(snapshot) : [];
        if (violations.length > 0) {
          current.state = "FAILED";
          current.error = `Workspace mutation exceeded allowed roots: ${violations.slice(0, 20).join(", ")}`.slice(0, 4000);
        } else {
          current.state = role === "Reviewer" ? "REVIEW_COMPLETED" : "COMPLETED";
        }
        this.workspaceSnapshots.delete(workerSlot);
        this.persist();
      },
      onFailure: (error) => {
        const current = slotCurrent();
        if (!current) return;
        current.state = "FAILED";
        const sanitized = error.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
        current.error = [current.error, sanitized]
          .filter((value): value is string => Boolean(value))
          .join(" | ")
          .slice(0, 4000);
        this.persist();
        this.releasePiAgentCredentials(workerSlot);
        this.workspaceSnapshots.delete(workerSlot);
      },
    };
    if (request.executor === "codex") {
      if (!request.profile) throw new Error("Codex execution requires a bound profile snapshot.");
      if (!request.codexCliPath) throw new Error("Codex CLI path is missing.");
      if (!request.codexHomePath) throw new Error("Codex profile home is missing.");
      return new CodexRuntimeAdapter({
        cliPath: request.codexCliPath,
        sourceHomePath: request.codexHomePath,
        runHomePath: path.join(request.workerHome, "codex-runtime", request.agentNodeId ?? request.assignmentId),
        workspacePath: request.workspacePath,
        model: request.profile.resolvedModelId,
        reasoning: request.profile.effectiveReasoning,
        sandbox: request.agentMode === "read_only" ? "read-only" : "workspace-write",
        nodeExecutable: request.nodeExecutable,
        powerShellExecutable: request.powerShellExecutable,
        environment: scopedWorkerEnvironment(request.workerHome, request.workerEnvironment),
        callbacks,
      });
    }
    if (request.executor !== "pi") {
      throw new Error(`${request.executor} runtime adapter is not available on this Worker.`);
    }
    const piAgentDirectory = preparePiAgentDirectory(
      request.workerHome,
      request.agentNodeId ?? request.assignmentId,
      request.brokerToken,
    );
    this.piAgentDirectories.set(workerSlot, piAgentDirectory);
    return new PiRuntimeAdapter({
      ...request, role, runtimePath: request.commandRuntimePath,
      agentRole: request.agentRole ?? slotCurrent()?.agentRole ?? "standard",
      allowedRoots: request.allowedRoots ?? slotCurrent()?.allowedRoots,
      piAgentDir: piAgentDirectory,
      environment: scopedWorkerEnvironment(request.workerHome, request.workerEnvironment),
      ...callbacks,
    });
  }

  private async stop(request: Extract<WorkerRequest, { type: "stop" }>): Promise<{ acknowledged: true }> {
    const current = this.assertCurrent(request);
    const rpc = this.rpcs.get(current.workerSlot) ?? null;
    this.rpcs.delete(current.workerSlot);
    if (rpc) await rpc.stop();
    this.releasePiAgentCredentials(current.workerSlot);
    this.workspaceSnapshots.delete(current.workerSlot);
    current.state = "STOPPED";
    current.pendingActions = [];
    current.standingApproval = null;
    this.persist();
    return { acknowledged: true };
  }

  private releasePiAgentCredentials(workerSlot: string): void {
    const directory = this.piAgentDirectories.get(workerSlot);
    if (!directory) return;
    clearPiAgentCredentials(directory);
    this.piAgentDirectories.delete(workerSlot);
  }

  private status(request: Extract<WorkerRequest, { type: "status" }>): WorkerStatus {
    const current = this.assertCurrent(request);
    const rpc = this.rpcs.get(current.workerSlot);
    if (rpc) {
      current.sessionPath = rpc.sessionPath;
      current.sessionCursor = rpc.sessionCursor;
    }
    return {
      assignmentId: current.assignmentId, leaseGeneration: current.leaseGeneration, state: current.state,
      executor: current.executor ?? "pi", profileId: current.profileId ?? null,
      executorUsage: current.executorUsage ?? null,
      sessionPath: current.sessionPath, sessionCursor: current.sessionCursor,
      pendingActions: current.pendingActions,
      inputStates: current.inputs.map((input) => ({ id: input.id, state: input.state })),
      assistantText: current.assistantText, error: current.error,
    };
  }

  private async deliverInput(request: Extract<WorkerRequest, { type: "deliverInput" }>): Promise<{ acknowledged: true }> {
    const current = this.assertCurrent(request);
    if (current.approvalHash !== request.approvalHash) throw new Error("Approval hash does not match the active assignment.");
    const rpc = this.rpcs.get(current.workerSlot);
    if (!rpc) throw new Error("The Worker RPC is not running; Input was not delivered.");
    const existing = current.inputs.find((input) => input.id === request.inputId);
    if (existing && ["OBSERVED", "ACTED"].includes(existing.state)) return { acknowledged: true };
    if (existing) {
      existing.body = request.body;
      existing.state = "DELIVERED";
    } else {
      current.inputs.push({ id: request.inputId, body: request.body, state: "DELIVERED" });
    }
    current.state = "RUNNING";
    this.persist();
    await rpc.prompt(`[SUPERAGENT_INPUT:${request.inputId}]\n${request.body}`, "followUp");
    return { acknowledged: true };
  }

  private async wakeAgent(request: Extract<WorkerRequest, { type: "wakeAgent" }>): Promise<{ acknowledged: true }> {
    const current = this.assertCurrent(request);
    if (current.approvalHash !== request.approvalHash) throw new Error("Approval hash does not match the active assignment.");
    const rpc = this.rpcs.get(current.workerSlot);
    if (!rpc) throw new Error("The Worker RPC is not running; Agent wake was not delivered.");
    if (!["COMPLETED", "WAITING_CHILD", "RUNNING", "WAITING_USER"].includes(current.state)) {
      throw new Error(`Agent cannot be woken from Worker state ${current.state}.`);
    }
    if (current.state !== "WAITING_USER") current.state = "RUNNING";
    current.error = null;
    this.persist();
    try {
      await rpc.prompt(`[SUPERAGENT_WAKE]\n${request.reason}`, "followUp");
      return { acknowledged: true };
    } catch (error) {
      current.state = "FAILED";
      current.error = error instanceof Error ? error.message : String(error);
      this.persist();
      throw error;
    }
  }

  private async answer(request: Extract<WorkerRequest, { type: "answerPendingAction" }>): Promise<{ acknowledged: true }> {
    const remember = request.remember === true;
    if (remember !== (request.rememberedBy !== undefined)) {
      throw new WorkerPredispatchError("Standing approval intent and approver must be supplied together.");
    }
    if (remember && request.decision !== "APPROVED") {
      throw new WorkerPredispatchError("Standing approval can only be established by approving an action.");
    }
    if (remember && request.rememberedBy !== "Administrator") {
      throw new WorkerPredispatchError("Standing approval must be established by Administrator.");
    }
    let current: Current;
    try {
      current = this.assertCurrent(request);
    } catch (error) {
      throw new WorkerPredispatchError(error instanceof Error ? error.message : String(error));
    }
    if (current.approvalHash !== request.approvalHash) {
      throw new WorkerPredispatchError("Approval hash does not match the active assignment.");
    }
    const action = current.pendingActions.find((item) => item.id === request.actionId);
    if (!action || action.inputDigest !== request.inputDigest) {
      throw new WorkerPredispatchError("PendingAction is missing, consumed, or bound to different input.");
    }
    const rpc = this.rpcs.get(current.workerSlot);
    if (!rpc) throw new WorkerPredispatchError("RPC is unavailable; action was not dispatched.");
    rpc.answer(action.id, request.decision === "APPROVED");
    current.pendingActions = current.pendingActions.filter((item) => item.id !== action.id);
    current.state = "RUNNING";
    if (remember) {
      current.standingApproval = {
        enabledAt: new Date().toISOString(),
        enabledBy: request.rememberedBy!,
        actionId: action.id,
        assignmentId: current.assignmentId,
        leaseGeneration: current.leaseGeneration,
        approvalHash: request.approvalHash,
        approvedActionIds: [],
      };
    }
    this.persist();
    return { acknowledged: true };
  }

  /**
   * Resolve only a runtime confirmation under a standing approval bound to this
   * live Assignment, lease and Mandate. Gate blocks and lease failures happen
   * before confirmations exist and therefore cannot be widened by this path.
   */
  private handleRuntimePendingAction(current: Current, action: WorkerPendingAction & { rpcId: string }, rpc: WorkerRuntime): void {
    const standing = current.standingApproval;
    if (
      standing
      && standing.assignmentId === current.assignmentId
      && standing.leaseGeneration === current.leaseGeneration
      && standing.approvalHash === current.approvalHash
    ) {
      if (standing.approvedActionIds.includes(action.id)) return;
      try {
        const directory = path.join(this.workerHome, "superagent-state");
        mkdirSync(directory, { recursive: true });
        appendFileSync(path.join(directory, "standing-approvals.jsonl"), `${JSON.stringify({
          type: "auto_approved",
          at: new Date().toISOString(),
          enabledAt: standing.enabledAt,
          enabledBy: standing.enabledBy,
          enabledByActionId: standing.actionId,
          actionId: action.id,
          ticketId: current.ticketId,
          assignmentId: current.assignmentId,
          leaseGeneration: current.leaseGeneration,
          approvalHash: current.approvalHash,
          toolName: action.toolName,
          inputDigest: action.inputDigest,
        })}\n`, { encoding: "utf8", mode: 0o600 });
        rpc.answer(action.rpcId, true);
      } catch (error) {
        try { rpc.answer(action.rpcId, false); } catch { /* the original failure remains authoritative */ }
        current.state = "FAILED";
        current.error = `Standing approval failed closed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 4000);
        current.standingApproval = null;
        this.persist();
        return;
      }
      standing.approvedActionIds.push(action.id);
      standing.approvedActionIds = standing.approvedActionIds.slice(-64);
      current.state = "RUNNING";
      this.persist();
      return;
    }
    if (standing) current.standingApproval = null;
    current.pendingActions.push({
      id: action.id, toolName: action.toolName, reason: action.reason,
      summary: action.summary, inputDigest: action.inputDigest,
    });
    current.state = "WAITING_USER";
    this.persist();
  }

  private async verify(request: Extract<WorkerRequest, { type: "verify" }>): Promise<unknown> {
    const current = this.assertCurrent(request);
    if (this.rpcs.has(current.workerSlot)) throw new Error("Pi RPC must be stopped before final verification.");
    const context = this.loadContext(request.workspacePath, request.mandatePath, request.commandRuntimePath, request.approvalHash, request.assignmentId, request.leaseGeneration);
    const environment = scopedWorkerEnvironment(request.workerHome, request.workerEnvironment);
    const { command, runtime } = resolveApprovedCommand(context, request.commandId, environment);
    const runDir = path.join(request.workerHome, "runs", request.checkRunId);
    mkdirSync(runDir, { recursive: true });
    const startedAt = new Date().toISOString();
    const responsePath = path.join(runDir, "result.json");
    const runnerRequest = {
      executable: runtime.executablePath, args: command.args, cwd: request.workspacePath,
      env: {
        ...environment,
        GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...command.env,
      },
      responsePath, startedAt, timeoutMs: command.timeoutMs,
    };
    const requestPath = path.join(runDir, "request.json");
    writeFileSync(requestPath, JSON.stringify(runnerRequest), { encoding: "utf8", mode: 0o600 });
    const script = scriptPath(import.meta.url, "verification-job");
    const runner = fileURLToPath(new URL("../dist/process-runner.js", import.meta.url));
    const host = verificationInvocation({
      windowsExecutable: request.powerShellExecutable,
      nodeExecutable: process.execPath,
      script,
      runner,
      requestPath,
    });
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(host.executable, host.args, {
        windowsHide: true,
        detached: host.detached,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += Buffer.from(chunk).toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += Buffer.from(chunk).toString("utf8"); });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolve(stdout) : reject(new Error(`Verification job host failed: ${stderr.slice(-2000)}`)));
    });
    const result = JSON.parse(output) as { exitCode: number | null; output: string; endedAt?: string; timedOut?: boolean };
    return {
      checkRunId: request.checkRunId, commandId: request.commandId,
      status: result.exitCode === 0 && !result.timedOut ? "PASS" : result.exitCode === null ? "NOT_RUN" : "FAIL",
      exitCode: result.exitCode, output: result.output, startedAt, endedAt: result.endedAt ?? new Date().toISOString(),
      runtimeDigest: createHash("sha256").update(canonicalJson(runtime)).digest("hex"),
    };
  }

  private async startJob(request: Extract<WorkerRequest, { type: "startJob" }>): Promise<WorkerJobStatus> {
    const current = this.assertCurrent(request);
    if (request.agentNodeId && current.agentNodeId !== request.agentNodeId) throw new Error("Job AgentNode does not match the active Worker session.");
    if ([...this.jobs.values()].some((job) => job.workerSlot === current.workerSlot && job.state === "RUNNING")) {
      throw new Error(`Worker slot ${current.workerSlot} already has a background Job.`);
    }
    const context = this.loadContext(request.workspacePath, request.mandatePath, request.commandRuntimePath, request.approvalHash, request.assignmentId, request.leaseGeneration);
    const environment = scopedWorkerEnvironment(request.workerHome, request.workerEnvironment);
    const { command, runtime } = resolveApprovedCommand(context, request.commandId, environment);
    const runDir = path.join(request.workerHome, "runs", "jobs", request.jobId);
    mkdirSync(path.dirname(request.logPath), { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const responsePath = path.join(runDir, "result.json");
    const runnerRequest = {
      executable: runtime.executablePath, args: command.args, cwd: request.workspacePath,
      env: { ...environment, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...command.env },
      responsePath, startedAt: new Date().toISOString(), timeoutMs: request.timeoutMs,
    };
    const requestPath = path.join(runDir, "request.json");
    writeFileSync(requestPath, JSON.stringify(runnerRequest), { encoding: "utf8", mode: 0o600 });
    writeFileSync(request.logPath, "", { encoding: "utf8", mode: 0o600, flag: "wx" });
    const script = scriptPath(import.meta.url, "verification-job");
    const runner = fileURLToPath(new URL("../dist/process-runner.js", import.meta.url));
    const host = verificationInvocation({
      windowsExecutable: request.powerShellExecutable,
      nodeExecutable: process.execPath,
      script,
      runner,
      requestPath,
    });
    const child = spawn(host.executable, host.args, {
      windowsHide: true,
      detached: host.detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!child.pid) throw new Error("Background Job host did not start.");
    const record: JobRecord = {
      jobId: request.jobId, ticketId: request.ticketId, assignmentId: request.assignmentId,
      agentNodeId: request.agentNodeId ?? current.agentNodeId, workerSlot: current.workerSlot,
      state: "RUNNING", pid: child.pid, logPath: request.logPath, logSha256: null,
      exitCode: null, error: null, startedAt: new Date().toISOString(), endedAt: null, requestPath,
    };
    this.jobs.set(record.jobId, record);
    this.jobChildren.set(record.jobId, child);
    const append = (chunk: Buffer): void => {
      try { appendFileSync(record.logPath, chunk); }
      catch { record.error = "Background Job log append failed."; }
    };
    child.stdout?.on("data", (chunk) => append(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk) => append(Buffer.from(chunk)));
    child.on("error", (error) => {
      if (record.state === "STOPPED") return;
      record.state = "FAILED";
      record.error = error.message.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000);
      record.endedAt = new Date().toISOString();
      this.finishJobRecord(record);
    });
    child.on("close", (code) => {
      this.jobChildren.delete(record.jobId);
      if (record.state === "STOPPED") return;
      const output = existsSync(record.logPath) ? readFileSync(record.logPath, "utf8") : "";
      const lastLine = output.trim().split(/\r?\n/).at(-1) ?? "";
      let result: { exitCode?: number | null; timedOut?: boolean } = {};
      try { result = JSON.parse(lastLine) as typeof result; } catch { /* Process exit remains authoritative. */ }
      record.exitCode = result.exitCode ?? code;
      record.state = result.timedOut ? "TIMED_OUT" : code === 0 && result.exitCode === 0 ? "COMPLETED" : "FAILED";
      record.error = record.state === "COMPLETED" ? null : `Background Job host exited code=${code}${result.timedOut ? " after timeout" : ""}.`;
      record.endedAt = new Date().toISOString();
      this.finishJobRecord(record);
    });
    this.persistJobs();
    return this.jobStatusFor(record);
  }

  private async jobStatus(request: Extract<WorkerRequest, { type: "jobStatus" }>): Promise<WorkerJobStatus> {
    const current = this.assertCurrent(request);
    const record = this.jobs.get(request.jobId);
    if (!record || record.assignmentId !== current.assignmentId || record.workerSlot !== current.workerSlot) throw new Error("Background Job is not bound to this Worker session.");
    return this.jobStatusFor(record);
  }

  private async stopJob(request: Extract<WorkerRequest, { type: "stopJob" }>): Promise<WorkerJobStatus> {
    const current = this.assertCurrent(request);
    const record = this.jobs.get(request.jobId);
    if (!record || record.assignmentId !== current.assignmentId || record.workerSlot !== current.workerSlot) throw new Error("Background Job is not bound to this Worker session.");
    if (record.state === "RUNNING") {
      const child = this.jobChildren.get(record.jobId);
      if (child && child.exitCode === null) await forceTerminateProcessTree(child);
      if (child && child.exitCode === null && child.signalCode === null) {
        throw new Error(`Background Job process tree did not terminate (PID ${child.pid}).`);
      }
      this.jobChildren.delete(record.jobId);
      record.state = "STOPPED";
      record.error = "Background Job stopped by ControlPlane.";
      record.endedAt = new Date().toISOString();
      this.finishJobRecord(record);
    }
    return this.jobStatusFor(record);
  }

  private finishJobRecord(record: JobRecord): void {
    try { record.logSha256 = existsSync(record.logPath) ? createHash("sha256").update(readFileSync(record.logPath)).digest("hex") : null; }
    catch { record.logSha256 = null; }
    this.persistJobs();
  }

  private jobStatusFor(record: JobRecord): WorkerJobStatus {
    return {
      jobId: record.jobId, state: record.state, pid: record.pid, logPath: record.logPath,
      logSha256: record.logSha256, exitCode: record.exitCode, error: record.error,
      startedAt: record.startedAt, endedAt: record.endedAt,
    };
  }

  private loadContext(root: string, mandatePath: string, runtimePath: string, approvalHash: string, assignmentId: string, leaseGeneration: number) {
    return loadGateContext({ root, mandatePath, approvalHash, assignmentId, leaseGeneration, commandRuntimePath: runtimePath });
  }
  private slotFor(request: Pick<WorkerRequest, "workerSlot" | "assignmentId" | "leaseGeneration">): string {
    if (request.workerSlot) return request.workerSlot;
    for (const [slot, current] of this.currents) {
      if (current.assignmentId === request.assignmentId && current.leaseGeneration === request.leaseGeneration) return slot;
    }
    return "worker-1";
  }
  private assertCurrent(request: WorkerRequest): Current {
    const workerSlot = this.slotFor(request);
    const current = this.currents.get(workerSlot);
    if (!current || current.ticketId !== request.ticketId || current.assignmentId !== request.assignmentId || current.leaseGeneration !== request.leaseGeneration) {
      throw new Error("Ticket, Assignment or lease generation is stale.");
    }
    return current;
  }
  private assertRequestBinding(
    current: Current,
    request: Extract<WorkerRequest, { type: "start" | "review" }>,
  ): void {
    const executor = request.executor ?? "pi";
    const profileId = request.profileId ?? (executor === "pi" ? "pi-legacy-worker" : null);
    if ((current.executor ?? "pi") !== executor || (current.profileId ?? null) !== profileId) {
      throw new Error("Execution profile differs from the prepared Agent binding.");
    }
    if (request.agentRole && request.agentRole !== current.agentRole) {
      throw new Error("Agent role differs from the prepared Agent binding.");
    }
    if (request.profile && (
      request.profile.profileId !== profileId ||
      request.profile.executorKind !== executor ||
      request.profile.capabilityHash !== current.profile?.capabilityHash
    )) {
      throw new Error("Execution profile snapshot differs from the prepared Agent binding.");
    }
  }
  private persist(): void {
    mkdirSync(path.dirname(this.slotsPath), { recursive: true });
    const snapshot = Object.fromEntries(this.currents);
    writeStateAtomic(this.slotsPath, JSON.stringify(snapshot));
    const legacy = this.currents.get("worker-1") ?? this.currents.values().next().value;
    if (legacy) writeStateAtomic(this.legacyCurrentPath, JSON.stringify(legacy));
  }
  private persistJobs(): void {
    mkdirSync(path.dirname(this.jobsPath), { recursive: true });
    writeStateAtomic(this.jobsPath, JSON.stringify(Object.fromEntries(this.jobs)));
  }
}
