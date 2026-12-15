import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
  captureCandidate,
  createRunVault,
  formatRunId,
  readSealedEvidence,
  resolveRunVault,
  sealEvidence,
  scrubPaths,
  sha256File,
} from "./evidence-vault.js";

function makeRepo(dirty: boolean): string {
  const root = mkdtempSync(path.join(tmpdir(), "m3-vault-git-"));
  const git = (args: string[]) => execFileSync("git", ["-C", root, ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
    },
  });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "acceptance@example.invalid"]);
  git(["config", "user.name", "Acceptance Harness"]);
  writeFileSync(path.join(root, "tracked.txt"), "baseline\n");
  git(["add", "tracked.txt"]);
  git(["commit", "-q", "-m", "baseline"]);
  if (dirty) writeFileSync(path.join(root, "untracked.txt"), "pending work\n");
  return root;
}

describe("M3 acceptance evidence vault", () => {
  it("captures the full candidate SHA, tree and dirty state", () => {
    const clean = captureCandidate(makeRepo(false));
    assert.equal(clean.gitAvailable, true, clean.gitError ?? "");
    assert.match(clean.commit ?? "", /^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
    assert.match(clean.tree ?? "", /^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
    assert.equal(clean.dirty, false);
    assert.equal(clean.dirtyCount, 0);

    const dirtyRoot = makeRepo(true);
    const dirty = captureCandidate(dirtyRoot);
    assert.equal(dirty.dirty, true);
    assert.equal(dirty.dirtyCount, 1);
    assert.match(dirty.dirtyDigest ?? "", /^[a-f0-9]{64}$/);
    assert.equal(dirty.gitAvailable, true);
    assert.match(dirty.tree ?? "", /^[0-9a-f]{40}$|^[0-9a-f]{64}$/);
  });

  it("degrades honestly when git is unavailable", () => {
    const plain = mkdtempSync(path.join(tmpdir(), "m3-vault-nogit-"));
    mkdirSync(path.join(plain, "sub"), { recursive: true });
    const snapshot = captureCandidate(plain);
    assert.ok(!snapshot.gitAvailable || snapshot.commit === null, JSON.stringify(snapshot));
    if (snapshot.gitAvailable) assert.equal(snapshot.commit, null);
  });

  it("gives every run its own directory and never overwrites evidence", () => {
    const evidenceRoot = mkdtempSync(path.join(tmpdir(), "m3-vault-evidence-"));
    const first = createRunVault({ evidenceRoot });
    const second = createRunVault({ evidenceRoot });
    assert.notEqual(first.runId, second.runId);
    assert.ok(first.dir.endsWith(path.join("runs", first.runId)));
    assert.equal(existsSync(second.dir), true);

    const sealed = sealEvidence(first, "s39-m3-acceptance.json", { status: "NOT_RUN", n: 1 });
    assert.equal(sealed.sha256, sha256File(sealed.evidencePath));
    assert.equal(readFileSync(`${sealed.evidencePath}.sha256`, "utf8").trim(), sealed.sha256);
    assert.throws(() => sealEvidence(first, "s39-m3-acceptance.json", { status: "PASS" }), /already sealed/i);

    // A corrected run lands in a new run directory and keeps the original bytes.
    const corrected = createRunVault({ evidenceRoot });
    sealEvidence(corrected, "s39-m3-acceptance.json", { status: "PASS", n: 2 });
    assert.deepEqual(
      JSON.parse(readFileSync(sealed.evidencePath, "utf8")),
      { status: "NOT_RUN", n: 1 },
    );
  });

  it("refuses an existing runId instead of silently replacing a run", () => {
    const evidenceRoot = mkdtempSync(path.join(tmpdir(), "m3-vault-clash-"));
    const runId = formatRunId();
    createRunVault({ evidenceRoot, runId });
    assert.throws(() => createRunVault({ evidenceRoot, runId }), /already exists/i);
    assert.throws(() => createRunVault({ evidenceRoot, runId: "bad name with spaces" }), /Unsafe runId/i);
    assert.match(formatRunId(), /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/);
  });

  it("scrubs POSIX and Windows absolute paths, including bare roots, at the seal boundary", () => {
    // The Linux run caught this: os.tmpdir() is exactly "/tmp" there, and the old
    // rule only matched "/tmp/...", so "/tmp\x" survived the seal.
    assert.equal(scrubPaths(`${tmpdir()}\\short\\control.db refused`), "<path:control.db> refused");
    assert.equal(scrubPaths("/tmp"), "<path:tmp>");
    assert.equal(scrubPaths("/tmp/m3-x/control.db"), "<path:control.db>");
    assert.equal(scrubPaths("/home/operator/pi-superagent-dev/var/data/control.db"), "<path:control.db>");
    assert.equal(scrubPaths("C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\m3-x\\control.db"), "<path:control.db>");
    assert.equal(scrubPaths("D:/work/private/repo/.git"), "<path:.git>");
    // Relative citations, plain text and API origins must survive untouched.
    assert.equal(scrubPaths("reports/evidence/runs/20261125T045223Z-669cb8cf/s39-m3-acceptance.json"),
      "reports/evidence/runs/20261125T045223Z-669cb8cf/s39-m3-acceptance.json");
    assert.equal(scrubPaths("PI_SUPERAGENT_M3_APPROVED_ROOT is required"), "PI_SUPERAGENT_M3_APPROVED_ROOT is required");
    assert.equal(scrubPaths("https://api.github.com/repos/o/r/issues"), "https://api.github.com/repos/o/r/issues");

    const vault = createRunVault({ evidenceRoot: mkdtempSync(path.join(tmpdir(), "m3-vault-scrub-")) });
    const leaky = {
      reason: `home ${tmpdir()}\\short-admin-form\\control.db refused`,
      bareTmp: tmpdir(),
      windows: "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\m3-x\\control.db",
      posix: "/home/operator/superagent/var/control.db",
      benign: "PI_SUPERAGENT_M3_APPROVED_ROOT is required",
    };
    // No scrub argument: the seal boundary must scrub on its own.
    const sealed = sealEvidence(vault, "scrubbed.json", leaky);
    const published = readFileSync(sealed.evidencePath, "utf8");
    assert.ok(!published.includes(tmpdir()), "the temp home must not survive the seal");
    assert.ok(!published.includes("ADMINI~1"), "a Windows short profile name must not survive the seal");
    assert.ok(!published.includes("/home/operator/"), "a POSIX deployment path must not survive the seal");
    assert.match(published, /<path:/);
    assert.ok(published.includes("PI_SUPERAGENT_M3_APPROVED_ROOT is required"), "scrubbing must not eat the message");
    assert.equal(sealed.sha256, createHash("sha256").update(published).digest("hex"));
    assert.equal(sealed.sha256, sha256File(sealed.evidencePath));
  });

  it("resolves a prior run and detects tampering of sealed evidence", () => {
    const evidenceRoot = mkdtempSync(path.join(tmpdir(), "m3-vault-resume-"));
    const vault = createRunVault({ evidenceRoot });
    sealEvidence(vault, "s43-pending-approval.json", { actions: [{ messageId: "m-1" }] });
    const reopened = resolveRunVault({ evidenceRoot, runId: vault.runId });
    assert.deepEqual(readSealedEvidence<{ actions: unknown[] }>(reopened, "s43-pending-approval.json"), { actions: [{ messageId: "m-1" }] });

    writeFileSync(path.join(vault.dir, "s43-pending-approval.json"), '{ "actions": [] }\n');
    assert.throws(() => readSealedEvidence(reopened, "s43-pending-approval.json"), /no longer matches its SHA-256/i);
    assert.throws(() => resolveRunVault({ evidenceRoot, runId: "00000000T000000Z-deadbeef" }), /no evidence directory/i);
  });
});
