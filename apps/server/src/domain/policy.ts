import type {
  ModelBinding,
  ModelRole,
  CommandTemplate,
  ProjectPolicy,
  TaskContract,
  TaskProposal,
} from "@superagent/contracts";
import { isAbsolute, relative, resolve } from "node:path";
import { canonicalJson } from "@superagent/contracts";

/**
 * The model a contract is bound to when its project policy does not name one. This used to be an inline
 * literal in compileContract while the broker independently picked a model from PI_SUPERAGENT_MODEL, so a
 * deployment that hot-swapped an exhausted upstream produced contracts naming a model no call ever used -
 * and the scheduler's own guard rejected any harness that tried to record the truth.
 */
export const DEFAULT_UPSTREAM_MODEL: ModelBinding = { provider: "upstream", name: "deepseek-v4.1-flash" };

/**
 * The single declaration of what the budget fence is.
 *
 * Before this, the same numbers were written separately in `store.ts` (twice), `remote/fencing.ts`,
 * `app.ts` (twice), `config.ts` and here, and `store.ts` imported nothing from this module. That meant the
 * file which declares policy was not the file that enforces it: editing this one would not move the fence.
 * It is now the only place a limit is stated, the enforcement sites import it, and a test suite proves the
 * coupling rather than trusting it.
 *
 * Frozen on purpose. An adjustable budget reachable from module scope would be a negotiation surface, and
 * the fence is not supposed to be negotiable at runtime; changing a limit is a source edit with a review.
 */
/** The roles the token fence knows about. */
export type BudgetRole = "Router" | "Worker" | "Reviewer";

/**
 * The type is numbers on purpose. The *value* below is the single declaration, and it is frozen so nothing
 * can negotiate it at runtime; a literal numeric type would have been yet another copy of the same numbers,
 * which is the thing this module is meant to stop.
 */
export interface BudgetPolicy {
  readonly tokenLimit: number;
  readonly roleReservations: Readonly<Record<BudgetRole, number>>;
  readonly activeMinutesCap: number;
  readonly repairRoundsCap: number;
  readonly commandTimeoutMinMs: number;
  readonly commandTimeoutMaxMs: number;
  readonly maxQueued: number;
}

export const BUDGET_POLICY: BudgetPolicy = Object.freeze({
  tokenLimit: 200_000,
  roleReservations: Object.freeze({ Router: 20_000, Worker: 150_000, Reviewer: 30_000 }),
  activeMinutesCap: 30,
  repairRoundsCap: 5,
  commandTimeoutMinMs: 1_000,
  commandTimeoutMaxMs: 300_000,
  maxQueued: 3,
});

/** Roles the fence knows about; an unknown role fails closed rather than falling back to a default. */
export const BUDGET_ROLES: readonly BudgetRole[] = ["Router", "Worker", "Reviewer"];

export function roleTokenLimit(role: BudgetRole, policy: BudgetPolicy = BUDGET_POLICY): number {
  const limit = policy.roleReservations[role];
  if (limit === undefined) throw new PolicyError([`No token limit is declared for role ${String(role)}.`]);
  return limit;
}

export interface ReserveFenceInput {
  /** Recorded usage plus outstanding reservations, all roles. */
  readonly total: number;
  /** Recorded usage plus outstanding reservations, this role only. */
  readonly roleTotal: number;
  readonly amount: number;
}

export interface FenceDecision {
  readonly admit: boolean;
  readonly reason: "ADMIT" | "TOKEN_CEILING" | "ROLE_CEILING" | "NO_PRODUCTION_WRITE";
  readonly ceiling: number;
}

/**
 * Whether a reservation may be made. The comparison is `>`, kept exactly as the two copies it replaces had
 * it: an amount that lands precisely on the ceiling is admitted, one step past it is not.
 */
