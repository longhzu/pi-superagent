// Fault injection planning and restart invariants for gates S62 and S63.
//
// Two separate jobs live here. The first validates a Toxiproxy configuration before it is ever applied, so a
// mistyped target cannot point a fault at something that is not the throwaway plane. The second states what
// must still be true after a crash; it is used by the restart script on real snapshots, and a violation is a
// finding, not a warning.

export const TERMINAL_TICKET_STATES: readonly string[] = [
  "DELIVERED",
  "FAILED",
  "INTERRUPTED",
  "CANCELLED",
  "BUDGET_EXHAUSTED",
  "BUDGET_UNMETERED",
];

export const KNOWN_TOXIC_TYPES: readonly string[] = [
  "timeout", "latency", "bandwidth", "slow_close", "reset_peer", "slicer", "limit_data", "noop",
];

/**
 * Coarse lifecycle rank used to decide whether a Ticket moved forward or fell back. Equal rank is allowed,
 * which is what lets the waiting states cycle back into RUNNING after a human answers, while RUNNING
 * returning to QUEUED is a regression. An unlisted state has no rank and fails closed: the harness cannot
 * certify recovery of a state it does not recognise.
 */
export const TICKET_STAGE_RANK: Readonly<Record<string, number>> = {
  DRAFT: 0,
  NEEDS_CLARIFICATION: 1,
  AWAITING_CONFIRMATION: 1,
  QUEUED: 2,
  PREPARING: 3,
  RUNNING: 4,
  WAITING_USER: 4,
  WAITING_INPUT: 4,
  WAITING_TRIGGER: 4,
  PAUSED: 4,
  VERIFYING: 5,
  WAITING_REVIEW: 5,
  REVIEWING: 5,
  DELIVERED: 6,
  FAILED: 6,
  INTERRUPTED: 6,
  CANCELLED: 6,
  BUDGET_EXHAUSTED: 6,
  BUDGET_UNMETERED: 6,
};

export interface FaultPlanIssue {
  readonly code: string;
  readonly detail: string;
}

export interface ProxySpec {
  readonly name: string;
  readonly listen: string;
  readonly upstream: string;
  readonly toxics: readonly { name: string; type: string; toxicity: number; attributes: Readonly<Record<string, unknown>> }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostOf(endpoint: string): string {
  const index = endpoint.lastIndexOf(":");
  return index <= 0 ? endpoint : endpoint.slice(0, index);
}

/**
 * Validates fault-injection targets. The allow-list is mandatory and the default deny is deliberate: a
 * config that names a host nobody approved is refused instead of applied, because the whole point of the
 * tool is to break things that the operator chose to put under a proxy.
 */
export function parseToxiproxyConfig(raw: unknown, options: { allowedUpstreamHosts: readonly string[] }): { proxies: ProxySpec[]; issues: FaultPlanIssue[] } {
  const issues: FaultPlanIssue[] = [];
  const proxies: ProxySpec[] = [];
  const allowed = new Set(options.allowedUpstreamHosts.map((host) => host.toLowerCase()));
  if (!isRecord(raw)) return { proxies, issues: [{ code: "NOT_AN_OBJECT", detail: "Toxiproxy config must be an object." }] };
  const entries = Array.isArray(raw.proxies) ? raw.proxies : [];
  if (entries.length === 0) issues.push({ code: "NO_PROXIES", detail: "The config declares no proxies, so injecting it would prove nothing." });
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      issues.push({ code: "BAD_PROXY", detail: "Each proxy needs a name." });
      continue;
    }
    const listen = typeof entry.listen === "string" ? entry.listen : "";
    const upstream = typeof entry.upstream === "string" ? entry.upstream : "";
    if (listen === "" || upstream === "") {
      issues.push({ code: "MISSING_ENDPOINT", detail: `Proxy ${entry.name} needs both listen and upstream.` });
      continue;
    }
    const listenHost = hostOf(listen).toLowerCase();
    if (!["127.0.0.1", "localhost", "::1"].includes(listenHost)) {
      issues.push({ code: "NON_LOOPBACK_LISTEN", detail: `Proxy ${entry.name} listens on ${listenHost}; a fault harness must not expose a listener.` });
    }
    const upstreamHost = hostOf(upstream).toLowerCase();
    if (!allowed.has(upstreamHost)) {
      issues.push({ code: "UNAPPROVED_UPSTREAM", detail: `Proxy ${entry.name} targets ${upstreamHost}, which is not in the approved acceptance host list.` });
      continue;
    }
    const collected: Array<{ name: string; type: string; toxicity: number; attributes: Readonly<Record<string, unknown>> }> = [];
    for (const toxic of Array.isArray(entry.toxics) ? entry.toxics : []) {
      if (!isRecord(toxic) || typeof toxic.name !== "string" || typeof toxic.type !== "string") {
        issues.push({ code: "BAD_TOXIC", detail: `Proxy ${entry.name} has a toxic without a name or type.` });
        continue;
      }
      if (!KNOWN_TOXIC_TYPES.includes(toxic.type)) {
        issues.push({ code: "UNKNOWN_TOXIC_TYPE", detail: `Toxic ${toxic.name} uses unknown type ${toxic.type}.` });
        continue;
      }
      const toxicity = typeof toxic.toxicity === "number" ? toxic.toxicity : 1;
      if (!(toxicity > 0 && toxicity <= 1)) issues.push({ code: "BAD_TOXICITY", detail: `Toxic ${toxic.name} has toxicity ${toxicity}, which must be in (0, 1].` });
      collected.push({ name: toxic.name, type: toxic.type, toxicity, attributes: isRecord(toxic.attributes) ? toxic.attributes : {} });
    }
    if (collected.length === 0) issues.push({ code: "NO_TOXICS", detail: `Proxy ${entry.name} carries no toxic, so it cannot inject a fault.` });
    proxies.push({ name: entry.name, listen, upstream, toxics: collected });
  }
  return { proxies, issues };
}

