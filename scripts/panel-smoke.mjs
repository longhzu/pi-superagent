import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const baseUrl = process.env.PI_SUPERAGENT_PANEL_URL ?? "http://127.0.0.1:4317";
const bootstrapFile = process.env.PI_SUPERAGENT_BOOTSTRAP_FILE
  ?? path.join(readFileSync(path.join(root, ".panel-fixture-current"), "utf8").trim(), "var", "control", "panel", "bootstrap.secret");
const createTask = process.env.PI_SUPERAGENT_PANEL_CREATE_TASK !== "0";
const analyzeTimeoutMs = Number(process.env.PI_SUPERAGENT_PANEL_ANALYZE_TIMEOUT_MS ?? 15000);
// *_FILE variants keep CJK payloads out of shell command lines (code page safe).
const taskText = (process.env.PI_SUPERAGENT_TASK_TEXT_FILE
  ? readFileSync(process.env.PI_SUPERAGENT_TASK_TEXT_FILE, "utf8").trim()
  : process.env.PI_SUPERAGENT_TASK_TEXT)
  ?? "In src/calc.js add an exported subtract(a, b) function that returns a - b for numeric inputs, following the existing add function style. In test/calc.test.js add node:test cases named 'subtract' covering positive, negative, and zero results. Change only src/calc.js and test/calc.test.js; do not touch deployment configuration.";
const clarificationAnswerText = (process.env.PI_SUPERAGENT_CLARIFY_ANSWER_FILE
  ? readFileSync(process.env.PI_SUPERAGENT_CLARIFY_ANSWER_FILE, "utf8").trim()
  : process.env.PI_SUPERAGENT_CLARIFY_ANSWER)
  ?? "The existing add function uses a named ESM export: export function add(a, b) { return a + b; }. Match it exactly: export function subtract(a, b) { return a - b; } in src/calc.js. Numeric-only behavior is sufficient; no validation or special handling for non-numeric inputs is required. Add tests to test/calc.test.js using node:test, named 'subtract', covering positive, negative, and zero results. Change only src/calc.js and test/calc.test.js.";
const secret = readFileSync(bootstrapFile, "utf8").trim();
const requestedArtifacts = path.resolve(process.env.PI_SUPERAGENT_PANEL_ARTIFACTS ?? path.join(root, "artifacts", "panel"));
// Recursive mkdir through a Windows junction can fail with ENOENT; create via the resolved real path.
const artifacts = path.join(realpathSync(path.dirname(requestedArtifacts)), path.basename(requestedArtifacts));
mkdirSync(artifacts, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PI_SUPERAGENT_CHROME_PATH || undefined,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
let taskFlow = null;
page.on("pageerror", (error) => errors.push(error.message));
page.on("response", (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
try {
  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByLabel("管理口令").fill(secret);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  // The Panel lands on 哆啦A屁; this smoke flow still exercises the overview and task pages.
  await page.getByRole("heading", { name: "哆啦A屁" }).waitFor();
  await page.getByRole("button", { name: "概览", exact: true }).click();
  await page.getByRole("heading", { name: "运行概览" }).waitFor();
  await page.screenshot({ path: path.join(artifacts, "desktop-overview.png"), fullPage: true });
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (desktopOverflow) throw new Error("Desktop layout has horizontal overflow.");
  if (createTask) {
    await page.getByRole("button", { name: "新建任务", exact: true }).click();
    await page.getByLabel("需求").fill(taskText);
    await page.getByRole("button", { name: "提交分析" }).click();
    const confirmButton = page.getByRole("button", { name: "确认并排入队列" });
    const clarificationHeading = page.getByRole("heading", { name: "助手有问题要问你" });
    const answerButton = page.getByRole("button", { name: "回答助手" });
    const deadline = Date.now() + analyzeTimeoutMs;
    let clarificationRounds = 0;
    const clarificationAnswer = clarificationAnswerText;
    // The real Router may legitimately ask for clarification before proposing a plan.
    while (Date.now() < deadline) {
      if (await confirmButton.isVisible()) break;
      if (await clarificationHeading.isVisible()) {
        if (clarificationRounds >= 2) throw new Error("Router still asks for clarification after two answers.");
        const answerInput = page.getByPlaceholder("输入你的回答");
        await answerInput.fill(clarificationAnswer);
        // The button is disabled while the input is empty or a request is in flight;
        // the input is also cleared when the clarify request resolves, so keep it filled.
        const enableDeadline = Date.now() + 90000;
        while (Date.now() < enableDeadline) {
          if (!await clarificationHeading.isVisible()) break;
          if (await answerButton.isEnabled()) break;
          if (await answerInput.inputValue() === "") await answerInput.fill(clarificationAnswer);
          await page.waitForTimeout(300);
        }
        if (await clarificationHeading.isVisible() && await answerButton.isEnabled()) {
          clarificationRounds += 1;
          await page.screenshot({ path: path.join(artifacts, `desktop-clarification-${clarificationRounds}.png`), fullPage: true });
          await answerButton.click();
        }
      }
      await page.waitForTimeout(500);
    }
    await confirmButton.waitFor({ timeout: analyzeTimeoutMs });
    await page.screenshot({ path: path.join(artifacts, "desktop-task.png"), fullPage: true });
    await confirmButton.click();
    await confirmButton.waitFor({ state: "detached", timeout: 20000 });
    await page.screenshot({ path: path.join(artifacts, "desktop-task-queued.png"), fullPage: true });
    taskFlow = { clarificationRounds, enqueued: true };
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(artifacts, createTask ? "mobile-task.png" : "mobile-overview.png"), fullPage: true });
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  if (mobileOverflow) throw new Error("Mobile layout has horizontal overflow.");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "注册项目", exact: true }).click();
  await page.getByRole("heading", { name: "注册本地仓库" }).waitFor();
  const deliveryVerification = page.getByLabel("交付时运行验证", { exact: true });
  if (!await deliveryVerification.isChecked()) throw new Error("Delivery verification must default to enabled.");
  await page.screenshot({ path: path.join(artifacts, "mobile-register.png"), fullPage: true });
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  const logoutResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/logout");
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  const logoutResponse = await logoutResponsePromise;
  if (logoutResponse.status() !== 200) throw new Error(`Logout returned HTTP ${logoutResponse.status()}.`);
  await page.getByLabel("管理口令").waitFor();
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(JSON.stringify({
    status: "PANEL_SMOKE_PASS",
    baseUrl,
    createTask,
    artifacts,
    desktopOverflow,
    mobileOverflow,
    logoutStatus: logoutResponse.status(),
    pageErrors: errors,
    taskFlow,
  }));
} catch (error) {
  try {
    await page.screenshot({ path: path.join(artifacts, "failure.png"), fullPage: true });
    writeFileSync(path.join(artifacts, "failure-page.txt"), await page.evaluate(() => document.body.innerText), "utf8");
  } catch { /* page may already be closed */ }
  throw error;
} finally {
  await browser.close();
}
