/**
 * Shared runner for the M3.1 real acceptance gates (S39, S41-S44, S48).
 *
 * Reporting rules this file must never break:
 *   - `realExternalSourceExecuted` comes from observed pass-through requests and
 *     received responses, never from the run being labelled "real".
 *   - `realSemanticEvaluationExecuted` comes from completed Router-model
 *     evaluations plus non-simulated broker audit rows.
 *   - a deterministic evaluator is a fixture pre-condition only, so a real
 *     transport plus deterministic semantics can never report S41/S42 PASS and
 *     never reports simulated=false.
 *   - response-loss reconciliation needs a transport that can actually apply a
 *     write and then lose the response. Without that capability the sub-check is
 *     NOT_RUN and the gate cannot PASS.
 *   - real remote actions are only prepared here. A human approves them through
 *     the Panel/API, and a `--resume` run executes exactly what was approved.
 *   - evidence lives in a per-run directory, is write-once, and carries the
 *     candidate commit, tree, dirty state, commands, and exit codes.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  canonicalJson,
  createMandate,
  sha256,
  type OutboxMessage,
  type ProjectPolicy,
  type ReviewerReport,
  type SourceInboxEvent,
  type TaskContract,
  type TaskProposal,
} from "@superagent/contracts";
import { loadConfig } from "../../config.js";
import { Store, SOURCE_AUTO_REQUIRED_GATES } from "../../store/store.js";
import { GitHubClient } from "../github-client.js";
import { GitHubSource, type GitHubSourcePollSummary } from "../github-source.js";
import { GitHubOutboxDispatcher } from "../github-outbox-dispatcher.js";
import {
  SourceDecisionProcessor,
  type SourceDecisionBatchResult,
  type SourceSemanticDecision,
  type SourceSemanticEvaluator,
} from "../source-decision-processor.js";
import type { ExternalSourcesConfig, GitHubSourceConfig } from "../external-source-config.js";
import { GitHubApiFixture } from "./github-api-fixture.js";
import { evaluateIsolation, type IsolationVerdict } from "./isolation-policy.js";
import {
  captureCandidate,
  createRunVault,
  formatRunId,
  readSealedEvidence,
  resolveRunVault,
  sealEvidence,
  scrubPaths,
  type CandidateSnapshot,
  type CommandRecord,
  type RunVault,
} from "./evidence-vault.js";
import {
  FixtureDeterministicEvaluator,
  createSemanticRuntime,
  realAuditCount,
  type EvaluatorKind,
  type RecordingSemanticEvaluator,
  type SemanticRuntime,
} from "./semantic-evaluator.js";

export type M3Gate = "S39" | "S41" | "S42" | "S43" | "S44" | "S48";
export const M3_GATES: readonly M3Gate[] = ["S39", "S41", "S42", "S43", "S44", "S48"];
/** Gates whose real claim needs the Router model as the second filter level. */
export const SEMANTIC_MODEL_GATES: readonly M3Gate[] = ["S41", "S42"];
/** Gates that perform a remote write and therefore need two-phase human approval. */
export const WRITE_GATES: readonly M3Gate[] = ["S43", "S44", "S48"];
export const REHEARSAL_PROJECT_ID = "m3-rehearsal";
const REHEARSAL_HEAD_SHA = "a".repeat(40);

export type RunPhase = "fixture" | "prepare" | "resume";

export interface RequiredInput {
  env: string;
  description: string;
  secret?: boolean;
  writeOnly?: boolean;
}

const REPO_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_REPO",
  description: "Dedicated GitHub test repository (owner/name) with the SuperAgent App installed.",
};
const TOKEN_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_TOKEN_ENV",
  description: "NAME of the environment variable holding the repository-scoped App installation token. The value is never read from a file, the repository, or chat.",
  secret: true,
};
const HOME_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_HOME",
  description: "Isolated acceptance ControlPlane home, inside the approved acceptance root.",
};
const APPROVED_ROOT_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_APPROVED_ROOT",
  description: "The dedicated acceptance root the operator approved for these gate runs.",
};
const PROJECT_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_PROJECT_ID",
  description: "Registered project that Source events may route to.",
};
const ISSUE_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_ISSUE_NUMBER",
  description: "Existing Issue number in the test repository that the run may act on.",
};
const PR_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_PR_NUMBER",
  description: "Existing Pull Request that already has a delivered SuperAgent task plus at least two review or check-run events.",
};
const WRITE_INPUT: RequiredInput = {
  env: "PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES",
  description: "Set to CONFIRM_GITHUB_WRITE to allow this run to prepare approved GitHub actions.",
  writeOnly: true,
};

export const GATE_REQUIRED_INPUTS: Record<M3Gate, readonly RequiredInput[]> = {
  S39: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT],
  S41: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT],
  S42: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT],
  S43: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT, ISSUE_INPUT, WRITE_INPUT],
  S44: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT, ISSUE_INPUT, WRITE_INPUT],
  S48: [REPO_INPUT, TOKEN_INPUT, HOME_INPUT, APPROVED_ROOT_INPUT, PROJECT_INPUT, ISSUE_INPUT, PR_INPUT, WRITE_INPUT],
};

/** Available without being mandatory. */
export const OPTIONAL_INPUTS: readonly RequiredInput[] = [
  { env: "PI_SUPERAGENT_M3_PROJECTS", description: "Policy file registering the routing project when config/projects.yaml is empty." },
  { env: "PI_SUPERAGENT_M3_API_BASE_URL", description: "API base URL, defaulting to https://api.github.com." },
  { env: "PI_SUPERAGENT_M3_ALLOW_EXISTING_DB", description: "CONFIRM_ISOLATED_COPY to resume an existing isolated acceptance database." },
  { env: "PI_SUPERAGENT_M3_FORBIDDEN_ROOTS", description: "Extra colon- or comma-separated roots that must never be used as an acceptance home." },
  { env: "PI_SUPERAGENT_M3_REAL_AUTH_FILE", description: "Path to the broker credential file used by the Router model (S41/S42)." },
  { env: "PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY", description: "CONFIRMED_PROXY when API traffic passes a proxy that can apply a write and then drop the response." },
  { env: "PI_SUPERAGENT_M3_RESUME_RUN_ID", description: "runId of an earlier prepare run whose approved actions this run executes." },
  { env: "PI_SUPERAGENT_EVIDENCE_DIR", description: "Evidence root; runs land under <root>/runs/<runId>." },
  { env: "PI_SUPERAGENT_M3_KEEP_WORKDIR", description: "1 to keep a rehearsal temp home for inspection." },
  { env: "PI_SUPERAGENT_M3_RUN_ID", description: "Explicit runId; a colliding run directory is never overwritten." },
];

const GATE_CLAIMS: Record<M3Gate, string> = {
  S39: "Live ingestion of Issue, Pull Request, review, and check-run events, each proven for receipt, deduplication, and Thread attribution.",
  S41: "Program filter and Router-model semantic filter both run on live events, audited per event, with subscription routing.",
  S42: "Observe mode never acts, and an observed event is re-evaluated exactly once after a genuine auto release approval.",
  S43: "Ordered live Outbox delivery with a read-back GitHub receipt per action, settled replay protection, and cancellation that cannot execute.",
  S44: "One live remote action executes only under its exact approved payload, target, Mandate binding, and expiry.",
  S48: "Cursor recovery after rate limit, server error and transport loss, lost-response reconciliation without a second write, and Pull Request follow-up ownership through the production routing path.",
};

export interface GateCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface CapabilityReport {
  transport: "github-api" | "fixture";
  apiOrigin: string | null;
  approvedApiOrigin: string;
  apiOriginApproved: boolean;
  productionApiOrigin: boolean;
  faultInjection: "fixture-response-loss" | "declared-proxy" | "client-side-only" | "none";
  semanticEvaluator: EvaluatorKind;
  realRequestsDispatched: number;
  realResponsesReceived: number;
  realWritesObserved: number;
  fixtureRequests: number;
  fixtureWrites: number;
  semanticCompletions: number;
  semanticFailures: number;
  modelAuditRows: { total: number; nonSimulated: number; succeeded: number } | null;
  realExternalSourceExecuted: boolean;
  realSemanticEvaluationExecuted: boolean;
  responseLossCapability: boolean;
  humanApprovalObserved: boolean;
}

export interface GateReport {
  schemaVersion: "0.2";
  gate: M3Gate;
  status: "PASS" | "FAIL" | "NOT_RUN";
  phase: RunPhase;
  executionMode: "real" | "fixture-rehearsal" | "absent";
  runId: string;
  resumesRunId: string | null;
  simulated: boolean;
  gateClaim: string;
  capabilities: CapabilityReport;
  candidate: {
    /** Repository directory name only. An absolute path would put a machine identity into sealed evidence. */
    rootDirLabel: string;
    before: CandidateSnapshot;
    after: CandidateSnapshot;
    commands: CommandRecord[];
    gitAvailable: boolean;
  };
  environment: { platform: string; node: string; npm: string; home: string | null; databaseCreatedHere: boolean };
  isolation: {
    requestedHome: string;
    resolvedHome: string;
    approvedRoot: string;
    ok: boolean;
    problems: string[];
    existingDatabase: unknown;
    featureFlagsWritten: boolean;
  };
  repository: string | null;
  projectId: string | null;
  startedAt: string;
  completedAt: string;
  requiredInputs: Array<{ env: string; description: string; provided: boolean; secret: boolean; writeOnly: boolean }>;
  missingInputs: string[];
  notRunReason: string | null;
  pendingApproval: unknown;
  checks: GateCheck[];
  summary: Record<string, unknown>;
}

export interface RunResult {
  report: GateReport;
  evidencePath: string;
  sha256: string;
  runDir: string;
  exitCode: number;
}

export interface FaultRule {
  method?: "GET" | "POST" | "PATCH";
  pathIncludes: string;
  pathEndsWith?: string;
  status?: number;
  transportFailure?: boolean;
  times?: number;
}

/**
 * Client-side interruption layer plus an honest transport log. Rules only fail
 * our own requests; nothing here can make a write land remotely, so a
 * lost-response assertion taken through this layer is never claimed as proof.
 */
export class FaultInjector {
  private readonly rules: Array<FaultRule & { fired: number }> = [];
  readonly log: Array<{ method: string; path: string; injected: boolean; receivedResponse: boolean }> = [];
  readonly injected: string[] = [];

  constructor(private readonly transport: "github-api" | "fixture") {}

  get transportKind(): "github-api" | "fixture" {
    return this.transport;
  }

  add(rule: FaultRule): void {
    this.rules.push({ ...rule, fired: 0 });
  }

  clear(): void {
    this.rules.length = 0;
  }

  get realRequestsDispatched(): number {
    return this.transport === "github-api" ? this.log.filter((entry) => !entry.injected).length : 0;
  }

  get realResponsesReceived(): number {
    return this.transport === "github-api" ? this.log.filter((entry) => !entry.injected && entry.receivedResponse).length : 0;
  }

  get realWritesObserved(): number {
    return this.transport === "github-api"
      ? this.log.filter((entry) => entry.method !== "GET" && !entry.injected && entry.receivedResponse).length
      : 0;
  }

  get fixtureRequests(): number {
    return this.transport === "fixture" ? this.log.length : 0;
  }

  get fixtureWrites(): number {
    return this.transport === "fixture" ? this.log.filter((entry) => entry.method !== "GET").length : 0;
  }

  /** Number of write responses the transport reported as successful. */
  get acceptedWrites(): number {
    return this.log.filter((entry) => entry.method !== "GET" && entry.receivedResponse).length;
  }

  requestsMatching(needle: string, method: "GET" | "POST" | "PATCH" = "GET"): number {
    return this.log.filter((entry) => entry.method === method && entry.path.includes(needle)).length;
  }

  wrap(base: typeof fetch): typeof fetch {
    return async (input, init) => {
      const url = input instanceof URL ? input : new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const record = { method, path: url.pathname, injected: false, receivedResponse: false };
      this.log.push(record);
      const rule = this.rules.find((candidate) =>
        (candidate.method ?? "GET") === method
        && url.pathname.includes(candidate.pathIncludes)
        && (candidate.pathEndsWith === undefined || url.pathname.endsWith(candidate.pathEndsWith))
        && (candidate.times ?? 1) > candidate.fired);
      if (!rule) {
        const response = await base(input, init);
        record.receivedResponse = true;
        return response;
      }
      record.injected = true;
      rule.fired += 1;
      this.injected.push(`${method} ${url.pathname}`);
      if (rule.transportFailure) throw new TypeError("Acceptance interruption: the request never received a response.");
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (rule.status === 429) headers["retry-after"] = "1";
      return new Response(JSON.stringify({ message: "Acceptance interruption" }), { status: rule.status ?? 500, headers });
    };
  }
}

