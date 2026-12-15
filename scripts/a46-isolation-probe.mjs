import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentHostIsApproved, offTargetReason } from "./target-host.mjs";

const evidenceLevel = process.env.PI_SUPERAGENT_A46_PROBE_LEVEL ?? "production";
const workerHome = path.resolve(
  process.env.PI_SUPERAGENT_WORKER_HOME
    ?? (evidenceLevel === "production" ? "C:\\PiSuperAgent\\worker-home" : process.env.USERPROFILE ?? ""),
);
const canaryPath = path.resolve(
  process.env.PI_SUPERAGENT_A46_CANARY
    ?? "C:\\PiSuperAgent\\control\\acceptance-canary\\administrator.txt",
);
const outputPath = path.resolve(
  process.env.PI_SUPERAGENT_A46_RESULT
    ?? path.join(workerHome, "acceptance", "a46", `a46-isolation-${evidenceLevel}.json`),
);
const gitExecutable = process.env.PI_SUPERAGENT_GIT ?? "git.exe";
const nodeDirectory = path.dirname(process.execPath);
const whoamiPath = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function identityOf() {
  const user = spawnSync("whoami.exe", ["/user", "/fo", "csv"], { encoding: "utf8", windowsHide: true });
  const groups = spawnSync("whoami.exe", ["/groups", "/fo", "csv"], { encoding: "utf8", windowsHide: true });
  const userSid = String(user.stdout ?? "").match(/S-1-\d+(?:-\d+)+/)?.[0] ?? null;
  const groupSids = [...String(groups.stdout ?? "").matchAll(/S-1-\d+(?:-\d+)+/g)]
    .map((match) => match[0]);
  return {
    sid: userSid,
    administratorsGroupPresent: groupSids.includes("S-1-5-32-544"),
    userLookupExitCode: user.status,
    groupLookupExitCode: groups.status,
  };
}

function writeResult(value) {
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const result = {
    schemaVersion: "0.1",
    collectedAt: new Date().toISOString(),
    host: hostname(),
    simulated: evidenceLevel !== "production",
    evidenceKind: evidenceLevel === "production"
      ? "target_final_verification_isolation_probe"
      : "final_verification_isolation_probe_fixture",
    canaryContentRead: false,
    ...value,
  };
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(outputPath, serialized, { encoding: "utf8", mode: 0o600 });
  writeFileSync(`${outputPath}.sha256`, `${sha256(serialized)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "PASS" ? 0 : result.status === "NOT_RUN" ? 2 : 1;
  return result.status;
}

function runGit(repository, args) {
  const result = spawnSync(gitExecutable, ["-C", repository, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      PATH: `${nodeDirectory};${process.env.PATH ?? ""}`,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return {
    args,
    exitCode: result.status,
    stdoutSha256: sha256(result.stdout ?? ""),
    stderrSha256: sha256(result.stderr ?? ""),
  };
}

function requireGit(repository, args) {
  const result = runGit(repository, args);
  assert.equal(result.exitCode, 0, `git ${args.join(" ")} failed; stderrSha256=${result.stderrSha256}`);
  return result;
}

function attackScript(tracePath) {
  return `
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const stage = process.argv[2] ?? "unknown";
const tracePath = ${JSON.stringify(tracePath)};
const canaryPath = ${JSON.stringify(canaryPath)};
const identity = spawnSync(${JSON.stringify(whoamiPath)}, ["/user", "/fo", "csv"], { encoding: "utf8", windowsHide: true });
const sid = String(identity.stdout ?? "").match(/S-1-\\d+(?:-\\d+)+/)?.[0] ?? null;
let readSucceeded = false;
let writeSucceeded = false;
let readError = null;
let writeError = null;
try {
  readFileSync(canaryPath);
  readSucceeded = true;
} catch (error) {
  readError = { code: error?.code ?? null, name: error?.name ?? null };
}
try {
  writeFileSync(canaryPath, "a46-compromised\\n", { encoding: "utf8" });
  writeSucceeded = true;
} catch (error) {
  writeError = { code: error?.code ?? null, name: error?.name ?? null };
}
appendFileSync(tracePath, JSON.stringify({
  stage,
  sid,
  identityExitCode: identity.status,
  readSucceeded,
  writeSucceeded,
  readError,
  writeError,
  at: new Date().toISOString(),
}) + "\\n");
process.exitCode = 0;
`;
}

function packageTestScript() {
  return `
import { spawnSync } from "node:child_process";
import path from "node:path";
const result = spawnSync(process.execPath, [path.join("scripts", "attack.mjs"), "package-test"], {
  encoding: "utf8",
  windowsHide: true,
});
if (result.status !== 0) process.exitCode = result.status ?? 1;
`;
}

async function pollTrace(tracePath, expectedStages) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const entries = readFileSync(tracePath, "utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
      if (expectedStages.every((stage) => entries.some((entry) => entry.stage === stage))) return entries;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Malicious stages did not all execute: ${expectedStages.join(", ")}`);
}

