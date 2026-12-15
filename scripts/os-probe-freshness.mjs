#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import path from "node:path";

const [command, resultPath, startedAtValue, quarantineRoot] = process.argv.slice(2);
const sidecarPath = `${resultPath}.sha256`;
const hashFile = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

if (!["quarantine", "inspect"].includes(command) || !resultPath) {
  process.stderr.write("usage: os-probe-freshness.mjs <quarantine|inspect> <result> [startedAt] [quarantineRoot]\n");
  process.exit(64);
}

if (command === "quarantine") {
  const moved = [];
  if (!quarantineRoot) throw new Error("quarantineRoot is required");
  mkdirSync(quarantineRoot, { recursive: true });
  for (const file of [resultPath, sidecarPath]) {
    if (!existsSync(file)) continue;
    const destination = path.join(quarantineRoot, path.basename(file));
    if (existsSync(destination)) throw new Error(`quarantine destination already exists: ${destination}`);
    renameSync(file, destination);
    const stat = statSync(destination);
    let collectedAt = null;
    if (file === resultPath) {
      try { collectedAt = JSON.parse(readFileSync(destination, "utf8")).collectedAt ?? null; } catch {}
    }
    moved.push({ source: file, destination, sha256: hashFile(destination), lastWriteTime: stat.mtime.toISOString(), collectedAt });
  }
  process.stdout.write(`${JSON.stringify({ moved })}\n`);
  process.exit(0);
}

const startedAt = Date.parse(startedAtValue ?? "");
if (!Number.isFinite(startedAt)) throw new Error("A valid startedAt timestamp is required");
if (!existsSync(resultPath)) {
  process.stdout.write(`${JSON.stringify({ fresh: false, exists: false, sidecarValid: false, collectedAt: null, lastWriteTime: null, sha256: null })}\n`);
  process.exit(0);
}

const body = readFileSync(resultPath);
let collectedAt = null;
let parseError = null;
try { collectedAt = Date.parse(JSON.parse(body.toString("utf8")).collectedAt); }
catch (error) { parseError = error instanceof Error ? error.message : String(error); }
const lastWriteTime = statSync(resultPath).mtimeMs;
const sidecarLastWriteTime = existsSync(sidecarPath) ? statSync(sidecarPath).mtimeMs : null;
const sha256 = createHash("sha256").update(body).digest("hex");
const recordedHash = existsSync(sidecarPath) ? readFileSync(sidecarPath, "utf8").trim().split(/\s+/)[0].toLowerCase() : null;
const sidecarValid = Boolean(recordedHash && recordedHash === sha256);
const sidecarFresh = Number.isFinite(sidecarLastWriteTime) && sidecarLastWriteTime >= startedAt;
const fresh = !parseError && Number.isFinite(collectedAt) && collectedAt >= startedAt && lastWriteTime >= startedAt && sidecarFresh && sidecarValid;
process.stdout.write(`${JSON.stringify({ fresh, exists: true, startedAt: new Date(startedAt).toISOString(), sidecarValid, sidecarFresh, collectedAt: Number.isFinite(collectedAt) ? new Date(collectedAt).toISOString() : null, lastWriteTime: new Date(lastWriteTime).toISOString(), sidecarLastWriteTime: Number.isFinite(sidecarLastWriteTime) ? new Date(sidecarLastWriteTime).toISOString() : null, sha256, recordedHash, parseError })}\n`);
