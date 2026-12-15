import { describe, expect, it } from "vitest";
import {
  checkAgentCoreUnity,
  checkControlPlaneUnity,
  checkDonorPinning,
  checkAdapterDependencies,
  isBareSpecifier,
  checkPolicyUnity,
  checkSessionStoreUnity,
  runUnityChecks,
  type DonorInventoryEntry,
  type SourceFiles,
} from "./architecture-unity.js";

const map = (entries: Record<string, string>): SourceFiles => new Map(Object.entries(entries));

const INVENTORY: DonorInventoryEntry[] = [
  { id: "pi", repository: "https://github.com/earendil-works/pi", commit: "8209929fb553e7a8c91dc0894569f9ec43dd201f", license: "MIT" },
  { id: "k6", repository: "https://github.com/grafana/k6", commit: "6d021433ff6b5de0ff78dfa44dc9f332a0f13087", license: "AGPL-3.0" },
];

/** A minimal tree that satisfies all five probes. */
const CLEAN: Record<string, string> = {
  "apps/server/src/app.ts": "export async function buildApp(services: AppServices): Promise<FastifyInstance> {\n  const app = fastify({ logger: false });\n  return app;\n}\n",
  "apps/server/src/index.ts": "const store = new Store(p);\nconst agents = new AgentSupervisor(config, store);\nconst app = await buildApp({ store, agents });\nawait app.listen({ host: config.host, port: config.port });\n",
  "apps/server/src/agents/agent-supervisor.ts": "export class AgentSupervisor {\n  finish(id: string, report: R) { this.store.completeAgentNode(id, report); }\n}\n",
  "apps/server/src/store/store.ts": "import { DEFAULT_BUDGET } from \"../domain/policy.js\";\n const applied = this.adjudicateAgentTerminal(node, \"COMPLETED\", basis, write);\n UPDATE agent_nodes SET state='COMPLETED' WHERE id=?\n const columns = { sessionPath: \"session_path\", sessionCursor: \"session_cursor\" };\n",
  "apps/server/src/store/schema.ts": "CREATE TABLE router_sessions (id TEXT);\n",
  "apps/server/src/domain/policy.ts": "export const DEFAULT_BUDGET = {\n  tokenLimit: 200000,\n  roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 },\n};\n",
};

describe("adapter dependency rule, re-anchored 2026-11-29", () => {
  it("treats a relative import of a github-named module as repository code, not an external adapter", () => {
    // This is the case the retired literal got wrong: it matched the word "github" inside the project's own
    // module paths and reported a violation where nothing external was imported.
    const files = map({ "apps/server/src/app.ts": "import { dispatch } from \"./source/github-outbox-dispatcher.js\";\n" });
    expect(checkAdapterDependencies(files, []).findings).toHaveLength(0);
  });

  it("refuses an unapproved external adapter package, which is the property being protected", () => {
    const files = map({ "apps/server/src/source/github-client.ts": "import { Octokit } from \"@octokit/rest\";\n" });
    const result = checkAdapterDependencies(files, []);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.findings)).toContain("@octokit/rest");
  });

  it("refuses a rival adapter tier that shows up in the lockfile even if no import names it", () => {
    const result = checkAdapterDependencies(map({ "apps/server/src/app.ts": "export const x = 1;\n" }), ["@octokit/core", "dockerode"]);
    expect(result.findings.length).toBeGreaterThan(0);
  });

  it("accepts the one external adapter SDK the plan approves", () => {
    const files = map({ "apps/server/src/source/lark-client.ts": "import lark from \"larksuite/node-sdk\";\n" });
    expect(checkAdapterDependencies(files, ["larksuite/node-sdk"]).findings).toHaveLength(0);
  });

  it("ignores acceptance harnesses, since a test fixture importing a fixture is not a shipped dependency", () => {
    const files = map({ "scripts/m3-fake.ts": "import { Octokit } from \"@octokit/rest\";\n" });
    expect(checkAdapterDependencies(files, []).findings).toHaveLength(0);
  });

  it("classifies bare, path and node: specifiers correctly", () => {
    expect(isBareSpecifier("./local.js")).toBe(false);
    expect(isBareSpecifier("../parent/x.js")).toBe(false);
    expect(isBareSpecifier("node:fs")).toBe(false);
    expect(isBareSpecifier("@fastify/cors")).toBe(true);
  });
});