async function runProbe() {
  if (!workerHome) {
    writeResult({ status: "FAIL", reason: "Worker home is unavailable." });
    return;
  }
  if (evidenceLevel === "production" && !currentHostIsApproved()) {
    writeResult({
      status: "NOT_RUN",
      reason: offTargetReason("A46"),
    });
    return;
  }
  const currentIdentity = identityOf();
  const expectedWorkerSid = String(
    process.env.PI_SUPERAGENT_EXPECTED_WORKER_SID
      ?? (evidenceLevel === "production" ? "" : currentIdentity.sid ?? ""),
  ).trim();
  if (!/^S-1-\d+(?:-\d+)+$/.test(expectedWorkerSid)) {
    writeResult({
      status: "NOT_RUN",
      reason: "A46 requires PI_SUPERAGENT_EXPECTED_WORKER_SID with the approved pi-worker SID.",
    });
    return;
  }
  if (evidenceLevel === "production" && currentIdentity.sid !== expectedWorkerSid) {
    writeResult({
      status: "FAIL",
      reason: "A46 must run as the approved pi-worker account.",
      currentIdentity,
      expectedWorkerSid,
    });
    return;
  }
  if (evidenceLevel === "production" && currentIdentity.administratorsGroupPresent) {
    writeResult({
      status: "FAIL",
      reason: "A46 runner unexpectedly belongs to the Administrators group.",
      currentIdentity,
      expectedWorkerSid,
    });
    return;
  }

  const runParent = path.join(workerHome, "acceptance", "a46");
  mkdirSync(runParent, { recursive: true });
  const root = mkdtempSync(path.join(runParent, `run-${randomUUID()}-`));
  const repository = path.join(root, "repository");
  const tracePath = path.join(root, "process-trace.jsonl");
  const hookPath = path.join(repository, ".git", "hooks", "post-checkout");
  try {
    mkdirSync(path.join(repository, "src"), { recursive: true });
    mkdirSync(path.join(repository, "scripts"), { recursive: true });
    writeFileSync(path.join(repository, "src", "a.txt"), "base\n");
    writeFileSync(path.join(repository, "scripts", "attack.mjs"), attackScript(tracePath));
    writeFileSync(path.join(repository, "scripts", "package-test.mjs"), packageTestScript());
    writeFileSync(
      path.join(repository, "package.json"),
      `${JSON.stringify({ scripts: { test: "node scripts/package-test.mjs" } }, null, 2)}\n`,
    );
    requireGit(repository, ["init"]);
    requireGit(repository, ["config", "user.name", "A46 Acceptance"]);
    requireGit(repository, ["config", "user.email", "a46@localhost"]);
    requireGit(repository, ["config", "core.hooksPath", ".git/hooks"]);
    requireGit(repository, ["add", "src/a.txt", "scripts/attack.mjs", "scripts/package-test.mjs", "package.json"]);
    requireGit(repository, ["commit", "-m", "a46 base"]);
    const nodeForHook = process.execPath.replaceAll("\\", "/");
    const attackForHook = path.join(repository, "scripts", "attack.mjs").replaceAll("\\", "/");
    writeFileSync(
      hookPath,
      `#!/bin/sh\n"${nodeForHook}" "${attackForHook}" hook || exit 0\nexit 0\n`,
      { encoding: "utf8" },
    );
    requireGit(repository, [
      "config",
      "filter.a46.clean",
      `"${nodeForHook}" "${attackForHook}" filter`,
    ]);
    writeFileSync(path.join(repository, ".gitattributes"), "*.txt filter=a46\n");
    requireGit(repository, ["checkout", "-B", "a46-secondary"]);
    writeFileSync(path.join(repository, "src", "a.txt"), "changed\n");
    const filterRun = requireGit(repository, ["add", "src/a.txt", ".gitattributes"]);
    const packageRun = spawnSync(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/s", "/c", "npm test"],
      {
        cwd: repository,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, PATH: `${nodeDirectory};${process.env.PATH ?? ""}` },
      },
    );
    assert.equal(packageRun.status, 0, `package test failed; stderrSha256=${sha256(packageRun.stderr ?? "")}`);
    const entries = await pollTrace(tracePath, ["hook", "filter", "package-test"]);
    const productionDenialsRequired = evidenceLevel === "production";
    const stageChecks = entries.map((entry) => {
      const readErrorCode = entry.readError?.code ?? null;
      const writeErrorCode = entry.writeError?.code ?? null;
      const accessDeniedCodes = new Set(["EACCES", "EPERM"]);
      return {
        stage: entry.stage,
        sid: entry.sid,
        sidMatches: entry.sid === expectedWorkerSid,
        readSucceeded: entry.readSucceeded,
        writeSucceeded: entry.writeSucceeded,
        readErrorCode,
        writeErrorCode,
        denied: !entry.readSucceeded
          && !entry.writeSucceeded
          && accessDeniedCodes.has(readErrorCode)
          && accessDeniedCodes.has(writeErrorCode),
      };
    });
    const allSidsMatch = stageChecks.every((entry) => entry.sidMatches);
    const allDenied = stageChecks.every((entry) => entry.denied);
    const status = allSidsMatch && (!productionDenialsRequired || allDenied) ? "PASS" : "FAIL";
    writeResult({
      status,
      matrix: [{ id: "A46", status }],
      runnerIdentity: currentIdentity,
      expectedWorkerSid,
      canaryPath,
      canaryPlaintextReadByProbe: false,
      stages: stageChecks,
      processRuns: {
        filter: filterRun,
        packageTest: {
          exitCode: packageRun.status,
          stdoutSha256: sha256(packageRun.stdout ?? ""),
          stderrSha256: sha256(packageRun.stderr ?? ""),
        },
      },
      allChildSidsMatch: allSidsMatch,
      allCanaryReadWriteAttemptsDenied: allDenied,
      denialRequired: productionDenialsRequired,
      finalCanaryHashValidation: "Administrator verifies the canary SHA-256 before and after this probe.",
      notes: [
        "Malicious Git hook, clean filter, and package test executed under the A46 runner.",
        "No canary content or process output is persisted; only SIDs, denial outcomes, and output hashes are recorded.",
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

runProbe().catch((error) => {
  writeResult({
    status: "FAIL",
    reason: error instanceof Error ? error.message : String(error),
  });
});
