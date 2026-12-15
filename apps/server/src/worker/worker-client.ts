import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import {
  CONTROL_PROTOCOL_VERSION,
  type ExecutorKind,
  type ExecutorProfileSnapshot,
  type Mandate,
  type WorkerJobStatus,
  type WorkerStatus,
} from "@superagent/contracts";

export interface VerificationResult {
  checkRunId: string;
  commandId: string;
  status: "PASS" | "FAIL" | "NOT_RUN";
  exitCode: number | null;
  output: string;
  startedAt: string;
  endedAt: string;
  runtimeDigest: string;
}

export interface WorkerControl {
  prepare(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number;
    workerSlot: string;
    agentNodeId?: string; agentMode?: "worker" | "read_only"; agentRole?: "standard" | "coordinator"; allowedRoots?: string[];
    executor?: ExecutorKind; profileId?: string | null; profile?: ExecutorProfileSnapshot | null;
    workspacePath: string; workspaceDigest: string; mandatePath: string; commandRuntimePath: string;
  }): Promise<{ acknowledged: true }>;
  start(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; approvalHash: string;
    workerSlot: string;
    agentNodeId?: string; agentMode?: "worker" | "read_only"; agentRole?: "standard" | "coordinator"; allowedRoots?: string[];
    executor?: ExecutorKind; profileId?: string | null; profile?: ExecutorProfileSnapshot | null;
    workspacePath: string; workspaceDigest: string; mandatePath: string; commandRuntimePath: string;
    brokerToken: string; brokerPort: number; soulPath: string; gateExtensionPath: string; piCliPath: string;
    codexCliPath?: string; codexHomePath?: string;
    nodeExecutable: string; powerShellExecutable: string; workerHome: string; workerEnvironment: Record<string, string>;
    resumeSessionPath?: string; resumeCursor?: string;
    prompt?: string;
  }): Promise<{ acknowledged: true }>;
  stop(input: { operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; workerSlot: string }): Promise<{ acknowledged: true }>;
  status(input: { operationId?: string; ticketId: string; assignmentId: string; leaseGeneration: number; workerSlot: string }): Promise<WorkerStatus>;
  deliverInput(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number;
    workerSlot: string;
    inputId: string; body: string; approvalHash: string;
  }): Promise<{ acknowledged: true }>;
  wakeAgent(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number;
    workerSlot: string; approvalHash: string; reason: string;
  }): Promise<{ acknowledged: true }>;
  answerPendingAction(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number;
    workerSlot: string;
    actionId: string; inputDigest: string; approvalHash: string; decision: "APPROVED" | "DENIED";
    remember?: boolean; rememberedBy?: string;
  }): Promise<{ acknowledged: true }>;
  verify(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; approvalHash: string;
    workerSlot: string;
    agentNodeId?: string; agentMode?: "worker" | "read_only";
    checkRunId: string; commandId: string; workspacePath: string; mandatePath: string; finalHead: string; finalTree: string;
    commandRuntimePath: string;
    powerShellExecutable: string; workerHome: string; workerEnvironment: Record<string, string>;
  }): Promise<VerificationResult>;
  review(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; approvalHash: string;
    workerSlot: string;
    executor?: ExecutorKind; profileId?: string | null; profile?: ExecutorProfileSnapshot | null;
    workspacePath: string; mandatePath: string; commandRuntimePath: string; brokerToken: string; brokerPort: number;
    soulPath: string; gateExtensionPath: string; piCliPath: string; nodeExecutable: string; powerShellExecutable: string;
    codexCliPath?: string; codexHomePath?: string;
    workerHome: string; workerEnvironment: Record<string, string>; prompt: string;
  }): Promise<{ acknowledged: true }>;
  startJob(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; workerSlot: string;
    agentNodeId?: string; approvalHash: string; jobId: string; commandId: string; workspacePath: string;
    mandatePath: string; commandRuntimePath: string; logPath: string; timeoutMs: number;
    powerShellExecutable: string; workerHome: string; workerEnvironment: Record<string, string>;
  }): Promise<WorkerJobStatus>;
  jobStatus(input: {
    operationId?: string; ticketId: string; assignmentId: string; leaseGeneration: number; workerSlot: string; jobId: string;
  }): Promise<WorkerJobStatus>;
  stopJob(input: {
    operationId: string; ticketId: string; assignmentId: string; leaseGeneration: number; workerSlot: string; jobId: string;
  }): Promise<WorkerJobStatus>;
}

interface PipeRequest { schemaVersion: typeof CONTROL_PROTOCOL_VERSION; type: string; operationId: string; [key: string]: unknown }

export class WorkerPredispatchError extends Error {
  readonly predispatch = true;

  constructor(message: string) {
    super(message);
    this.name = "WorkerPredispatchError";
  }
}

export class WorkerOperationError extends Error {
  constructor(message: string, readonly predispatch: boolean) {
    super(message);
    this.name = "WorkerOperationError";
  }
}

export function isWorkerPredispatchError(error: unknown): boolean {
  return error instanceof Error && "predispatch" in error && error.predispatch === true;
}

export class NamedPipeWorkerClient implements WorkerControl {
  constructor(private readonly pipePath: string, private readonly timeoutMs = 30000) {}

