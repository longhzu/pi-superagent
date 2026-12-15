import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const repositorySchema = z.string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "GitHub repository must use owner/name format.")
  .max(200);

const githubSourceSchema = z.object({
  kind: z.literal("github"),
  instanceId: repositorySchema,
  repository: repositorySchema,
  tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/).default("PI_SUPERAGENT_GITHUB_TOKEN"),
  // A long-running plane cannot hold a static installation token: GitHub expires it in about an hour, which
  // is how the pi-prod-host panel ended up reporting "ready" while every stream was being refused. When appAuth is
  // configured the Source mints its own token and re-mints before expiry. Only environment variable NAMES
  // and a path variable name appear here, never a value.
  appAuth: z.object({
    appIdEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/),
    installationIdEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/),
    keyFileEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/),
  }).optional(),
  apiBaseUrl: z.string().url().default("https://api.github.com"),
  pollIntervalMs: z.number().int().min(15_000).max(3_600_000).default(60_000),
  initialLookbackMinutes: z.number().int().min(1).max(43_200).default(1_440),
  perPage: z.number().int().min(1).max(100).default(50),
  maxPages: z.number().int().min(1).max(20).default(5),
  maxPullRequestsPerPoll: z.number().int().min(1).max(100).default(25),
});

// Feishu (Lark) Source policy for M3.2. Credentials are named, never valued: the file holds the
// environment variable names the ControlPlane resolves at runtime, exactly like the GitHub Source.
const larkChatIdSchema = z.string().regex(/^oc_[A-Za-z0-9_-]{1,64}$/, "Feishu chat id must use the oc_ form.");
const feishuSourceSchema = z.object({
  kind: z.literal("feishu"),
  instanceId: z.string().regex(/^cli_[A-Za-z0-9_-]{1,64}$/, "Feishu instanceId must be the cli_ App ID."),
  appIdEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/).default("PI_SUPERAGENT_FEISHU_APP_ID"),
  appSecretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,100}$/).default("PI_SUPERAGENT_FEISHU_APP_SECRET"),
  apiBaseUrl: z.string().url().default("https://open.feishu.cn"),
  chatIds: z.array(larkChatIdSchema).min(1).max(50),
  // Donor rule (dsh-superagent-prototype@8c32a9dc, feishu.ts scope()): a chat the Source no longer
  // listens to must not become an intake channel, and must not be a reply target either.
  listen: z.enum(["all", "mentions"]).default("mentions"),
  directMessages: z.boolean().default(false),
  botOpenId: z.string().regex(/^ou_[A-Za-z0-9_-]{1,64}$/).optional(),
  pollIntervalMs: z.number().int().min(15_000).max(3_600_000).default(60_000),
  initialLookbackMinutes: z.number().int().min(1).max(43_200).default(1_440),
  perPage: z.number().int().min(1).max(50).default(20),
  maxPages: z.number().int().min(1).max(20).default(5),
});

export const externalSourcesFileSchema = z.object({
  schemaVersion: z.literal("0.1"),
  enabled: z.boolean(),
  sources: z.array(z.union([githubSourceSchema, feishuSourceSchema])).max(20),
}).superRefine((value, context) => {
  const instanceIds = new Set<string>();
  for (const source of value.sources) {
    if (source.kind === "github" && source.instanceId !== source.repository) {
      context.addIssue({
        code: "custom",
        path: ["sources", value.sources.indexOf(source), "instanceId"],
        message: "GitHub source instanceId must equal repository.",
      });
    }
    if (source.kind === "feishu" && new Set(source.chatIds).size !== source.chatIds.length) {
      // Duplicate chats would double-count one message stream, so the policy file must name each chat once.
      context.addIssue({
        code: "custom",
        path: ["sources", value.sources.indexOf(source), "chatIds"],
        message: "Feishu source chatIds must be unique.",
      });
    }
    if (instanceIds.has(source.instanceId)) {
      context.addIssue({
        code: "custom",
        path: ["sources", value.sources.indexOf(source), "instanceId"],
        message: `Duplicate external source instance: ${source.instanceId}`,
      });
    }
    instanceIds.add(source.instanceId);
  }
});

export type ExternalSourcesConfig = z.infer<typeof externalSourcesFileSchema>;
export type GitHubSourceConfig = z.infer<typeof githubSourceSchema>;
export type LarkSourceConfig = z.infer<typeof feishuSourceSchema>;

/** Feishu sources only, regardless of array order in the policy file. */
export function feishuSourcesOf(config: ExternalSourcesConfig): LarkSourceConfig[] {
  return config.sources.filter((source): source is LarkSourceConfig => source.kind === "feishu");
}

/** GitHub sources only, regardless of array order in the policy file. */
export function githubSourcesOf(config: ExternalSourcesConfig): GitHubSourceConfig[] {
  return config.sources.filter((source): source is GitHubSourceConfig => source.kind === "github");
}

const DISABLED_CONFIG: ExternalSourcesConfig = {
  schemaVersion: "0.1",
  enabled: false,
  sources: [],
};

export function loadExternalSources(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; config: ExternalSourcesConfig } {
  const path = resolve(rootDir, env.PI_SUPERAGENT_EXTERNAL_SOURCES ?? "config/external-sources.json");
  if (!existsSync(path)) return { path, config: structuredClone(DISABLED_CONFIG) };
  const parsed = externalSourcesFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return { path, config: parsed };
}

export function publicExternalSourceConfig(config: ExternalSourcesConfig): {
  enabled: boolean;
  sources: Array<Record<string, unknown>>;
} {
  return {
    enabled: config.enabled,
    sources: config.sources.map((source) => {
      if (source.kind === "github") {
        const { tokenEnv, appAuth, ...publicSource } = source;
        return {
          ...publicSource,
          tokenConfigured: Boolean(process.env[tokenEnv]),
          // Whether the plane can refresh its own credential, without naming where the key lives.
          appCredentialConfigured: appAuth
            ? Boolean(process.env[appAuth.appIdEnv] && process.env[appAuth.installationIdEnv] && process.env[appAuth.keyFileEnv])
            : false,
          selfMintingCredential: Boolean(appAuth),
        };
      }
      // Neither Feishu env name is echoed: revealing the variable name is harmless but the public view
      // should say only whether the credential exists, never where a secret is expected.
      const { appIdEnv, appSecretEnv, ...publicSource } = source;
      return {
        ...publicSource,
        credentialsConfigured: Boolean(process.env[appIdEnv] && process.env[appSecretEnv]),
      };
    }),
  };
}
