import { randomUUID } from "node:crypto";
import { NamedPipeWorkerClient } from "../apps/server/dist/worker/worker-client.js";

// A second plane on the same host runs its Worker on its own pipe, so the smoke test has to follow the
// deployment rather than assume the origin machine's single pipe. The default is unchanged.
const pipeName = process.env.PI_SUPERAGENT_WORKER_PIPE || "\\\\.\\pipe\\pi-superagent-worker";
if (!/^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/.test(pipeName)) {
  throw new Error("PI_SUPERAGENT_WORKER_PIPE must be a local Windows named pipe.");
}
const client = new NamedPipeWorkerClient(pipeName, 5000);
try {
  await client.status({ ticketId: "T-PIPE-SMOKE", assignmentId: randomUUID(), leaseGeneration: 1 });
  throw new Error("An unknown Assignment unexpectedly returned a valid status.");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("Ticket, Assignment or lease generation is stale")) throw error;
  console.log(JSON.stringify({ status: "PASS", authenticatedAdministratorPipe: true }));
}