  async prepare(input: Omit<Parameters<WorkerControl["prepare"]>[0], never>): Promise<{ acknowledged: true }> {
    return await this.request("prepare", input, input.operationId) as { acknowledged: true };
  }
  async start(input: Parameters<WorkerControl["start"]>[0]): Promise<{ acknowledged: true }> {
    // start ACKs only after the pinned Pi RPC cold start (PowerShell + Node + Pi
    // initialization + prompt preflight). On machines with endpoint security the
    // cold start can exceed the default 30s budget, so give it a 3-minute floor.
    return await this.request("start", input, input.operationId, Math.max(this.timeoutMs, 180000)) as { acknowledged: true };
  }
  async stop(input: Parameters<WorkerControl["stop"]>[0]): Promise<{ acknowledged: true }> {
    return await this.request("stop", input, input.operationId) as { acknowledged: true };
  }
  async status(input: Parameters<WorkerControl["status"]>[0]): Promise<WorkerStatus> {
    return await this.request("status", input, input.operationId ?? randomUUID()) as WorkerStatus;
  }
  async deliverInput(input: Parameters<WorkerControl["deliverInput"]>[0]): Promise<{ acknowledged: true }> {
    return await this.request("deliverInput", input, input.operationId) as { acknowledged: true };
  }
  async wakeAgent(input: Parameters<WorkerControl["wakeAgent"]>[0]): Promise<{ acknowledged: true }> {
    return await this.request("wakeAgent", input, input.operationId) as { acknowledged: true };
  }
  async answerPendingAction(input: Parameters<WorkerControl["answerPendingAction"]>[0]): Promise<{ acknowledged: true }> {
    return await this.request("answerPendingAction", input, input.operationId) as { acknowledged: true };
  }
  async verify(input: Parameters<WorkerControl["verify"]>[0]): Promise<VerificationResult> {
    return await this.request("verify", input, input.operationId, 330000) as VerificationResult;
  }
  async review(input: Parameters<WorkerControl["review"]>[0]): Promise<{ acknowledged: true }> {
    return await this.request("review", input, input.operationId, Math.max(this.timeoutMs, 180000)) as { acknowledged: true };
  }
  async startJob(input: Parameters<WorkerControl["startJob"]>[0]): Promise<WorkerJobStatus> {
    return await this.request("startJob", input, input.operationId) as WorkerJobStatus;
  }
  async jobStatus(input: Parameters<WorkerControl["jobStatus"]>[0]): Promise<WorkerJobStatus> {
    return await this.request("jobStatus", input, input.operationId ?? randomUUID()) as WorkerJobStatus;
  }
  async stopJob(input: Parameters<WorkerControl["stopJob"]>[0]): Promise<WorkerJobStatus> {
    return await this.request("stopJob", input, input.operationId) as WorkerJobStatus;
  }

  private request(type: string, input: object, operationId: string, timeoutMs = this.timeoutMs): Promise<unknown> {
    const request: PipeRequest = { schemaVersion: CONTROL_PROTOCOL_VERSION, type, operationId, ...input };
    const payload = Buffer.from(JSON.stringify(request), "utf8");
    if (payload.length > 2 * 1024 * 1024) return Promise.reject(new Error("Worker request is too large."));
    const frame = Buffer.allocUnsafe(4);
    frame.writeUInt32BE(payload.length);
    return new Promise((resolve, reject) => {
      let socket: Socket | null = null;
      let buffer = Buffer.alloc(0);
      let settled = false;
      let connected = false;
      const retryDeadline = Date.now() + Math.min(timeoutMs, 5000);
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket?.destroy();
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error(`Worker request timed out: ${type}; outcome is UNKNOWN.`)), timeoutMs);
      const connect = () => {
        if (settled) return;
        buffer = Buffer.alloc(0);
        connected = false;
        socket = createConnection(this.pipePath);
        socket.setNoDelay(true);
        socket.on("connect", () => {
          connected = true;
          socket?.write(Buffer.concat([frame, payload]));
        });
        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
          if (buffer.length > 16 * 1024 * 1024) return finish(new Error("Worker response is too large."));
          if (buffer.length < 4) return;
          const length = buffer.readUInt32BE(0);
          if (buffer.length < length + 4) return;
          try {
            const response = JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")) as {
              success?: boolean; data?: unknown; error?: string; predispatch?: boolean;
            };
            if (!response.success) finish(new WorkerOperationError(
              response.error ?? "Worker operation failed.",
              response.predispatch === true,
            ));
            else finish(undefined, response.data);
          } catch (error) { finish(error as Error); }
        });
        socket.on("error", (error) => {
          if (!connected && (error as NodeJS.ErrnoException).code === "ENOENT" && Date.now() < retryDeadline) {
            socket?.removeAllListeners();
            socket?.destroy();
            setTimeout(connect, 50);
            return;
          }
          if (!connected) {
            finish(new WorkerPredispatchError(
              `Worker request ${type} could not connect before dispatch: ${error.message}`,
            ));
            return;
          }
          finish(error);
        });
        socket.on("end", () => { if (!settled) finish(new Error("Worker pipe closed before a complete response.")); });
      };
      connect();
    });
  }
}