export function reserveTokenDecision(
  input: ReserveFenceInput,
  role: BudgetRole,
  policy: BudgetPolicy = BUDGET_POLICY,
): FenceDecision {
  const roleCeiling = roleTokenLimit(role, policy);
  if (input.total + input.amount > policy.tokenLimit) return { admit: false, reason: "TOKEN_CEILING", ceiling: policy.tokenLimit };
  if (input.roleTotal + input.amount > roleCeiling) return { admit: false, reason: "ROLE_CEILING", ceiling: roleCeiling };
  return { admit: true, reason: "ADMIT", ceiling: roleCeiling };
}

/**
 * Whether the fence has already been crossed by recorded usage. The comparison is `>=`, again unchanged from
 * the copies it replaces, so reaching the ceiling exhausts the budget even though the reservation that
 * reached it was admitted.
 */
export function settleTokenDecision(
  input: { readonly total: number; readonly roleTotal: number },
  role: BudgetRole,
  policy: BudgetPolicy = BUDGET_POLICY,
): FenceDecision {
  const roleCeiling = roleTokenLimit(role, policy);
  if (input.total >= policy.tokenLimit) return { admit: false, reason: "TOKEN_CEILING", ceiling: policy.tokenLimit };
  if (input.roleTotal >= roleCeiling) return { admit: false, reason: "ROLE_CEILING", ceiling: roleCeiling };
  return { admit: true, reason: "ADMIT", ceiling: roleCeiling };
}

/**
 * The text a token refusal carries. The bare code stayed, because four test sites and the ledger assert on it,
 * but a code alone let a caller write a reason it had not measured: a run refused on a 30,000 token per-role
 * ceiling was reported as exceeding the 200,000 token Mandate, which sends a reader to the wrong number. The
 * reason and the figures behind it are now part of the message, and `tokenRefusalReason` reads them back.
 */
export function describeTokenRefusal(
  role: BudgetRole,
  amount: number | null,
  total: number,
  roleTotal: number,
  decision: FenceDecision,
): string {
  // amount is omitted rather than faked for the settlement path, where no new request is being priced: the
  // fence fired because usage already reached the ceiling, and a zero there would read as a real figure.
  const priced = amount === null ? "" : ` amount=${amount}`;
  return `TOKEN_BUDGET_EXHAUSTED reason=${decision.reason} role=${role}${priced} ceiling=${decision.ceiling} total=${total} roleTotal=${roleTotal}`;
}

/** The reason half of a describeTokenRefusal message, or null when the text is not one this module wrote. */
export function tokenRefusalReason(message: string): FenceDecision["reason"] | null {
  const match = /reason=(TOKEN_CEILING|ROLE_CEILING|NO_PRODUCTION_WRITE)\b/.exec(message);
  return match ? (match[1] as FenceDecision["reason"]) : null;
}

/**
 * How a request is priced before it is sent.
 *
 * The estimator used to divide the character count by three, which was not a measurement of anything: it
 * assumed roughly three characters per token. The M2 harness measured the real figure for one model at
 * 1.7521 tokens per character, and the four calls in that sealed run came in at 5.06 to 5.22 times their
 * reservation - which is the ratio 1.7521 / 0.3333, so the overshoot is explained by the unit error rather
 * than by anything invisible about the executor's session.
 *
 * A factor is therefore recorded per model, with the artifact it came from. Two rules apply. A number with
 * no provenance is not admissible here, because an unsourced constant is how the last one arrived. And the
 * fallback is the stricter assumption rather than the historical one: an uncalibrated model is charged one
 * token per character, so missing data makes admission harder, never easier.
 */
export interface TokenEstimationProfile {
  readonly tokensPerCharacter: number;
  readonly provenance: string;
}

export interface TokenEstimation {
  readonly fallback: TokenEstimationProfile;
  readonly byModel: Readonly<Record<string, TokenEstimationProfile>>;
  readonly outputReserveDefaultTokens: number;
  readonly outputReserveMaxTokens: number;
  /**
   * Declared allowances for one specific call shape, keyed `role:systemCategory`. A rule can raise an
   * allowance above `outputReserveMaxTokens`, which is why it is data with provenance rather than arithmetic
   * at a call site. Anything that does not match a rule keeps the historical behaviour untouched: the
   * allowance follows the request and stays clamped by the reserve ceiling.
   */
  readonly outputCallRules: Readonly<Record<string, OutputAllowanceRule>>;
}

