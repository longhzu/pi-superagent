import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import type { FeatureFlags } from "@superagent/contracts";
import {
  assertProfileEnabled,
  getExecutorProfile,
  listEnabledVerifiedProfiles,
  loadProfileRegistry,
  profileSnapshot,
} from "./profile-registry.js";

const disabledFlags: FeatureFlags = {
  persistentRouter: true,
  mailbox: true,
  outboxSkeleton: true,
  dynamicSubagents: true,
  multiWorker: true,
  heterogeneousExecutors: false,
  codexExecutor: false,
  claudeExecutor: false,
  opencodeExecutor: false,
  teamOrchestrator: false,
  externalSources: false,
  hindsight: false,
  watchdog: false,
  remoteDaemon: false,
  assistant: false,
  assistantOrchestrator: false,
};

describe("executor profile registry", () => {
  it("loads the checked-in executor profile configuration", () => {
    const configPath = fileURLToPath(new URL("../../../../config/agent-profiles.json", import.meta.url));
    const registry = loadProfileRegistry(configPath);
    assert.equal(getExecutorProfile(registry, "codex-gpt-6-astra-standard").executorKind, "codex");
    assert.equal(getExecutorProfile(registry, "claude-glm-5-3-flash-standard").status, "UNSUPPORTED");
  });

  it("loads a codex profile and binds a deterministic capability hash", () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-profiles-"));
    const file = path.join(root, "profiles.json");
    writeFileSync(file, JSON.stringify({
      schemaVersion: "0.1",
      profiles: [{
        profileId: "codex-test",
        executorKind: "codex",
        purpose: "worker",
        riskTier: "standard",
        requestedModelAlias: "gpt-6-astra",
        resolvedProvider: "custom",
        resolvedModelId: "gpt-6-astra",
        requestedReasoning: "xhigh",
        effectiveReasoning: "xhigh",
        metered: false,
        status: "UNVERIFIED",
        adapterVersion: "codex-exec-1",
      }],
    }));
    const registry = loadProfileRegistry(file);
    const profile = getExecutorProfile(registry, "codex-test");
    assert.equal(profile.executorKind, "codex");
    assert.match(profileSnapshot(profile).capabilityHash, /^[a-f0-9]{64}$/);
  });

  it("fails closed until both heterogeneous and codex flags are enabled", () => {
    const registry = loadProfileRegistry(path.join(tmpdir(), "missing-profile-file.json"));
    const profile = getExecutorProfile(registry, "pi-legacy-worker");
    assert.doesNotThrow(() => assertProfileEnabled(profile, disabledFlags));
    const codex = {
      ...profile,
      profileId: "codex-test",
      executorKind: "codex" as const,
      metered: false,
    };
    assert.throws(() => assertProfileEnabled(codex, disabledFlags), /Heterogeneous executors/);
    assert.throws(
      () => assertProfileEnabled(codex, { ...disabledFlags, heterogeneousExecutors: true }),
      /Codex executor/,
    );
    assert.doesNotThrow(() => assertProfileEnabled(codex, {
      ...disabledFlags,
      heterogeneousExecutors: true,
      codexExecutor: true,
    }));
  });

  it("offers only enabled VERIFIED profiles to the coordinator", () => {
    const configPath = fileURLToPath(new URL("../../../../config/agent-profiles.json", import.meta.url));
    const registry = loadProfileRegistry(configPath);
    assert.deepEqual(
      listEnabledVerifiedProfiles(registry, disabledFlags).map((profile) => profile.profileId),
      ["pi-legacy-worker", "pi-legacy-reviewer"],
    );
    assert.deepEqual(
      listEnabledVerifiedProfiles(registry, {
        ...disabledFlags,
        heterogeneousExecutors: true,
        codexExecutor: true,
      }).map((profile) => profile.profileId),
      ["pi-legacy-worker", "pi-legacy-reviewer"],
    );
  });
});
