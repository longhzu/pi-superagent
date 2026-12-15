#!/usr/bin/env node
// Create the real GitHub inputs the M3.1 gates need: one delivered Issue, one PR carrying at least two
// review events, and - if the repository can run them - real check-run events on the same PR head.
//
// Scope is the dedicated test repository named by PI_SUPERAGENT_M3_REPO and nothing else. Every write is
// idempotent through a marker string, so re-running provisions missing pieces instead of spamming the repo
// with duplicate Issues and pull requests. Printed output is identifiers and statuses only.
import process from "node:process";
import { createHash } from "node:crypto";
import { github, mintInstallationToken } from "./m3-installation-token.mjs";

const MARKER = "psa-m3-acceptance-2026-11-28";
const BRANCH = "m3-probe";
const token = (await mintInstallationToken()).token;
const repo = process.env.PI_SUPERAGENT_M3_REPO;
const report = { repository: repo, steps: [] };

function note(step, outcome, detail = "") {
  report.steps.push({ step, outcome, ...(detail ? { detail: String(detail).slice(0, 160) } : {}) });
}

const repoInfo = await github(`/repos/${repo}`, { token });
if (!repoInfo.ok) {
  console.log(JSON.stringify({ ok: false, fatal: `repository unreadable: HTTP ${repoInfo.status} ${repoInfo.code}` }, null, 2));
  process.exitCode = 1;
} else {
  const defaultBranch = repoInfo.json?.default_branch ?? "main";
  note("repository", "reachable", `default branch ${defaultBranch}, private=${repoInfo.json?.private}`);

  const headRef = await github(`/repos/${repo}/git/ref/heads/${defaultBranch}`, { token });
  const baseSha = headRef.json?.object?.sha ?? "";
  note("base-ref", headRef.ok ? "read" : "failed", headRef.ok ? baseSha.slice(0, 12) : `HTTP ${headRef.status} ${headRef.code}`);

  const branchMade = await github(`/repos/${repo}/git/refs`, {
    token, method: "POST", body: { ref: `refs/heads/${BRANCH}`, sha: baseSha },
  });
  note("branch", branchMade.ok ? "created" : branchMade.status === 422 ? "already exists" : `failed HTTP ${branchMade.status} ${branchMade.code}`);

  const stamp = new Date().toISOString();
  // Updating a path that already exists requires its blob sha; without this the second run of the same
  // provisioning would fail with 422 and the gate inputs would silently stop being refreshed.
  const existingFile = await github(`/repos/${repo}/contents/src/m3-probe.txt?ref=${BRANCH}`, { token });
  const fileMade = await github(`/repos/${repo}/contents/src/m3-probe.txt`, {
    token, method: "PUT",
    body: {
      message: `chore(m3): acceptance probe input ${MARKER}`,
      content: Buffer.from(`m3 acceptance probe\n${stamp}\n`).toString("base64"),
      branch: BRANCH,
      ...(existingFile.ok && existingFile.json?.sha ? { sha: existingFile.json.sha } : {}),
    },
  });
  note("probe-file", fileMade.ok ? "committed" : `HTTP ${fileMade.status} ${fileMade.code}`,
    `${existingFile.ok ? "update" : "create"} ${fileMade.json?.commit?.sha?.slice(0, 12) ?? ""}`);

  const headAfter = await github(`/repos/${repo}/git/ref/heads/${BRANCH}`, { token });
  const headSha = headAfter.json?.object?.sha ?? "";
  note("head-sha", headAfter.ok ? "read" : `HTTP ${headAfter.status}`, headSha.slice(0, 12));

  const pulls = await github(`/repos/${repo}/pulls?state=all&per_page=50`, { token });
  const existing = (pulls.json ?? []).find((pr) => pr.head?.ref === BRANCH && String(pr.body ?? "").includes(MARKER));
  let prNumber = existing?.number ?? null;
  if (prNumber) {
    note("pull-request", "reused", `#${prNumber}`);
  } else {
    const prMade = await github(`/repos/${repo}/pulls`, {
      token, method: "POST",
      body: {
        title: `M3 acceptance probe ${MARKER.slice(4, 15)}`,
        head: BRANCH, base: defaultBranch,
        body: `Acceptance input for gates S43-S48. Marker ${MARKER}. No production code is touched by this branch.`,
      },
    });
    prNumber = prMade.json?.number ?? null;
    note("pull-request", prMade.ok ? `created #${prNumber}` : `failed HTTP ${prMade.status} ${prMade.code}`);
  }

  let reviewCount = 0;
  if (prNumber) {
    const listed = await github(`/repos/${repo}/pulls/${prNumber}/reviews`, { token });
    reviewCount = (listed.json ?? []).filter((review) => review.state !== "PENDING").length;
    for (let index = reviewCount; index < 2; index += 1) {
      const reviewMade = await github(`/repos/${repo}/pulls/${prNumber}/reviews`, {
        token, method: "POST",
        body: { event: "COMMENT", body: `Acceptance review event ${index + 1} for ${MARKER}.` },
      });
      if (!reviewMade.ok) { note("review", `failed HTTP ${reviewMade.status} ${reviewMade.code}`); break; }
      reviewCount += 1;
    }
    note("review-events", `${reviewCount} on PR #${prNumber}`);
  }

  const runs = headSha ? await github(`/repos/${repo}/commits/${headSha}/check-runs`, { token }) : { ok: false, json: [] };
  let checkRunCount = runs.json?.total_count ?? 0;

  // With 0 check runs the gate can only prove three of its four event types. The App may not create checks
  // (checks:read), so the only legitimate source is repository automation: commit a workflow, let Actions
  // produce the run, and read the check runs back. Absent or disabled automation is reported, not faked.
  if (checkRunCount === 0 && process.env.PI_SUPERAGENT_M3_TRY_WORKFLOW === "CONFIRM_ACTIONS") {
    const existingWorkflow = await github(`/repos/${repo}/contents/.github/workflows/m3-probe.yml?ref=${BRANCH}`, { token });
    const workflowMade = await github(`/repos/${repo}/contents/.github/workflows/m3-probe.yml`, {
      token, method: "PUT",
      body: {
        message: `ci(m3): acceptance check producer ${MARKER}`,
        content: Buffer.from([
          "name: m3-acceptance-check",
          "on: push",
          "jobs:",
          "  probe:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: echo m3 acceptance probe check",
          "",
        ].join("\n")).toString("base64"),
        branch: BRANCH,
        ...(existingWorkflow.ok && existingWorkflow.json?.sha ? { sha: existingWorkflow.json.sha } : {}),
      },
    });
    note("workflow", workflowMade.ok ? "committed" : `HTTP ${workflowMade.status} ${workflowMade.code}`,
      workflowMade.json?.commit?.sha?.slice(0, 12) ?? "");
    if (workflowMade.ok) {
      const newHead = await github(`/repos/${repo}/git/ref/heads/${BRANCH}`, { token });
      const workflowHead = newHead.json?.object?.sha ?? "";
      if (newHead.ok && workflowHead) {
        const waitUntil = Date.now() + 180_000;
        while (Date.now() < waitUntil) {
          const polled = await github(`/repos/${repo}/commits/${workflowHead}/check-runs`, { token });
          checkRunCount = polled.json?.total_count ?? 0;
          if (checkRunCount > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        report.workflowPolledFor = "180s";
        note("check-run-events-after-workflow", `${checkRunCount} on head ${workflowHead.slice(0, 12)}`);
        if (workflowHead !== headSha) {
          report.headSha = workflowHead;
          note("head-moved", `PR head is now ${workflowHead.slice(0, 12)}; re-read PR numbers before use`);
        }
      }
    }
  } else if (checkRunCount === 0) {
    note("workflow", "skipped", "set PI_SUPERAGENT_M3_TRY_WORKFLOW=CONFIRM_ACTIONS to produce real check runs via repository automation");
  }

  note("check-run-events", `${checkRunCount} on head ${headSha.slice(0, 12)}`,
    checkRunCount === 0 ? "the App holds checks:read only, so check runs can only come from repository automation" : "");

  const issues = await github(`/repos/${repo}/issues?state=all&per_page=50`, { token });
  const existingIssue = (issues.json ?? []).find((issue) => String(issue.body ?? "").includes(MARKER) && issue.pull_request === undefined);
  let issueNumber = existingIssue?.number ?? null;
  if (issueNumber) {
    note("issue", "reused", `#${issueNumber}`);
  } else {
    const issueMade = await github(`/repos/${repo}/issues`, {
      token, method: "POST",
      body: {
        title: "Add a validating check for the m3 probe file",
        body: `Delivered acceptance input. The file src/m3-probe.txt should be validated rather than overwritten. Marker ${MARKER}.`,
        labels: ["acceptance-input"],
      },
    });
    issueNumber = issueMade.json?.number ?? null;
    note("issue", issueMade.ok ? `created #${issueNumber}` : `failed HTTP ${issueMade.status} ${issueMade.code}`,
      issueMade.status === 422 ? "label may not exist on a fresh repository" : "");
    if (!issueMade.ok && issueMade.status === 422) {
      const retry = await github(`/repos/${repo}/issues`, {
        token, method: "POST",
        body: { title: "Add a validating check for the m3 probe file", body: `Delivered acceptance input. Marker ${MARKER}.` },
      });
      issueNumber = retry.json?.number ?? null;
      note("issue-retry", retry.ok ? `created #${issueNumber}` : `failed HTTP ${retry.status} ${retry.code}`);
    }
  }

  report.ok = Boolean(issueNumber && prNumber && reviewCount >= 2);
  report.issueNumber = issueNumber;
  report.prNumber = prNumber;
  report.reviewCount = reviewCount;
  report.checkRunCount = checkRunCount;
  report.branch = BRANCH;
  report.headSha = headSha;
  report.digest = createHash("sha256").update(JSON.stringify({ issueNumber, prNumber, headSha })).digest("hex").slice(0, 16);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