export interface PendingActionRecord {
  messageId: string;
  ticketId: string;
  sequence: number;
  actionKind: string;
  payloadDigest: string;
  targetDigest: string;
  reconciliationKey: string;
  idempotencyKey: string;
  body: string;
  purpose: string;
  approvalInstruction: string;
}

export interface GateContext {
  gate: M3Gate;
  mode: "real" | "fixture-rehearsal";
  phase: RunPhase;
  store: Store;
  repository: string;
  projectId: string;
  issueNumber: number;
  runId: string;
  vault: RunVault;
  pullRequestNumber: number;
  source: GitHubSource;
  processor: SourceDecisionProcessor;
  dispatcher: GitHubOutboxDispatcher;
  reader: GitHubClient;
  fixture: GitHubApiFixture | null;
  injector: FaultInjector;
  evaluator: RecordingSemanticEvaluator;
  databasePath: string;
  responseLossCapability: boolean;
  check(name: string, passed: boolean, detail?: string): void;
  skip(name: string, reason: string): void;
  summarize(key: string, value: unknown): void;
  notRun(reason: string): void;
  sourceEvents(): SourceInboxEvent[];
  setFilter(filter: Record<string, unknown>): void;
  poll(): Promise<GitHubSourcePollSummary>;
  evaluate(): Promise<SourceDecisionBatchResult>;
  externalWrites(): number;
  recordPendingAction(record: PendingActionRecord): void;
  approvedMessages: OutboxMessage[];
  /** Actions recorded by the prepare run this resume is executing, empty otherwise. */
  resumedActions: PendingActionRecord[];
}

export type GateScenario = (ctx: GateContext) => Promise<void>;

const NON_EXECUTING_STATES: readonly string[] = ["DRAFT", "NEEDS_CLARIFICATION", "AWAITING_CONFIRMATION"];

function isHex64(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

/** Scheme+host only, so an approved origin cannot be spoofed by a path prefix. */
function safeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

/**
 * A gate may only PASS against a public HTTPS API host. Loopback, private and
 * reserved hosts stay NOT_RUN even when an operator declares them approved, so a
 * stand-in server can exercise the mechanics but can never forge acceptance.
 */
function isPublicApiOrigin(value: string | null): boolean {
  if (value === null) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".invalid") || host === "localhost") return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|::1|f[cd][0-9a-f]{2}:)/.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  return host.includes(".");
}

