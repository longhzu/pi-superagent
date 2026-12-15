#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./os-probe-freshness.mjs", import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), "os-probe-freshness-"));
const result = path.join(root, "a27.json");
const sidecar = `${result}.sha256`;
const quarantine = path.join(root, "preexisting");
const run = (...args) => spawnSync(process.execPath, [helper, ...args], { encoding: "utf8" });
const sha256 = (body) => createHash("sha256").update(body).digest("hex");
const writeResult = (collectedAt, status = "PASS") => {
  const body = `${JSON.stringify({ collectedAt, status })}\n`;
  writeFileSync(result, body);
  writeFileSync(sidecar, `${sha256(body)}\n`);
};

try {
  const startedAt = new Date(Date.now() - 1000).toISOString();
  writeResult(new Date(Date.now() - 60_000).toISOString());
  const moved = run("quarantine", result, "", quarantine);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(JSON.parse(moved.stdout).moved.length, 2);
  assert.equal(readFileSync(path.join(quarantine, path.basename(result)), "utf8").includes("PASS"), true);
  const noPrior = run("quarantine", result, "", quarantine);
  assert.equal(noPrior.status, 0, noPrior.stderr);
  assert.equal(JSON.parse(noPrior.stdout).moved.length, 0);

  let inspected = run("inspect", result, startedAt);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.equal(JSON.parse(inspected.stdout).exists, false, "missing current result is not a pass");

  writeResult(startedAt);
  inspected = run("inspect", result, startedAt);
  assert.equal(JSON.parse(inspected.stdout).fresh, true, "fresh body and matching sidecar are accepted");
  assert.equal(JSON.parse(inspected.stdout).sha256, sha256(readFileSync(result)));
  assert.equal(JSON.parse(inspected.stdout).recordedHash, JSON.parse(inspected.stdout).sha256);
  assert.equal(JSON.parse(inspected.stdout).startedAt, startedAt);

  writeResult(new Date(Date.now() - 60_000).toISOString());
  inspected = run("inspect", result, startedAt);
  assert.equal(JSON.parse(inspected.stdout).fresh, false, "old PASS body is not accepted");

  writeResult(new Date().toISOString());
  writeFileSync(sidecar, `${"0".repeat(64)}\n`);
  inspected = run("inspect", result, startedAt);
  assert.equal(JSON.parse(inspected.stdout).fresh, false, "mismatched sidecar is not accepted");

  writeResult(new Date().toISOString());
  utimesSync(sidecar, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  inspected = run("inspect", result, startedAt);
  assert.equal(JSON.parse(inspected.stdout).fresh, false, "old sidecar is not accepted");

  console.log("os-probe freshness: missing, quarantined stale PASS, fresh valid result, and invalid hash are covered");
} finally {
  rmSync(root, { recursive: true, force: true });
}
