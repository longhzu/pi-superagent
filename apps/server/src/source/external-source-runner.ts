import type { Store } from "../store/store.js";
import type { ProjectPolicy } from "@superagent/contracts";
import type {
  ExternalSourcesConfig,
  GitHubSourceConfig,
  LarkSourceConfig,
} from "./external-source-config.js";
import {
  GitHubSource,
  type GitHubSourcePollSummary,
} from "./github-source.js";
import {
  LarkSource,
  type LarkSourcePollSummary,
} from "./lark-source.js";
import {
  SourceDecisionProcessor,
  UnavailableSourceSemanticEvaluator,
  type SourceSemanticEvaluator,
} from "./source-decision-processor.js";

export type ExternalSourceRuntimeState = "disabled" | "waiting_for_flag" | "ready" | "blocked" | "polling";

/** Either channel's poll result; both carry the same receipt fields the Panel shows. */
export type ExternalSourcePollSummary = GitHubSourcePollSummary | LarkSourcePollSummary;

export interface ExternalSourceRuntimeStatus {
  configuredEnabled: boolean;
  featureFlagEnabled: boolean;
  running: boolean;
  sources: Array<{
    instanceId: string;
    state: ExternalSourceRuntimeState;
    pollIntervalMs: number;
    lastPolledAt: string | null;
    lastSummary: ExternalSourcePollSummary | null;
    error: string | null;
  }>;
}

interface SourceEntry {
  config: GitHubSourceConfig | LarkSourceConfig;
  source: GitHubSource | LarkSource | null;
  timer: NodeJS.Timeout | null;
  lastPolledAt: string | null;
  lastSummary: ExternalSourcePollSummary | null;
  error: string | null;
  polling: boolean;
}

export class ExternalSourceRunner {
  private readonly entries: SourceEntry[];
  private started = false;

  constructor(
    private readonly store: Store,
    private readonly config: ExternalSourcesConfig,
    env: NodeJS.ProcessEnv = process.env,
    semanticEvaluator: SourceSemanticEvaluator = new UnavailableSourceSemanticEvaluator(),
    projects: ProjectPolicy[] = [],
    options: { notifyRouter?: (() => void) | undefined } = {},
  ) {
    this.entries = config.sources.map((sourceConfig) => {
      const processor = () => new SourceDecisionProcessor(store, semanticEvaluator, projects, () => new Date(), {
        notifyRouter: options.notifyRouter,
      });
      try {
        return {
          config: sourceConfig,
          // One construction path per channel kind; a Feishu source must never be built by the GitHub
          // client, and vice versa, because the credential variables and cursors differ per channel.
          source: sourceConfig.kind === "github"
            ? GitHubSource.fromConfig(store, sourceConfig, env, processor())
            : LarkSource.fromConfig(store, sourceConfig, env, processor()),
          timer: null,
          lastPolledAt: null,
          lastSummary: null,
          error: null,
          polling: false,
        };
      } catch (error) {
        return {
          config: sourceConfig,
          source: null,
          timer: null,
          lastPolledAt: null,
          lastSummary: null,
          error: error instanceof Error ? error.message : String(error),
          polling: false,
        };
      }
    });
  }

  start(): void {
    if (this.started || !this.config.enabled) return;
    this.started = true;
    for (const entry of this.entries) {
      if (!entry.source) continue;
      entry.timer = setInterval(() => {
        void this.pollEntry(entry);
      }, entry.config.pollIntervalMs);
      entry.timer.unref();
    }
  }

  stop(): void {
    for (const entry of this.entries) {
      if (entry.timer) clearInterval(entry.timer);
      entry.timer = null;
    }
    this.started = false;
  }

  async pollOnce(): Promise<ExternalSourcePollSummary[]> {
    if (!this.config.enabled || !this.store.getFeatureFlags().externalSources) return [];
    const summaries: ExternalSourcePollSummary[] = [];
    for (const entry of this.entries) {
      const summary = await this.pollEntry(entry);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  status(): ExternalSourceRuntimeStatus {
    const featureFlagEnabled = this.store.getFeatureFlags().externalSources;
    return {
      configuredEnabled: this.config.enabled,
      featureFlagEnabled,
      running: this.started,
      sources: this.entries.map((entry) => ({
        instanceId: entry.config.instanceId,
        state: this.entryState(entry, featureFlagEnabled),
        pollIntervalMs: entry.config.pollIntervalMs,
        lastPolledAt: entry.lastPolledAt,
        lastSummary: entry.lastSummary,
        error: entry.error,
      })),
    };
  }

  private async pollEntry(entry: SourceEntry): Promise<ExternalSourcePollSummary | null> {
    if (!entry.source || entry.polling || !this.store.getFeatureFlags().externalSources) return null;
    entry.polling = true;
    const startedAt = new Date().toISOString();
    try {
      const summary = await entry.source.poll();
      entry.lastSummary = summary;
      entry.error = summary.errors.length > 0 ? summary.errors.map((error) => error.message).join("; ") : null;
      return summary;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
      return null;
    } finally {
      entry.lastPolledAt = startedAt;
      entry.polling = false;
    }
  }

  private entryState(entry: SourceEntry, featureFlagEnabled: boolean): ExternalSourceRuntimeState {
    if (!this.config.enabled) return "disabled";
    if (!entry.source) return "blocked";
    if (entry.polling) return "polling";
    if (!featureFlagEnabled) return "waiting_for_flag";
    // "ready" used to mean "configured and not crashed", which is how a plane with a dead credential ended up
    // telling an operator it was ready while every stream returned an authentication error. A Source that has
    // failed its last poll is not ready, whatever its configuration says.
    if (entry.error) return "blocked";
    return "ready";
  }
}
