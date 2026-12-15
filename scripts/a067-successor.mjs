#!/usr/bin/env node
// CARD-A067-SUCCESSOR driver: run the architectural unity checks against the real tree and seal the result.
//
// This grades nothing in the S or A matrices. A06 and A07 keep their recorded FAIL; what this produces is the
// check the operator approved in their place, with its own honest verdict. If a probe finds a second source of
// truth, the artifact says so, because the value of the card is exactly that it is allowed to say so.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { parse } from "yaml";
import { productRoot } from "./m4-gate-runner.mjs";
import { m6EvidenceDir } from "./m6-shared.mjs";
import { printGate, importProduct, runGate } from "./m4-gate-runner.mjs";

const root = productRoot();
const SCAN_DIRS = ["apps/server/src", "apps/worker-agent/src", "apps/web/src", "packages/contracts/src", "scripts", "loadtests"];
const EXTENSIONS = /\.(ts|tsx|mts|mjs|js)$/;

function collect(directory) {
  const out = new Map();
  const absolute = path.join(root, directory);
  if (!existsSync(absolute)) return out;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        walk(full);
        continue;
      }
      if (!EXTENSIONS.test(entry.name)) continue;
      if (statSync(full).isFile()) out.set(path.relative(root, full).split(path.sep).join("/"), readFileSync(full, "utf8"));
    }
  };
  walk(absolute);
  return out;
}

const files = new Map();
for (const directory of SCAN_DIRS) for (const [name, text] of collect(directory)) files.set(name, text);

const inventoryPath = path.join(root, "docs/donors/PI-SUPERAGENT-GITHUB-DONORS-2026-11-24.yaml");
let inventory = [];
let inventoryError = null;
try {
  const parsed = parse(readFileSync(inventoryPath, "utf8"));
  const entries = Array.isArray(parsed?.donors) ? parsed.donors : Array.isArray(parsed) ? parsed : [];
  inventory = entries.map((entry) => ({
    id: String(entry?.id ?? ""),
    repository: String(entry?.repository ?? ""),
    commit: String(entry?.commit ?? "").toLowerCase(),
    license: String(entry?.license ?? ""),
  }));
} catch (error) {
  inventoryError = error instanceof Error ? error.message : String(error);
}

const { runUnityChecks } = await importProduct("apps/server/dist/tooling/architecture-unity.js");
const report = runUnityChecks(files, inventory);

const result = await runGate("A067-S",
  "One ControlPlane, one Agent Core, one Session Store, one Policy authority, and every donor pinned.",
  async ({ check, summarize }) => {
    check(`inventory parsed from docs/donors`, inventoryError === null && inventory.length > 0,
      inventoryError ?? `${inventory.length} entries, ${files.size} source files in scope`);
    for (const probe of report.probes) {
      check(`${probe.probe}: ${probe.question}`, probe.findings.length === 0, probe.findings.length === 0
        ? probe.observations.join(" | ").slice(0, 900)
        : `FINDINGS: ${probe.findings.map((finding) => `${finding.detail} @ ${finding.locations.join(", ")}`).join(" ;; ")}`);
    }
    summarize({ filesInScope: files.size, inventoryEntries: inventory.length, probes: report.probes.length, findings: report.findings.length });
  },
  { evidenceDir: process.env.PI_A067_EVIDENCE_DIR ?? m6EvidenceDir(), filePrefix: "a067" },
);
console.log(printGate("A067-S", result));
for (const probe of report.probes) {
  for (const finding of probe.findings) console.log(`  FINDING [${finding.probe}] ${finding.detail}\n    at: ${finding.locations.join(", ")}`);
}
process.exit(result.exitCode);