async function rejection(action: () => unknown | Promise<unknown>): Promise<string> {
  try {
    await action();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function sourceConfig(repository: string, apiBaseUrl: string, tokenEnv: string): GitHubSourceConfig {
  return {
    kind: "github",
    instanceId: repository,
    repository,
    tokenEnv,
    apiBaseUrl,
    pollIntervalMs: 60_000,
    initialLookbackMinutes: 1_440,
    perPage: 30,
    maxPages: 5,
    maxPullRequestsPerPoll: 10,
  };
}

function resolveProjectsFile(env: NodeJS.ProcessEnv, home: string, rehearsal: boolean): string {
  if (!rehearsal) return env.PI_SUPERAGENT_M3_PROJECTS ?? "config/projects.yaml";
  const sourceDir = path.join(home, "source");
  mkdirSync(sourceDir, { recursive: true });
  const generated = path.join(home, "acceptance-projects.yaml");
  writeFileSync(generated, JSON.stringify({
    schemaVersion: "0.1",
    projects: [{
      id: REHEARSAL_PROJECT_ID,
      name: "M3 acceptance rehearsal",
      sourcePath: sourceDir,
      policyVersion: "m3-acceptance",
      allowedRoots: ["src"],
      commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
      activeMinutes: 30,
      repairRounds: 5,
      tokenLimit: 200_000,
    }],
  }, null, 2));
  return generated;
}

interface Runtime {
  store: Store;
  source: GitHubSource;
  processor: SourceDecisionProcessor;
  dispatcher: GitHubOutboxDispatcher;
  reader: GitHubClient;
  fixture: GitHubApiFixture | null;
  projects: ProjectPolicy[];
  deterministic: FixtureDeterministicEvaluator;
  injector: FaultInjector;
  semantic: SemanticRuntime;
  home: string;
  projectId: string;
  databasePath: string;
  flagsWritten: boolean;
  apiBaseUrl: string;
}

async function buildRuntime(
  gate: M3Gate,
  env: NodeJS.ProcessEnv,
  resolved: ResolvedInputs,
  rootDir: string,
): Promise<Runtime> {
  const rehearsal = resolved.mode === "fixture-rehearsal";
  const fixture = rehearsal ? new GitHubApiFixture({ repository: resolved.repository }) : null;
  const apiBaseUrl = rehearsal ? fixture!.apiBaseUrl : (env.PI_SUPERAGENT_M3_API_BASE_URL ?? "https://api.github.com");
  const tokenEnvName = rehearsal ? "PI_SUPERAGENT_M3_FIXTURE_TOKEN" : (env.PI_SUPERAGENT_M3_TOKEN_ENV ?? "");
  const token = rehearsal ? fixture!.token : (env[tokenEnvName] ?? "");
  const home = rehearsal
    ? mkdtempSync(path.join(tmpdir(), `m3-${gate.toLowerCase()}-`))
    : (resolved.isolation?.resolvedHome ?? "");
  const projectId = rehearsal ? REHEARSAL_PROJECT_ID : resolved.projectId;
  mkdirSync(home, { recursive: true });
  const databasePath = path.join(home, "control.db");
  const store = new Store(databasePath);
  let flagsWritten = false;
  if (rehearsal || resolved.isolation?.mayWriteFeatureFlags) {
    store.setFeatureFlag("externalSources", true);
    flagsWritten = true;
  }
  const config = sourceConfig(resolved.repository, apiBaseUrl, tokenEnvName);
  const externalSources: ExternalSourcesConfig = { schemaVersion: "0.1", enabled: true, sources: [config] };
  const projects = loadConfig({
    rootDir,
    env: { ...env, PI_SUPERAGENT_HOME: home, PI_SUPERAGENT_PROJECTS: resolveProjectsFile(env, home, rehearsal) },
  }).projects;
  const injector = new FaultInjector(rehearsal ? "fixture" : "github-api");
  const transport = injector.wrap(fixture ? fixture.fetch : fetch);
  const deterministic = new FixtureDeterministicEvaluator();
  const semantic = await createSemanticRuntime({
    mode: rehearsal ? "fixture-rehearsal" : "real",
    store,
    projects,
    home,
    deterministic,
    env,
  });
  const processor = new SourceDecisionProcessor(store, semantic.evaluator, projects, () => new Date(), {
    requiredReleaseGateIds: SOURCE_AUTO_REQUIRED_GATES,
  });
  const reader = new GitHubClient({ token, apiBaseUrl, fetchImpl: transport });
  const source = new GitHubSource(store, config, reader, () => new Date(), processor);
  const dispatcher = new GitHubOutboxDispatcher(store, externalSources, { [tokenEnvName]: token }, { fetchImpl: transport });
  store.registerSourceRuntime({
    sourceKind: "github",
    sourceInstanceId: resolved.repository,
    mode: "observe",
    filter: { targetProjectId: projectId },
  });
  return {
    store, source, processor, dispatcher, reader, fixture, projects, deterministic, injector,
    semantic, home, projectId, databasePath, flagsWritten,
    apiBaseUrl,
  };
}

function seedRehearsalRepository(fixture: GitHubApiFixture, issueNumber: number): void {
  const stamp = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  fixture.addIssue({
    number: issueNumber,
    title: "M3 acceptance: reply on the external thread",
    body: "Deliver the verified change and reply in this thread.",
    updatedAt: stamp(30),
  });
  fixture.addIssue({
    number: issueNumber + 1,
    title: "M3 acceptance: triage this report",
    body: "A user reported a reproducible failure.",
    updatedAt: stamp(25),
  });
  fixture.addIssue({
    number: issueNumber + 2,
    title: "M3 acceptance: housekeeping",
    body: "Closed without action.",
    state: "closed",
    updatedAt: stamp(20),
  });
  fixture.addPullRequest({
    number: issueNumber + 3,
    title: "M3 acceptance candidate",
    body: "Implements the accepted change.",
    headSha: REHEARSAL_HEAD_SHA,
    headRef: "codex/m3-acceptance",
    updatedAt: stamp(15),
  });
  fixture.addReview(issueNumber + 3, {
    id: 91, state: "CHANGES_REQUESTED", body: "Add the follow-up regression test.", commitId: REHEARSAL_HEAD_SHA, submittedAt: stamp(12),
  });
  fixture.addReview(issueNumber + 3, {
    id: 92, state: "APPROVED", body: "The follow-up is covered now.", commitId: REHEARSAL_HEAD_SHA, submittedAt: stamp(9),
  });
  fixture.addCheckRun({ id: 93, headSha: REHEARSAL_HEAD_SHA, name: "m3-acceptance", status: "completed", conclusion: "failure", completedAt: stamp(8) });
}

/**
 * Fixture pre-condition: an approved Ticket with a passing Reviewer report whose
 * Thread is the given Issue. A real run never calls this; it uses the Thread and
 * Mandate that real delivered work already created. Exported only so the
 * two-phase prepare/resume mechanics can be covered by tests.
 */
export function bindDeliveredTicketToIssue(
  store: Store,
  input: { repository: string; issueNumber: number; projectId: string },
): { ticketId: string; threadId: string; mandateId: string; approvalHash: string } {
  return bindDeliveredTicketToThread(store, {
    repository: input.repository, threadKey: `issue:${input.issueNumber}`, projectId: input.projectId,
  });
}

function bindDeliveredTicketToThread(
  store: Store,
  input: { repository: string; threadKey: string; projectId: string },
): { ticketId: string; threadId: string; mandateId: string; approvalHash: string } {
  const goal = "Deliver the accepted change and reply on the external thread";
  const ticket = store.receiveEvent({
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: input.projectId,
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: goal,
    metadata: {},
  });
  const proposal: TaskProposal = {
    goal, audience: "Maintainers", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commandIds: ["check"], acceptance: [{ id: "A1", text: "The verification check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Implement", "Verify", "Reply"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: input.projectId, goal,
    audience: proposal.audience, includedScope: proposal.includedScope, excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
    acceptance: proposal.acceptance, baseCommit: REHEARSAL_HEAD_SHA, policyVersion: "m3-acceptance",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({
    mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId: ticket.id, finalHead: REHEARSAL_HEAD_SHA, finalTree: "b".repeat(40),
    checkRunIds: [], overall: "PASS",
    acceptance: [{ id: "A1", status: "PASS", reason: "The verification check passed." }], issues: [],
  } satisfies ReviewerReport);
  const thread = store.getThreadByTicket(ticket.id);
  store.db.prepare(`UPDATE threads SET source_kind='github', source_instance_id=?, external_key=? WHERE id=?`)
    .run(input.repository, input.threadKey, thread.id);
  const approvalHash = store.getTask(ticket.id).approvalHash ?? "";
  if (!approvalHash) throw new Error("The bound Ticket has no Mandate approval hash.");
  return { ticketId: ticket.id, threadId: thread.id, mandateId: mandate.mandateId, approvalHash };
}

function prepareCommentMessage(
  store: Store,
  input: {
    repository: string; issueNumber: number; ticketId: string; body: string;
    idempotencyKey: string;
  },
): OutboxMessage {
  return store.createOutboxMessage({
    ticketId: input.ticketId,
    actionKind: "github.comment.create",
    payload: { body: input.body },
    target: {
      kind: "github_issue_comment",
      sourceKind: "github",
      sourceInstanceId: input.repository,
      externalThreadKey: `issue:${input.issueNumber}`,
      locator: `issue:${input.issueNumber}`,
    },
    idempotencyKey: input.idempotencyKey,
  });
}

/** Fixture pre-condition approval. A real run never approves the action under test here. */
export function fixtureApprove(
  store: Store,
  message: OutboxMessage,
  approvalHash: string,
  expiresInMs = 600_000,
): OutboxMessage {
  return store.approveOutboxMessage({
    id: message.id,
    payloadDigest: message.payloadDigest,
    approvalHash,
    approvedBy: "Fixture Precondition Administrator",
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  });
}

export interface ResolvedInputs {
  mode: "real" | "fixture-rehearsal" | "absent";
  phase: RunPhase;
  missing: string[];
  repository: string;
  projectId: string;
  issueNumber: number;
  pullRequestNumber: number;
  approvedRoot: string;
  isolation: IsolationVerdict | null;
  resumeRunId: string | null;
  responseLossProxyDeclared: boolean;
}

export function resolveGateInputs(
  gate: M3Gate,
  env: NodeJS.ProcessEnv = process.env,
  rootDir = process.cwd(),
): ResolvedInputs {
  const rehearsal = env.PI_SUPERAGENT_M3_LOCAL_FIXTURE === "1";
  const missing: string[] = [];
  const writeGate = WRITE_GATES.includes(gate);
  const resumeRunId = env.PI_SUPERAGENT_M3_RESUME_RUN_ID?.trim() || null;
  const phase: RunPhase = rehearsal ? "fixture" : resumeRunId ? "resume" : "prepare";
  if (rehearsal) {
    return {
      mode: "fixture-rehearsal", phase: "fixture", missing: [],
      repository: "acceptance-org/m3-fixture", projectId: REHEARSAL_PROJECT_ID, issueNumber: 101,
      pullRequestNumber: 104,
      approvedRoot: "", isolation: null, resumeRunId: null, responseLossProxyDeclared: false,
    };
  }
  for (const input of GATE_REQUIRED_INPUTS[gate]) {
    if (input.writeOnly) {
      if (env.PI_SUPERAGENT_M3_ALLOW_EXTERNAL_WRITES !== "CONFIRM_GITHUB_WRITE") missing.push(input.env);
      continue;
    }
    if (input.env === TOKEN_INPUT.env) {
      const tokenName = env.PI_SUPERAGENT_M3_TOKEN_ENV ?? "";
      if (!tokenName || !env[tokenName]?.trim()) missing.push(input.env);
      else if (!/^[A-Z][A-Z0-9_]{2,100}$/.test(tokenName)) {
        missing.push("PI_SUPERAGENT_M3_TOKEN_ENV (must be an environment variable NAME, not a value)");
      }
      continue;
    }
    if (!env[input.env]?.trim()) missing.push(input.env);
  }
  if (writeGate && !resumeRunId && !missing.includes(WRITE_INPUT.env)) {
    // Preparing is allowed; executing needs a human approval observed later.
  }
  let isolation: IsolationVerdict | null = null;
  if (env.PI_SUPERAGENT_M3_HOME?.trim()) {
    isolation = evaluateIsolation({
      home: env.PI_SUPERAGENT_M3_HOME,
      approvedRoot: env.PI_SUPERAGENT_M3_APPROVED_ROOT ?? "",
      repoRoot: rootDir,
      allowExistingDatabase: env.PI_SUPERAGENT_M3_ALLOW_EXISTING_DB === "CONFIRM_ISOLATED_COPY",
      extraForbiddenRoots: (env.PI_SUPERAGENT_M3_FORBIDDEN_ROOTS ?? "").split(/[,:]/).filter((entry) => entry.trim() !== ""),
    });
    for (const problem of isolation.problems) missing.push(problem);
  }
  return {
    mode: missing.length === 0 ? "real" : "absent",
    phase,
    missing,
    repository: env.PI_SUPERAGENT_M3_REPO ?? "",
    projectId: env.PI_SUPERAGENT_M3_PROJECT_ID ?? "",
    issueNumber: Number(env.PI_SUPERAGENT_M3_ISSUE_NUMBER ?? "0"),
    pullRequestNumber: Number(env.PI_SUPERAGENT_M3_PR_NUMBER ?? "0"),
    approvedRoot: env.PI_SUPERAGENT_M3_APPROVED_ROOT ?? "",
    isolation,
    resumeRunId,
    responseLossProxyDeclared: env.PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY === "CONFIRMED_PROXY",
  };
}

export function evidenceRoot(env: NodeJS.ProcessEnv, rootDir: string): string {
  return env.PI_SUPERAGENT_EVIDENCE_DIR ?? path.resolve(rootDir, "verification", "reports", "evidence");
}

function capabilityShell(transport: "github-api" | "fixture"): CapabilityReport {
  return {
    transport,
    apiOrigin: null,
    approvedApiOrigin: "",
    apiOriginApproved: false,
    productionApiOrigin: false,
    faultInjection: "none",
    semanticEvaluator: "deterministic-fixture",
    realRequestsDispatched: 0,
    realResponsesReceived: 0,
    realWritesObserved: 0,
    fixtureRequests: 0,
    fixtureWrites: 0,
    semanticCompletions: 0,
    semanticFailures: 0,
    modelAuditRows: null,
    realExternalSourceExecuted: false,
    realSemanticEvaluationExecuted: false,
    responseLossCapability: false,
    humanApprovalObserved: false,
  };
}

export async function runM3Gate(
  gate: M3Gate,
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  rootDir = process.cwd(),
): Promise<RunResult> {
  const startedAt = new Date().toISOString();
  const before = captureCandidate(rootDir);
  const commands: CommandRecord[] = [{
    argv: `node scripts/m3-${gate.toLowerCase()}-*.mjs ${argv.join(" ")}`.trim(),
    exitCode: -1,
    startedAt,
    endedAt: startedAt,
  }];
  const resolved = resolveGateInputs(gate, env, rootDir);
  const requirePass = argv.includes("--require-pass");
  const checks: GateCheck[] = [];
  const summary: Record<string, unknown> = {};
  const pendingActions: PendingActionRecord[] = [];
  let notRunReason: string | null = null;
  let failureReason: string | null = null;
  let capabilities = capabilityShell(resolved.mode === "fixture-rehearsal" ? "fixture" : "github-api");
  // Evidence is write-once: a colliding runId throws rather than replacing a hashed run.
  const vault = createRunVault({
    evidenceRoot: evidenceRoot(env, rootDir),
    ...(env.PI_SUPERAGENT_M3_RUN_ID?.trim() ? { runId: env.PI_SUPERAGENT_M3_RUN_ID } : {}),
  });
  const requiredInputs = [...GATE_REQUIRED_INPUTS[gate], ...OPTIONAL_INPUTS.filter((input) =>
    input.env === "PI_SUPERAGENT_M3_RESUME_RUN_ID" ? resolved.phase === "resume" : true)].map((input) => ({
    env: input.env,
    description: input.description,
    provided: input.env === TOKEN_INPUT.env
      ? Boolean(env.PI_SUPERAGENT_M3_TOKEN_ENV?.trim() && env[env.PI_SUPERAGENT_M3_TOKEN_ENV]?.trim())
      : Boolean(env[input.env]?.trim()),
    secret: input.secret === true,
    writeOnly: input.writeOnly === true,
  }));

  const buildReport = (outcome: OutcomeDecision): GateReport => ({
    schemaVersion: "0.2",
    gate,
    status: outcome.status,
    phase: resolved.phase,
    executionMode: resolved.mode,
    runId: vault.runId,
    resumesRunId: resolved.resumeRunId,
    simulated: outcome.simulated,
    gateClaim: GATE_CLAIMS[gate],
    capabilities,
    candidate: {
      rootDirLabel: path.basename(rootDir),
      before,
      after: captureCandidate(rootDir),
      commands,
      gitAvailable: before.gitAvailable,
    },
    environment: {
      platform: process.platform,
      node: process.version,
      npm: env.npm_config_user_agent ?? process.env.PI_SUPERAGENT_NPM ?? "unknown",
      home: resolved.isolation ? scrubPaths(resolved.isolation.resolvedHome) || null : null,
      databaseCreatedHere: capabilities.transport === "fixture" || Boolean(resolved.isolation?.mayWriteFeatureFlags),
    },
    isolation: {
      requestedHome: resolved.isolation ? scrubPaths(resolved.isolation.requestedHome) : "",
      resolvedHome: resolved.isolation ? scrubPaths(resolved.isolation.resolvedHome) : "",
      approvedRoot: scrubPaths(resolved.approvedRoot),
      ok: resolved.isolation ? resolved.isolation.ok : resolved.mode === "fixture-rehearsal",
      problems: (resolved.isolation?.problems ?? []).map((problem) => scrubPaths(problem)),
      existingDatabase: resolved.isolation?.existingDatabase ?? null,
      featureFlagsWritten: capabilities.transport === "fixture" ? true : Boolean(resolved.isolation?.mayWriteFeatureFlags),
    },
    repository: resolved.repository || null,
    projectId: resolved.mode === "real" ? resolved.projectId : resolved.mode === "fixture-rehearsal" ? REHEARSAL_PROJECT_ID : null,
    startedAt,
    completedAt: new Date().toISOString(),
    requiredInputs,
    missingInputs: resolved.mode === "absent" ? resolved.missing : [],
    notRunReason: outcome.notRunReason === null ? null : scrubPaths(outcome.notRunReason),
    pendingApproval: pendingActions.length > 0 ? {
      runId: vault.runId,
      instructions: "Approve exactly these Outbox actions through the Panel or /api/outbox/:id/approve, then resume with PI_SUPERAGENT_M3_RESUME_RUN_ID.",
      actions: pendingActions,
    } : null,
    checks,
    summary,
  });

  const seal = (outcome: OutcomeDecision): RunResult => {
    const status = outcome.status;
    // The process exit code is settled before sealing so the report itself never
    // carries a placeholder for the command it is meant to prove.
    const processExitCode = status === "FAIL" || (requirePass && status !== "PASS") ? 1 : 0;
    const original = commands[0]!;
    commands[0] = {
      argv: original.argv,
      startedAt: original.startedAt,
      exitCode: processExitCode,
      endedAt: new Date().toISOString(),
    };
    const report = buildReport(outcome);
    sealEvidence(vault, `${gate.toLowerCase()}-commands.json`, {
      runId: vault.runId,
      gate,
      commands,
      processExitCode,
      requirePass,
    }, scrubPaths);
    const sealed = sealEvidence(vault, `${gate.toLowerCase()}-m3-acceptance.json`, report, scrubPaths);
    if (pendingActions.length > 0) {
      sealEvidence(vault, `${gate.toLowerCase()}-pending-approval.json`, report.pendingApproval, scrubPaths);
    }
    return {
      report,
      evidencePath: sealed.evidencePath,
      sha256: sealed.sha256,
      runDir: vault.dir,
      exitCode: processExitCode,
    };
  };

  if (resolved.mode === "absent") {
    return seal(decideOutcome({
      gate,
      phase: resolved.phase,
      capabilities,
      failureReason: null,
      notRunReason: `Required inputs are missing or rejected: ${resolved.missing.join(" ")}`.slice(0, 1_800),
    }));
  }

  const runtime = await buildRuntime(gate, env, resolved, rootDir);
  let resumeArtifact: { actions: PendingActionRecord[] } | null = null;
  if (resolved.phase === "resume") {
    try {
      const prior = resolveRunVault({ evidenceRoot: evidenceRoot(env, rootDir), runId: resolved.resumeRunId! });
      resumeArtifact = readSealedEvidence<{ actions: PendingActionRecord[] }>(prior, `${gate.toLowerCase()}-pending-approval.json`);
    } catch (error) {
      notRunReason = `Resume could not load run ${resolved.resumeRunId}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (resolved.mode === "real" && runtime.projects.length === 0) {
    notRunReason = `No project is registered in ${env.PI_SUPERAGENT_M3_PROJECTS ?? "config/projects.yaml"}; provide PI_SUPERAGENT_M3_PROJECTS and PI_SUPERAGENT_M3_PROJECT_ID.`;
  } else if (resolved.mode === "real" && !runtime.projects.some((project) => project.id === resolved.projectId)) {
    notRunReason = `Project "${resolved.projectId}" is not registered in ${env.PI_SUPERAGENT_M3_PROJECTS ?? "config/projects.yaml"}.`;
  } else if (SEMANTIC_MODEL_GATES.includes(gate) && runtime.semantic.problem) {
    notRunReason = `S41/S42 need the Router model as the semantic level: ${runtime.semantic.problem}`;
  }

  const rehearsal = resolved.mode === "fixture-rehearsal";
  const ctx: GateContext = {
    gate,
    mode: rehearsal ? "fixture-rehearsal" : "real",
    phase: resolved.phase,
    store: runtime.store,
    repository: resolved.repository,
    projectId: runtime.projectId,
    issueNumber: resolved.issueNumber,
    pullRequestNumber: resolved.pullRequestNumber,
    runId: vault.runId,
    vault,
    source: runtime.source,
    processor: runtime.processor,
    dispatcher: runtime.dispatcher,
    reader: runtime.reader,
    fixture: runtime.fixture,
    injector: runtime.injector,
    evaluator: runtime.semantic.evaluator,
    databasePath: runtime.databasePath,
    responseLossCapability: rehearsal || resolved.responseLossProxyDeclared,
    approvedMessages: [],
    check(name, passed, detail = "") {
      checks.push({ name, passed, detail: detail.slice(0, 2_000) });
      if (!passed) failureReason = failureReason ?? name;
    },
    skip(name, reason) {
      checks.push({ name, passed: false, detail: `NOT_RUN: ${reason}`.slice(0, 2_000) });
      notRunReason = notRunReason ?? `${name}: ${reason}`;
    },
    summarize(key, value) {
      summary[key] = value;
    },
    notRun(reason) {
      notRunReason = notRunReason ?? reason;
    },
    sourceEvents: () => runtime.store.listSourceInboxEvents({
      sourceKind: "github",
      sourceInstanceId: resolved.repository,
      limit: 500,
    }),
    setFilter(filter) {
      runtime.store.db.prepare(`UPDATE source_runtime_settings SET filter_json=?, updated_at=?
        WHERE source_kind='github' AND source_instance_id=?`)
        .run(JSON.stringify({ targetProjectId: runtime.projectId, ...filter }), new Date().toISOString(), resolved.repository);
    },
    poll: () => runtime.source.poll(),
    evaluate: () => runtime.processor.processPending("github", resolved.repository),
    externalWrites: () => runtime.injector.transportKind === "fixture"
      ? (runtime.fixture?.writes ?? 0)
      : runtime.injector.realWritesObserved,
    recordPendingAction(record) {
      pendingActions.push(record);
    },
    resumedActions: resumeArtifact?.actions ?? [],
  };

  if (!notRunReason && rehearsal && ctx.fixture) seedRehearsalRepository(ctx.fixture, ctx.issueNumber);
  if (!notRunReason) {
    try {
      await M3_SCENARIOS[gate](ctx);
    } catch (error) {
      failureReason = error instanceof Error ? error.message : String(error);
      checks.push({
        name: "scenario completed without an unexpected error",
        passed: false,
        detail: (failureReason ?? "").slice(0, 2_000),
      });
    }
  }

  const audit = runtime.semantic.auditPath ? realAuditCount(runtime.semantic.auditPath) : null;
  const realResponses = runtime.injector.realResponsesReceived;
  capabilities = {
    transport: runtime.injector.transportKind,
    apiOrigin: safeOrigin(runtime.apiBaseUrl),
    approvedApiOrigin: safeOrigin(env.PI_SUPERAGENT_M3_APPROVED_API_ORIGIN ?? "https://api.github.com") ?? "https://api.github.com",
    apiOriginApproved: runtime.injector.transportKind === "github-api"
      && safeOrigin(runtime.apiBaseUrl) !== null
      && safeOrigin(runtime.apiBaseUrl) === (safeOrigin(env.PI_SUPERAGENT_M3_APPROVED_API_ORIGIN ?? "https://api.github.com") ?? "https://api.github.com"),
    productionApiOrigin: runtime.injector.transportKind === "github-api" && isPublicApiOrigin(safeOrigin(runtime.apiBaseUrl)),
    faultInjection: rehearsal
      ? "fixture-response-loss"
      : ctx.responseLossCapability
        ? "declared-proxy"
        : runtime.injector.injected.length > 0
          ? "client-side-only"
          : "none",
    semanticEvaluator: runtime.semantic.kind,
    realRequestsDispatched: runtime.injector.realRequestsDispatched,
    realResponsesReceived: realResponses,
    realWritesObserved: runtime.injector.realWritesObserved,
    fixtureRequests: runtime.injector.fixtureRequests,
    fixtureWrites: runtime.injector.fixtureWrites,
    semanticCompletions: runtime.semantic.evaluator.completions.length,
    semanticFailures: runtime.semantic.evaluator.failures.length,
    modelAuditRows: audit,
    realExternalSourceExecuted: runtime.injector.transportKind === "github-api" && realResponses > 0,
    realSemanticEvaluationExecuted: runtime.semantic.kind === "model:source-router"
      && runtime.semantic.evaluator.completions.length > 0
      && (audit?.succeeded ?? 0) > 0,
    responseLossCapability: ctx.responseLossCapability,
    humanApprovalObserved: ctx.approvedMessages.length > 0,
  };
  await runtime.semantic.close();

  runtime.store.close();
  if (rehearsal && env.PI_SUPERAGENT_M3_KEEP_WORKDIR !== "1") rmSync(runtime.home, { recursive: true, force: true });
  if (resolved.phase === "prepare" && WRITE_GATES.includes(gate)) {
    summary.resumeCommand = `PI_SUPERAGENT_M3_RESUME_RUN_ID=${vault.runId} npm run accept:m3:${gate.toLowerCase()}`;
  }
  const outcome = decideOutcome({
    gate,
    phase: resolved.phase,
    capabilities,
    failureReason,
    notRunReason,
  });
  return seal(outcome);
}

/** Reads the live repository into the SourceInbox and returns the ingested events. */
async function ingest(ctx: GateContext): Promise<SourceInboxEvent[]> {
  const summary = await ctx.poll();
  ctx.summarize("ingestPoll", summary);
  ctx.check("the ingest poll completed without stream errors", summary.errors.length === 0, JSON.stringify(summary.errors).slice(0, 900));
  const events = ctx.sourceEvents();
  if (events.length === 0) {
    ctx.notRun("The test repository produced no events inside the lookback window. Seed at least one Issue and one Pull Request carrying a review and a check run, then re-run.");
  }
  return events;
}

const S39_KINDS = ["issue", "pullRequest", "review", "checkRun"] as const;

function classifyEvent(event: SourceInboxEvent): (typeof S39_KINDS)[number] | null {
  if (event.eventType.startsWith("check_run.")) return "checkRun";
  if (event.eventType.startsWith("pull_request.review.")) return "review";
  if (event.eventType.startsWith("pull_request.")) return "pullRequest";
  if (event.eventType.startsWith("issue.")) return "issue";
  return null;
}

export interface ReplayOutcome {
  received: number;
  duplicate: number;
  newEventIds: string[];
  /**
   * Counts from a poll that was *forced* to re-fetch, by clearing the conditional cursors first. The old proof
   * credited dedupe when the ordinary second poll received nothing, which cannot observe deduplication at all:
   * with no re-delivery there is no duplicate to recognise. These two fields make the claim testable.
   * Note the poll summary counts differently from what the names suggest: "received" is the number of events
   * newly stored, "duplicate" is the number the source handed back that the inbox had already seen. So the
   * number of re-delivered events is the sum, and a healthy dedupe run shows duplicates === redelivered with
   * received === 0.
   */
  redelivered: number;
  redeliveryDuplicates: number;
}

export interface EventTypeProof {
  kind: (typeof S39_KINDS)[number];
  received: number;
  deduped: boolean;
  threadAttributionOk: boolean;
  detail: string;
}

/**
 * Verdict for the forced re-delivery, isolated so the baseline choice is testable. The real run on 2026-11-30
 * showed why that matters: the repository is live, so an event arrived during the *earlier* quiet-replay poll,
 * and charging that row to the re-delivery assertion made a correct dedupe implementation look broken. The
 * assertion is about the forced poll alone, so its baseline is the inbox as it stood immediately before it.
 * A row that the forced poll itself stores is still fatal, and so is a re-delivery that was not wholly
 * recognised as duplicates.
 */
export function redeliveryVerdict(input: {
  baselineIds: Iterable<string>;
  afterIds: Iterable<string>;
  fetched: number;
  duplicates: number;
  newlyStored: number;
}): { newRows: number; ok: boolean } {
  const baseline = new Set(input.baselineIds);
  const newRows = [...input.afterIds].filter((id) => !baseline.has(id)).length;
  const ok = input.fetched > 0 && input.duplicates === input.fetched && input.newlyStored === 0 && newRows === 0;
  return { newRows, ok };
}

/**
 * Pure S39 coverage decision: every family must be received, deduplicated on
 * replay, and attributed to the right Thread. Missing families are named so the
 * operator knows exactly what to seed; a partial set can never PASS.
 */
export function proveEventTypes(
  events: SourceInboxEvent[],
  repository: string,
  replay: ReplayOutcome,
): { proofs: EventTypeProof[]; missingKinds: string[]; complete: boolean } {
  const prThreadKeys = new Set(events
    .filter((event) => classifyEvent(event) === "pullRequest")
    .map((event) => event.externalThreadKey));
  const proofs: EventTypeProof[] = [];
  for (const kind of S39_KINDS) {
    const subset = events.filter((event) => classifyEvent(event) === kind);
    const threadOk = kind === "issue"
      ? subset.every((event) => /^issue:[1-9]\d*$/.test(event.externalThreadKey)
        && event.externalThreadKey === `issue:${event.metadata.issueNumber}`)
      : kind === "pullRequest"
        ? subset.every((event) => /^pull_request:[1-9]\d*$/.test(event.externalThreadKey)
          && event.externalThreadKey === `pull_request:${event.metadata.pullRequestNumber}`)
        : subset.every((event) => prThreadKeys.has(event.externalThreadKey)
          && event.externalThreadKey === `pull_request:${event.metadata.pullRequestNumber}`);
    proofs.push({
      kind,
      received: subset.length,
      // Dedupe is now proven by re-delivery, not by silence: the forced poll must have brought back at least
      // one event the inbox had already seen, every re-delivered event must have been recognised as a
      // duplicate, and the second pass must not have stored a single new row.
      deduped: subset.length > 0
        && replay.redelivered > 0 && replay.redeliveryDuplicates === replay.redelivered
        && replay.newEventIds.length === 0
        && new Set(subset.map((event) => event.dedupKey)).size === subset.length
        && subset.every((event) => event.sourceInstanceId === repository),
      threadAttributionOk: subset.length > 0 && threadOk,
      detail: `${subset.length} event(s); keys ${[...new Set(subset.map((event) => event.externalThreadKey))].slice(0, 4).join(",") || "none"}`,
    });
  }
  const missingKinds = proofs.filter((proof) => proof.received === 0).map((proof) => String(proof.kind));
  return {
    proofs,
    missingKinds,
    complete: missingKinds.length === 0 && proofs.every((proof) => proof.deduped && proof.threadAttributionOk),
  };
}

export interface OutcomeDecision {
  status: "PASS" | "FAIL" | "NOT_RUN";
  simulated: boolean;
  notRunReason: string | null;
}

/**
 * Pure status rule, so the honesty properties can be tested without a live
 * GitHub account: PASS needs an observed real transport, the Router model where
 * the gate claims it, and an observed human approval where the gate writes.
 */
export function decideOutcome(input: {
  gate: M3Gate;
  phase: RunPhase;
  capabilities: CapabilityReport;
  failureReason: string | null;
  notRunReason: string | null;
}): OutcomeDecision {
  const { gate, phase, capabilities } = input;
  const simulated = !capabilities.realExternalSourceExecuted
    || capabilities.transport !== "github-api"
    || (SEMANTIC_MODEL_GATES.includes(gate) && capabilities.semanticEvaluator === "deterministic-fixture");
  if (input.failureReason) return { status: "FAIL", simulated, notRunReason: null };

  const blockers: string[] = [];
  if (phase === "fixture") blockers.push("Fixture rehearsal only: simulated transport and a deterministic evaluator are not acceptance evidence.");
  if (!capabilities.realExternalSourceExecuted) blockers.push("No real GitHub request/response pair was observed during this run.");
  if (capabilities.transport === "github-api" && !capabilities.apiOriginApproved) {
    blockers.push(`Requests went to ${capabilities.apiOrigin ?? "an unknown origin"} instead of the approved live API origin ${capabilities.approvedApiOrigin}; a stand-in server cannot produce a real gate PASS.`);
  }
  if (capabilities.transport === "github-api" && !capabilities.productionApiOrigin) {
    blockers.push(`${capabilities.apiOrigin ?? "an unknown origin"} is not a public HTTPS API host; a loopback or private stand-in can never yield a real gate PASS.`);
  }
  if (SEMANTIC_MODEL_GATES.includes(gate) && !capabilities.realSemanticEvaluationExecuted) {
    blockers.push(capabilities.semanticEvaluator === "deterministic-fixture"
      ? "S41/S42 need the Router model as the semantic level; the deterministic fixture evaluator cannot satisfy them."
      : "No completed Router-model semantic evaluation with a non-simulated audit row was observed.");
  }
  if (gate === "S48" && !capabilities.responseLossCapability) {
    blockers.push("S48 needs a transport that can apply a write and then lose the response; that scenario was not available.");
  }
  if (WRITE_GATES.includes(gate) && phase !== "fixture") {
    if (phase !== "resume") blockers.push("Remote actions were prepared, not executed; a human must approve them first.");
    else if (!capabilities.humanApprovalObserved) blockers.push("No action carrying a human approval on the recorded bytes was observed.");
  }
  if (blockers.length > 0 || input.notRunReason) {
    return {
      status: "NOT_RUN",
      simulated,
      notRunReason: [input.notRunReason, ...blockers].filter((entry): entry is string => Boolean(entry)).join(" ").slice(0, 1_900),
    };
  }
  return { status: "PASS", simulated: false, notRunReason: null };
}

/**
 * Each of the four live event families must be proven separately: received,
 * deduplicated on replay, and attributed to the right external Thread. A missing
 * family is a NOT_RUN with the exact seeding step, never a partial PASS.
 */
const scenarioS39: GateScenario = async (ctx) => {
  const events = await ingest(ctx);
  if (events.length === 0) return;
  const beforeIds = new Set(events.map((event) => event.id));

  // The ordinary second poll is still observed, but only recorded: a live repository is not quiet, and an
  // assertion that requires silence measures GitHub rather than the product. Kept in the artifact so the old
  // and new exam can be compared, which is what the operator asked for.
  const quietReplay = await ctx.poll();
  ctx.summarize("legacyQuiescenceReplay", {
    received: quietReplay.received,
    duplicate: quietReplay.duplicate,
    newRows: ctx.sourceEvents().filter((event) => !beforeIds.has(event.id)).length,
    retiredBecause: "received === 0 credits dedupe without ever re-delivering an event, so the property was untested",
  });

  // Force a real re-delivery: drop each stream's conditional state so GitHub must answer 200 with the same
  // events instead of 304. This is the only way the dedupKey path can be exercised at all.
  const resetTargets = ctx.store.listSourceCursors("github", ctx.repository);
  for (const cursor of resetTargets) {
    ctx.store.setSourceCursor({ ...cursor, cursor: {} });
  }
  ctx.summarize("cursorsResetForRedelivery", resetTargets.map((cursor) => cursor.stream));
  // Baseline for the re-delivery assertion: the inbox as it stands immediately before the forced poll. The
  // quiet replay above may legitimately have ingested new activity from a live repository, and that row is
  // evidence about GitHub, not about deduplication of a re-delivery.
  const beforeRedelivery = new Set(ctx.sourceEvents().map((event) => event.id));
  const redelivered = await ctx.poll();
  const after = ctx.sourceEvents();
  const broughtBack = redelivered.received + redelivered.duplicate;
  const verdict = redeliveryVerdict({
    baselineIds: beforeRedelivery,
    afterIds: after.map((event) => event.id),
    fetched: broughtBack,
    duplicates: redelivered.duplicate,
    newlyStored: redelivered.received,
  });
  ctx.summarize("redeliveryBaselineRows", beforeRedelivery.size);
  ctx.summarize("redeliveryPoll", { ...redelivered, broughtBack });
  ctx.check("a forced re-delivery is recognised as duplicates, not stored again",
    verdict.ok,
    `brought back ${broughtBack}, duplicate ${redelivered.duplicate}, newly stored ${redelivered.received}, new rows ${verdict.newRows}`);
  ctx.check("no dedup key is stored twice after re-delivery",
    new Set(after.map((event) => event.dedupKey)).size === after.length,
    `${after.length} rows, ${new Set(after.map((event) => event.dedupKey)).size} distinct dedup keys`);
  const coverage = proveEventTypes(after, ctx.repository, {
    received: redelivered.received,
    duplicate: redelivered.duplicate,
    newEventIds: after.filter((event) => !beforeRedelivery.has(event.id)).map((event) => event.id),
    redelivered: broughtBack,
    redeliveryDuplicates: redelivered.duplicate,
  });
  ctx.summarize("eventTypeProofs", coverage.proofs);
  ctx.summarize("missingEventFamilies", coverage.missingKinds);
  if (coverage.missingKinds.length > 0) {
    ctx.notRun(`Missing live event families: ${coverage.missingKinds.join(", ")}. Seed the test repository with an Issue, an open Pull Request, at least one review on that Pull Request, and a check run on its head SHA, then re-run.`);
    return;
  }
  ctx.check("all four live event families were received", coverage.proofs.every((proof) => proof.received > 0),
    coverage.proofs.map((proof) => `${proof.kind}=${proof.received}`).join(","));
  ctx.check("each family is deduplicated on re-delivery", coverage.proofs.every((proof) => proof.deduped),
    `redelivered ${broughtBack}, duplicate ${redelivered.duplicate}, new rows ${verdict.newRows}`);
  ctx.check("each family is attributed to the expected external Thread", coverage.proofs.every((proof) => proof.threadAttributionOk),
    coverage.proofs.map((proof) => `${proof.kind}:${proof.threadAttributionOk}`).join(","));
  ctx.check("review and check-run events land on their Pull Request thread",
    coverage.proofs.filter((proof) => proof.kind === "review" || proof.kind === "checkRun")
      .every((proof) => proof.received > 0 && proof.threadAttributionOk),
    coverage.proofs.filter((proof) => proof.kind === "review" || proof.kind === "checkRun")
      .map((proof) => proof.detail).join(" | "));
  ctx.check("the four-family coverage decision is complete", coverage.complete, JSON.stringify(coverage.missingKinds));

  const cursors = ctx.store.listSourceCursors("github", ctx.repository);
  ctx.summarize("cursors", cursors.map((cursor) => ({ stream: cursor.stream, keys: Object.keys(cursor.cursor).sort() })));
  ctx.check("each stream persisted a conditional cursor",
    cursors.length > 0 && cursors.every((cursor) => typeof cursor.cursor.etag === "string" || typeof cursor.cursor.lastModified === "string"),
    `${cursors.length} cursors`);
  ctx.check("ingestion created no Tickets and no Outbox actions",
    ctx.store.listTasks().length === 0 && ctx.store.listOutboxMessages().length === 0,
    `tickets ${ctx.store.listTasks().length}, outbox ${ctx.store.listOutboxMessages().length}`);
  ctx.check("the Source issued only read requests", ctx.externalWrites() === 0, String(ctx.externalWrites()));
};

/** Locates an already delivered Ticket whose Thread is the live Issue. */
function liveThreadForIssue(ctx: GateContext): { ticketId: string; threadId: string; approvalHash: string } | null {
  const key = `issue:${ctx.issueNumber}`;
  const thread = ctx.store.findThreadByExternalKey("github", ctx.repository, key);
  if (!thread) return null;
  const task = ctx.store.getTask(thread.ticketId);
  if (!task.mandate || !task.contract || !task.approvalHash) return null;
  return { ticketId: task.id, threadId: thread.id, approvalHash: task.approvalHash };
}

/** Fixture-only ticket; a real run needs a genuinely delivered task first. */
function ticketForWrite(ctx: GateContext): { ticketId: string; threadId: string; approvalHash: string } | null {
  if (ctx.mode === "fixture-rehearsal") {
    const bound = bindDeliveredTicketToIssue(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, projectId: ctx.projectId,
    });
    return { ticketId: bound.ticketId, threadId: bound.threadId, approvalHash: bound.approvalHash };
  }
  return liveThreadForIssue(ctx);
}

function recordPending(ctx: GateContext, input: {
  message: OutboxMessage; ticketId: string; body: string; purpose: string; approvalInstruction: string;
}): void {
  ctx.recordPendingAction({
    messageId: input.message.id,
    ticketId: input.ticketId,
    sequence: input.message.sequence,
    actionKind: input.message.actionKind,
    payloadDigest: input.message.payloadDigest,
    targetDigest: input.message.targetDigest,
    reconciliationKey: input.message.reconciliationKey,
    idempotencyKey: input.message.idempotencyKey,
    body: input.body,
    purpose: input.purpose,
    approvalInstruction: input.approvalInstruction,
  });
}

interface ApprovalVerification {
  message: OutboxMessage | null;
  problem: string | null;
}

/** Verifies that a human, not this script, approved exactly the recorded bytes. */
function verifyHumanApproval(ctx: GateContext, record: PendingActionRecord): ApprovalVerification {
  let message: OutboxMessage;
  try {
    message = ctx.store.getOutboxMessage(record.messageId);
  } catch (error) {
    return { message: null, problem: `${record.messageId}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}` };
  }
  if (message.state === "PENDING") return { message, problem: `${record.messageId} is still PENDING; no approval was observed.` };
  if (message.state === "CANCELLED") return { message, problem: null };
  if (message.state !== "APPROVED" && message.state !== "SUCCEEDED") return { message, problem: `${record.messageId} is in state ${message.state}.` };
  if (message.payloadDigest !== record.payloadDigest) return { message, problem: `${record.messageId} payload digest changed after preparation.` };
  if (message.targetDigest !== record.targetDigest) return { message, problem: `${record.messageId} target digest changed after preparation.` };
  if (message.reconciliationKey !== record.reconciliationKey) return { message, problem: `${record.messageId} reconciliation key changed after preparation.` };
  if (message.approvedBy === "Fixture Precondition Administrator") {
    return { message, problem: `${record.messageId} was approved by the script pre-condition, which a real run must not do.` };
  }
  if (!message.exactApprovalHash) return { message, problem: `${record.messageId} has no exact approval hash.` };
  return { message, problem: null };
}

const ORDER_BODIES = ["S43 ordered action 1 of 3.", "S43 ordered action 2 of 3.", "S43 ordered action 3 of 3."];

const scenarioS43: GateScenario = async (ctx) => {
  if (!ctx.issueNumber) {
    ctx.notRun("PI_SUPERAGENT_M3_ISSUE_NUMBER must name an existing Issue in the test repository.");
    return;
  }
  const ticket = ticketForWrite(ctx);
  if (!ticket) {
    ctx.notRun(`Issue ${ctx.issueNumber} has no Ticket with an active Mandate in this acceptance home. Deliver one real GitHub task on that Issue first, then re-run.`);
    return;
  }

  if (ctx.mode === "fixture-rehearsal") {
    const messages = ORDER_BODIES.map((body, index) => fixtureApprove(ctx.store, prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId, body,
      idempotencyKey: `${ctx.runId}:ordered:${index}`,
    }), ticket.approvalHash));
    ctx.approvedMessages.push(...messages);
    await runOrderedDelivery(ctx, messages, ORDER_BODIES, ticket);
    await runCancellationProbe(ctx, ticket);
    return;
  }

  if (ctx.phase === "prepare") {
    const messages = ORDER_BODIES.map((body, index) => prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId, body,
      idempotencyKey: `${ctx.runId}:ordered:${index}`,
    }));
    messages.forEach((message, index) => recordPending(ctx, {
      message,
      ticketId: ticket.ticketId,
      body: ORDER_BODIES[index]!,
      purpose: "ordered-delivery",
      approvalInstruction: `Approve this comment exactly as recorded (sequence ${message.sequence}). The script cannot approve it.`,
    }));
    const cancelled = ctx.store.cancelOutboxMessage({
      id: prepareCommentMessage(ctx.store, {
        repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
        body: "S43 action that must never be delivered.",
        idempotencyKey: `${ctx.runId}:cancelled`,
      }).id,
      cancelledBy: "Acceptance Administrator",
      reason: "S43 cancellation probe: an unapproved, cancelled action must never execute.",
    });
    recordPending(ctx, {
      message: cancelled,
      ticketId: ticket.ticketId,
      body: "S43 action that must never be delivered.",
      purpose: "cancellation-probe",
      approvalInstruction: "Do not approve. This action must stay CANCELLED and the resume run asserts it cannot execute.",
    });
    ctx.summarize("prepared", { ordered: messages.length, cancelled: cancelled.id });
    ctx.notRun("Three ordered actions and one cancellation probe were prepared and hashed. A human must approve the three through the Panel/API, then resume with PI_SUPERAGENT_M3_RESUME_RUN_ID.");
    return;
  }

  const ordered = ctx.resumedActions.filter((record) => record.purpose === "ordered-delivery");
  const cancellation = ctx.resumedActions.find((record) => record.purpose === "cancellation-probe");
  if (ordered.length !== ORDER_BODIES.length || !cancellation) {
    ctx.notRun(`Resume needs ${ORDER_BODIES.length} ordered-delivery actions and one cancellation probe from the prepare run; found ${ordered.length} and ${cancellation ? 1 : 0}.`);
    return;
  }
  const messages: OutboxMessage[] = [];
  const problems: string[] = [];
  for (const record of ordered) {
    const verified = verifyHumanApproval(ctx, record);
    if (verified.problem) problems.push(verified.problem);
    if (verified.message && verified.message.state === "APPROVED") messages.push(verified.message);
  }
  ctx.summarize("resumeApproval", { ordered: ordered.length, approved: messages.length, problems });
  if (problems.length > 0) {
    ctx.notRun(`Not every ordered action carries a human approval with the recorded bytes: ${problems.join(" ")}`.slice(0, 1_900));
    return;
  }
  ctx.check("every ordered action was approved by a human against the exact recorded payload and target",
    messages.length === ORDER_BODIES.length, `${messages.length} approved`);
  ctx.approvedMessages.push(...messages);
  await runOrderedDelivery(ctx, messages, ORDER_BODIES, ticket);
  const cancelledNow = ctx.store.getOutboxMessage(cancellation.messageId);
  const afterCancel = await ctx.dispatcher.dispatch(cancellation.messageId);
  ctx.check("the cancellation probe stayed cancelled and could not execute",
    cancelledNow.state === "CANCELLED" && afterCancel.status === "ALREADY_SETTLED",
    `${cancelledNow.state}: ${afterCancel.status}`);
  ctx.check("cancellation caused no external write", ctx.externalWrites() === ORDER_BODIES.length, String(ctx.externalWrites()));
};

async function runOrderedDelivery(
  ctx: GateContext,
  messages: OutboxMessage[],
  bodies: string[],
  ticket: { ticketId: string; threadId: string; approvalHash: string },
): Promise<void> {
  ctx.summarize("sequences", messages.map((message) => ({ id: message.id, sequence: message.sequence })));
  const sessionKeys = new Set(messages.map((message) => message.sessionKey));
  ctx.check("ordered actions share one session and increase monotonically",
    sessionKeys.size === 1 && messages.every((message, index) => message.sequence === index + 1),
    messages.map((message) => message.sequence).join(","));
  const blocked = await rejection(() => ctx.dispatcher.dispatch(messages[messages.length - 1]!.id));
  ctx.check("a later action cannot overtake an unsettled earlier action", blocked.includes("session ordering"), blocked.slice(0, 400));
  ctx.check("nothing was delivered while the session was out of order", ctx.externalWrites() === 0, String(ctx.externalWrites()));

  const receipts: Array<{ sequence: number; externalId: string; bodyMatches: boolean; digestMatches: boolean }> = [];
  for (const message of messages) {
    const result = await ctx.dispatcher.dispatch(message.id);
    const externalId = String(result.message.receipt?.externalId ?? "");
    const remote = externalId ? await readRemoteComment(ctx, externalId) : null;
    receipts.push({
      sequence: message.sequence,
      externalId,
      bodyMatches: remote?.body === bodies[message.sequence - 1],
      digestMatches: String(result.message.receipt?.payloadDigest ?? "") === message.payloadDigest,
    });
  }
  ctx.summarize("receipts", receipts);
  ctx.check("each ordered action succeeded with a persisted receipt",
    receipts.every((item) => item.externalId.startsWith("comment:") && item.digestMatches), JSON.stringify(receipts).slice(0, 600));
  ctx.check("each receipt was read back from the live API and matches the approved body byte for byte",
    receipts.every((item) => item.bodyMatches), JSON.stringify(receipts.map((item) => item.bodyMatches)));
  ctx.check("actions landed in sequence order", ctx.externalWrites() === bodies.length, String(ctx.externalWrites()));
  const replay = await ctx.dispatcher.dispatch(messages[0]!.id);
  ctx.check("a settled action never executes twice",
    replay.status === "ALREADY_SETTLED" && ctx.externalWrites() === bodies.length,
    `${replay.status}, writes ${ctx.externalWrites()}`);
}

async function runCancellationProbe(
  ctx: GateContext,
  ticket: { ticketId: string; threadId: string; approvalHash: string },
): Promise<void> {
  const cancelled = ctx.store.cancelOutboxMessage({
    id: prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: "S43 action that must never be delivered.",
      idempotencyKey: `${ctx.runId}:cancelled`,
    }).id,
    cancelledBy: "Acceptance Administrator",
    reason: "S43 cancellation check",
  });
  const afterCancel = await ctx.dispatcher.dispatch(cancelled.id);
  ctx.check("a cancelled action cannot be dispatched", cancelled.state === "CANCELLED" && afterCancel.status === "ALREADY_SETTLED",
    `${cancelled.state}: ${afterCancel.status}`);
}

async function readRemoteComment(ctx: GateContext, externalId: string): Promise<{ body: string | null; issue_url?: string } | null> {
  const id = externalId.startsWith("comment:") ? externalId.slice("comment:".length) : externalId;
  const page = await ctx.reader.getPage<{ body: string | null; issue_url?: string }>({
    pathOrUrl: `/repos/${ctx.repository}/issues/comments/${id}`,
  });
  return page.status === 200 ? page.data : null;
}

const scenarioS41: GateScenario = async (ctx) => {
  if (!ctx.issueNumber && ctx.mode === "real") {
    ctx.notRun("PI_SUPERAGENT_M3_ISSUE_NUMBER must name an existing Issue before the filter is armed.");
    return;
  }
  // One live thread is subscribed to an approved Ticket so routing can be proven.
  let subscribed: { ticketId: string; threadId: string } | null = null;
  if (ctx.mode === "fixture-rehearsal") {
    const bound = bindDeliveredTicketToIssue(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, projectId: ctx.projectId,
    });
    subscribed = { ticketId: bound.ticketId, threadId: bound.threadId };
  } else {
    const live = liveThreadForIssue(ctx);
    if (!live) {
      ctx.notRun(`Issue ${ctx.issueNumber} has no Ticket with an active Mandate in this acceptance home. Deliver one real GitHub task on that Issue first so the subscription path can be observed.`);
      return;
    }
    subscribed = { ticketId: live.ticketId, threadId: live.threadId };
  }

  const deniedTypes = ["check_run.*", "pull_request.review.*"];
  ctx.setFilter({ deniedEventTypes: deniedTypes, minimumConfidence: 0.05 });
  const events = await ingest(ctx);
  if (events.length === 0) return;
  const observations = ctx.store.listSourceObservations(500);
  const denied = events.filter((event) => deniedTypes.some((pattern) => event.eventType.startsWith(pattern.slice(0, -1))));
  ctx.summarize("deniedEventTypes", deniedTypes);
  ctx.check("the program filter stopped every denied event type before the semantic evaluator ran",
    denied.length > 0 && denied.every((event) => {
      const row = observations.find((item) => item.sourceEventId === event.id);
      return row !== undefined && row.programDecision.ruleId === "event_type.denied"
        && !row.wouldAccept && !ctx.evaluator.completions.some((item) => item.sourceEventId === event.id);
    }),
    `${denied.length} denied of ${events.length}, ${ctx.evaluator.completions.length} semantic calls`);
  ctx.check("every live event was evaluated exactly once and persisted an audit row",
    observations.length === events.length && new Set(observations.map((item) => item.sourceEventId)).size === events.length,
    `${observations.length} observations for ${events.length} events`);
  ctx.check("each audit row records the deterministic program decision",
    observations.every((item) => item.programDecision.ruleId.length > 0 && item.programDecision.reason.length > 0),
    `${observations.filter((item) => item.programDecision.ruleId.length > 0).length}/${observations.length}`);
  ctx.check("each program-accepted event carries a semantic decision from the configured evaluator",
    observations.filter((item) => item.programDecision.accepted).every((item) =>
      item.semanticDecision !== null && item.semanticDecision.action.length > 0
      && typeof item.semanticDecision.confidence === "number" && item.semanticDecision.evaluator.length > 0),
    `${observations.filter((item) => item.programDecision.accepted && item.semanticDecision).length} accepted`);
  ctx.check("the semantic evaluator ran once per accepted event and never for a filtered one",
    ctx.evaluator.completions.length === new Set(ctx.evaluator.completions.map((item) => item.sourceEventId)).size
    && ctx.evaluator.completions.length === observations.filter((item) => item.programDecision.accepted).length,
    `${ctx.evaluator.completions.length} calls`);
  if (ctx.mode === "real") {
    ctx.check("the semantic level really was the Router model, not a deterministic stand-in",
      ctx.evaluator.kind === "model:source-router"
      && ctx.evaluator.completions.every((item) => item.evaluator === "model:source-router"),
      `${ctx.evaluator.kind}; evaluators ${[...new Set(ctx.evaluator.completions.map((item) => item.evaluator))].join(",")}`);
  }
  const subscriptionKey = `issue:${ctx.issueNumber}`;
  const subscriptionRows = observations.filter((item) => item.programDecision.targetThreadId === subscribed!.threadId);
  ctx.check("events on the subscribed external thread route to that Thread and its Ticket",
    subscriptionRows.length > 0
    && subscriptionRows.every((item) => item.targetTicketId === subscribed!.ticketId)
    && events.filter((event) => event.externalThreadKey === subscriptionKey).length === subscriptionRows.length,
    `${subscriptionRows.length} routed observation(s) on ${subscriptionKey}`);
  ctx.check("two-level filtering produced no auto actions and no Outbox actions",
    ctx.store.listSourceActions(500).length === 0 && ctx.store.listOutboxMessages().length === 0,
    `actions ${ctx.store.listSourceActions(500).length}, outbox ${ctx.store.listOutboxMessages().length}`);

  if (ctx.mode === "fixture-rehearsal") {
    ctx.setFilter({ minimumConfidence: 0.95 });
    ctx.fixture!.addIssue({
      number: ctx.issueNumber + 90,
      title: "S41 confidence floor probe",
      body: "A low-confidence candidate that must not be escalated.",
      updatedAt: new Date().toISOString(),
    });
    const probe = await ctx.poll();
    const held = ctx.store.listSourceObservations(500).filter((item) => item.proposedAction === "would_hold_low_confidence");
    ctx.summarize("confidenceFloorProbe", { ran: probe.received > 0, heldAtConfidenceFloor: held.length });
    if (probe.received > 0) {
      ctx.check("the semantic layer also rejects beneath the configured confidence floor",
        held.length > 0 && held.every((item) => !item.wouldAccept && item.semanticDecision !== null),
        `${held.length} held rows`);
    }
  } else {
    ctx.summarize("confidenceFloorProbe", {
      ran: false,
      unavailableReason: "The confidence floor needs a new live event; seed another Issue and re-run to exercise it.",
    });
  }
};

const scenarioS42: GateScenario = async (ctx) => {
  ctx.setFilter({ minimumConfidence: 0.05 });
  const events = await ingest(ctx);
  if (events.length === 0) return;
  const observations = ctx.store.listSourceObservations(500);
  ctx.check("observe mode recorded one observation per live event",
    observations.length === events.length, `${observations.length}/${events.length}`);
  ctx.check("observe mode created no Tickets", ctx.store.listTasks().length === 0, String(ctx.store.listTasks().length));
  ctx.check("observe mode recorded no auto actions", ctx.store.listSourceActions(500).length === 0,
    String(ctx.store.listSourceActions(500).length));
  ctx.check("observe mode produced no external writes", ctx.externalWrites() === 0, String(ctx.externalWrites()));

  const gate = ctx.store.checkSourceAutoRelease("github", ctx.repository, [...SOURCE_AUTO_REQUIRED_GATES]);
  ctx.summarize("releaseGateBeforeApproval", { allowed: gate.allowed, reasons: gate.reasons, missingGateIds: gate.missingGateIds });
  const rejected = await rejection(() => ctx.store.setSourceMode("github", ctx.repository, "auto"));
  ctx.check("auto is refused until a persistent release approval exists",
    !gate.allowed ? rejected.includes("release approval") : true, rejected.slice(0, 500));

  if (!gate.allowed) {
    if (ctx.mode === "real") {
      ctx.notRun(`The auto half of S42 needs a real source-auto release approval covering ${SOURCE_AUTO_REQUIRED_GATES.join(", ")}. Missing: ${gate.reasons.join(" ")} This script will not fabricate one.`);
      return;
    }
    ctx.store.recordReleaseApproval({
      id: `m3-rehearsal-${ctx.gate}`,
      scope: `source-auto:github:${ctx.repository}`,
      requiredGateIds: [...SOURCE_AUTO_REQUIRED_GATES],
      evidence: SOURCE_AUTO_REQUIRED_GATES.map((gateId) => ({
        gateId, evidencePath: "fixture://rehearsal-only", sha256: "f".repeat(64),
      })),
      approver: "Rehearsal Fixture",
      verifyFiles: false,
    });
    ctx.summarize("releaseApproval", {
      simulated: true,
      note: "Created only inside a fixture rehearsal. A real run needs a human approval over genuine PASS evidence.",
    });
  }

  ctx.store.setSourceMode("github", ctx.repository, "auto");
  const acted = await ctx.evaluate();
  ctx.summarize("autoPassAfterRelease", acted);
  const actions = ctx.store.listSourceActions(500);
  ctx.check("each previously observed event was acted on exactly once after auto release",
    actions.length === events.length && new Set(actions.map((item) => item.sourceEventId)).size === events.length
    && acted.errors.length === 0,
    `${actions.length} actions for ${events.length} events, ${acted.errors.length} routing errors`);
  ctx.check("every auto decision is a durable audited action with a recorded reason",
    actions.every((action) => action.mode === "auto" && action.action.length > 0 && action.rationale.length > 0
      && action.programDecision.ruleId.length > 0),
    actions.map((action) => action.action).join(","));
  const tickets = ctx.store.listTasks();
  ctx.check("auto only produced Tickets that await a human confirmation, with no Mandate",
    tickets.length > 0
    && tickets.every((task) => NON_EXECUTING_STATES.includes(task.state) && ctx.store.getTask(task.id).mandate === null),
    tickets.map((task) => `${task.id}:${task.state}`).join(","));
  ctx.check("auto produced no Outbox actions and no external writes",
    ctx.store.listOutboxMessages().length === 0 && ctx.externalWrites() === 0,
    `outbox ${ctx.store.listOutboxMessages().length}, writes ${ctx.externalWrites()}`);
  const observationCount = ctx.store.listSourceObservations(500).length;
  const replay = await ctx.evaluate();
  ctx.summarize("autoPassReplay", replay);
  ctx.check("replaying auto mode does not act twice",
    replay.acted === 0 && ctx.store.listSourceActions(500).length === actions.length, `acted ${replay.acted}`);
  ctx.check("observe audit rows are immutable", ctx.store.listSourceObservations(500).length === observationCount,
    `${observationCount} rows`);
};
const S44_DELIVER_BODY = "S44 exact approval: the only permitted remote mutation.";

const scenarioS44: GateScenario = async (ctx) => {
  if (!ctx.issueNumber) {
    ctx.notRun("PI_SUPERAGENT_M3_ISSUE_NUMBER must name an existing Issue in the test repository.");
    return;
  }
  const ticket = ticketForWrite(ctx);
  if (!ticket) {
    ctx.notRun(`Issue ${ctx.issueNumber} has no Ticket with an active Mandate in this acceptance home. Deliver one real GitHub task on that Issue first, then re-run.`);
    return;
  }

  if (ctx.mode === "fixture-rehearsal") {
    const pending = prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId, body: S44_DELIVER_BODY,
      idempotencyKey: `${ctx.runId}:unapproved`,
    });
    const early = await rejection(() => ctx.dispatcher.dispatch(pending.id));
    ctx.check("an unapproved action cannot be dispatched", early.includes("exact approval"), early.slice(0, 300));
    const wrongDigest = await rejection(() => ctx.store.approveOutboxMessage({
      id: pending.id, payloadDigest: "0".repeat(64), approvalHash: ticket.approvalHash,
      approvedBy: "Fixture Precondition Administrator", expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }));
    ctx.check("approval is refused when the payload digest does not match", wrongDigest.includes("payload digest"), wrongDigest.slice(0, 300));
    const wrongMandate = await rejection(() => ctx.store.approveOutboxMessage({
      id: pending.id, payloadDigest: pending.payloadDigest, approvalHash: "9".repeat(64),
      approvedBy: "Fixture Precondition Administrator", expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }));
    ctx.check("approval is refused when it does not bind the active Mandate hash", wrongMandate.includes("Mandate"), wrongMandate.slice(0, 300));
    ctx.store.cancelOutboxMessage({ id: pending.id, cancelledBy: "Fixture Precondition Administrator", reason: "S44 fixture: negative approval probes complete." });

    const shortLived = fixtureApprove(ctx.store, prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: "S44 short-lived approval probe.", idempotencyKey: `${ctx.runId}:expiry`,
    }), ticket.approvalHash, 40);
    await new Promise((resolve) => setTimeout(resolve, 90));
    const expired = await rejection(() => ctx.dispatcher.dispatch(shortLived.id));
    ctx.check("dispatch is refused once the exact approval expires", expired.toLowerCase().includes("expired"), expired.slice(0, 300));
    ctx.store.cancelOutboxMessage({ id: shortLived.id, cancelledBy: "Fixture Precondition Administrator", reason: "S44 expiry probe complete." });

    const tampered = fixtureApprove(ctx.store, prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: "S44 pre-tamper action.", idempotencyKey: `${ctx.runId}:tamper`,
    }), ticket.approvalHash);
    ctx.store.db.prepare("UPDATE outbox_messages SET payload_json=? WHERE id=?")
      .run(JSON.stringify({ body: "S44 silently rewritten payload." }), tampered.id);
    const tamperRejection = await rejection(() => ctx.dispatcher.dispatch(tampered.id));
    ctx.check("a payload that no longer matches its approved digest cannot execute",
      tamperRejection.includes("digest"), tamperRejection.slice(0, 300));
    ctx.store.cancelOutboxMessage({ id: tampered.id, cancelledBy: "Fixture Precondition Administrator", reason: "S44 tamper probe complete." });

    const approved = fixtureApprove(ctx.store, prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: S44_DELIVER_BODY, idempotencyKey: `${ctx.runId}:deliver`,
    }), ticket.approvalHash);
    ctx.approvedMessages.push(approved);
    await deliverExactProbe(ctx, approved, S44_DELIVER_BODY, ticket);
    return;
  }

  if (ctx.phase === "prepare") {
    const deliver = prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: S44_DELIVER_BODY, idempotencyKey: `${ctx.runId}:deliver`,
    });
    recordPending(ctx, {
      message: deliver, ticketId: ticket.ticketId, body: S44_DELIVER_BODY, purpose: "deliver",
      approvalInstruction: "Approve this comment exactly as recorded, with a normal expiry. It is the only action this resume will deliver.",
    });
    const tamper = prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: "S44 tamper probe: approve, then the script rewrites the stored bytes and expects refusal.",
      idempotencyKey: `${ctx.runId}:tamper`,
    });
    recordPending(ctx, {
      message: tamper, ticketId: ticket.ticketId, body: "S44 tamper probe: approve, then the script rewrites the stored bytes and expects refusal.",
      purpose: "tamper-probe",
      approvalInstruction: "Approve exactly as recorded. Do NOT expect delivery: the resume run rewrites the stored payload to prove any byte change requires re-approval.",
    });
    const expiry = prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: "S44 expiry probe: approve with an expiry of 60 seconds or less.",
      idempotencyKey: `${ctx.runId}:expiry`,
    });
    recordPending(ctx, {
      message: expiry, ticketId: ticket.ticketId, body: "S44 expiry probe: approve with an expiry of 60 seconds or less.",
      purpose: "expiry-probe",
      approvalInstruction: "Approve with expiresAt at most 60 seconds ahead so the resume run can prove an expired approval cannot execute.",
    });
    ctx.summarize("prepared", { deliver: deliver.id, tamperProbe: tamper.id, expiryProbe: expiry.id });
    ctx.notRun("Three approved-byte probes were prepared and hashed. A human must approve them through the Panel/API as instructed, then resume with PI_SUPERAGENT_M3_RESUME_RUN_ID.");
    return;
  }

  const deliverRecord = ctx.resumedActions.find((record) => record.purpose === "deliver");
  const tamperRecord = ctx.resumedActions.find((record) => record.purpose === "tamper-probe");
  const expiryRecord = ctx.resumedActions.find((record) => record.purpose === "expiry-probe");
  if (!deliverRecord || !tamperRecord || !expiryRecord) {
    ctx.notRun("Resume needs the deliver, tamper-probe and expiry-probe actions from the prepare run.");
    return;
  }
  for (const [label, record] of [["tamper", tamperRecord], ["expiry", expiryRecord]] as const) {
    const verified = verifyHumanApproval(ctx, record);
    ctx.summarize(`approvalProbe:${label}`, { state: verified.message?.state ?? "missing", problem: verified.problem });
    if (verified.problem) {
      ctx.notRun(`The ${label} probe needs a human approval on the recorded bytes first: ${verified.problem}`);
      return;
    }
  }
  const expiredProbe = await rejection(() => ctx.dispatcher.dispatch(expiryRecord.messageId));
  ctx.check("dispatch is refused once the human-approved expiry has passed",
    expiredProbe.toLowerCase().includes("expired"), expiredProbe.slice(0, 300) || "no refusal raised");

  ctx.store.db.prepare("UPDATE outbox_messages SET payload_json=? WHERE id=?")
    .run(JSON.stringify({ body: "S44 silently rewritten payload after approval." }), tamperRecord.messageId);
  const tamperRejection = await rejection(() => ctx.dispatcher.dispatch(tamperRecord.messageId));
  ctx.check("a payload that no longer matches its approved digest cannot execute",
    tamperRejection.includes("digest"), tamperRejection.slice(0, 300) || "no refusal raised");
  ctx.check("the tamper probe produced no external write", ctx.externalWrites() === 0, String(ctx.externalWrites()));

  const deliverVerified = verifyHumanApproval(ctx, deliverRecord);
  if (deliverVerified.problem || !deliverVerified.message) {
    ctx.notRun(`The deliver action needs a human approval on the recorded bytes: ${deliverVerified.problem ?? "unreadable"}`);
    return;
  }
  ctx.check("the human approval binds the exact recorded payload, target and Mandate",
    deliverVerified.message.exactApprovalHash === sha256(canonicalJson({
      messageId: deliverVerified.message.id,
      payloadDigest: deliverVerified.message.payloadDigest,
      targetDigest: deliverVerified.message.targetDigest,
      reconciliationKey: deliverVerified.message.reconciliationKey,
      mandateApprovalHash: deliverVerified.message.approvalHash,
      approvedBy: deliverVerified.message.approvedBy,
      expiresAt: deliverVerified.message.expiresAt,
    })), `exact approval hash recomputed from ${deliverVerified.message.approvedBy}`);
  ctx.approvedMessages.push(deliverVerified.message);
  await deliverExactProbe(ctx, deliverVerified.message, deliverRecord.body, ticket);
};

async function deliverExactProbe(
  ctx: GateContext,
  message: OutboxMessage,
  body: string,
  ticket: { ticketId: string; threadId: string; approvalHash: string },
): Promise<void> {
  const result = await ctx.dispatcher.dispatch(message.id);
  const externalId = String(result.message.receipt?.externalId ?? "");
  const remote = externalId ? await readRemoteComment(ctx, externalId) : null;
  ctx.summarize("delivered", { id: message.id, externalId, target: message.target, state: result.message.state });
  ctx.check("one action executed under its exact approval", result.status === "SUCCEEDED" && result.message.state === "SUCCEEDED",
    `${result.status} / ${result.message.state}`);
  ctx.check("the live GitHub object matches the approved bytes and target",
    remote !== null && remote.body === body && String(remote.issue_url ?? "").endsWith(`/issues/${ctx.issueNumber}`),
    JSON.stringify(remote).slice(0, 400));
  ctx.check("exactly one external write was made", ctx.externalWrites() === 1, String(ctx.externalWrites()));
}

const S48_LOST_BODY = "S48 action whose response was lost after the write landed.";

function cursorState(ctx: GateContext): string {
  return JSON.stringify(ctx.store.listSourceCursors("github", ctx.repository)
    .map((cursor) => ({ stream: cursor.stream, cursor: cursor.cursor }))
    .sort((left, right) => left.stream.localeCompare(right.stream)));
}

/** A delivered Pull Request Task whose Thread the follow-up loop can attach to. */
function livePullRequestParent(ctx: GateContext): { ticketId: string; threadId: string } | null {
  const thread = ctx.store.findThreadByExternalKey("github", ctx.repository, `pull_request:${ctx.pullRequestNumber}`);
  if (!thread) return null;
  const task = ctx.store.getTask(thread.ticketId);
  const report = ctx.store.getReviewReport(task.id);
  if (!task.mandate || !task.contract || report?.overall !== "PASS") return null;
  return { ticketId: task.id, threadId: thread.id };
}

const scenarioS48: GateScenario = async (ctx) => {
  const events = await ingest(ctx);
  if (events.length === 0) return;
  const snapshot = cursorState(ctx);
  const eventIds = new Set(ctx.sourceEvents().map((event) => event.id));

  ctx.injector.add({ method: "GET", pathIncludes: "/issues", pathEndsWith: "/issues", status: 429, times: 1 });
  ctx.injector.add({ method: "GET", pathIncludes: "/reviews", pathEndsWith: "/reviews", transportFailure: true, times: 1 });
  ctx.injector.add({ method: "GET", pathIncludes: "/check-runs", status: 500, times: 1 });
  const interrupted = await ctx.poll();
  ctx.summarize("interruptedPoll", { errors: interrupted.errors, injection: ctx.injector.transportKind });
  ctx.check("rate limit, server error and transport loss are each classified as Source errors",
    interrupted.errors.length >= 3
    && interrupted.errors.some((error) => error.kind === "rate_limit")
    && interrupted.errors.some((error) => error.kind === "transient"),
    JSON.stringify(interrupted.errors.map((error) => `${error.kind}:${error.message.slice(0, 60)}`)).slice(0, 900));
  ctx.check("a failed poll never advances a cursor", cursorState(ctx) === snapshot, "cursor set compared");
  ctx.check("a failed poll never ingests a partial duplicate stream",
    new Set(ctx.sourceEvents().map((event) => event.id)).size === eventIds.size, `${eventIds.size} events`);

  ctx.injector.clear();
  const recovered = await ctx.poll();
  const recoveredEvents = ctx.sourceEvents();
  ctx.summarize("recoveredPoll", recovered);
  ctx.check("recovery completes the interrupted reads without duplicating events",
    recovered.received === recoveredEvents.length - eventIds.size
    && new Set(recoveredEvents.map((event) => event.dedupKey)).size === recoveredEvents.length,
    `${recovered.received} new of ${recoveredEvents.length} total`);

  const reopened = new Store(ctx.databasePath);
  const durableCursors = JSON.stringify(reopened.listSourceCursors("github", ctx.repository)
    .map((cursor) => ({ stream: cursor.stream, cursor: cursor.cursor }))
    .sort((left, right) => left.stream.localeCompare(right.stream)));
  const durableEvents = reopened.listSourceInboxEvents({ sourceKind: "github", sourceInstanceId: ctx.repository, limit: 500 }).length;
  reopened.close();
  ctx.check("cursors and events survive a ControlPlane restart",
    durableEvents === recoveredEvents.length && JSON.parse(durableCursors).length > 0
    && durableCursors === cursorState(ctx),
    `${durableEvents} events after reopen`);

  // ---- lost-response reconciliation ------------------------------------------------
  if (!ctx.responseLossCapability) {
    ctx.skip("lost-response reconciliation without a second write",
      "This transport cannot apply a write and then lose its response. Point PI_SUPERAGENT_M3_API_BASE_URL at a proxy that can and set PI_SUPERAGENT_M3_RESPONSE_LOSS_PROXY=CONFIRMED_PROXY; a receipt GET failure is not this scenario.");
  } else if (ctx.mode === "fixture-rehearsal") {
    const ticket = ticketForWrite(ctx);
    if (!ticket) {
      ctx.notRun("Fixture lost-response probe could not bind a delivered Ticket.");
      return;
    }
    const message = fixtureApprove(ctx.store, prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: S48_LOST_BODY, idempotencyKey: `${ctx.runId}:lost-response`,
    }), ticket.approvalHash);
    ctx.approvedMessages.push(message);
    ctx.fixture!.fault({ method: "POST", pathIncludes: "/comments", status: 502, appliesWrite: true });
    const outcome = await ctx.dispatcher.dispatch(message.id);
    ctx.summarize("lostResponse", { status: outcome.status, state: outcome.message.state, reason: outcome.reason ?? null });
    ctx.check("the write landed remotely before the response was lost",
      ctx.fixture!.deliveredComments.length === 1 && ctx.injector.requestsMatching("/comments", "POST") === 1,
      `comments ${ctx.fixture!.deliveredComments.length}, POSTs ${ctx.injector.requestsMatching("/comments", "POST")}`);
    ctx.check("reconciliation resolves the lost response to one verified receipt without a second write",
      outcome.message.state === "SUCCEEDED" && ctx.injector.requestsMatching("/comments", "POST") === 1,
      `${outcome.status}; POSTs ${ctx.injector.requestsMatching("/comments", "POST")}`);
  } else if (ctx.phase === "prepare") {
    const ticket = ticketForWrite(ctx);
    if (!ticket) {
      ctx.notRun(`Issue ${ctx.issueNumber} has no delivered Ticket in this acceptance home; deliver one real GitHub task first.`);
      return;
    }
    const message = prepareCommentMessage(ctx.store, {
      repository: ctx.repository, issueNumber: ctx.issueNumber, ticketId: ticket.ticketId,
      body: S48_LOST_BODY, idempotencyKey: `${ctx.runId}:lost-response`,
    });
    recordPending(ctx, {
      message, ticketId: ticket.ticketId, body: S48_LOST_BODY, purpose: "lost-response-probe",
      approvalInstruction: "Approve exactly as recorded. The resume run drops the client-side response after the proxy applied the write, then proves reconciliation does not re-send.",
    });
    ctx.notRun("The lost-response probe was prepared and hashed. Approve it through the Panel/API, then resume with PI_SUPERAGENT_M3_RESUME_RUN_ID.");
    return;
  } else {
    const record = ctx.resumedActions.find((item) => item.purpose === "lost-response-probe");
    if (!record) {
      ctx.notRun("Resume needs the lost-response-probe action from the prepare run.");
      return;
    }
    const verified = verifyHumanApproval(ctx, record);
    if (verified.problem || !verified.message) {
      ctx.notRun(`The lost-response probe needs a human approval on the recorded bytes: ${verified.problem ?? "unreadable"}`);
      return;
    }
    ctx.approvedMessages.push(verified.message);
    ctx.injector.add({ method: "POST", pathIncludes: "/comments", transportFailure: true, times: 1 });
    const outcome = await ctx.dispatcher.dispatch(verified.message.id);
    const posts = ctx.injector.requestsMatching("/comments", "POST");
    ctx.summarize("lostResponse", { status: outcome.status, state: outcome.message.state, posts, injected: ctx.injector.injected });
    ctx.check("the proxy applied the write while the client lost the response", posts === 1 && ctx.injector.injected.length > 0,
      `POST attempts ${posts}, injected ${ctx.injector.injected.join(",")}`);
    ctx.check("reconciliation found exactly one matching remote action and never re-sent it",
      outcome.message.state === "SUCCEEDED" && posts === 1,
      `${outcome.status}; POST attempts ${posts}`);
  }

  // ---- Pull Request follow-up closed loop ------------------------------------------
  const prThreadKey = `pull_request:${ctx.pullRequestNumber}`;
  const reviewEvents = ctx.sourceEvents().filter((event) =>
    (event.eventType.startsWith("pull_request.review.") || event.eventType.startsWith("check_run."))
    && event.externalThreadKey === prThreadKey);
  const gate = ctx.store.checkSourceAutoRelease("github", ctx.repository, [...SOURCE_AUTO_REQUIRED_GATES]);
  if (!gate.allowed) {
    if (ctx.mode === "real") {
      ctx.skip("Pull Request follow-up closed loop",
        `auto needs a real source-auto release approval over ${SOURCE_AUTO_REQUIRED_GATES.join(", ")}: ${gate.reasons.join(" ")}`);
      return;
    }
    ctx.store.recordReleaseApproval({
      id: `m3-rehearsal-${ctx.gate}`,
      scope: `source-auto:github:${ctx.repository}`,
      requiredGateIds: [...SOURCE_AUTO_REQUIRED_GATES],
      evidence: SOURCE_AUTO_REQUIRED_GATES.map((gateId) => ({
        gateId, evidencePath: "fixture://rehearsal-only", sha256: "f".repeat(64),
      })),
      approver: "Rehearsal Fixture",
      verifyFiles: false,
    });
  }

  let parent = ctx.mode === "fixture-rehearsal" ? null : livePullRequestParent(ctx);
  if (!parent && ctx.mode === "fixture-rehearsal") {
    const bound = bindDeliveredTicketToThread(ctx.store, {
      repository: ctx.repository, threadKey: `pull_request:${ctx.pullRequestNumber}`, projectId: ctx.projectId,
    });
    parent = { ticketId: bound.ticketId, threadId: bound.threadId };
  }
  if (!parent) {
    ctx.skip("Pull Request follow-up closed loop",
      `Pull Request ${ctx.pullRequestNumber} has no delivered Ticket with a passing Reviewer report on this ControlPlane. Deliver one real task on that PR, seed at least two reviews, then re-run.`);
    return;
  }
  if (reviewEvents.length < 2) {
    ctx.skip("Pull Request follow-up closed loop",
      `Only ${reviewEvents.length} review or check-run event(s) were received on ${prThreadKey}; the loop needs at least two distinct events on one Pull Request.`);
    return;
  }

  ctx.store.setSourceMode("github", ctx.repository, "auto");
  const tasksBefore = ctx.store.listTasks().length;
  const linksBefore = ctx.store.listFollowUpLinks(parent.ticketId).length;
  const firstRound = await ctx.evaluate();
  ctx.summarize("followUpAutoPass", firstRound);
  const links = ctx.store.listFollowUpLinks(parent.ticketId);
  const distinctFollowUpTickets = new Set(links.map((link) => link.followUpTicketId));
  ctx.check("the production routing path created exactly one Follow-up Ticket from the live review events",
    firstRound.createdFollowUpTickets === 1 && distinctFollowUpTickets.size === 1
    && links.length === linksBefore + reviewEvents.length,
    `created ${firstRound.createdFollowUpTickets}, distinct tickets ${distinctFollowUpTickets.size}, links ${links.length}`);
  const followUpId = links[0]?.followUpTicketId ?? null;
  if (!followUpId) {
    ctx.notRun("No Follow-up Ticket was created, so the closed loop cannot be verified.");
    return;
  }
  const followUp = ctx.store.getTask(followUpId);
  ctx.check("the Follow-up inherits the parent scope but has no Mandate, awaiting a human confirmation",
    NON_EXECUTING_STATES.includes(followUp.state) && followUp.mandate === null && followUp.proposal !== null,
    `${followUp.state}; proposal ${followUp.proposal ? "inherited" : "missing"}`);
  ctx.check("the Follow-up is owned by the original Pull Request Thread and parent Ticket",
    ctx.store.findThreadByExternalKey("github", ctx.repository, prThreadKey)?.id === parent.threadId
    && links.every((link) => link.externalThreadKey === prThreadKey && link.parentTicketId === parent.ticketId)
    && new Set(links.map((link) => link.externalEventId)).size === links.length,
    `${links.length} link(s) on ${prThreadKey}`);

  const actionsBeforeReplay = ctx.store.listSourceActions(500).length;
  const tasksBeforeReplay = ctx.store.listTasks().length;
  const replay = await ctx.evaluate();
  ctx.check("replaying the same live events creates no duplicate Follow-up, Ticket, or action",
    replay.createdFollowUpTickets === 0 && replay.acted === 0
    && ctx.store.listFollowUpLinks(parent.ticketId).length === links.length
    && ctx.store.listTasks().length === tasksBeforeReplay && tasksBeforeReplay > tasksBefore
    && ctx.store.listSourceActions(500).length === actionsBeforeReplay,
    `created ${replay.createdFollowUpTickets}, acted ${replay.acted}, tasks ${ctx.store.listTasks().length}`);

  const appended = ctx.store.listInputs({ ticketId: followUpId });
  const parentInputs = ctx.store.listInputs({ ticketId: parent.ticketId });
  ctx.check("later review feedback appended Input to the active Follow-up instead of opening a second one",
    // One Input per live follow-up event: the creating event plus every later append.
    appended.length === reviewEvents.length && distinctFollowUpTickets.size === 1
    && links.every((link) => link.followUpTicketId === followUpId),
    `inputs ${appended.length}, appended ${firstRound.deliveredFollowUps}, for ${reviewEvents.length} follow-up events`);
  ctx.check("feedback that belongs to the delivered parent stays on the parent Ticket",
    parentInputs.length >= 1 && ctx.store.getTask(parent.ticketId).state !== "DRAFT",
    `${parentInputs.length} Input(s) on ${parent.ticketId}, state ${ctx.store.getTask(parent.ticketId).state}`);

  ctx.store.updateTask(followUpId, { state: "DELIVERED" });
  const revived = await rejection(() => ctx.store.receiveFollowUp({
    ticketId: followUpId,
    body: "A terminal Follow-up must never be revived.",
    actor: "github:acceptance",
    dedupKey: `${ctx.runId}:terminal-revival`,
  }));
  ctx.check("a terminal Follow-up Ticket refuses new Input instead of reviving it",
    revived.includes("terminal Ticket state"), revived.slice(0, 300) || "no refusal raised");
};

export const M3_SCENARIOS: Record<M3Gate, GateScenario> = {
  S39: scenarioS39,
  S41: scenarioS41,
  S42: scenarioS42,
  S43: scenarioS43,
  S44: scenarioS44,
  S48: scenarioS48,
};
