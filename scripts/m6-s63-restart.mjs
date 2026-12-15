#!/usr/bin/env node
// Gate S63: restart and machine recovery.
//
// What one machine can attest is durability: rows written through the real code paths, then read back by a
// second process that never shared the writer's memory, with a forward-only migration journal and a passing
// integrity check. What it cannot attest is a service restart, a machine reboot or a network partition, so
// those are declared as dependencies and the gate stays NOT_RUN. The invariants run against rows the script
// actually created, not an empty database, because checks that pass on nothing are the defect this project
// keeps having to root out.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { m6EvidenceDir } from "./m6-shared.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceRestart = process.env.PI_M6_RESTART_CMD ?? "";
const rebootAuthorised = process.env.PI_M6_REBOOT_APPROVED === "CONFIRM_ISOLATED_HOST";
const toxiproxy = process.env.PI_M6_TOXIPROXY_BIN ?? "";

const result = await runGate("S63",
  "After a crash, restart or reboot, state, budget, evidence and Outbox are consistent and nothing terminal revives.",
  async ({ check, dependency, summarize }) => {
    const { Store } = await importProduct("apps/server/dist/store/store.js");
    const { LocalPanelSource } = await importProduct("apps/server/dist/source/local-panel-source.js");
    const { checkRestartInvariants } = await importProduct("apps/server/dist/tooling/fault-plan.js");
    const dir = mkdtempSync(path.join(tmpdir(), "psa-m6-s63-"));
    const database = path.join(dir, "control.db");
    let cleanupError = null;
    try {
      const store = new Store(database);
      const versions = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number(row.version));
      check("migrations applied in strictly increasing order", versions.every((value, index) => index === 0 || value > versions[index - 1]), versions.join(","));

      const source = new LocalPanelSource(store);
      const delivered = source.submit({ projectId: "m6-restart", requestText: "Gate S63 restart probe, ticket one", actor: "operator@local" }).ticketId;
      const inFlight = source.submit({ projectId: "m6-restart", requestText: "Gate S63 restart probe, ticket two", actor: "operator@local" }).ticketId;
      store.updateTask(delivered, { state: "DELIVERED" });
      store.updateTask(inFlight, { state: "RUNNING" });
      store.appendEvent(delivered, { type: "restart_probe", level: "info", message: "written before the crash" });
      const message = store.createOutboxMessage({
        ticketId: delivered, actionKind: "comment.reply", payload: { text: "restart probe" }, idempotencyKey: "s63-ki-1",
      });
      store.recordReleaseApproval({
        id: "ra-s63-1", scope: "release:m6-restart", requiredGateIds: ["S63"],
        evidence: [{ gateId: "S63", evidencePath: "reports/evidence/m6-local/m6-s63-acceptance.json", sha256: "b".repeat(64) }],
        approver: "operator@local", verifyFiles: false,
      });
      store.recordEvidence({
        id: "ev-s63-1", ticketId: delivered, kind: "check-run", path: "artifacts/s63/check.log",
        sha256: "c".repeat(64), finalHead: "1".repeat(40), finalTree: "2".repeat(40), checkRunId: "cr-1", valid: true,
        createdAt: new Date().toISOString(), schemaVersion: "0.1",
      });

      const readState = (db) => ({
        tickets: db.prepare("SELECT id, state FROM tasks ORDER BY id").all().map((row) => ({ id: String(row.id), state: String(row.state) })),
        outbox: db.prepare("SELECT id, state, attempts FROM outbox_messages ORDER BY id").all().map((row) => ({
          id: String(row.id), state: String(row.state),
          settledCount: ["DISPATCHED", "SETTLED", "COMPLETED"].includes(String(row.state)) ? 1 : 0,
          attempts: Number(row.attempts ?? 0),
        })),
        approvals: db.prepare("SELECT id, approval_digest AS digest FROM release_approvals ORDER BY id").all()
          .map((row) => ({ id: String(row.id), digest: String(row.digest ?? "") })),
        budgetUsed: Number((db.prepare("SELECT COUNT(*) AS n FROM usage_records").get() ?? { n: 0 }).n),
        evidenceCount: Number((db.prepare("SELECT COUNT(*) AS n FROM evidence").get() ?? { n: 0 }).n),
        evidenceHeadDigest: String((db.prepare("SELECT sha256 FROM evidence ORDER BY rowid DESC LIMIT 1").get() ?? {}).sha256 ?? "") || null,
      });
      const before = readState(store.db);
      check("the probe wrote rows that have to survive",
        before.tickets.length === 2 && before.outbox.length === 1 && before.approvals.length === 1 && before.evidenceCount === 1,
        `tickets ${before.tickets.length}, outbox ${before.outbox.length}, approvals ${before.approvals.length}, evidence ${before.evidenceCount}`);
      store.close();

      const probe = spawnSync(process.execPath, [path.join(here, "m6-store-reopen.mjs"), database], { encoding: "utf8" });
      check("a second process read the database back", probe.status === 0, `exit ${probe.status}`);
      const read = probe.stdout === "" ? null : JSON.parse(probe.stdout);
      check("integrity_check passes after the restart", read?.integrity === "ok", String(read?.integrity));
      check("the migration journal survived identically", Array.isArray(read?.versions) && read.versions.join(",") === versions.join(","),
        `${versions.join(",")} vs ${(read?.versions ?? []).join(",")}`);
      check("no migration was applied a second time on reopen", (read?.versions ?? []).length === new Set(read?.versions ?? []).size);
      check("the second process saw the same rows", read?.tickets?.length === before.tickets.length, `before ${before.tickets.length}, after ${(read?.tickets ?? []).length}`);

      const after = {
        tickets: read.tickets, outbox: read.outbox, approvals: read.approvals,
        budgetUsed: read.budgetUsed, evidenceCount: read.counts?.evidence ?? 0, evidenceHeadDigest: read.evidenceHead,
      };
      for (const entry of checkRestartInvariants(before, after)) check(`invariant: ${entry.name}`, entry.passed, entry.detail);
      summarize({
        tables: (read?.tables ?? []).length, migrations: versions.length, journalMode: read?.journalMode,
        budgetBasis: read?.budgetBasis,
        recoveredTickets: after.tickets, recoveredOutbox: after.outbox.map((entry) => `${entry.id}:${entry.state}`),
      });
    } finally {
      // A cleanup failure must not mask the error under investigation: an EPERM here once hid the real
      // exception entirely and reported the temp directory as the gate result.
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    if (cleanupError !== null) summarize({ cleanupError });

    dependency("a plane process the harness may kill and restart", serviceRestart !== "",
      serviceRestart === "" ? "PI_M6_RESTART_CMD is unset; provide a restart command for an isolated instance, never the deployed service" : serviceRestart);
    dependency("authority to reboot the acceptance machine", rebootAuthorised,
      "PI_M6_REBOOT_APPROVED is not CONFIRM_ISOLATED_HOST; a machine reboot is an operator action on a host they own");
    dependency("a partition window under Toxiproxy", toxiproxy !== "" && existsSync(toxiproxy),
      toxiproxy === "" ? "PI_M6_TOXIPROXY_BIN is unset, so the network-partition half of recovery is untested" : `configured at ${toxiproxy}`);
  },
  { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
);
console.log(printGate("S63", result));
process.exit(result.exitCode);
