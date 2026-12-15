import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// CARD-PANEL-CLARIFY: the Linux E2E driver used to poll only for AWAITING_CONFIRMATION, so a Router
// CLARIFY decision burned the whole proposal timeout. These cases drive the real driver against a
// scripted stand-in control plane, so the wait loop, the clarify call and its bound are exercised
// without a model call. Three of the five cases assert a refusal or a non-action.
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..", "..");
const driver = path.join(repoRoot, "scripts", "panel-linux-e2e.mjs");

// The stand-in serves the same routes the driver uses and nothing else. It records every request so
// a case can assert that clarify was, or was not, called.
const PANEL_STUB = `
import http from "node:http";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
const home = process.env.PI_SUPERAGENT_HOME;
const scenario = process.env.STUB_SCENARIO;
const logPath = process.env.STUB_REQUEST_LOG;
mkdirSync(path.join(home, "control", "panel"), { recursive: true });
writeFileSync(path.join(home, "control", "panel", "bootstrap.secret"), "stub-secret\\n");
mkdirSync(path.join(home, "data"), { recursive: true });
const workspace = path.join(home, "work", "T-STUB", "workspace");
mkdirSync(path.join(workspace, "src"), { recursive: true });
mkdirSync(path.join(workspace, "test"), { recursive: true });
writeFileSync(path.join(workspace, "src", "calc.js"),
  "export function add(a, b) {\\n  return a + b;\\n}\\n\\nexport function subtract(a, b) {\\n  return a - b;\\n}\\n");
writeFileSync(path.join(workspace, "test", "calc.test.js"), "test('subtract', () => {});\\n");
writeFileSync(path.join(home, "data", "model-usage.jsonl"),
  JSON.stringify({ role: "Router", status: 200, completed: true, simulated: false }) + "\\n");
const proposal = { goal: "stub", ambiguities: ["Should subtract reject non-numeric inputs?"] };
let state = "DRAFT";
let clarifyCalls = 0;
let approved = false;
const detail = () => ({
  ticket: {
    id: "T-STUB", state, proposal, workspacePath: workspace,
    approvalHash: "a".repeat(64), contractHash: "b".repeat(64), baseCommit: "c".repeat(40),
    failureReason: state === "FAILED" ? "stub failure" : null,
  },
  pendingActions: [],
  changedFiles: ["src/calc.js", "test/calc.test.js"],
  checkRuns: [{ id: "cr", status: "PASS", exitCode: 0, logPath: "cr.log" }],
  reviewReport: { overall: "PASS", acceptance: [] },
  usageRecords: [{ role: "Worker", requestId: "u", input: 1, output: 1, total: 2, simulated: false }],
  evidence: [],
  events: [{ type: "candidate_commit", data: { finalHead: "d".repeat(40), finalTree: "e".repeat(40) } }],
});
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    appendFileSync(logPath, JSON.stringify({ url: req.url, method: req.method, body }) + "\\n");
    const send = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json", "set-cookie": "stub=1; Path=/" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/api/health") return send({ ok: true });
    if (req.url === "/api/auth/login") return send({ csrf: "stub-csrf" });
    if (req.url === "/api/tasks" && req.method === "POST") {
      state = scenario === "failed" ? "FAILED" : scenario === "direct" ? "AWAITING_CONFIRMATION" : "NEEDS_CLARIFICATION";
      return send({ ticket: { id: "T-STUB" } });
    }
    if (req.url.endsWith("/clarify")) {
      clarifyCalls += 1;
      state = scenario === "clarify-once" ? "AWAITING_CONFIRMATION" : "NEEDS_CLARIFICATION";
      return send({ ticket: detail().ticket });
    }
    if (req.url.endsWith("/approve")) { approved = true; state = "DELIVERED"; return send({ ticket: detail().ticket }); }
    if (req.url.startsWith("/api/tasks/")) {
      if (scenario === "direct" && !approved) state = "AWAITING_CONFIRMATION";
      return send(detail());
    }
    return send({ message: "unhandled " + req.url }, 404);
  });
});
server.listen(Number(process.env.PI_SUPERAGENT_PORT), "127.0.0.1");
`;

const WORKER_STUB = `
import { writeFileSync } from "node:fs";
const index = process.argv.indexOf("--socket");
writeFileSync(process.argv[index + 1], "");
setInterval(() => {}, 1000);
`;

type Outcome = { status: number | null; stdout: string; stderr: string; requests: { url: string; method: string; body: string }[]; summary: Record<string, unknown> | null };

