// P0-069..074: launch the built Pi service with the W1-W5 fixture for real-browser acceptance.
// Fixed port, V2 home enabled, isolated refusing upstream. Prints JSON when healthy.
// Usage: node scripts/assistant-home-browser-server.mjs [--extra=120] [--port=4399]
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { LocalPanelSource } = await import(pathToFileURL(join(ROOT, "apps/server/dist/source/local-panel-source.js")).href);
const { WorkspaceManager } = await import(pathToFileURL(join(ROOT, "apps/server/dist/workspace/workspace-manager.js")).href);
const { seed } = await import(pathToFileURL(join(ROOT, "scripts/assistant-home-fixture.mjs")).href);
const { execFileSync } = await import("node:child_process");

const args = process.argv.slice(2);
const extraArg = args.find((a) => a.startsWith("--extra="));
const extra = extraArg ? Number(extraArg.slice("--extra=".length)) : 5;
const portArg = args.find((a) => a.startsWith("--port="));
const requestedPort = portArg ? Number(portArg.slice("--port=".length)) : 4399;

const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const close = (server) => new Promise((resolve) => server.close(resolve));

const dir = mkdtempSync(join(tmpdir(), "pi-browser-"));
const sourceA = join(dir, "source-a");
const sourceB = join(dir, "source-b");
mkdirSync(join(sourceA, "src"), { recursive: true });
mkdirSync(join(sourceB, "src"), { recursive: true });
writeFileSync(join(sourceA, "src", "a.txt"), "a\n");
writeFileSync(join(sourceB, "src", "b.txt"), "b\n");
// Git repositories so the delivery chain can clone and commit.
for (const source of [sourceA, sourceB]) {
  execFileSync("git", ["init"], { cwd: source });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
  execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
  execFileSync("git", ["add", "src"], { cwd: source });
  execFileSync("git", ["commit", "-m", "base"], { cwd: source });
}
const baseCommitById = {
  demo: execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceA, encoding: "utf8" }).trim(),
  other: execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceB, encoding: "utf8" }).trim(),
};
writeFileSync(join(dir, "projects.yaml"),
  "schemaVersion: \"0.1\"\nprojects:\n" +
  "  - id: demo\n    name: Demo\n    sourcePath: " + sourceA.replace(/\\/g, "/") + "\n    policyVersion: v1\n    allowedRoots: [\"src\"]\n    commands:\n      - id: check\n        label: Check\n        executable: node\n        args: [--version]\n        timeoutMs: 30000\n" +
  "  - id: other\n    name: Other\n    sourcePath: " + sourceB.replace(/\\/g, "/") + "\n    policyVersion: v1\n    allowedRoots: [\"src\"]\n    commands:\n      - id: check\n        label: Check\n        executable: node\n        args: [--version]\n        timeoutMs: 30000\n");
mkdirSync(join(dir, "control", "agent"), { recursive: true });
writeFileSync(join(dir, "control", "agent", "auth.json"), JSON.stringify({ caopi: { type: "api_key", key: randomUUID() } }), { mode: 0o600 });

const api = createServer();
const broker = createServer();
let attempts = 0;
const deny = createServer((req, res) => { attempts += 1; res.writeHead(503); res.end(); });
const apiPort = await listen(api);
const brokerPort = await listen(broker);
const denyPort = await listen(deny);
await Promise.all([close(api), close(broker)]);

// Seed the fixture anchored to the server's real today, with the full delivery chain so the
// live audit keeps DELIVERED tickets stable. Then pin triggers ROUTED.
const config = (await import(pathToFileURL(join(ROOT, "apps/server/dist/config.js")).href)).loadConfig({
  rootDir: ROOT, env: { PI_SUPERAGENT_HOME: dir, PI_SUPERAGENT_PROJECTS: join(dir, "projects.yaml") },
});
const projectById = Object.fromEntries(config.projects.map((project) => [project.id, project]));
const workspaces = new WorkspaceManager(config);
const store = new Store(join(dir, "data", "control.db"));
await seed(store, new LocalPanelSource(store), extra, Date.now(), { workspaces, projectById, baseCommitById });
store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE state IN ('QUEUED','PROCESSING')").run();
store.close();

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(k)));
Object.assign(env, {
  PI_SUPERAGENT_HOME: dir, PI_SUPERAGENT_PROJECTS: join(dir, "projects.yaml"),
  PI_SUPERAGENT_PORT: String(requestedPort), PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
  PI_SUPERAGENT_SIMULATED: "1", PI_SUPERAGENT_ASSISTANT_HOME_V2: "1",
  PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${denyPort}/disabled`,
  PI_SUPERAGENT_WORKER_PIPE: process.platform === "win32" ? "\\\\.\\pipe\\pi-browser-" + randomUUID() : join(dir, "w.sock"),
});
const child = spawn(process.execPath, [join(ROOT, "apps/server/dist/index.js")], { env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
const origin = `http://127.0.0.1:${requestedPort}`;
let ready = false;
for (let i = 0; i < 150; i += 1) {
  const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (health?.ok) { ready = true; break; }
  await delay(200);
}
if (!ready) {
  console.error("FAIL: server did not become ready");
  child.kill("SIGTERM");
  process.exitCode = 1;
} else {
  // Pin W1 step 3 to VERIFYING and W4 to RUNNING after startup recovery touched them.
  const pinStore = new Store(join(dir, "data", "control.db"));
  const w1Item = pinStore.listWorkItemsByProject("demo").find((i) => i.title === "防止重复下单");
  if (w1Item) {
    const revision = pinStore.latestWorkItemRevision(w1Item.id);
    const steps = pinStore.listAssistantPlanSteps(revision.planId);
    const row = pinStore.db.prepare(
      "SELECT ticket_id FROM work_item_tickets WHERE item_id=? AND step_id=? ORDER BY attempt DESC LIMIT 1",
    ).get(w1Item.id, steps[2].id);
    if (row) pinStore.updateTask(row.ticket_id, { state: "VERIFYING" });
  }
  const w4Item = pinStore.listWorkItemsByProject("demo").find((i) => i.originKey === "fixture-w4");
  if (w4Item) {
    const row = pinStore.db.prepare(
      "SELECT ticket_id FROM work_item_tickets WHERE item_id=? ORDER BY attempt DESC LIMIT 1",
    ).get(w4Item.id);
    if (row) pinStore.updateTask(row.ticket_id, { state: "RUNNING" });
  }
  pinStore.close();
  console.log(JSON.stringify({ origin, port: requestedPort, dir, pid: child.pid }));
}

const shutdown = async () => {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const done = await Promise.race([once(child, "exit").then(() => true), delay(3000, false, { ref: false })]);
    if (!done) { child.kill("SIGKILL"); await once(child, "exit"); }
  }
  await Promise.all([api, broker, deny].filter((s) => s.listening).map(close));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(process.exitCode ?? 0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
