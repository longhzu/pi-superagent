import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import {
  canonicalJson,
  sha256,
  type ExecutorKind,
  type ExecutorProfileSnapshot,
  type ExecutorProfileStatus,
  type ExecutorPurpose,
  type FeatureFlags,
} from "@superagent/contracts";

const profileSchema = z.object({
  profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  executorKind: z.enum(["pi", "codex", "claude", "opencode"]),
  purpose: z.enum(["worker", "reviewer"]),
  riskTier: z.enum(["standard", "high"]),
  requestedModelAlias: z.string().min(1).max(120),
  resolvedProvider: z.string().min(1).max(120),
  resolvedModelId: z.string().min(1).max(160),
  requestedReasoning: z.string().min(1).max(40),
  effectiveReasoning: z.string().min(1).max(40),
  metered: z.boolean(),
  status: z.enum(["VERIFIED", "UNVERIFIED", "UNSUPPORTED"]),
  adapterVersion: z.string().min(1).max(80),
}).strict();

const registrySchema = z.object({
  schemaVersion: z.literal("0.1"),
  profiles: z.array(profileSchema).min(1).max(100),
}).strict();

export interface ExecutorProfileDefinition {
  profileId: string;
  executorKind: ExecutorKind;
  purpose: ExecutorPurpose;
  riskTier: "standard" | "high";
  requestedModelAlias: string;
  resolvedProvider: string;
  resolvedModelId: string;
  requestedReasoning: string;
  effectiveReasoning: string;
  metered: boolean;
  status: ExecutorProfileStatus;
  adapterVersion: string;
}

const builtInProfiles: ExecutorProfileDefinition[] = [
  {
    profileId: "pi-legacy-worker",
    executorKind: "pi",
    purpose: "worker",
    riskTier: "standard",
    requestedModelAlias: "deepseek-v4.1-flash",
    resolvedProvider: "upstream",
    resolvedModelId: "deepseek-v4.1-flash",
    requestedReasoning: "default",
    effectiveReasoning: "default",
    metered: true,
    status: "VERIFIED",
    adapterVersion: "pi-rpc-1",
  },
  {
    profileId: "pi-legacy-reviewer",
    executorKind: "pi",
    purpose: "reviewer",
    riskTier: "standard",
    requestedModelAlias: "deepseek-v4.1-flash",
    resolvedProvider: "upstream",
    resolvedModelId: "deepseek-v4.1-flash",
    requestedReasoning: "default",
    effectiveReasoning: "default",
    metered: true,
    status: "VERIFIED",
    adapterVersion: "pi-rpc-1",
  },
];

export interface ProfileRegistry {
  profiles: ExecutorProfileDefinition[];
  byId: Map<string, ExecutorProfileDefinition>;
}

function buildRegistry(profiles: ExecutorProfileDefinition[]): ProfileRegistry {
  const byId = new Map<string, ExecutorProfileDefinition>();
  for (const profile of profiles) {
    if (byId.has(profile.profileId)) throw new Error(`Duplicate executor profile ID: ${profile.profileId}`);
    byId.set(profile.profileId, Object.freeze({ ...profile }));
  }
  return { profiles: profiles.map((profile) => byId.get(profile.profileId)!), byId };
}

export function loadProfileRegistry(filePath: string): ProfileRegistry {
  if (!existsSync(filePath)) return buildRegistry(builtInProfiles);
  const parsed = registrySchema.parse(JSON.parse(readFileSync(filePath, "utf8")) as unknown);
  return buildRegistry(parsed.profiles);
}

export function getExecutorProfile(registry: ProfileRegistry, profileId: string): ExecutorProfileDefinition {
  const profile = registry.byId.get(profileId);
  if (!profile) throw new Error(`Unknown executor profile: ${profileId}`);
  return profile;
}

export function profileSnapshot(profile: ExecutorProfileDefinition): ExecutorProfileSnapshot {
  return {
    ...profile,
    capabilityHash: sha256(canonicalJson(profile)),
  };
}

export function assertProfileEnabled(profile: ExecutorProfileDefinition, flags: FeatureFlags): void {
  if (profile.executorKind === "pi") {
    if (profile.status === "UNSUPPORTED") throw new Error(`Executor profile is unsupported: ${profile.profileId}`);
    return;
  }
  if (!flags.heterogeneousExecutors) throw new Error("Heterogeneous executors are disabled by the current Feature Flag.");
  if (profile.executorKind === "codex" && !flags.codexExecutor) throw new Error("Codex executor is disabled by the current Feature Flag.");
  if (profile.executorKind === "claude" && !flags.claudeExecutor) throw new Error("Claude executor is disabled by the current Feature Flag.");
  if (profile.executorKind === "opencode" && !flags.opencodeExecutor) throw new Error("OpenCode executor is disabled by the current Feature Flag.");
  if (profile.status === "UNSUPPORTED") throw new Error(`Executor profile is unsupported: ${profile.profileId}`);
}

export function listEnabledVerifiedProfiles(
  registry: ProfileRegistry,
  flags: FeatureFlags,
): ExecutorProfileDefinition[] {
  return registry.profiles.filter((profile) => {
    if (profile.status !== "VERIFIED") return false;
    try {
      assertProfileEnabled(profile, flags);
      return true;
    } catch {
      return false;
    }
  });
}
