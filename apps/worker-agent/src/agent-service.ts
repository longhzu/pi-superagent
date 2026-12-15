import { StringDecoder } from "node:string_decoder";
import { WorkerEngine } from "./engine.js";
import { OperationStore, WorkerPredispatchError, workerRequestSchema } from "./protocol.js";

const workerHome = process.env.PI_SUPERAGENT_WORKER_HOME ?? process.env.USERPROFILE;
if (!workerHome) throw new Error("Worker home is not configured.");
const engine = new WorkerEngine(workerHome, new OperationStore(workerHome));
const decoder = new StringDecoder("utf8");
let buffer = "";

async function handle(line: string): Promise<void> {
  let response: { success: boolean; data?: unknown; error?: string; predispatch?: boolean };
  try {
    const request = workerRequestSchema.parse(JSON.parse(line));
    response = { success: true, data: await engine.handle(request) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response = {
      success: false, error: message.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 4000),
      ...(error instanceof WorkerPredispatchError ? { predispatch: true } : {}),
    };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

let chain = Promise.resolve();
function drain(input: string): void {
  buffer += input;
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (line) chain = chain.then(() => handle(line));
  }
}
process.stdin.on("data", (chunk) => drain(decoder.write(Buffer.from(chunk))));
process.stdin.on("end", () => { drain(decoder.end()); void chain.then(() => { process.exitCode = 0; }); });
