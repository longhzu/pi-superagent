#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./os-probe-freshness.mjs", import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), "os-acceptance-result-"));
const result = path.join(root, "a25-budget-production.json");
const sidecar = `${result}.sha256`;
const quarantine = path.join(root, "preexisting", "a25");
const run = (...args) => spawnSync(process.execPath, [helper, ...args], { encoding: "utf8" });
const writeResult = (status, collectedAt) => {
  const body = `${JSON.stringify({ status, collectedAt })}\n`;
  writeFileSync(result, body);
  writeFileSync(sidecar, `${createHash("sha256").update(body).digest("hex")}\n`);
};

try {
  const startedAt = new Date().toISOString();
  writeResult("PASS", new Date(Date.now() - 86_400_000).toISOString());
  const moved = run("quarantine", result, "", quarantine);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(JSON.parse(moved.stdout).moved.length, 2);

  const absent = run("inspect", result, startedAt);
  assert.equal(JSON.parse(absent.stdout).exists, false);
  assert.equal(existsSync(result), false, "quarantined prior result cannot be read as this run's output");

  writeResult("PASS", new Date().toISOString());
  const current = run("inspect", result, startedAt);
  assert.equal(JSON.parse(current.stdout).fresh, true);

  const stale = path.join(quarantine, path.basename(result));
  assert.equal(JSON.parse(readFileSync(stale, "utf8")).status, "PASS");
  assert.equal(JSON.parse(run("inspect", stale, startedAt).stdout).fresh, false, "old PASS remains ungradable");
  console.log("OS acceptance result flow: stale PASS quarantined, absence NOT_RUN, fresh PASS candidate accepted");
} finally {
  rmSync(root, { recursive: true, force: true });
}