export interface OutputAllowanceRule {
  readonly floorTokens: number;
  readonly maxTokens: number;
  readonly provenance: string;
}

export const TOKEN_ESTIMATION: TokenEstimation = Object.freeze({
  fallback: Object.freeze<TokenEstimationProfile>({
    tokensPerCharacter: 1,
    provenance: "Declared conservative fallback, not a measurement. One token per character is stricter than the 1/3 the estimator used before, so a model with no calibration is charged more, never less.",
  }),
  byModel: Object.freeze({
    "qwen3.8-flash": Object.freeze<TokenEstimationProfile>({
      // Re-derived 2026-11-29 (operator decision R2) from 104 real calls across every sealed broker audit this
      // project has produced, instead of from one synthetic probe. Solved from the reservation identity
      // `est = body * p + o`: for a replacement coefficient d to have covered a call that settled s tokens,
      // `d >= p * (s - o) / (est - o)`, which is worst at the smallest possible output allowance. The maximum
      // over the sample is 0.567141, and the constant is rounded UP to 0.5672 so that no observed call would
      // have been under-reserved - it is the least aggressive figure the data supports, not a convenient one.
      //
      // Why the old 1.7521 was wrong rather than merely cautious: it came from a single 6,000-character probe
      // that compared characters against new tokens only, while settlement counts cached context. That unit
      // mismatch made reservations about 6.5 times the calls they were meant to bound, and it is what refused
      // the Reviewer at a 30,000 role ceiling while a 200,000 Mandate sat partly unspent.
      //
      // Measured limits, stated rather than glossed: Router's worst call (0.5671) sets this value; Worker alone
      // would have needed only 0.2632. No Reviewer call has ever been admitted, so the Reviewer's own rate is
      // unmeasured and this figure is an extrapolation for that role. Derivation:
      // reports/evidence/q23-coefficient/derivation.txt (`ec343c4bb817…`) over
      // reports/evidence/q23-coefficient/model-usage-audits-combined.jsonl (`ec4889094c76…`).
      tokensPerCharacter: 0.5672,
      provenance:
        "Re-derived 2026-11-29 from 104 real calls in sealed broker audits (operator decision R2). " +
        "Source: reports/evidence/q23-coefficient/model-usage-audits-combined.jsonl, digested " +
        "ec4889094c768f140be7a102a9205f07bc5da9742cc1d5b5cadfb15a3780ca8f; analysis in " +
        "reports/evidence/q23-coefficient/derivation-corrected.txt, digested " +
        "d33a30c93ccd228c046dcb310531324543193a2fbe661c2733076613157f017c. An earlier derivation " +
        "(derivation.txt, ec343c4bb817...) is retained unmodified; it paired one constant with every audit row and " +
        "mixed models, and it reached the same figure by luck rather than algebra. " +
        "Value is the ceiling of the maximum per-call required rate observed, solved per record from the " +
        "coefficient each reservation was actually priced at (worst call: Router, est 11622, settled 5147). " +
        "Superseded figure 1.752114736027543 came from one " +
        "6,000-character probe that counted new tokens only while settlement counts cached context. " +
        "Known gap: no Reviewer call has ever been admitted, so its rate is unmeasured and this is an " +
        "extrapolation for that role.",
    }),
  }),
  // The reservation used to cap the output allowance at 8192 regardless of what the request asked for;
  // kept, because the ceiling is what bounds the reservation, but stated as policy instead of arithmetic.
  outputReserveDefaultTokens: 2_048,
  outputReserveMaxTokens: 8_192,
  // Operator rulings of 2026-12-01 and 2026-12-02, scoped to the one call that needed it. Measured on the live
  // acceptance plane: a Router proposal for a real GitHub ticket streamed 16,388 / 16,399 / 16,407 characters
  // and was cut at ceil(4096 * 4); after the first raise it streamed 32,781 and was cut again at
  // ceil(8192 * 4). A cut stream carries no usage event, so the reservation settled with nothing, the
  // system-budget fuse tripped, and the plane switched its own Router off through its own guard.
  // 16,384 tokens is twice the measured overage, so the backstop becomes 65,536 characters.
  //
  // Why keyed on category as well as role: the first attempt at this (commit 39c2952) floored every call with
  // role=Router. The Source semantic evaluator also runs as role=Router, under category `source_router`, and it
  // asks for 1,600 - so a role-wide floor would have priced routine event classification at 8,192, about five
  // times the reservation, against a 100,000 token daily system budget. That was my over-reach and this is the
  // correction: the rule covers the durable proposal path only. Worker and Reviewer behaviour is unchanged
  // byte for byte, and so is every Router call that is not this path.
  outputCallRules: Object.freeze({
    "Router:router": Object.freeze<OutputAllowanceRule>({
      floorTokens: 16_384,
      maxTokens: 16_384,
      provenance: "Operator rulings 2026-12-01 and 2026-12-02, from the sealed audit in "
        + "verification/reports/evidence/q44-panel/router-audit-lines.jsonl: five Router proposal attempts, "
        + "four cut by the character backstop at 16,388-32,781 characters, one completed at 8,192. "
        + "16,384 tokens is twice the largest measured stream.",
    }),
  }),
});

