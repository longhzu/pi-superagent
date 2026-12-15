// CARD-A067-SUCCESSOR: the durable invariant the retired M0 fences were really protecting.
//
// A06 and A07 asserted literal phase fences ("exactly one file under src/source", "no import specifier
// matching github|feishu|dsh"). The approved roadmap then required exactly those modules, so the fences could
// not pass on any post-M3 candidate, and they were retired rather than narrowed. What they guarded is still
// required, and it is architectural: one ControlPlane, one Agent Core, one Session Store, one Policy
// authority, and donor dependencies pinned to one commit each.
//
// Scope discipline, learned the hard way on the first attempt. A checker that scans comments, its own source,
// test fixtures and acceptance harnesses reported 53 "policy hard-coding" sites, two ControlPlanes and one
// donor violation, all of it self-matching noise. Three rules therefore hold this module down:
//
//  1. Production only. An acceptance harness constructing an isolated plane, supervisor or database to grade
//     a gate is not a second authority; it is the test method. Only shipped code is scanned.
//  2. Nothing matches the checker itself. The probe file is excluded, so its own regex source cannot become
//     a finding.
//  3. A finding must be a decision, not a mention. Comments and display strings are stripped before
//     matching, and the policy probe asks specifically whether the code that enforces a limit got that limit
//     from the one module that declares it.

export type SourceFiles = ReadonlyMap<string, string>;

export interface UnityFinding {
  readonly probe: string;
  readonly detail: string;
  readonly locations: readonly string[];
}

export interface UnityProbeResult {
  readonly probe: string;
  readonly question: string;
  readonly observations: readonly string[];
  readonly findings: readonly UnityFinding[];
}

export interface DonorInventoryEntry {
  readonly id: string;
  readonly repository: string;
  readonly commit: string;
  readonly license: string;
}

/** Where a shipped authority may live. Harnesses under scripts/ and deployment/ are deliberately absent. */
const PRODUCTION_DIRS: readonly string[] = [
  "apps/server/src/", "apps/worker-agent/src/", "apps/web/src/", "packages/contracts/src/",
];

/**
 * Package names that may not appear as an installed runtime dependency. These are rival *implementations* of a
 * whole adapter tier, which the plan forbids, not file names: the project's own modules are legitimately called
 * github-source.ts, lark-client.ts and so on.
 */
const FORBIDDEN_PACKAGES = /(?:^|\/)(?:@octokit(?:\/|$)|[^/]*(?:feishu|dockerode|dsh)[^/]*$)/i;

/**
 * External adapter SDKs that a bare import may name. Kept separate from the ban list so "which SDK is allowed"
 * is one visible decision rather than an emergent property of a regex.
 */
const APPROVED_ADAPTER_PACKAGES = ["larksuite/node-sdk"];

/** True for a specifier that names an installed package rather than a path inside this repository. */
export function isBareSpecifier(specifier: string): boolean {
  return !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:");
}

export interface AdapterImportRecord {
  readonly file: string;
  readonly specifier: string;
}

/**
 * A07's dependency rule, re-anchored on 2026-11-29.
 *
 * The retired check matched the words github|octokit|feishu|larksuite|docker|dsh against every import specifier
 * in apps/server/src, including relative ones. That made the gate fail on the project's own module names
 * (./source/github-outbox-dispatcher.js), so it reported a violation for code that imports nothing external,
 * and it could never pass once the approved roadmap put those modules in the tree.
 *
 * The property actually being protected is: no rival adapter tier arrives as a third-party dependency, and any
 * approved external SDK is the pinned one. A relative path cannot introduce a dependency, so it is out of scope
 * here; the lockfile check below is what governs what is actually installed.
 */
