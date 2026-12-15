import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

// Watches one real Ticket through the panel: approves one-time pending actions via
// the actual UI, records every state transition, and collects delivery evidence.
const baseUrl = process.env.PI_SUPERAGENT_PANEL_URL ?? "http://127.0.0.1:4333";
const bootstrapFile = process.env.PI_SUPERAGENT_BOOTSTRAP_FILE;
if (!bootstrapFile) throw new Error("PI_SUPERAGENT_BOOTSTRAP_FILE is required.");
const secret = readFileSync(bootstrapFile, "utf8").trim();
const requestedArtifacts = path.resolve(process.env.PI_SUPERAGENT_PANEL_ARTIFACTS ?? "artifacts/panel-delivery-watch");
// Recursive mkdir through a Windows junction can fail with ENOENT; create via the resolved real path.
const artifacts = path.join(realpathSync(path.dirname(requestedArtifacts)), path.basename(requestedArtifacts));
mkdirSync(artifacts, { recursive: true });
const watchTimeoutMs = Number(process.env.PI_SUPERAGENT_WATCH_TIMEOUT_MS ?? 600000);
const terminalStates = new Set([
  "DELIVERED", "FAILED", "CANCELLED", "PARTIAL", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED", "INTERRUPTED",
]);

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PI_SUPERAGENT_CHROME_PATH || undefined,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("response", (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
const approvals = [];
const transitions = [];
let ticketId = process.env.PI_SUPERAGENT_TICKET_ID ?? null;
let finalState = null;
let detail = null;
try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByLabel("管理口令").fill(secret);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("heading", { name: "哆啦A屁" }).waitFor();
  await page.getByRole("button", { name: "概览", exact: true }).click();
  await page.getByRole("heading", { name: "运行概览" }).waitFor();
  const api = page.context().request;
  const getJson = async (route) => {
    const response = await api.get(`${baseUrl}${route}`);
    if (response.status() !== 200) throw new Error(`GET ${route} returned HTTP ${response.status()}.`);
    return response.json();
  };
  if (!ticketId) {
    const overview = await getJson("/api/overview");
    const active = overview.tasks.find((task) => !terminalStates.has(task.state));
    if (!active) throw new Error("No active Ticket to watch.");
    ticketId = active.id;
  }
  let lastState = null;
  let approvalRound = 0;
  const deadline = Date.now() + watchTimeoutMs;
  while (Date.now() < deadline) {
    const overview = await getJson("/api/overview");
    const task = overview.tasks.find((item) => item.id === ticketId);
    if (!task) throw new Error(`Ticket ${ticketId} disappeared from the overview.`);
    if (task.state !== lastState) {
      transitions.push({ state: task.state, at: new Date().toISOString() });
      lastState = task.state;
    }
    const pending = (overview.pendingActions ?? []).filter((action) => action.ticketId === ticketId && action.state === "PENDING");
    if (pending.length) {
      await page.getByRole("button", { name: /待我批准/ }).click();
      await page.getByRole("heading", { name: "待我批准", exact: true }).waitFor();
      for (const action of pending) {
        approvalRound += 1;
        await page.screenshot({ path: path.join(artifacts, `pending-action-${approvalRound}.png`), fullPage: true });
        const item = page.locator(".action-item", { hasText: action.inputDigest });
        await item.waitFor();
        const responsePromise = page.waitForResponse((response) =>
          response.url().includes(`/api/pending-actions/${action.id}`) && response.request().method() === "POST");
        await item.getByRole("button", { name: "只批准这一次" }).click();
        const response = await responsePromise;
        approvals.push({
          id: action.id, toolName: action.toolName, summary: action.summary,
          inputDigest: action.inputDigest, httpStatus: response.status(), at: new Date().toISOString(),
        });
        if (response.status() !== 200) throw new Error(`Pending action approval returned HTTP ${response.status()}.`);
      }
    }
    if (terminalStates.has(task.state)) { finalState = task.state; break; }
    await page.waitForTimeout(2000);
  }
  detail = await getJson(`/api/tasks/${ticketId}`);
  finalState = detail.ticket.state;
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.locator("button.task-row", { hasText: ticketId }).first().click();
  await page.getByRole("heading", { name: "执行计划" }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: path.join(artifacts, "task-detail-final.png"), fullPage: true });
  const simulatedUsage = detail.usageRecords.filter((record) => record.simulated).length;
  const report = {
    status: finalState === "DELIVERED" ? "DELIVERY_WATCH_PASS" : "DELIVERY_WATCH_INCOMPLETE",
    baseUrl, ticketId, finalState,
    watchTimeoutMs, transitions, approvals,
    checkRuns: detail.checkRuns.map((run) => ({ commandId: run.commandId, status: run.status, exitCode: run.exitCode })),
    evidence: detail.evidence.map((item) => ({ kind: item.kind, sha256: item.sha256, valid: item.valid })),
    reviewReport: detail.reviewReport
      ? { overall: detail.reviewReport.overall, acceptance: detail.reviewReport.acceptance, issues: detail.reviewReport.issues }
      : null,
    usage: { records: detail.usageRecords.length, simulated: simulatedUsage, tokens: detail.ticket.usage.tokens },
    changedFiles: detail.changedFiles,
    failureReason: detail.ticket.failureReason,
    pageErrors: errors,
    artifacts,
  };
  writeFileSync(path.join(artifacts, "delivery-watch.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
  if (errors.length) throw new Error(errors.join("\n"));
} catch (error) {
  try {
    await page.screenshot({ path: path.join(artifacts, "failure.png"), fullPage: true });
    writeFileSync(path.join(artifacts, "failure-page.txt"), await page.evaluate(() => document.body.innerText), "utf8");
  } catch { /* page may already be closed */ }
  throw error;
} finally {
  await browser.close();
}
