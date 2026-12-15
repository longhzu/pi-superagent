import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const [database, eventPath] = process.argv.slice(2);
if (!database || !eventPath) throw new Error("Usage: node scripts/m1-receive-event.mjs <database> <event-json>");
const startAt = Number(process.env.PI_M1_START_AT ?? Date.now());
const event = JSON.parse(readFileSync(eventPath, "utf8"));
const productRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const storeModule = await import(pathToFileURL(path.join(productRoot, "apps", "server", "dist", "store", "store.js")).href);
const store = new storeModule.Store(database);
try {
  const delay = startAt - Date.now();
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  const ticket = store.receiveEvent(event);
  process.stdout.write(`${JSON.stringify({ ticketId: ticket.id })}\n`);
} finally {
  store.close();
}
