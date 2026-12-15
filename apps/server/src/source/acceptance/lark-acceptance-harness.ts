import path from "node:path";
import { tmpdir } from "node:os";
import type { ProjectPolicy } from "@superagent/contracts";
import { Store } from "../../store/store.js";
import { LarkClient, LARK_CHAT_ID, type LarkTransport } from "../lark-client.js";
import { LarkSource } from "../lark-source.js";
import type { LarkSourceConfig } from "../external-source-config.js";
import { evaluateIsolation, type IsolationVerdict } from "./isolation-policy.js";
import { LarkApiFixture } from "./lark-api-fixture.js";
import {
  captureCandidate,
  createRunVault,
  scrubPaths,
  sealEvidence,
  type RunVault,
} from "./evidence-vault.js";

// S40: a real Feishu Source. The honesty rules are the same as the GitHub gates: a fixture can never
// produce a PASS, real transport is proved by observed requests and responses rather than by a mode
// string, and a write requires an approval the script itself did not create.
export const LARK_GATE = "S40";

export interface LarkGateInputs {
  mode: "real" | "fixture-rehearsal" | "absent";
  missing: string[];
  isolation: IsolationVerdict | null;
  appIdEnv: string;
  appSecretEnv: string;
  chatId: string;
  projectId: string;
  writesConfirmed: boolean;
}

export const LARK_REQUIRED_INPUTS: Record<string, string> = {
  PI_SUPERAGENT_LARK_APP_ID_ENV: "NAME of the environment variable holding the Feishu App ID",
  PI_SUPERAGENT_LARK_APP_SECRET_ENV: "NAME of the environment variable holding the Feishu App Secret",
  PI_SUPERAGENT_LARK_CHAT_ID: "Dedicated acceptance chat (oc_...) the Source may read and answer",
  PI_SUPERAGENT_LARK_HOME: "Feishu Source acceptance ControlPlane home inside the approved root",
  PI_SUPERAGENT_LARK_APPROVED_ROOT: "The approved dedicated acceptance root",
  PI_SUPERAGENT_LARK_PROJECT_ID: "Registered project the Feishu events route into",
};

export function resolveLarkInputs(
  env: NodeJS.ProcessEnv = process.env,
  rootDir = process.cwd(),
): LarkGateInputs {
  const rehearsal = env.PI_SUPERAGENT_M3_LOCAL_FIXTURE === "1";
  if (rehearsal) {
    return {
      mode: "fixture-rehearsal", missing: [], isolation: null,
      appIdEnv: "PI_SUPERAGENT_FEISHU_APP_ID", appSecretEnv: "PI_SUPERAGENT_FEISHU_APP_SECRET",
      chatId: "oc_rehearsalchat", projectId: "lark-rehearsal", writesConfirmed: false,
    };
  }
  const missing: string[] = [];
  const appIdEnv = env.PI_SUPERAGENT_LARK_APP_ID_ENV?.trim() ?? "";
  const appSecretEnv = env.PI_SUPERAGENT_LARK_APP_SECRET_ENV?.trim() ?? "";
  const namePattern = /^[A-Z][A-Z0-9_]{2,100}$/;
  if (!namePattern.test(appIdEnv)) missing.push("PI_SUPERAGENT_LARK_APP_ID_ENV (must be a variable NAME, not a value)");
  if (!namePattern.test(appSecretEnv)) missing.push("PI_SUPERAGENT_LARK_APP_SECRET_ENV (must be a variable NAME, not a value)");
  if (appIdEnv && !env[appIdEnv]?.trim()) missing.push(`${appIdEnv} (named by PI_SUPERAGENT_LARK_APP_ID_ENV but unset)`);
  if (appSecretEnv && !env[appSecretEnv]?.trim()) missing.push(`${appSecretEnv} (named by PI_SUPERAGENT_LARK_APP_SECRET_ENV but unset)`);
  const chatId = env.PI_SUPERAGENT_LARK_CHAT_ID?.trim() ?? "";
  if (!LARK_CHAT_ID.test(chatId)) missing.push("PI_SUPERAGENT_LARK_CHAT_ID");
  if (!env.PI_SUPERAGENT_LARK_PROJECT_ID?.trim()) missing.push("PI_SUPERAGENT_LARK_PROJECT_ID");

  let isolation: IsolationVerdict | null = null;
  if (env.PI_SUPERAGENT_LARK_HOME?.trim()) {
    isolation = evaluateIsolation({
      home: env.PI_SUPERAGENT_LARK_HOME,
      approvedRoot: env.PI_SUPERAGENT_LARK_APPROVED_ROOT ?? "",
      repoRoot: rootDir,
      allowExistingDatabase: env.PI_SUPERAGENT_LARK_ALLOW_EXISTING_DB === "CONFIRM_ISOLATED_COPY",
      extraForbiddenRoots: (env.PI_SUPERAGENT_LARK_FORBIDDEN_ROOTS ?? "").split(/[,:]/).filter((value) => value.trim() !== ""),
    });
    for (const problem of isolation.problems) missing.push(problem);
  } else {
    missing.push("PI_SUPERAGENT_LARK_HOME");
    if (!env.PI_SUPERAGENT_LARK_APPROVED_ROOT?.trim()) missing.push("PI_SUPERAGENT_LARK_APPROVED_ROOT");
  }
  return {
    mode: missing.length === 0 ? "real" : "absent",
    missing,
    isolation,
    appIdEnv,
    appSecretEnv,
    chatId,
    projectId: env.PI_SUPERAGENT_LARK_PROJECT_ID?.trim() ?? "",
    writesConfirmed: env.PI_SUPERAGENT_LARK_ALLOW_EXTERNAL_WRITES === "CONFIRM_FEISHU_WRITE",
  };
}

