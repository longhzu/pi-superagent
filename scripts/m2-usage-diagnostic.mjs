import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runDirectory } from "./harness-env.mjs";

const productRoot = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const runId = process.env.PI_SUPERAGENT_USAGE_RUN_ID ?? `m2-usage-${randomUUID()}`;
// No worker pipe is created here, so the socket headroom check is off; the mistyped-name guard still applies.
const runRoot = runDirectory({
  env: process.env,
  label: "m2-usage-diagnostic",
  variable: "PI_SUPERAGENT_USAGE_RUN_DIR",
  companions: ["PI_SUPERAGENT_USAGE_RUN_ID"],
  checkSocketBudget: false,
  fallback: () => path.join(tmpdir(), runId),
});
const resultPath = path.join(runRoot, "usage-diagnostic-result.json");
const authFile = process.env.PI_SUPERAGENT_AUTH_FILE ?? "C:\\PiSuperAgent\\control\\agent\\auth.json";
const importProduct = (relative) => import(pathToFileURL(path.join(productRoot, relative)).href);
const { Store } = await importProduct("apps/server/dist/store/store.js");
const { ModelBroker } = await importProduct("apps/server/dist/broker/model-broker.js");

if (existsSync(runRoot)) throw new Error(`Diagnostic run directory already exists: ${runRoot}`);
if (!existsSync(authFile)) throw new Error("Administrator model credential is unavailable.");
mkdirSync(runRoot, { recursive: false });

const store = new Store(path.join(runRoot, "control.db"));
const auditFile = path.join(runRoot, "model-usage.jsonl");
const broker = new ModelBroker({ store, authFile, auditFile, host: "127.0.0.1", port: 0, simulated: false });
const evidence = {
  schemaVersion: "0.1", collectedAt: new Date().toISOString(), host: hostname(), runId,
  evidenceKind: "m2_real_usage_diagnostic", acceptance: false, simulated: false,
  status: "FAIL", upstreamCompleted: false, trustedUsageRecorded: false,
};
try {
  await broker.start();
  const lease = broker.issueSystemToken({ category: "m2-usage-diagnostic", ttlMs: 60_000 });
  const response = await fetch(`http://127.0.0.1:${broker.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${lease.token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "Call report_observation with value m2-usage-diagnostic. Do not answer in prose." }],
      tools: [{ type: "function", function: {
        name: "report_observation",
        description: "Report the requested diagnostic value.",
        parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
        strict: false,
      } }],
      tool_choice: "auto",
      max_tokens: 256,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  await response.text();
  const audit = existsSync(auditFile)
    ? readFileSync(auditFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const usageRecords = store.listSystemUsageRecords().filter((record) => record.category === "m2-usage-diagnostic");
  evidence.httpStatus = response.status;
  evidence.upstreamCompleted = response.status === 200 && audit.length === 1 && audit[0].completed === true;
  evidence.trustedUsageRecorded = usageRecords.length === 1 && usageRecords[0].simulated === false && usageRecords[0].total > 0;
  evidence.brokerAudit = audit;
  evidence.systemUsageRecords = usageRecords;
  evidence.status = evidence.upstreamCompleted && audit[0]?.stream?.usageEventCount > 0
    && audit[0]?.stream?.finishReasons?.includes("tool_calls") ? "PASS" : "FAIL";
} catch (error) {
  evidence.failure = error instanceof Error ? error.message : String(error);
} finally {
  await broker.stop();
  store.close();
  evidence.collectedAt = new Date().toISOString();
  writeFileSync(resultPath, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${resultPath}.sha256`, `${createHash("sha256").update(readFileSync(resultPath)).digest("hex")}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ status: evidence.status, runId, resultPath, trustedUsageRecorded: evidence.trustedUsageRecorded }, null, 2));
  if (evidence.status !== "PASS") process.exitCode = 1;
}