export function checkAdapterDependencies(files: SourceFiles, lockPackageNames: readonly string[]): UnityProbeResult {
  const external: AdapterImportRecord[] = [];
  for (const [name, text] of files) {
    if (!isProduction(name)) continue;
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/g)) {
        const specifier = match[1] ?? "";
        if (!specifier) continue;
        if (!isBareSpecifier(specifier)) continue;
        if (FORBIDDEN_PACKAGES.test(specifier) || /(?:github|feishu|larksuite|docker|octokit)/i.test(specifier)) {
          external.push({ file: `${name}:${index + 1}`, specifier });
        }
      }
    });
  }
  const unapproved = external.filter((entry) => !APPROVED_ADAPTER_PACKAGES.includes(entry.specifier));
  const bannedInstalled = lockPackageNames.filter((pkg) => FORBIDDEN_PACKAGES.test(pkg));
  const observations = [
    `external adapter imports in production source: ${external.length}`,
    `imports outside the approved adapter list: ${unapproved.map((entry) => `${entry.specifier} at ${entry.file}`).join(", ") || "none"}`,
    `installed packages matching a rival adapter tier: ${bannedInstalled.join(", ") || "none"}`,
    `approved adapter packages: ${APPROVED_ADAPTER_PACKAGES.join(", ")}`,
  ];
  const findings: UnityFinding[] = [];
  if (unapproved.length > 0) findings.push({ probe: "adapters", detail: "A production module imports an external adapter SDK that the plan does not approve.", locations: unapproved.map((entry) => `${entry.file} -> ${entry.specifier}`) });
  if (bannedInstalled.length > 0) findings.push({ probe: "adapters", detail: "A rival adapter tier is present in the lockfile.", locations: bannedInstalled });
  return NOTE("adapters", "Does any shipped module depend on an unapproved external adapter, or does the lockfile carry a rival adapter tier?", observations, findings);
}

/** The modules that decide or enforce policy, budget and agent lifecycle. */
const ENFORCEMENT_DIRS: readonly string[] = [
  "apps/server/src/store/", "apps/server/src/broker/", "apps/server/src/domain/",
  "apps/server/src/remote/", "apps/server/src/agents/", "apps/server/src/scheduler/",
  "apps/server/src/config.ts", "apps/server/src/app.ts",
];

const SELF = "apps/server/src/tooling/architecture-unity.ts";

function isProduction(name: string): boolean {
  if (!/\.(ts|tsx|mts)$/.test(name)) return false;
  if (/\.(test|spec)\.(ts|tsx|mts)$/.test(name)) return false;
  if (name.includes("/acceptance/")) return false;
  if (name === SELF) return false;
  return PRODUCTION_DIRS.some((prefix) => name.startsWith(prefix));
}

function isEnforcement(name: string): boolean {
  return isProduction(name) && ENFORCEMENT_DIRS.some((prefix) => name.startsWith(prefix));
}

/** Removes block and line comments so a note about a limit is not mistaken for using one. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, ""))
    .join("\n");
}

function numberedLines(text: string, file: string): Array<{ at: string; line: string }> {
  return stripComments(text).split(/\r?\n/).map((line, index) => ({ at: `${file}:${index + 1}`, line }));
}

function productionFiles(files: SourceFiles): SourceFiles {
  const out = new Map<string, string>();
  for (const [name, text] of files) if (isProduction(name)) out.set(name, text);
  return out;
}

function matches(files: SourceFiles, pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const [name, text] of files) {
    if (!isProduction(name)) continue;
    for (const entry of numberedLines(text, name)) if (pattern.test(entry.line)) hits.push(entry.at);
  }
  return hits;
}

const NOTE = (probe: string, question: string, observations: string[], findings: UnityFinding[] = []): UnityProbeResult =>
  ({ probe, question, observations, findings });

export function checkControlPlaneUnity(files: SourceFiles): UnityProbeResult {
  const scoped = productionFiles(files);
  const definitions = matches(scoped, /export async function buildApp\b/);
  const constructions = matches(scoped, /await buildApp\(|=\s*buildApp\(/);
  const httpPlanes = matches(scoped, /fastify\(\s*\{|Fastify\(\s*\{/);
  const listeners = matches(scoped, /\.listen\(\{\s*host/);
  const observations = [
    `plane factory definitions: ${definitions.join(", ") || "none"}`,
    `plane construction sites: ${constructions.join(", ") || "none"}`,
    `HTTP plane instantiations: ${httpPlanes.join(", ") || "none"}`,
    `plane listeners: ${listeners.join(", ") || "none"}`,
  ];
  const findings: UnityFinding[] = [];
  if (definitions.length !== 1) findings.push({ probe: "controlPlane", detail: `Expected exactly one ControlPlane factory, found ${definitions.length}.`, locations: definitions });
  if (constructions.length !== 1) findings.push({ probe: "controlPlane", detail: `The plane is constructed in ${constructions.length} production places; exactly one entrypoint may.`, locations: constructions });
  if (httpPlanes.length > 1) findings.push({ probe: "controlPlane", detail: `${httpPlanes.length} HTTP plane instantiations; a second would be a second ControlPlane.`, locations: httpPlanes });
  if (listeners.length > 1) findings.push({ probe: "controlPlane", detail: `${listeners.length} plane listeners in production code.`, locations: listeners });
  return NOTE("controlPlane", "Is there exactly one ControlPlane?", observations, findings);
}

/** Statements that move an AgentNode into a terminal state, written as SQL anywhere in production code. */
function terminalWrites(files: SourceFiles): string[] {
  const pattern = /UPDATE agent_nodes SET state='(COMPLETED|FAILED|CANCELLED)'/;
  const hits: string[] = [];
  for (const [name, text] of files) {
    if (!isProduction(name)) continue;
    for (const entry of numberedLines(text, name)) if (pattern.test(entry.line)) hits.push(entry.at);
  }
  return hits;
}