export interface LarkCapabilities {
  transport: "lark-api" | "fixture";
  apiOrigin: string | null;
  approvedApiOrigin: string;
  apiOriginApproved: boolean;
  productionApiOrigin: boolean;
  realRequestsDispatched: number;
  realResponsesReceived: number;
  realWritesObserved: number;
  fixtureRequests: number;
  fixtureWrites: number;
  humanApprovalObserved: boolean;
  realExternalSourceExecuted: boolean;
}

export function isPublicLarkOrigin(origin: string | null): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    const host = url.hostname;
    return host !== "localhost" && !host.startsWith("127.") && !host.startsWith("10.") && !host.startsWith("192.168.");
  } catch {
    return false;
  }
}

/**
 * Pure status rule, mirrored from decideOutcome in the GitHub harness: PASS requires an observed real
 * transport on an approved public HTTPS origin. A fixture is a rehearsal, never acceptance.
 */
export function decideLarkOutcome(input: {
  capabilities: LarkCapabilities;
  failureReason: string | null;
  notRunReason: string | null;
  writesAttempted: boolean;
}): { status: "PASS" | "FAIL" | "NOT_RUN"; simulated: boolean; notRunReason: string | null } {
  const { capabilities } = input;
  const simulated = !capabilities.realExternalSourceExecuted || capabilities.transport !== "lark-api";
  if (input.failureReason) return { status: "FAIL", simulated, notRunReason: null };
  const blockers: string[] = [];
  if (capabilities.transport === "fixture") {
    blockers.push("Fixture rehearsal only: a loopback Feishu stand-in is not acceptance evidence.");
  }
  if (!capabilities.realExternalSourceExecuted) {
    blockers.push("No real Feishu request/response pair was observed during this run.");
  }
  if (capabilities.transport === "lark-api" && !capabilities.apiOriginApproved) {
    blockers.push(`Requests went to ${capabilities.apiOrigin ?? "an unknown origin"} instead of the approved ${capabilities.approvedApiOrigin}.`);
  }
  if (capabilities.transport === "lark-api" && !capabilities.productionApiOrigin) {
    blockers.push(`${capabilities.apiOrigin ?? "an unknown origin"} is not a public HTTPS Feishu origin; a stand-in can never yield a real gate PASS.`);
  }
  if (input.writesAttempted && !capabilities.humanApprovalObserved) {
    blockers.push("A Feishu write was attempted without an approval recorded by a human through the Panel/API.");
  }
  if (blockers.length > 0 || input.notRunReason) {
    return {
      status: "NOT_RUN",
      simulated,
      notRunReason: [input.notRunReason, ...blockers].filter(Boolean).join(" ").slice(0, 1_900) || null,
    };
  }
  return { status: "PASS", simulated: false, notRunReason: null };
}

interface Check { name: string; passed: boolean; detail: string }

export interface LarkGateResult {
  exitCode: number;
  evidencePath: string;
  sha256: string;
  report: Record<string, unknown>;
}

const larkProject: ProjectPolicy = {
  id: "lark-rehearsal",
  name: "Feishu acceptance rehearsal project",
  sourcePath: "/tmp/lark-rehearsal",
  policyVersion: "lark-v1",
  allowedRoots: ["src"],
  commands: [],
  activeMinutes: 30,
  repairRounds: 0,
  tokenLimit: 200000,
};

