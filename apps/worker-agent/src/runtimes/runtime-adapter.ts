import type { ExecutorUsageSnapshot, WorkerPendingAction } from "@superagent/contracts";

export interface RuntimeCallbacks {
  onPendingAction: (action: WorkerPendingAction & { rpcId: string }) => void;
  onTurnStart?: (() => void) | undefined;
  onExecutorUsage?: ((usage: ExecutorUsageSnapshot) => void) | undefined;
  onSettled: (text: string) => void;
  onFailure: (error: string) => void;
}

export interface WorkerRuntime {
  readonly sessionPath: string | null;
  readonly sessionCursor: string | null;
  start(): Promise<void>;
  prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<void>;
  answer(actionId: string, approved: boolean): void;
  stop(): Promise<void>;
  getDiagnostics(): string;
}