export function checkAgentCoreUnity(files: SourceFiles): UnityProbeResult {
  const scoped = productionFiles(files);
  const classes = matches(scoped, /export class AgentSupervisor\b/);
  const instances = matches(scoped, /new AgentSupervisor\(/);
  const stateSql = matches(scoped, /UPDATE agent_nodes\b/);
  const sqlOwners = [...new Set(stateSql.map((hit) => hit.split(":")[0] as string))];
  const writes = terminalWrites(scoped);
  // Every terminal write has to sit in the same function, the one that also stamps the adjudication. Counting
  // *callers* of failAgentNode/completeAgentNode was the first attempt's mistake: it flagged two modules
  // asking for a decision even after only one place could actually make it, which is delegation, not a
  // competing authority. What must not exist is a second write path that bypasses the adjudicator.
  // Count calls, not mentions: the method's own declaration matches `adjudicateAgentTerminal(` too, and
  // including it made the counts balance and hid a real bypass. The first run of this counterfactual proved
  // that: the old bulk cancellation write came back and the probe still reported PASS.
  const adjudicatorSites = matches(scoped, /this\.adjudicateAgentTerminal\(/);
  const adjudicatorOwners = [...new Set(adjudicatorSites.map((hit) => hit.split(":")[0] as string))];
  // A file-level test cannot see a bypass written in the same file as the adjudicator, so the check counts
  // statements instead: every terminal write needs a matching adjudication call. An extra write is a path
  // that reaches a terminal state with no recorded basis, wherever it sits.
  const unmatched = writes.length - adjudicatorSites.length;
  const terminalWritesOutsideAdjudicator = unmatched > 0 ? writes.slice(-unmatched) : [];
  const adjudicatorFiles = [...new Set([...adjudicatorSites, ...writes].map((hit) => hit.split(":")[0] as string))];
  const observations = [
    `Agent Core classes: ${classes.join(", ") || "none"}`,
    `Agent Core instantiations: ${instances.join(", ") || "none"}`,
    `modules holding agent_nodes state SQL: ${sqlOwners.join(", ") || "none"}`,
    `terminal-state write statements: ${writes.length} (${writes.join(", ") || "none"})`,
    `files that adjudicate a terminal state: ${adjudicatorOwners.join(", ") || "none"}`,
  ];
  const findings: UnityFinding[] = [];
  if (classes.length !== 1) findings.push({ probe: "agentCore", detail: `Expected one Agent Core class, found ${classes.length}.`, locations: classes });
  if (instances.length !== 1) findings.push({ probe: "agentCore", detail: `The Agent Core is instantiated ${instances.length} times in production.`, locations: instances });
  if (sqlOwners.length > 1) findings.push({ probe: "agentCore", detail: `Agent node state is written by ${sqlOwners.length} modules; one store must own the write surface.`, locations: stateSql });
  if (adjudicatorOwners.length === 0) {
    findings.push({ probe: "agentCore", detail: "No module adjudicates a terminal AgentNode state, so terminal writes carry no recorded basis.", locations: writes });
  }
  if (adjudicatorFiles.length > 1) {
    findings.push({ probe: "agentCore", detail: `${adjudicatorFiles.length} modules hold terminal adjudication or writes; one authority is required.`, locations: [...adjudicatorSites, ...writes] });
  }
  if (terminalWritesOutsideAdjudicator.length > 0) {
    findings.push({
      probe: "agentCore",
      detail:
        `${terminalWritesOutsideAdjudicator.length} terminal write(s) bypass the adjudicator, so a node can reach a ` +
        `terminal state with no recorded basis and no refusal of a second decision - the S24 race in one line.`,
      locations: terminalWritesOutsideAdjudicator,
    });
  }
  return NOTE("agentCore", "Is there exactly one Agent Core, and one authority that adjudicates its terminal states?", observations, findings);
}

export function checkSessionStoreUnity(files: SourceFiles): UnityProbeResult {
  const scoped = productionFiles(files);
  const ddl = matches(scoped, /CREATE TABLE[^\n]*session/);
  const ddlOwners = [...new Set(ddl.map((hit) => hit.split(":")[0] as string))];
  // The store writes session columns through one column map, so a literal `SET session_cursor=?` is never
  // spelled out. Matching only the SQL text produced a probe that reported "no writers" and passed by
  // default. The real ownership questions are: who declares the column map, and who else issues raw SQL.
  const columnMaps = matches(scoped, /sessionPath:\s*"session_path"|sessionCursor:\s*"session_cursor"/);
  const mapOwners = [...new Set(columnMaps.map((hit) => hit.split(":")[0] as string))];
  const rawSql = matches(scoped, /SET[^\n]*session_(path|cursor)\s*=\s*\?|INSERT INTO (agent_nodes|router_sessions)[^\n]*session_/);
  const rawOwners = [...new Set(rawSql.map((hit) => hit.split(":")[0] as string))];
  const observations = [
    `session schema declared in: ${ddlOwners.join(", ") || "none"}`,
    `session column map declared in: ${mapOwners.join(", ") || "none"}`,
    `raw session SQL issued by: ${rawOwners.join(", ") || "none"}`,
  ];
  const findings: UnityFinding[] = [];
  const outsideStore = ddlOwners.filter((owner) => !/(store\/(schema|store)\.ts)$/.test(owner));
  if (outsideStore.length > 0) findings.push({ probe: "sessionStore", detail: `Session schema is declared outside the store: ${outsideStore.join(", ")}.`, locations: ddl });
  if (mapOwners.length > 1) findings.push({ probe: "sessionStore", detail: `The session column map exists in ${mapOwners.length} modules; one Session Store must own it.`, locations: columnMaps });
  if (mapOwners.length === 0) findings.push({ probe: "sessionStore", detail: "No module owns the session column map, so session state is written by whoever spells the SQL.", locations: [] });
  const rawOutsideStore = rawOwners.filter((owner) => !owner.endsWith("store/store.ts"));
  if (rawOutsideStore.length > 0) findings.push({ probe: "sessionStore", detail: `Session state is written outside the store by ${rawOutsideStore.join(", ")}; one Session Store is required.`, locations: rawSql });
  return NOTE("sessionStore", "Is there exactly one Session Store?", observations, findings);
}

const POLICY_VALUES: ReadonlyArray<{ name: string; pattern: RegExp; canonical: RegExp }> = [
  { name: "tokenLimit", pattern: /\b200000\b|\b200_000\b/, canonical: /tokenLimit:\s*200000|tokenLimit:\s*200_000/ },
  { name: "roleReservations", pattern: /Router:\s*20000,\s*Worker:\s*150000,\s*Reviewer:\s*30000/, canonical: /roleReservations:\s*\{/ },
];

export function checkPolicyUnity(files: SourceFiles): UnityProbeResult {
  const scoped = productionFiles(files);
  const policyModule = [...scoped.keys()].find((name) => /domain\/policy\.ts$/.test(name)) ?? null;
  const findings: UnityFinding[] = [];
  const observations: string[] = [`policy module: ${policyModule ?? "not found"}`];
  for (const value of POLICY_VALUES) {
    const enforcement = new Map([...scoped].filter(([name]) => isEnforcement(name)));
    const declared = policyModule === null ? [] : numberedLines(scoped.get(policyModule) ?? "", policyModule).filter((entry) => value.canonical.test(entry.line)).map((entry) => entry.at);
    const usedInline = [...enforcement.keys()].flatMap((name) => numberedLines(enforcement.get(name) ?? "", name).filter((entry) => value.pattern.test(entry.line)).map((entry) => entry.at));
    const outsideDeclaration = usedInline.filter((at) => !declared.includes(at.split(":").slice(0, 2).join(":")));
    observations.push(`${value.name}: declared ${declared.length}x in policy, used inline in enforcement ${outsideDeclaration.length}x (${outsideDeclaration.join(", ") || "none"})`);
    if (outsideDeclaration.length > 0) {
      findings.push({
        probe: "policy",
        detail: `${value.name} is written as a literal in ${outsideDeclaration.length} enforcement site(s) instead of read from the policy module, so changing the policy does not change the fence.`,
        locations: [...declared, ...outsideDeclaration],
      });
    }
  }
  const storeFile = [...scoped.keys()].find((name) => /store\/store\.ts$/.test(name)) ?? null;
  if (storeFile !== null) {
    const text = scoped.get(storeFile) ?? "";
    const importsPolicy = /(from|import)\s*\(?["'][^"']*domain\/policy(\.js)?["']/.test(text);
    observations.push(`store.ts imports the policy module: ${importsPolicy}`);
    if (!importsPolicy) findings.push({ probe: "policy", detail: "The Store enforces budget without consulting the policy module, so the declared authority is not the authority.", locations: [storeFile] });
  }
  return NOTE("policy", "Is budget policy decided in exactly one place and consumed from there?", observations, findings);
}

const DONOR_CITATION = /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)@([0-9a-f]{7,40})\b/g;

/**
 * Donor citations are documentation, so this probe reads comments rather than stripping them - the opposite
 * rule to the policy and authority probes. Getting this backwards produced a quiet false green: with comments
 * stripped the probe found no citations at all and happily reported "pinned".
 */
function donorCitationsIn(files: SourceFiles): Array<{ at: string; token: string; commit: string }> {
  const found: Array<{ at: string; token: string; commit: string }> = [];
  for (const [name, text] of files) {
    if (!isProduction(name)) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      for (const match of (lines[index] ?? "").matchAll(DONOR_CITATION)) {
        const [, owner, sha] = match;
        if (!owner || !sha) continue;
        found.push({ at: `${name}:${index + 1}`, token: `${owner}@${sha}`, commit: sha.toLowerCase() });
      }
    }
  }
  return found;
}

export function checkDonorPinning(files: SourceFiles, inventory: readonly DonorInventoryEntry[]): UnityProbeResult {
  const commits = new Set(inventory.map((entry) => entry.commit.toLowerCase()));
  const prefixes = new Set(inventory.map((entry) => entry.commit.slice(0, 8).toLowerCase()));
  const citations = donorCitationsIn(files);
  const unpinned = citations.filter((entry) => !commits.has(entry.commit) && !prefixes.has(entry.commit.slice(0, 8)));
  const missingLicense = inventory.filter((entry) => entry.license.trim() === "");
  const malformed = inventory.filter((entry) => !/^[0-9a-f]{40}$/.test(entry.commit.toLowerCase()));
  // Vendoring markers live in a file header comment, so comments are kept here; the scope is production files
  // only, which is also what keeps this probe's own documentation and its test fixtures from becoming findings.
  const vendored = [...files.entries()]
    .filter(([name]) => isProduction(name))
    .flatMap(([name, text]) => text.split(/\r?\n/).map((line, index) => ({ line, at: `${name}:${index + 1}` }))
      .filter((entry) => /VENDORED FROM/i.test(entry.line))
      .map((entry) => entry.at));
  const observations = [
    `inventory entries: ${inventory.length}`,
    `donor commit citations in production source: ${citations.length}`,
    `citations not in the pinned inventory: ${unpinned.map((entry) => `${entry.token} at ${entry.at}`).join(", ") || "none"}`,
    `entries without a licence recorded: ${missingLicense.map((entry) => entry.id).join(", ") || "none"}`,
    `entries not pinned to a full SHA-1: ${malformed.map((entry) => entry.id).join(", ") || "none"}`,
    `vendoring markers anywhere in scope: ${vendored.length}`,
  ];
  const findings: UnityFinding[] = [];
  if (unpinned.length > 0) findings.push({ probe: "donors", detail: `${unpinned.length} donor citation(s) name a commit the inventory does not pin.`, locations: unpinned.map((entry) => entry.at) });
  if (missingLicense.length > 0) findings.push({ probe: "donors", detail: `${missingLicense.length} donor(s) have no licence recorded.`, locations: missingLicense.map((entry) => entry.id) });
  if (malformed.length > 0) findings.push({ probe: "donors", detail: `${malformed.length} donor(s) are not pinned to a full commit SHA.`, locations: malformed.map((entry) => entry.id) });
  if (vendored.length > 0) findings.push({ probe: "donors", detail: "Vendored code is present; an archived licence file is required before it ships.", locations: vendored });
  return NOTE("donors", "Is every donor pinned to one commit, with its licence accounted for?", observations, findings);
}

export interface UnityReport {
  readonly probes: readonly UnityProbeResult[];
  readonly findings: readonly UnityFinding[];
  readonly passed: boolean;
}

export function runUnityChecks(files: SourceFiles, inventory: readonly DonorInventoryEntry[]): UnityReport {
  const probes = [
    checkControlPlaneUnity(files),
    checkAgentCoreUnity(files),
    checkSessionStoreUnity(files),
    checkPolicyUnity(files),
    checkDonorPinning(files, inventory),
  ];
  const findings = probes.flatMap((probe) => [...probe.findings]);
  return { probes, findings, passed: findings.length === 0 };
}
