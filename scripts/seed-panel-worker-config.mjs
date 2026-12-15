import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = process.env.PANEL_PRODUCT_ROOT
  ? path.resolve(process.env.PANEL_PRODUCT_ROOT)
  : scriptRoot;
const workerHome = process.env.PANEL_WORKER_HOME;
if (!workerHome || !path.isAbsolute(workerHome)) {
  throw new Error("PANEL_WORKER_HOME must be an absolute path.");
}

const agentDir = path.join(workerHome, "agent");
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const models = JSON.parse(readFileSync(path.join(root, "deployment", "worker-models.json"), "utf8"));
if (!models.providers?.upstream || typeof models.providers.upstream.apiKey !== "string") {
  throw new Error("worker-models.json is missing the expected upstream provider.");
}
models.providers.upstream.baseUrl = "http://127.0.0.1:4418/v1";
const files = [
  [path.join(agentDir, "models.json"), `${JSON.stringify(models, null, 2)}\n`],
  [path.join(agentDir, "settings.json"), readFileSync(path.join(root, "deployment", "worker-settings.json"), "utf8")],
];
for (const [file, contents] of files) {
  writeFileSync(file, contents, { mode: 0o600 });
  chmodSync(file, 0o600);
}
const digest = (contents) => createHash("sha256").update(contents).digest("hex");
console.log(`baseUrl=${models.providers.upstream.baseUrl}`);
for (const [file, contents] of files) console.log(`${path.basename(file)} sha256=${digest(contents)}`);
