// Acceptance harnesses must bind their artifact to a commit.
//
// Clause 1 of verification/RE-VERIFICATION-POLICY.md rejects an artifact that cannot name the bytes it tested,
// and clause 3 sweeps every gate when the schema or contracts change. Neither is enforceable unless the
// harness actually records `candidate`. `BASE-CTL` was found this way: `scripts/control-acceptance.mjs` wrote a
// matrix of 17 A-gate verdicts with no candidate block at all, so no run of it could ever have satisfied the
// rule under which it is cited.
//
// The behavioural cases below are the point. A text match only proves a call is written somewhere; these call
// the helper and compare it against git directly.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const script = (name: string) => readFileSync(path.join(repoRoot, "scripts", name), "utf8");

async function helper(): Promise<{ candidateIdentity: (root: string) => Record<string, unknown> }> {
  return import(pathToFileURL(path.join(repoRoot, "scripts", "m4-gate-runner.mjs")).href);
}

const harnesses = [
  "m0-acceptance.mjs",
  "m1-acceptance.mjs",
  "control-acceptance.mjs",
  "static-acceptance.mjs",
  // The M2 harnesses produce the only real-model evidence in the ledger, so an unbound one of those is worse
  // than an unbound fixture: it would let a PASS stand for a candidate nobody can name.
  "m2-s21-limits-capacity.mjs",
  "m2-s22-budget-exhaustion.mjs",
  "m2-s23-live-cancel-tree.mjs",
  "m2-s24-restart-recovery.mjs",
  "m2-s28-s29-load-acceptance.mjs",
  "m2-candidate-e2e.mjs",
];

describe("acceptance artifact binding", () => {
  it("binds every harness artifact to a candidate through one shared helper", () => {
    for (const name of harnesses) {
      const source = script(name);
      expect(source, `${name} writes an artifact with no candidate binding`).toMatch(/candidate:\s*candidateIdentity\(/);
      expect(source, `${name} imports the shared identity helper`).toMatch(/from "\.\/m4-gate-runner\.mjs"/);
      // One implementation only: four copies of "which commit was this" is how they start disagreeing.
      expect(source, `${name} keeps a private copy of the identity probe`).not.toMatch(/function gitIdentity\(/);
    }
  });

  it("keeps harness imports out of the scripts it generates into throwaway repositories", () => {
    // A bulk edit that looks for the last `import` line in a file can land inside a template literal, and
    // these harnesses write job scripts into temporary repositories where ./m4-gate-runner.mjs does not
    // exist. That silently breaks the generated process instead of the harness. This assertion is the guard:
    // it failed for both m2-s23 and m2-candidate-e2e when the injection happened, and passes once cleared.
    const generators = ["m2-s23-live-cancel-tree.mjs", "m2-candidate-e2e.mjs", "m2-s24-restart-recovery.mjs"];
    for (const name of generators) {
      const body = script(name);
      const generated = body.slice(body.indexOf("writeFileSync(path.join(sourcePath"));
      expect(generated, `${name}: a generated job script imports a harness module that will not be there`)
        .not.toMatch(/^\s*import \{ candidateIdentity \}/m);
    }
  });

  it("reports the commit that is actually checked out", async () => {
    const { candidateIdentity } = await helper();
    const identity = candidateIdentity(repoRoot);
    const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
    expect(identity.head).toBe(head);
    expect(identity.tree).toBe(tree);
    expect(typeof identity.dirty).toBe("boolean");
    expect(Array.isArray(identity.dirtyPaths)).toBe(true);
  });

  it("degrades to nulls rather than inventing a commit outside a checkout", async () => {
    const { candidateIdentity } = await helper();
    const identity = candidateIdentity(mkdtempSync(path.join(tmpdir(), "psa-binding-")));
    expect(identity.head).toBeNull();
    expect(identity.tree).toBeNull();
    expect(identity.branch).toBeNull();
    expect(identity.dirty).toBeNull();
    expect(identity.dirtyPaths).toBeNull();
  });
});
