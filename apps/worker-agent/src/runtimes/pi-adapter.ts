import { PiRpcClient, type RpcOptions } from "../rpc.js";
import type { WorkerRuntime } from "./runtime-adapter.js";

export class PiRuntimeAdapter implements WorkerRuntime {
  private readonly client: PiRpcClient;

  constructor(options: RpcOptions) {
    this.client = new PiRpcClient(options);
  }

  get sessionPath(): string | null { return this.client.sessionPath; }
  get sessionCursor(): string | null { return this.client.sessionCursor; }
  start(): Promise<void> { return this.client.start(); }
  prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<void> {
    return this.client.prompt(message, streamingBehavior);
  }
  answer(actionId: string, approved: boolean): void { this.client.answer(actionId, approved); }
  stop(): Promise<void> { return this.client.stop(); }
  getDiagnostics(): string { return this.client.getDiagnostics(); }
}
