import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import type { ExternalSourcesConfig } from "./external-source-config.js";
import { ExternalSourceRunner } from "./external-source-runner.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

const source = {
  kind: "github" as const,
  instanceId: "test-org/test-repo",
  repository: "test-org/test-repo",
  tokenEnv: "PI_SUPERAGENT_GITHUB_TOKEN",
  apiBaseUrl: "https://api.github.com",
  pollIntervalMs: 60_000,
  initialLookbackMinutes: 1_440,
  perPage: 50,
  maxPages: 5,
  maxPullRequestsPerPoll: 25,
};

function fixture(config: ExternalSourcesConfig): Store {
  const directory = mkdtempSync(join(tmpdir(), "superagent-source-runner-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  return store;
}

describe("external Source runner", () => {
  it("does no work while the configuration is disabled", async () => {
    const store = fixture({ schemaVersion: "0.1", enabled: false, sources: [source] });
    const runner = new ExternalSourceRunner(store, { schemaVersion: "0.1", enabled: false, sources: [source] }, {
      PI_SUPERAGENT_GITHUB_TOKEN: "in-memory-test-token",
    } as NodeJS.ProcessEnv);
    runner.start();

    assert.equal(runner.status().running, false);
    assert.deepEqual(await runner.pollOnce(), []);
    assert.equal(runner.status().sources[0]?.state, "disabled");
    runner.stop();
  });

  it("reports a missing injected credential as blocked instead of crashing ControlPlane", () => {
    const config: ExternalSourcesConfig = { schemaVersion: "0.1", enabled: true, sources: [source] };
    const store = fixture(config);
    const runner = new ExternalSourceRunner(store, config, {} as NodeJS.ProcessEnv);

    assert.equal(runner.status().sources[0]?.state, "blocked");
    assert.match(runner.status().sources[0]?.error ?? "", /requires credential environment/);
  });

  it("waits for the externalSources Feature Flag even when credentials exist", async () => {
    const config: ExternalSourcesConfig = { schemaVersion: "0.1", enabled: true, sources: [source] };
    const store = fixture(config);
    const runner = new ExternalSourceRunner(store, config, {
      PI_SUPERAGENT_GITHUB_TOKEN: "in-memory-test-token",
    } as NodeJS.ProcessEnv);

    assert.equal(runner.status().featureFlagEnabled, false);
    assert.equal(runner.status().sources[0]?.state, "waiting_for_flag");
    assert.deepEqual(await runner.pollOnce(), []);
  });

  // The pi-prod-host panel measured on 2026-11-30 reported "ready" for a Source whose every stream was returning
  // "GitHub rejected the configured Source credential." Configuration being present is not readiness; if the
  // last poll failed, an operator must not be told the Source is ready.
  it("does not report ready after a poll whose credential was refused", async () => {
    const config: ExternalSourcesConfig = {
      schemaVersion: "0.1",
      enabled: true,
      sources: [{
        ...source,
        // The env names resolve, so the Source is constructible, but the key file it points at does not
        // exist: the mint fails at request time, which is what a dead credential looks like from here.
        appAuth: {
          appIdEnv: "PSA_TEST_APP_ID",
          installationIdEnv: "PSA_TEST_INSTALLATION_ID",
          keyFileEnv: "PSA_TEST_KEY_FILE",
        },
      }],
    };
    const store = fixture(config);
    store.setFeatureFlag("externalSources", true);
    const runner = new ExternalSourceRunner(store, config, {
      PSA_TEST_APP_ID: "5958985",
      PSA_TEST_INSTALLATION_ID: "186644451",
      PSA_TEST_KEY_FILE: join(tmpdir(), "superagent-source-runner-definitely-absent.pem"),
    } as NodeJS.ProcessEnv);

    // Before any poll the Source is still described by its configuration, which is honest: nothing failed yet.
    assert.equal(runner.status().sources[0]?.state, "ready");
    await runner.pollOnce();
    const status = runner.status().sources[0];

    assert.equal(status?.state, "blocked", "a failed poll must not leave the Source claiming readiness");
    assert.ok(status?.error, "the refusal reason has to reach the operator");
  });
});