describe("scope discipline, learned from a first attempt that flagged itself", () => {
  it("does not report the checker's own regex source as a second authority", () => {
    const files = map({
      ...CLEAN,
      "apps/server/src/tooling/architecture-unity.ts": "const definitions = matches(scoped, /export async function buildApp\\b/);\nconst sql = /UPDATE agent_nodes\\b/;\nconst s = /CREATE TABLE[^\\n]*session/;\n",
    });
    expect(checkControlPlaneUnity(files).findings).toHaveLength(0);
    expect(checkAgentCoreUnity(files).findings).toHaveLength(0);
    expect(checkSessionStoreUnity(files).findings).toHaveLength(0);
  });

  it("ignores acceptance harnesses and scripts, because an isolated test instance is not a second plane", () => {
    const files = map({
      ...CLEAN,
      "scripts/m2-candidate-e2e.mjs": "const app = await buildApp({ store });\nawait app.listen({ host: '127.0.0.1', port: 8799 });\nconst agents = new AgentSupervisor(config, store);\n",
      "apps/server/src/source/acceptance/m3-acceptance-harness.ts": "const store = new Store(p);\nconst app = await buildApp({ store });\nUPDATE agent_nodes SET state='FAILED'\n",
    });
    expect(checkControlPlaneUnity(files).findings).toHaveLength(0);
    expect(checkAgentCoreUnity(files).findings).toHaveLength(0);
  });

  it("does not mistake a comment about a limit for a use of one", () => {
    const files = map({
      ...CLEAN,
      "apps/server/src/broker/model-broker.ts": "// the ticket ceiling is 200000 tokens and Router: 20000, Worker: 150000, Reviewer: 30000 apply\nexport class ModelBroker {}\n",
    });
    expect(checkPolicyUnity(files).findings).toHaveLength(0);
  });

  it("ignores test fixtures that cite a made-up donor commit", () => {
    const files = map({ ...CLEAN, "apps/server/src/tooling/some.test.ts": "// donor somebody/else@deadbeefcafe1234\n" });
    expect(checkDonorPinning(files, INVENTORY).findings).toHaveLength(0);
  });
});

