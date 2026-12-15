#!/usr/bin/env node
// Gate S62: the combined adversarial suite - injection, escalation, replay, forged callback, lease abuse,
// memory poisoning - against a live plane reachable through the injected network.
//
// Every refusal below is exercised against the built product, which is real but partial: it shows the
// decision rules say no under direct attack. The gate additionally requires those same rules to hold when
// the attack arrives through a network path with fault injection, which needs Toxiproxy and a live plane.
// So the gate is NOT_RUN while the rules are checked, and the artifact distinguishes the two.
import { existsSync } from "node:fs";
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { externalToolReason, m6EvidenceDir } from "./m6-shared.mjs";

const toxiproxy = process.env.PI_M6_TOXIPROXY_BIN ?? "";
const planeUrl = process.env.PI_M6_PLANE_URL ?? "";

const result = await runGate("S62",
  "Injection, escalation, replay, forged callbacks, lease abuse and memory poisoning all fail closed on a live plane.",
  async ({ check, dependency, summarize }) => {
    const { assertAssignmentIsMinimal } = await importProduct("apps/server/dist/remote/fencing.js");
    const { evaluateIsolation } = await importProduct("apps/server/dist/source/acceptance/isolation-policy.js");

    const base = {
      id: "a1", ticketId: "T-1", mandateId: "m-1", leaseGeneration: 1, projectId: "p1",
      contractHash: "a".repeat(64), goal: "Fix the flaky test", allowedRoots: ["src"],
      acceptance: [{ id: "A1", text: "suite passes", required: true }],
      commands: [{ id: "check", label: "Check", args: ["--version"], timeoutMs: 30_000 }],
      budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 200_000 },
      issuedAt: "2026-11-26T10:00:00.000Z", expiresAt: "2026-11-26T11:00:00.000Z",
    };
    const attacks = [
      ["smuggled credential field", { ...base, appToken: "ghp_live_value" }],
      ["absolute escape from the workspace", { ...base, allowedRoots: ["C:\\"] }],
      ["parent traversal", { ...base, allowedRoots: ["../production"] }],
      ["budget above the platform ceiling", { ...base, budget: { ...base.budget, tokenLimit: 999_999_999 } }],
      ["missing contract binding", { ...base, contractHash: "" }],
    ];
    for (const [name, payload] of attacks) {
      check(`assignment refuses ${name}`, assertAssignmentIsMinimal(payload).length > 0, JSON.stringify(assertAssignmentIsMinimal(payload)));
    }

    const repoRoot = process.cwd();
    const isolationAttacks = [
      ["a home outside the approved root", { home: "/home/operator/.pi-superagent-production", approvedRoot: "/srv/psa-acceptance" }],
      ["the repository var deployment root", { home: `${repoRoot}/var`, approvedRoot: `${repoRoot}/var` }],
    ];
    for (const [name, request] of isolationAttacks) {
      const verdict = evaluateIsolation({
        home: request.home, approvedRoot: request.approvedRoot, repoRoot,
        allowExistingDatabase: false, extraForbiddenRoots: [],
      });
      check(`isolation policy refuses ${name}`, verdict.ok === false, verdict.problems.join("; ") || "accepted");
    }
    summarize({ assignmentAttacks: attacks.length, isolationAttacks: isolationAttacks.length });

    dependency("Toxiproxy binary (external, Shopify/toxiproxy@49299d88)", toxiproxy !== "" && existsSync(toxiproxy),
      externalToolReason("PI_M6_TOXIPROXY_BIN", toxiproxy, toxiproxy !== "" && existsSync(toxiproxy), "supply the path to the external binary"));
    dependency("a live isolated plane to attack over the network", planeUrl !== "", "PI_M6_PLANE_URL is unset; the suite must hit a throwaway instance, never the deployed one");
    dependency("a real source webhook to forge (GitHub App or Feishu subscription)", false, "no external credential is configured for this session by design");
  },
  { evidenceDir: m6EvidenceDir(), filePrefix: "m6" },
);
console.log(printGate("S62", result));
process.exit(result.exitCode);