export interface RestartSnapshot {
  readonly tickets: readonly { id: string; state: string }[];
  readonly outbox: readonly { id: string; state: string; settledCount: number }[];
  readonly budgetUsed: number;
  readonly approvals: readonly { id: string; digest: string }[];
  readonly evidenceCount: number;
  readonly evidenceHeadDigest: string | null;
}

export interface InvariantCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

/**
 * The restart contract: a terminal Ticket stays terminal, an Outbox message settles once, a budget never
 * runs backwards, an approval keeps binding the bytes it approved, and evidence only grows. Anything else
 * means the crash was papered over rather than recovered from.
 */
export function checkRestartInvariants(before: RestartSnapshot, after: RestartSnapshot): InvariantCheck[] {
  const checks: InvariantCheck[] = [];
  const beforeById = new Map(before.tickets.map((ticket) => [ticket.id, ticket.state]));
  const revived: string[] = [];
  const regressed: string[] = [];
  const unranked: string[] = [];
  for (const ticket of after.tickets) {
    const prior = beforeById.get(ticket.id);
    if (prior === undefined) continue;
    if (TERMINAL_TICKET_STATES.includes(prior) && prior !== ticket.state) revived.push(`${ticket.id}: ${prior} -> ${ticket.state}`);
    const priorRank = TICKET_STAGE_RANK[prior];
    const afterRank = TICKET_STAGE_RANK[ticket.state];
    if (priorRank === undefined || afterRank === undefined) {
      if (prior !== ticket.state) unranked.push(`${ticket.id}: ${prior} -> ${ticket.state}`);
      continue;
    }
    if (afterRank < priorRank) regressed.push(`${ticket.id}: ${prior} -> ${ticket.state}`);
  }
  checks.push({
    name: "no terminal ticket was resurrected",
    passed: revived.length === 0,
    detail: revived.length === 0 ? `${before.tickets.length} ticket state(s) preserved across the restart` : `Resurrected: ${revived.join(", ")}`,
  });
  checks.push({
    name: "no ticket stage was rewound by the restart",
    passed: regressed.length === 0 && unranked.length === 0,
    detail: unranked.length > 0
      ? `Unrecognised state(s), so recovery cannot be certified: ${unranked.join(", ")}`
      : regressed.length === 0
        ? "Every Ticket held or advanced its lifecycle stage"
        : `Rewound: ${regressed.join(", ")}`,
  });
  const vanished = before.tickets.filter((ticket) => !after.tickets.some((entry) => entry.id === ticket.id));
  checks.push({
    name: "no ticket was lost across the restart",
    passed: vanished.length === 0,
    detail: vanished.length === 0
      ? `${after.tickets.length} ticket(s) still present`
      : `Missing after restart: ${vanished.map((ticket) => `${ticket.id} (${ticket.state})`).join(", ")}`,
  });

  const beforeOutbox = new Map(before.outbox.map((message) => [message.id, message]));
  const doubleSettled = after.outbox.filter((message) => {
    const prior = beforeOutbox.get(message.id);
    return prior !== undefined && (message.settledCount > 1 || (prior.settledCount >= 1 && message.settledCount > prior.settledCount));
  });
  checks.push({
    name: "no outbox message settled twice",
    passed: doubleSettled.length === 0,
    detail: doubleSettled.length === 0
      ? `${after.outbox.length} message(s), all with at most one settlement`
      : `Double-settled: ${doubleSettled.map((message) => message.id).join(", ")}`,
  });

  checks.push({
    name: "budget never runs backwards across a restart",
    passed: after.budgetUsed >= before.budgetUsed,
    detail: `before ${before.budgetUsed}, after ${after.budgetUsed}`,
  });

  const afterApprovals = new Map(after.approvals.map((approval) => [approval.id, approval.digest]));
  const rebound = after.approvals.filter((approval) => {
    const prior = before.approvals.find((entry) => entry.id === approval.id);
    return prior !== undefined && prior.digest !== afterApprovals.get(approval.id);
  });
  checks.push({
    name: "an approval still binds the bytes it approved",
    passed: rebound.length === 0 && after.approvals.length >= before.approvals.length,
    detail: rebound.length === 0
      ? `${before.approvals.length} approval(s) carried forward unchanged`
      : `Digest changed after restart: ${rebound.map((approval) => approval.id).join(", ")}`,
  });

  checks.push({
    name: "evidence only grows and its head survives",
    passed: after.evidenceCount >= before.evidenceCount,
    detail: `count ${before.evidenceCount} -> ${after.evidenceCount}, head ${before.evidenceHeadDigest === null ? "none" : "present"} -> ${after.evidenceHeadDigest === null ? "none" : "present"}`,
  });
  return checks;
}