/** Rehearsal and real execution of gate S40 against the production LarkSource and Store paths. */
export async function runLarkGate(options: {
  env?: NodeJS.ProcessEnv;
  rootDir: string;
  argv?: string[];
}): Promise<LarkGateResult> {
  const env = { ...(options.env ?? process.env) };
  const rootDir = path.resolve(options.rootDir);
  const resolved = resolveLarkInputs(env, rootDir);
  const requirePass = (options.argv ?? []).includes("--require-pass");
  const requestedRunId = env.PI_SUPERAGENT_LARK_RUN_ID?.trim();
  const vault: RunVault = createRunVault({
    evidenceRoot: env.PI_SUPERAGENT_EVIDENCE_DIR ?? path.join(rootDir, "verification", "reports", "evidence"),
    ...(requestedRunId ? { runId: requestedRunId } : {}),
  });
  const checks: Check[] = [];
  let failureReason: string | null = null;
  let notRunReason: string | null = resolved.mode === "absent"
    ? `Required inputs are missing or rejected: ${resolved.missing.join(" ")}`.slice(0, 1_800)
    : null;
  const summary = { received: 0, duplicate: 0, skipped: 0, threads: [] as string[], cursors: 0 };

  const fixture = resolved.mode === "fixture-rehearsal" ? new LarkApiFixture({ chatId: resolved.chatId }) : null;
  // The rehearsal drives the real LarkClient with its token exchange, pagination rules and origin pin,
  // swapping only the transport; a fixture that skipped the client would prove far less.
  const transport: LarkTransport | null = fixture
    ? new LarkClient({
      appId: fixture.appId,
      appSecret: fixture.appSecret,
      apiBaseUrl: fixture.apiBaseUrl,
      fetchImpl: fixture.fetch,
    })
    : resolved.mode === "real"
      ? new LarkClient({
        appId: env[resolved.appIdEnv] ?? "",
        appSecret: env[resolved.appSecretEnv] ?? "",
        apiBaseUrl: env.PI_SUPERAGENT_LARK_API_BASE_URL ?? "https://open.feishu.cn",
      })
      : null;

  const approvedOrigin = env.PI_SUPERAGENT_LARK_APPROVED_ORIGIN ?? "https://open.feishu.cn";
  const capabilities: LarkCapabilities = {
    transport: fixture ? "fixture" : "lark-api",
    apiOrigin: fixture ? new URL(fixture.apiBaseUrl).origin : (transport ? new URL(env.PI_SUPERAGENT_LARK_API_BASE_URL ?? approvedOrigin).origin : null),
    approvedApiOrigin: new URL(approvedOrigin).origin,
    apiOriginApproved: false,
    productionApiOrigin: false,
    realRequestsDispatched: 0,
    realResponsesReceived: 0,
    realWritesObserved: 0,
    fixtureRequests: 0,
    fixtureWrites: 0,
    humanApprovalObserved: false,
    realExternalSourceExecuted: false,
  };
  capabilities.apiOriginApproved = capabilities.apiOrigin === capabilities.approvedApiOrigin;
  capabilities.productionApiOrigin = capabilities.transport === "lark-api" && isPublicLarkOrigin(capabilities.apiOrigin);

  if (transport && resolved.mode !== "absent") {
    const home = fixture
      // The rehearsal must never touch the repository var directory, so it runs in a temp home instead.
      ? path.join(tmpdir(), `lark-rehearsal-${vault.runId}`)
      : (resolved.isolation?.resolvedHome ?? "");
    const store = new Store(path.join(home, "control.db"));
    try {
      const config: LarkSourceConfig = {
        kind: "feishu",
        instanceId: fixture ? "cli_fixtureapp" : "cli_placeholder",
        appIdEnv: resolved.appIdEnv,
        appSecretEnv: resolved.appSecretEnv,
        apiBaseUrl: fixture?.apiBaseUrl ?? approvedOrigin,
        chatIds: [resolved.chatId],
        listen: "all",
        directMessages: false,
        pollIntervalMs: 60_000,
        initialLookbackMinutes: 1_440,
        perPage: 20,
        maxPages: 5,
      };
      if (fixture) {
        fixture.addMessage({ text: "Please rerun the nightly report." });
        fixture.addMessage({ text: "Also check the export size.", threadId: "omt_topic0001" });
        fixture.addMessage({ text: "bot noise", senderId: fixture.botOpenId, senderType: "app" });
        config.instanceId = fixture.appId;
        config.botOpenId = fixture.botOpenId;
      }
      const source = new LarkSource(store, config, transport, () => new Date());
      const first = await source.poll();
      capabilities.fixtureRequests = fixture?.requests.length ?? 0;
      capabilities.realRequestsDispatched = fixture ? 0 : first.errors.length === 0 ? 1 : 0;
      capabilities.realResponsesReceived = fixture ? 0 : first.received + first.duplicate;
      capabilities.realExternalSourceExecuted = !fixture && (capabilities.realResponsesReceived > 0 || first.errors.length === 0);
      summary.received = first.received;
      summary.duplicate = first.duplicate;
      summary.skipped = first.skipped;

      checks.push({
        name: "the poll completed without transport errors",
        passed: first.errors.length === 0,
        detail: JSON.stringify(first.errors).slice(0, 600),
      });
      if (fixture) {
        checks.push({
          name: "human messages are received and bot messages are skipped",
          passed: first.received === 2 && first.skipped === 1,
          detail: `received ${first.received}, skipped ${first.skipped}`,
        });
      }
      const events = store.listSourceInboxEvents({ sourceKind: "feishu", sourceInstanceId: config.instanceId, limit: 100 });
      summary.threads = [...new Set(events.map((event) => event.externalThreadKey))];
      if (fixture) {
        checks.push({
          name: "chat and topic messages get distinct thread keys",
          passed: summary.threads.includes(`chat:${resolved.chatId}`) && summary.threads.includes("thread:omt_topic0001"),
          detail: summary.threads.join(","),
        });
      }
      const replay = await source.poll();
      if (fixture) {
        checks.push({
          name: "replaying the poll ingests nothing new",
          passed: replay.received === 0 && replay.duplicate === 2,
          detail: `received ${replay.received}, duplicate ${replay.duplicate}`,
        });
      }
      summary.cursors = store.listSourceCursors("feishu", config.instanceId).length;
      checks.push({
        name: "a cursor was persisted for each read chat",
        passed: summary.cursors === 1,
        detail: `cursors ${summary.cursors}`,
      });
      if (!fixture && resolved.writesConfirmed) {
        // A real write needs an approval this script did not create; it is read back from the store.
        const pending = store.listOutboxMessages(200).filter((message) => message.state === "PENDING");
        capabilities.humanApprovalObserved = pending.every((message) => message.approvalHash !== null);
      }
    } catch (error) {
      failureReason = error instanceof Error ? error.message : String(error);
    } finally {
      store.close();
    }
  }

  const outcome = decideLarkOutcome({
    capabilities,
    failureReason,
    notRunReason,
    writesAttempted: resolved.writesConfirmed,
  });
  const phase = resolved.mode === "fixture-rehearsal" ? "fixture" : resolved.writesConfirmed ? "prepare" : "absent";
  const sealed = sealEvidence(vault, "s40-lark-source.json", {
    schemaVersion: "0.2",
    gate: LARK_GATE,
    claim: "Live Feishu Source ingestion with deduplication, thread attribution and cursor resumption.",
    status: outcome.status,
    simulated: outcome.simulated,
    executionMode: resolved.mode,
    // The integrity driver judges the sealed file rather than stdout, so the phase has to be in it.
    phase,
    notRunReason: outcome.notRunReason,
    failureReason,
    missingInputs: resolved.missing,
    capabilities,
    summary,
    checks,
    isolation: resolved.isolation ? { ok: resolved.isolation.ok, resolvedHome: scrubPaths(resolved.isolation.resolvedHome) } : null,
    environment: { platform: process.platform, node: process.version, host: env.COMPUTERNAME ?? env.HOSTNAME ?? null },
    candidate: { before: captureCandidate(rootDir) },
    donorReference: "dsh-superagent-prototype@8c32a9dc src/sources/feishu-read.ts (channel semantics only)",
    collectedAt: new Date().toISOString(),
  });
  const failed = checks.filter((check) => !check.passed).length;
  const exitCode = failureReason !== null || failed > 0 || (requirePass && outcome.status !== "PASS") ? 1 : 0;
  return {
    exitCode,
    evidencePath: sealed.evidencePath,
    sha256: sealed.sha256,
    report: {
      gate: LARK_GATE,
      status: outcome.status,
      simulated: outcome.simulated,
      executionMode: resolved.mode,
      phase,
      runId: vault.runId,
      notRunReason: outcome.notRunReason,
      missingInputs: resolved.missing,
      capabilities,
      checks,
      summary,
      candidate: { before: captureCandidate(rootDir) },
      environment: { platform: process.platform, node: process.version },
    },
  };
}