describe("ControlPlane unity", () => {
  it("accepts one factory constructed once", () => {
    expect(checkControlPlaneUnity(map(CLEAN)).findings).toHaveLength(0);
  });

  it("refuses two factories", () => {
    const result = checkControlPlaneUnity(map({ ...CLEAN, "apps/server/src/other.ts": "export async function buildApp(x) { return null }\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("exactly one ControlPlane factory");
  });

  it("refuses a production module constructing its own plane", () => {
    const result = checkControlPlaneUnity(map({ ...CLEAN, "apps/server/src/daemon.ts": "const second = await buildApp({ store });\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("constructed in 2 production places");
  });
});

describe("Agent Core unity", () => {
  it("accepts one core with the store as sole writer", () => {
    expect(checkAgentCoreUnity(map(CLEAN)).findings).toHaveLength(0);
  });

  it("treats two modules asking for a decision as delegation, not a second authority", () => {
    const result = checkAgentCoreUnity(map({
      ...CLEAN,
      "apps/server/src/scheduler/scheduler.ts": "if (root) this.store.failAgentNode(root.id, 'x', 'worker_reported_failure');\n",
    }));
    expect(result.findings).toHaveLength(0);
    // Asking for a decision is not making one. The guard that matters is a write that bypasses the
    // adjudicator, exercised below.
  });

  it("catches a terminal write that bypasses the adjudicator, which is the S24 race", () => {
    const result = checkAgentCoreUnity(map({
      ...CLEAN,
      "apps/server/src/store/store.ts": `${CLEAN["apps/server/src/store/store.ts"]}\n`
        + "      this.db.prepare(\"UPDATE agent_nodes SET state='COMPLETED' WHERE id=?\").run(id);\n",
    }));
    const detail = result.findings.find((f) => f.probe === "agentCore")?.detail ?? "";
    expect(detail).toContain("bypass the adjudicator");
  });

  it("catches a second module deciding terminal states on its own", () => {
    const result = checkAgentCoreUnity(map({
      ...CLEAN,
      "apps/server/src/scheduler/scheduler.ts": `adjudicateAgentTerminal(node, "FAILED", basis, write);\n`
        + "UPDATE agent_nodes SET state='FAILED' WHERE id=?\n",
    }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("one authority is required");
  });

  it("flags a tree with no adjudication authority at all", () => {
    const files = map({ ...CLEAN, "apps/server/src/store/store.ts": "UPDATE agent_nodes SET state='FAILED' WHERE id=?\n" });
    const result = checkAgentCoreUnity(files);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("No module adjudicates");
  });

  it("refuses agent state SQL outside the store", () => {
    const result = checkAgentCoreUnity(map({ ...CLEAN, "apps/server/src/agents/leak.ts": "UPDATE agent_nodes SET state='COMPLETED' WHERE id=?\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("written by 2 modules");
  });
});

describe("Session Store unity", () => {
  it("accepts schema in schema.ts and one column map in store.ts", () => {
    const result = checkSessionStoreUnity(map(CLEAN));
    expect(result.findings).toHaveLength(0);
    // The probe must name an owner rather than reporting nothing, or it passes by default.
    expect(result.observations.join(" ")).toContain("session column map declared in: apps/server/src/store/store.ts");
  });

  it("refuses a tree where nobody owns the session column map", () => {
    const files = map({ ...CLEAN, "apps/server/src/store/store.ts": "import { DEFAULT_BUDGET } from \"../domain/policy.js\";\n" });
    const result = checkSessionStoreUnity(files);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("No module owns the session column map");
  });

  it("refuses a second module declaring its own session column map", () => {
    const result = checkSessionStoreUnity(map({ ...CLEAN, "apps/server/src/broker/rival.ts": "const m = { sessionCursor: \"session_cursor\" };\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("column map exists in 2 modules");
  });

  it("refuses raw session SQL issued outside the store", () => {
    const result = checkSessionStoreUnity(map({ ...CLEAN, "apps/server/src/scheduler/other.ts": "UPDATE agent_nodes SET session_cursor=? WHERE id=?\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("written outside the store");
  });

  it("refuses a second module declaring session schema", () => {
    const result = checkSessionStoreUnity(map({ ...CLEAN, "apps/server/src/rival/sessions.ts": "CREATE TABLE router_sessions (id TEXT);\n" }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("outside the store");
  });

  it("does not mistake the store's own column map for a second writer", () => {
    expect(checkSessionStoreUnity(map(CLEAN)).findings).toHaveLength(0);
  });
});

describe("Policy authority unity", () => {
  it("accepts limits declared in policy and imported by the store", () => {
    expect(checkPolicyUnity(map(CLEAN)).findings).toHaveLength(0);
  });

  it("refuses a duplicated role limit inside enforcement", () => {
    const result = checkPolicyUnity(map({
      ...CLEAN,
      "apps/server/src/store/store.ts": "const roleLimit = { Router: 20000, Worker: 150000, Reviewer: 30000 }[input.role];\n",
    }));
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("roleReservations is written as a literal");
  });

  it("counts each enforcement site once even when the literal appears twice in it", () => {
    const result = checkPolicyUnity(map({
      ...CLEAN,
      "apps/server/src/store/store.ts": "const a = { Router: 20000, Worker: 150000, Reviewer: 30000 }[r];\nconst b = { Router: 20000, Worker: 150000, Reviewer: 30000 }[r];\n",
    }));
    const detail = result.findings.find((f) => f.detail.includes("roleReservations"))?.detail ?? "";
    expect(detail).toContain("2 enforcement site(s)");
  });

  it("reports when the store never imports the policy module", () => {
    const result = checkPolicyUnity(map({ ...CLEAN, "apps/server/src/store/store.ts": "const x = 1;\n" }));
    expect(result.observations.join(" ")).toContain("store.ts imports the policy module: false");
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("the declared authority is not the authority");
  });

  it("does not flag a display string in the web UI as a policy decision", () => {
    const result = checkPolicyUnity(map({ ...CLEAN, "apps/web/src/App.tsx": "const label = 'budget 200000 tokens';\n" }));
    expect(result.findings).toHaveLength(0);
  });
});

describe("donor pinning", () => {
  it("accepts a citation of a pinned commit, short form included, and proves it looked", () => {
    const result = checkDonorPinning(map({ ...CLEAN, "apps/server/src/x.ts": "// donor pi@8209929f\n" }), INVENTORY);
    expect(result.findings).toHaveLength(0);
    // Asserting the count is what keeps this from passing vacuously when comments are skipped.
    expect(result.observations.join(" ")).toContain("donor commit citations in production source: 1");
  });

  it("reads citations that live in comments, because that is where they live", () => {
    const result = checkDonorPinning(map({ ...CLEAN, "apps/server/src/x.ts": "// shapes follow pi@8209929fb553e7a8c91dc0894569f9ec43dd201f\n" }), INVENTORY);
    expect(result.observations.join(" ")).toContain("citations in production source: 1");
    expect(result.findings).toHaveLength(0);
  });

  it("refuses a citation to an unpinned commit", () => {
    const result = checkDonorPinning(map({ ...CLEAN, "apps/server/src/x.ts": "// donor somebody/else@deadbeefcafe1234\n" }), INVENTORY);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("a commit the inventory does not pin");
  });

  it("refuses an inventory entry with no licence", () => {
    const result = checkDonorPinning(map(CLEAN), [{ id: "x", repository: "a/b", commit: "0".repeat(40), license: "" }]);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("no licence recorded");
  });

  it("refuses a donor pinned to a short or malformed commit", () => {
    const result = checkDonorPinning(map(CLEAN), [{ id: "y", repository: "a/b", commit: "abc12", license: "MIT" }]);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("not pinned to a full commit SHA");
  });

  it("demands an archived licence the moment code is vendored", () => {
    const result = checkDonorPinning(map({ ...CLEAN, "apps/server/src/vendor/pi.ts": "// VENDORED FROM pi, unmodified\n" }), INVENTORY);
    expect(result.findings.map((f) => f.detail).join(" ")).toContain("archived licence file is required");
  });

  it("does not turn its own documentation or test fixture into a vendoring finding", () => {
    const result = checkDonorPinning(map({
      ...CLEAN,
      "apps/server/src/tooling/architecture-unity.ts": "// Vendored code is present; an archived licence file is required\n",
      "apps/server/src/tooling/other.test.ts": "// VENDORED FROM pi, unmodified\n",
    }), INVENTORY);
    expect(result.observations.join(" ")).toContain("vendoring markers anywhere in scope: 0");
    expect(result.findings).toHaveLength(0);
  });
});

describe("aggregate report", () => {
  it("passes only when every probe is clean", () => {
    const report = runUnityChecks(map(CLEAN), INVENTORY);
    expect(report.probes).toHaveLength(5);
    expect(report.passed).toBe(true);
  });

  it("collects findings from more than one probe instead of stopping at the first", () => {
    const report = runUnityChecks(map({
      ...CLEAN,
      "apps/server/src/store/store.ts": "const roleLimit = { Router: 20000, Worker: 150000, Reviewer: 30000 }[r];\n",
      "apps/server/src/other.ts": "export async function buildApp(y) { return null }\n",
    }), INVENTORY);
    expect(report.passed).toBe(false);
    expect(new Set(report.findings.map((f) => f.probe)).size).toBeGreaterThan(1);
  });
});
