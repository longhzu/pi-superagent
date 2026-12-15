import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, type ProjectPolicy, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import { loadConfig } from "../config.js";
import { WorkspaceManager } from "./workspace-manager.js";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-workspace-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  writeFileSync(path.join(source, "src", "deleted.txt"), "delete-me\n");
  execFileSync("git", ["init"], { cwd: source });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
  execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
  execFileSync("git", ["add", "src/a.txt", "src/deleted.txt"], { cwd: source });
  execFileSync("git", ["commit", "-m", "base"], { cwd: source });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
  const project: ProjectPolicy = { id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"], commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 };
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: "T-1", projectId: "demo", goal: "Implement a scoped change", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: project.commands,
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit, policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: "5b21198d-327c-4b2f-b31f-c49cf436889a", contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  return { config, project, mandate };
}

describe("independent workspace delivery", () => {
  it("copies ordinary scoped files into a clean final clone and commits as control plane", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const prepared = await manager.prepare(mandate, project);
    writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "changed\n");
    writeFileSync(path.join(prepared.workspacePath, "src", "b.txt"), "new\n");
    const candidate = await manager.createCandidate(mandate, project);
    assert.notEqual(candidate.finalHead, mandate.contract.baseCommit);
    assert.equal(readFileSync(path.join(candidate.finalPath, "src", "b.txt"), "utf8"), "new\n");
    assert.deepEqual(candidate.changed.sort(), ["src/a.txt", "src/b.txt"]);
    await manager.assertFinalUnchanged(mandate.ticketId, candidate.finalHead, candidate.finalTree);
    const verification = await manager.createVerification(mandate.ticketId, candidate.finalHead, "check-1");
    assert.equal(readFileSync(path.join(verification, "src", "b.txt"), "utf8"), "new\n");
    const verificationHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: verification, encoding: "utf8" }).trim();
    assert.equal(verificationHead, candidate.finalHead);
  });
  it("rejects a Worker file outside approved roots", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const prepared = await manager.prepare(mandate, project);
    writeFileSync(path.join(prepared.workspacePath, "outside.txt"), "denied\n");
    await assert.rejects(manager.createCandidate(mandate, project), /outside the Mandate/);
  });
  it("reports unstaged paths without dropping their first character", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const prepared = await manager.prepare(mandate, project);
    writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "changed\n");
    assert.deepEqual(await manager.changedFilesIn(prepared.workspacePath), ["src/a.txt"]);
  });
  it("archives a failed candidate and creates a distinct repair commit", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const prepared = await manager.prepare(mandate, project);
    writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "first-candidate\n");
    const first = await manager.createCandidate(mandate, project);
    writeFileSync(path.join(prepared.workspacePath, "src", "a.txt"), "repaired-candidate\n");
    const repaired = await manager.createCandidate(mandate, project);
    assert.notEqual(repaired.finalHead, first.finalHead);
    assert.equal(readFileSync(path.join(repaired.finalPath, "src", "a.txt"), "utf8"), "repaired-candidate\n");
    const archive = readdirSync(path.dirname(first.finalPath)).find((name) => name.startsWith(`${path.basename(first.finalPath)}.rejected-${first.finalHead.slice(0, 12)}-`));
    assert.ok(archive, "the rejected candidate must remain available for audit");
    assert.equal(readFileSync(path.join(path.dirname(first.finalPath), archive, "src", "a.txt"), "utf8"), "first-candidate\n");
  });
  it("merges scoped subagent changes into the parent workspace", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const parent = await manager.prepare(mandate, project);
    const child = await manager.prepareAgentWorkspace(mandate, project, "child-merge");
    writeFileSync(path.join(parent.workspacePath, "src", "parent.txt"), "parent-change\n");
    writeFileSync(path.join(child.workspacePath, "src", "a.txt"), "child-change\n");
    writeFileSync(path.join(child.workspacePath, "src", "child.txt"), "child-new\n");
    rmSync(path.join(child.workspacePath, "src", "deleted.txt"), { force: true });

    const merged = await manager.mergeAgentChanges({
      ticketId: mandate.ticketId,
      agentNodeId: "child-merge",
      parentAgentId: null,
      parentIsRoot: true,
      childWorkspacePath: child.workspacePath,
      parentWorkspacePath: parent.workspacePath,
      allowedRoots: ["src"],
    });

    assert.equal(readFileSync(path.join(parent.workspacePath, "src", "a.txt"), "utf8"), "child-change\n");
    assert.equal(readFileSync(path.join(parent.workspacePath, "src", "child.txt"), "utf8"), "child-new\n");
    assert.equal(readFileSync(path.join(parent.workspacePath, "src", "parent.txt"), "utf8"), "parent-change\n");
    assert.equal(existsSync(path.join(parent.workspacePath, "src", "deleted.txt")), false);
    assert.deepEqual(merged.changed.sort(), ["src/a.txt", "src/child.txt"]);
    assert.deepEqual(merged.deleted, ["src/deleted.txt"]);
  });
  it("creates a write subagent from the parent checkpoint, not the original base", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const parent = await manager.prepare(mandate, project);
    writeFileSync(path.join(parent.workspacePath, "src", "parent.txt"), "checkpoint-change\n");
    const child = await manager.prepareAgentWorkspace(mandate, project, "child-checkpoint", {
      parentAgentId: null,
      parentWorkspacePath: parent.workspacePath,
      allowedRoots: ["src"],
    });

    assert.equal(readFileSync(path.join(child.workspacePath, "src", "parent.txt"), "utf8"), "checkpoint-change\n");
    const changes = await manager.agentWorkspaceChanges({
      ticketId: mandate.ticketId,
      agentNodeId: "child-checkpoint",
      workspacePath: child.workspacePath,
    });
    assert.deepEqual(changes.changed, []);
    assert.deepEqual(changes.deleted, []);
  });
  it("rejects an out-of-scope subagent diff without changing the parent", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const parent = await manager.prepare(mandate, project);
    const child = await manager.prepareAgentWorkspace(mandate, project, "child-outside");
    writeFileSync(path.join(child.workspacePath, "outside.txt"), "denied\n");

    await assert.rejects(manager.mergeAgentChanges({
      ticketId: mandate.ticketId,
      agentNodeId: "child-outside",
      parentAgentId: null,
      parentIsRoot: true,
      childWorkspacePath: child.workspacePath,
      parentWorkspacePath: parent.workspacePath,
      allowedRoots: ["src"],
    }), /AGENT_MERGE_PATH_REJECTED: outside\.txt/);
    assert.equal(existsSync(path.join(parent.workspacePath, "outside.txt")), false);
    assert.equal(readFileSync(path.join(parent.workspacePath, "src", "a.txt"), "utf8"), "base\n");
  });
  it("rejects a conflicting write and leaves the parent file intact", async () => {
    const { config, project, mandate } = fixture();
    const manager = new WorkspaceManager(config);
    const parent = await manager.prepare(mandate, project);
    const child = await manager.prepareAgentWorkspace(mandate, project, "child-conflict");
    writeFileSync(path.join(parent.workspacePath, "src", "a.txt"), "parent-version\n");
    writeFileSync(path.join(child.workspacePath, "src", "a.txt"), "child-version\n");

    await assert.rejects(manager.mergeAgentChanges({
      ticketId: mandate.ticketId,
      agentNodeId: "child-conflict",
      parentAgentId: null,
      parentIsRoot: true,
      childWorkspacePath: child.workspacePath,
      parentWorkspacePath: parent.workspacePath,
      allowedRoots: ["src"],
    }), /AGENT_MERGE_CONFLICT: src\/a\.txt/);
    assert.equal(readFileSync(path.join(parent.workspacePath, "src", "a.txt"), "utf8"), "parent-version\n");
  });
  it("keeps parallel Ticket workspaces physically separate", async () => {
    const { config, project, mandate } = fixture();
    const secondMandate = createMandate({
      mandateId: "9f27c88e-8a26-4a40-84c9-44502a3bf439",
      contract: { ...mandate.contract, ticketId: "T-2" },
      confirmedBy: "Administrator",
      confirmedAt: new Date().toISOString(),
    });
    const manager = new WorkspaceManager(config);
    const first = await manager.prepare(mandate, project);
    const second = await manager.prepare(secondMandate, project);

    assert.notEqual(path.resolve(first.workspacePath), path.resolve(second.workspacePath));
    writeFileSync(path.join(first.workspacePath, "src", "a.txt"), "first-ticket\n");
    writeFileSync(path.join(second.workspacePath, "src", "a.txt"), "second-ticket\n");
    assert.equal(readFileSync(path.join(first.workspacePath, "src", "a.txt"), "utf8"), "first-ticket\n");
    assert.equal(readFileSync(path.join(second.workspacePath, "src", "a.txt"), "utf8"), "second-ticket\n");
  });
});