/** The profile for a model, or the declared fallback. Never a silent guess. */
export function tokenEstimationProfile(
  model: string,
  estimation: TokenEstimation = TOKEN_ESTIMATION,
): TokenEstimationProfile & { readonly calibrated: boolean } {
  const named = estimation.byModel[model];
  if (named !== undefined) {
    if (!Number.isFinite(named.tokensPerCharacter) || named.tokensPerCharacter <= 0) {
      throw new PolicyError([`Token calibration for ${model} is not a positive finite number.`]);
    }
    if (named.provenance.trim() === "") throw new PolicyError([`Token calibration for ${model} has no provenance.`]);
    return { ...named, calibrated: true };
  }
  return { ...estimation.fallback, calibrated: false };
}

export interface EstimateInput {
  /** Characters in the serialised request body, i.e. JavaScript string length, not bytes. */
  readonly bodyCharacters: number;
  readonly requestedMaxTokens: number | null;
  readonly model: string;
  /** The lease's role and system category, so the reservation prices the same allowance the broker enforces. */
  readonly role?: ModelRole;
  readonly systemCategory?: string | null;
}

/**
 * The reservation a request must make before it is sent. The prompt is charged at the model's calibrated
 * rate and the completion at the allowance the request asked for, bounded by the declared reserve ceiling.
 */
export function estimateRequestTokens(
  input: EstimateInput,
  estimation: TokenEstimation = TOKEN_ESTIMATION,
): number {
  if (!Number.isInteger(input.bodyCharacters) || input.bodyCharacters < 0) {
    throw new PolicyError(["bodyCharacters must be a non-negative integer."]);
  }
  const profile = tokenEstimationProfile(input.model, estimation);
  const outputReserve = reservedOutputAllowance(input.requestedMaxTokens, estimation, input.role, input.systemCategory);
  const promptReserve = Math.ceil(input.bodyCharacters * profile.tokensPerCharacter);
  return Math.max(1, promptReserve + outputReserve);
}

/**
 * The output allowance a reservation is priced with, and therefore the amount of output the broker is
 * allowed to let through. Extracted because the enforcement point needs the identical number: the
 * measurement on 2026-11-30 showed a call asking max_tokens 300 settling 1,218 output tokens, so the
 * reservation priced an output the upstream never bounded. If the broker clamps to one figure and the
 * fence prices another, the cap becomes theatre, so both read this function.
 */
