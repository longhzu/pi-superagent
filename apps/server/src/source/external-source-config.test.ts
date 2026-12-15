import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { loadExternalSources, publicExternalSourceConfig } from "./external-source-config.js";

describe("external source configuration", () => {
  it("stays disabled and empty when the file is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "superagent-source-config-"));
    const loaded = loadExternalSources(root);
    assert.equal(loaded.config.enabled, false);
    assert.deepEqual(loaded.config.sources, []);
  });

  it("loads a non-secret GitHub configuration and never exposes its token environment name", () => {
    const root = mkdtempSync(join(tmpdir(), "superagent-source-config-"));
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "external-sources.json"), JSON.stringify({
      schemaVersion: "0.1",
      enabled: true,
      sources: [{
        kind: "github",
        instanceId: "test-org/test-repo",
        repository: "test-org/test-repo",
        tokenEnv: "PI_SUPERAGENT_GITHUB_TOKEN",
      }],
    }));
    const loaded = loadExternalSources(root, { PI_SUPERAGENT_GITHUB_TOKEN: "not-printed" } as NodeJS.ProcessEnv);
    const publicConfig = publicExternalSourceConfig(loaded.config);

    assert.equal(loaded.config.enabled, true);
    assert.equal(loaded.config.sources[0]?.pollIntervalMs, 60_000);
    assert.equal("tokenEnv" in publicConfig.sources[0]!, false);
  });

  it("rejects duplicate repository instances before polling starts", () => {
    const root = mkdtempSync(join(tmpdir(), "superagent-source-config-"));
    mkdirSync(join(root, "config"), { recursive: true });
    const source = {
      kind: "github",
      instanceId: "test-org/test-repo",
      repository: "test-org/test-repo",
    };
    writeFileSync(join(root, "config", "external-sources.json"), JSON.stringify({
      schemaVersion: "0.1",
      enabled: true,
      sources: [source, source],
    }));

    assert.throws(() => loadExternalSources(root), /Duplicate external source instance/);
  });
});
