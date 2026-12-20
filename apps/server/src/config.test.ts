import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { loadConfig } from "./config.js";

// Reproduction of the live acceptance-plane failure. On Linux, `path.delimiter` is ":" but the worker PATH
// was assembled with a hard-coded ";", so the first segment became a directory literally named
// "/home/operator/toolchain/bin;C" and resolveExecutable reported "Executable not found in the pinned PATH: node"
// for a file that exists and runs. The Worker's environment separator must follow the platform the Worker
// runs on, not the platform the config source was written on.
describe("worker environment PATH separator", () => {
  function buildWith(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv & { PATH: string } {
    const root = mkdtempSync(path.join(tmpdir(), "worker-path-sep-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "projects.yaml"), 'schemaVersion: "0.1"\nprojects: []\n');
    const workerEnvironment = loadConfig({ rootDir: root, env }).workerEnvironment;
    if (typeof workerEnvironment.PATH !== "string") {
      throw new Error("loadConfig must produce a string worker PATH; the separator test cannot run without it.");
    }
    return workerEnvironment as NodeJS.ProcessEnv & { PATH: string };
  }

  it("joins the segments with the platform delimiter, not a hard-coded one", () => {
    const workerEnvironment = buildWith({ PI_SUPERAGENT_NODE: "/opt/toolbin/bin/node" });
    const segments = workerEnvironment.PATH.split(path.delimiter);
    assert.equal(segments[0], path.dirname("/opt/toolbin/bin/node"),
      "the directory holding the configured Node runtime must be the first pinned entry");
    assert.ok(segments.length >= 2, "the Windows PowerShell fallback entries must survive");
  });

  it("resolves a Node runtime that exists on this host through the built PATH", () => {
    const nodeExecutable = process.execPath;
    const workerEnvironment = buildWith({ PI_SUPERAGENT_NODE: nodeExecutable });
    const dir = path.dirname(nodeExecutable);
    assert.ok(existsSync(path.join(dir, path.basename(nodeExecutable))),
      "the fixture itself requires a node that exists");
    assert.ok(workerEnvironment.PATH.split(path.delimiter).includes(dir),
      "the directory holding the configured runtime must appear as its own PATH entry");
  });
});

// The new assistant home page is a presentation switch: off unless the variable is exactly "1".
describe("PI_SUPERAGENT_ASSISTANT_HOME_V2", () => {
  function load(env: NodeJS.ProcessEnv) {
    const root = mkdtempSync(path.join(tmpdir(), "home-v2-config-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "projects.yaml"), 'schemaVersion: "0.1"\nprojects: []\n');
    return loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(tmpdir(), "home-v2-var"), ...env } });
  }

  it("defaults to off when unset or empty", () => {
    assert.equal(load({}).assistantHomeV2, false);
    assert.equal(load({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "" }).assistantHomeV2, false);
  });

  it("accepts exactly 0 and 1", () => {
    assert.equal(load({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "0" }).assistantHomeV2, false);
    assert.equal(load({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" }).assistantHomeV2, true);
  });

  it("refuses anything else instead of guessing", () => {
    for (const raw of ["true", "yes", "2", "-1", " 1"] ) {
      assert.throws(() => load({ PI_SUPERAGENT_ASSISTANT_HOME_V2: raw }), /must be 0, 1, or unset/);
    }
  });
});

// The semantic provider is opt-in by address. Unset must mean "no provider at all", and an address
// must never smuggle a credential into configuration that is copied into worker environments.
describe("Hindsight memory configuration", () => {
  function rootWithProjects(): string {
    const root = mkdtempSync(path.join(tmpdir(), "hindsight-config-"));
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "projects.yaml"), 'schemaVersion: "0.1"\nprojects: []\n');
    return root;
  }
  function load(env: NodeJS.ProcessEnv) {
    return loadConfig({ rootDir: rootWithProjects(), env: { PI_SUPERAGENT_HOME: path.join(tmpdir(), "hindsight-config-var"), ...env } });
  }

  it("stays off when no URL is configured", () => {
    assert.equal(load({}).hindsight, null);
    assert.equal(load({ PI_SUPERAGENT_HINDSIGHT_URL: "  " }).hindsight, null);
  });

  it("reads the address, bank and timeout without holding a token value", () => {
    const hindsight = load({
      PI_SUPERAGENT_HINDSIGHT_URL: "http://10.20.30.12:18888/",
      PI_SUPERAGENT_HINDSIGHT_BANK: "pi-test-bank",
      PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS: "15000",
      PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV: "PI_TEST_HINDSIGHT_TOKEN",
      PI_TEST_HINDSIGHT_TOKEN: "a-value-that-must-not-appear",
    }).hindsight;
    assert.deepEqual(hindsight, {
      baseUrl: "http://10.20.30.12:18888", bankId: "pi-test-bank", sharedBankId: "pi-superagent-shared",
      timeoutMs: 15000, tokenEnvVar: "PI_TEST_HINDSIGHT_TOKEN",
    });
    assert.ok(!JSON.stringify(hindsight).includes("a-value-that-must-not-appear"), "only the variable name is configuration");
  });

  it("reads a distinct shared bank and refuses one that equals the project bank or is malformed", () => {
    assert.equal(load({
      PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888",
      PI_SUPERAGENT_HINDSIGHT_SHARED_BANK: "pi-team-shared",
    }).hindsight?.sharedBankId, "pi-team-shared");
    assert.throws(() => load({
      PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888",
      PI_SUPERAGENT_HINDSIGHT_BANK: "pi-superagent",
      PI_SUPERAGENT_HINDSIGHT_SHARED_BANK: "pi-superagent",
    }), /must differ/);
    assert.throws(() => load({
      PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888",
      PI_SUPERAGENT_HINDSIGHT_SHARED_BANK: "bad bank",
    }), /SHARED_BANK/);
  });

  it("defaults the bank and rejects addresses or settings that would hide a credential or mislead", () => {
    assert.equal(load({ PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888" }).hindsight?.bankId, "pi-superagent");
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "ftp://127.0.0.1:18888" }), /http/);
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "not a url" }), /absolute http/);
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "http://user:pass@127.0.0.1:18888" }), /must not embed credentials/);
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888", PI_SUPERAGENT_HINDSIGHT_BANK: "bad bank" }), /BANK/);
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888", PI_SUPERAGENT_HINDSIGHT_TIMEOUT_MS: "10" }), /TIMEOUT_MS/);
    assert.throws(() => load({ PI_SUPERAGENT_HINDSIGHT_URL: "http://127.0.0.1:18888", PI_SUPERAGENT_HINDSIGHT_TOKEN_ENV: "not a var" }), /TOKEN_ENV/);
  });
});