export function reservedOutputAllowance(
  requestedMaxTokens: number | null | undefined,
  estimation: TokenEstimation = TOKEN_ESTIMATION,
  role?: ModelRole,
  systemCategory?: string | null,
): number {
  const asked = requestedMaxTokens ?? estimation.outputReserveDefaultTokens;
  const rule = role && systemCategory
    ? estimation.outputCallRules[`${role}:${systemCategory}`]
    : undefined;
  if (!rule) {
    // Unchanged history: follow the request, clamp at the declared reserve ceiling.
    return Math.min(estimation.outputReserveMaxTokens, Math.max(1, Math.floor(asked)));
  }
  if (!Number.isInteger(rule.floorTokens) || rule.floorTokens < 1) {
    throw new PolicyError([`Output allowance floor for ${role}:${systemCategory} must be a positive integer.`]);
  }
  if (!Number.isInteger(rule.maxTokens) || rule.maxTokens < rule.floorTokens) {
    throw new PolicyError([`Output allowance ceiling for ${role}:${systemCategory} must be an integer at or above its floor.`]);
  }
  if (rule.provenance.trim() === "") {
    throw new PolicyError([`Output allowance rule for ${role}:${systemCategory} must state where the figure came from.`]);
  }
  return Math.min(rule.maxTokens, Math.max(rule.floorTokens, Math.floor(asked)));
}

/** Precedence: the bound contract, then the project policy, then the deployment override, then the default. */
export function resolveUpstreamModel(
  bound: ModelBinding | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ModelBinding {
  if (bound && typeof bound.name === "string" && bound.name.trim() !== "") {
    return { provider: bound.provider || DEFAULT_UPSTREAM_MODEL.provider, name: bound.name.trim() };
  }
  const override = env.PI_SUPERAGENT_MODEL?.trim();
  if (override) return { provider: DEFAULT_UPSTREAM_MODEL.provider, name: override };
  return DEFAULT_UPSTREAM_MODEL;
}

export class PolicyError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join("; "));
    this.name = "PolicyError";
  }
}

export function normalizeRoot(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
  if (
    !normalized || normalized === "." || isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((part) => !part || part === ".." || part === ".") ||
    /[\0*?[\]{}]/.test(normalized) || normalized === ".git" || normalized.startsWith(".git/")
  ) {
    throw new PolicyError([`Invalid allowed root: ${value}`]);
  }
  return normalized;
}

export function isPathAllowed(path: string, roots: string[]): boolean {
  const normalized = normalizeRoot(path);
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

export function assertPathInside(root: string, candidate: string): void {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    throw new PolicyError([`Path escapes workspace: ${candidate}`]);
  }
}