function runDriver(scenario: string, env: Record<string, string> = {}): Outcome {
  const root = mkdtempSync(path.join(tmpdir(), "panel-clarify-"));
  const productRoot = path.join(root, "product");
  const runDir = path.join(root, "run");
  const requestLog = path.join(root, "requests.jsonl");
  mkdirSync(path.join(productRoot, "apps", "server", "dist"), { recursive: true });
  mkdirSync(path.join(productRoot, "apps", "worker-agent", "scripts"), { recursive: true });
  mkdirSync(path.join(productRoot, "deployment"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(productRoot, "apps", "server", "dist", "index.js"), PANEL_STUB);
  writeFileSync(path.join(productRoot, "apps", "worker-agent", "scripts", "worker-host.mjs"), WORKER_STUB);
  writeFileSync(path.join(productRoot, "deployment", "worker-models.json"),
    `${JSON.stringify({ providers: { upstream: { baseUrl: "http://127.0.0.1:1/v1" } } })}\n`);
  writeFileSync(path.join(productRoot, "deployment", "worker-settings.json"), "{}\n");
  writeFileSync(requestLog, "");
  const authFile = path.join(root, "auth.json");
  writeFileSync(authFile, "{}\n");

  const result = spawnSync(process.execPath, [driver, runDir], {
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PI_SUPERAGENT_ROOT: productRoot,
      PI_SUPERAGENT_NODE: process.execPath,
      PI_SUPERAGENT_REAL_AUTH_FILE: authFile,
      PI_SUPERAGENT_PANEL_PROPOSAL_TIMEOUT_MS: "20000",
      PI_SUPERAGENT_PANEL_DELIVERY_TIMEOUT_MS: "20000",
      STUB_SCENARIO: scenario,
      STUB_REQUEST_LOG: requestLog,
      ...env,
    },
  });
  const summaryPath = path.join(runDir, "summary.json");
  return {
    status: result.status,
    stdout: `${result.stdout ?? ""}`,
    stderr: `${result.stderr ?? ""}`,
    requests: readFileSync(requestLog, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)),
    summary: existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, "utf8")) : null,
  };
}

describe("Linux E2E driver clarification branch", () => {
  it("answers a Router clarification through the real endpoint and still delivers", () => {
    const run = runDriver("clarify-once");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.summary?.clarifyRounds, 1);
    assert.equal(run.summary?.state, "DELIVERED");
    const clarify = run.requests.filter((r) => r.url.endsWith("/clarify"));
    assert.equal(clarify.length, 1);
    const sent = clarify[0];
    assert.ok(sent, "clarify request missing");
    assert.equal(sent.method, "POST");
    assert.ok(JSON.parse(sent.body).answer.length > 0);
    // The answer must be recorded, not just sent, so a run can be audited for what it replied.
    const recorded = run.summary?.clarifications as { round: number; questions: string[] }[];
    assert.equal(recorded.length, 1);
    const first = recorded[0];
    assert.ok(first, "recorded clarification missing");
    assert.equal(first.round, 1);
    assert.match(first.questions.join(" "), /non-numeric/);
  });

  it("does not call clarify when the Router proposes directly", () => {
    const run = runDriver("direct");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.summary?.clarifyRounds, 0);
    assert.equal(run.requests.filter((r) => r.url.endsWith("/clarify")).length, 0);
  });

  it("refuses instead of looping when the Router keeps asking", () => {
    const started = Date.now();
    const run = runDriver("clarify-always");
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /still needs clarification after 2 answers/);
    assert.equal(run.requests.filter((r) => r.url.endsWith("/clarify")).length, 2);
    assert.equal(run.summary, null);
    // The bound must fail fast rather than consuming the 20s proposal timeout.
    assert.ok(Date.now() - started < 18_000, "the bound did not short-circuit the wait");
  });

  it("honours a tighter operator bound", () => {
    const run = runDriver("clarify-always", { PI_SUPERAGENT_PANEL_MAX_CLARIFY_ROUNDS: "1" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /still needs clarification after 1 answers/);
    assert.equal(run.requests.filter((r) => r.url.endsWith("/clarify")).length, 1);
  });

  it("keeps refusing an early FAILED task", () => {
    const run = runDriver("failed");
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Task stopped early: FAILED/);
    assert.equal(run.requests.filter((r) => r.url.endsWith("/clarify")).length, 0);
    assert.equal(run.summary, null);
  });
});