export function validateCommandTemplate(command: CommandTemplate): string[] {
  const errors: string[] = [];
  const executable = command.executable.trim();
  const base = executable.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";
  if (!/^[a-zA-Z0-9._\\/: -]+$/.test(executable) || !base) errors.push(`Invalid executable for ${command.id}`);
  if (["cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "bash", "sh"].includes(base)) {
    errors.push(`Nested shells are not preapprovable: ${command.id}`);
  }
  const argv = [executable, ...command.args].join(" ");
  if (/\b(git\s+(push|reset|clean|merge)|npm\s+publish|gh\s+pr|vercel\s+deploy|wrangler\s+deploy)\b/i.test(argv)) {
    errors.push(`Forbidden command template: ${command.id}`);
  }
  if (/(?:^|\s)(?:-e|--eval|-EncodedCommand)(?:\s|$)/i.test(argv)) {
    errors.push(`Dynamic evaluation is not preapprovable: ${command.id}`);
  }
  if (command.args.some((arg) => /[\0\r\n]/.test(arg))) errors.push(`Invalid argv in ${command.id}`);
  if (
    !Number.isInteger(command.timeoutMs)
    || command.timeoutMs < BUDGET_POLICY.commandTimeoutMinMs
    || command.timeoutMs > BUDGET_POLICY.commandTimeoutMaxMs
  ) {
    errors.push(`Invalid timeout in ${command.id}`);
  }
  return errors;
}

export function compileContract(input: {
  ticketId: string;
  project: ProjectPolicy;
  proposal: TaskProposal;
  baseCommit: string;
  /** Internal, server-authorized capability. Never accepted from a proposal or HTTP body. */
  fullAccess?: boolean;
}): TaskContract {
  const errors: string[] = [];
  const { project, proposal } = input;
  if (proposal.ambiguities.length > 0) errors.push("Ambiguities require clarification before compilation.");
  if (proposal.goal.trim().length < 8 || proposal.goal.length > 4000) errors.push("Goal length is invalid.");
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(input.baseCommit)) errors.push("Base commit must be a full Git object ID.");
  const projectRoots = project.allowedRoots.map(normalizeRoot);
  const selectedRoots = proposal.allowedRoots.map(normalizeRoot);
  if (selectedRoots.length === 0) errors.push("At least one allowed root is required.");
  for (const root of selectedRoots) {
    if (!projectRoots.includes(root) && !projectRoots.some((allowed) => root.startsWith(`${allowed}/`))) {
      errors.push(`Router selected an unregistered root: ${root}`);
    }
  }
  const commandIds = new Set<string>();
  const commands = proposal.commandIds.map((id) => {
    if (commandIds.has(id)) errors.push(`Duplicate command: ${id}`);
    commandIds.add(id);
    const command = project.commands.find((candidate) => candidate.id === id);
    if (!command) {
      errors.push(`Unregistered command: ${id}`);
      return null;
    }
    errors.push(...validateCommandTemplate(command));
    return structuredClone(command);
  }).filter((command): command is CommandTemplate => command !== null);
  const acceptanceIds = new Set<string>();
  for (const item of proposal.acceptance) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(item.id)) errors.push(`Invalid acceptance ID: ${item.id}`);
    if (acceptanceIds.has(item.id)) errors.push(`Duplicate acceptance ID: ${item.id}`);
    acceptanceIds.add(item.id);
    if (!item.text.trim()) errors.push(`Empty acceptance text: ${item.id}`);
  }
  if (proposal.acceptance.length === 0) errors.push("At least one acceptance item is required.");
  if (errors.length > 0) throw new PolicyError(errors);
  return {
    schemaVersion: "0.1",
    ticketId: input.ticketId,
    projectId: project.id,
    goal: proposal.goal.trim(),
    audience: proposal.audience.trim(),
    includedScope: [...proposal.includedScope],
    excludedScope: [...proposal.excludedScope],
    allowedRoots: selectedRoots,
    commands,
    acceptance: proposal.acceptance.map((item) => ({ ...item })),
    baseCommit: input.baseCommit,
    policyVersion: project.policyVersion,
    budget: {
      activeMinutes: Math.min(project.activeMinutes, BUDGET_POLICY.activeMinutesCap),
      repairRounds: Math.min(project.repairRounds, BUDGET_POLICY.repairRoundsCap),
      tokenLimit: BUDGET_POLICY.tokenLimit,
      roleReservations: { ...BUDGET_POLICY.roleReservations },
    },
    model: project.model ?? DEFAULT_UPSTREAM_MODEL,
    remoteWrite: input.fullAccess === true,
    productionAccess: input.fullAccess === true,
  };
}

export function assertContractUnchanged(contract: TaskContract, project: ProjectPolicy, baseCommit: string): void {
  const proposal: TaskProposal = {
    goal: contract.goal,
    audience: contract.audience,
    includedScope: contract.includedScope,
    excludedScope: contract.excludedScope,
    allowedRoots: contract.allowedRoots,
    commandIds: contract.commands.map((command) => command.id),
    acceptance: contract.acceptance,
    risks: [],
    ambiguities: [],
    steps: [],
  };
  const expected = compileContract({
    ticketId: contract.ticketId, project, proposal, baseCommit,
    fullAccess: contract.remoteWrite === true && contract.productionAccess === true,
  });
  if (canonicalJson(expected) !== canonicalJson(contract)) throw new PolicyError(["TaskContract differs from the deterministic policy compilation result."]);
}
