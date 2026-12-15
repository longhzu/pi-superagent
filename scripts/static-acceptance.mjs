import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateIdentity } from "./m4-gate-runner.mjs";
import { readFileSync as readText, existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";

const root = path.resolve(process.env.PI_SUPERAGENT_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const outputDir = process.env.PI_SUPERAGENT_ACCEPTANCE_DIR ?? path.join(root, "artifacts", "acceptance");
mkdirSync(outputDir, { recursive: true });

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(absolute) : [absolute];
  });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

// Best effort, from the shared helper: a probe must still produce evidence in a checkout without git, but an
// unbound artifact is weaker evidence, so the absence is recorded rather than hidden. One implementation
// across the harnesses, because four copies of "what commit was this measured on" is how they start disagreeing.
// candidateIdentity() comes from scripts/m4-gate-runner.mjs.

const sourceRoot = path.join(root, "apps", "server", "src");
const sourceFiles = walk(sourceRoot).filter((file) => /\.(?:ts|tsx|js|mjs)$/.test(file) && !/\.test\.[^.]+$/.test(file));
const adapterImports = [];
const sourceImports = [];
for (const file of sourceFiles) {
  const text = readFileSync(file, "utf8");
  const imports = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/g)].map((match) => match[1]);
  for (const specifier of imports) {
    const record = { file: path.relative(root, file).replaceAll("\\", "/"), specifier };
    if (/(?:github|octokit|feishu|larksuite|docker|dsh)/i.test(specifier)) adapterImports.push(record);
    if (/source\//i.test(specifier)) sourceImports.push(record);
  }
}
const sourceDirectory = path.join(sourceRoot, "source");
const sourceImplementations = walk(sourceDirectory).map((file) => path.relative(root, file).replaceAll("\\", "/"));
const appText = readFileSync(path.join(sourceRoot, "app.ts"), "utf8");
const sourceKinds = [...appText.matchAll(/new\s+(LocalPanelSource|GitHubSource|FeishuSource|DockerSource|DshSource)\s*\(/g)].map((match) => match[1]);

// A06 and A07, re-anchored rather than relaxed (operator ruling 2026-11-29).
//
// The old checks asserted phase-fence literals: exactly one file under src/source named
// local-panel-source.ts, exactly one `new *Source(` in app.ts, and no import specifier matching
// github|feishu|docker|dsh anywhere. The approved roadmap then required those very modules, so the gates could
// not pass on any post-M3 candidate and reported FAIL forever while asserting nothing true. Deleting them would
// have removed the only mechanical barrier against a second ControlPlane, Agent Core, Session Store or Policy
// authority, which the standing rules forbid outright.
//
// So the check now asks the property the literals were standing in for, using the already-tested implementation
// from CARD-A067-SUCCESSOR rather than a new rule invented here. Its negative cases are what make this an
// upgrade rather than a softening: two factories, a production module constructing its own plane, a second
// module deciding terminal agent states, agent-state SQL outside the store, and a second session column map all
// fail it, and its scope rules keep acceptance harnesses and its own source from becoming findings.
const unityPath = path.join(root, "apps", "server", "dist", "tooling", "architecture-unity.js");
const unity = existsSync(unityPath)
  ? await import(pathToFileURL(unityPath).href)
  : null;
const productionPrefixes = ["apps/server/src/", "apps/worker-agent/src/", "apps/web/src/", "packages/contracts/src/"];
const unityFiles = new Map();
for (const directory of ["apps", "packages"]) {
  for (const file of walk(path.join(root, directory))) {
    const relative = path.relative(root, file).replaceAll("\\", "/");
    if (!productionPrefixes.some((prefix) => relative.startsWith(prefix))) continue;
    if (!/\.tsx?$/.test(relative) || /\.test\.[^.]+$/.test(relative)) continue;
    unityFiles.set(relative, readText(file, "utf8"));
  }
}
const donorsPath = path.join(root, "docs", "donors", "PI-SUPERAGENT-GITHUB-DONORS-2026-11-24.yaml");
const donorInventory = existsSync(donorsPath)
  ? (parseYaml(readText(donorsPath, "utf8")).donors ?? []).map((donor) => ({
      id: donor.id, repository: donor.repository, commit: donor.commit, license: donor.license,
    }))
  : [];
const unityReport = unity && donorInventory.length > 0
  ? unity.runUnityChecks(unityFiles, donorInventory)
  : null;
const unityFindingsByProbe = unityReport
  ? Object.fromEntries(unityReport.probes.map((probe) => [probe.probe, probe.findings]))
  : {};
const authorityProbes = ["controlPlane", "agentCore", "sessionStore", "policy"];
const a06Findings = authorityProbes.flatMap((name) => unityFindingsByProbe[name] ?? []);
const a06Pass = Boolean(unityReport) && a06Findings.length === 0;
const a07Findings = unityFindingsByProbe.donorPinning ?? [];
// a07Pass is defined further down, after the npm and lockfile facts it also depends on.

// Resolving npm from next to the node binary works on a stock Windows install and fails on a runtime under a
// version manager or a toolbin symlink, where that path simply does not exist: the spawn then succeeded with an
// empty stdout and JSON.parse threw "Unexpected end of JSON input" far from the cause. Order of preference is
// explicit, beside-the-binary, then whatever `npm` is on PATH; and if none of them produce a parseable tree, the
// gate says so in its own words instead of dying on a stack trace.
const npmCliCandidates = [
  process.env.PI_SUPERAGENT_NPM_CLI,
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
].filter(Boolean);
const npmCli = npmCliCandidates.find((candidate) => existsSync(candidate)) ?? null;
const production = process.env.PI_SUPERAGENT_PRODUCTION === "1";
const npmArguments = ["ls", "--all", "--json", ...(production ? ["--omit=dev"] : [])];
const npmEnv = { ...process.env, NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false" };
const runNpmLs = (command, args, options) => spawnSync(command, args, {
  cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: npmEnv, ...options,
});
let npmResult = npmCli
  ? runNpmLs(process.execPath, [npmCli, ...npmArguments])
  : { status: null, stdout: "", stderr: `no npm-cli.js beside ${process.execPath}`, error: null };
if (npmResult.error) throw npmResult.error;
let npmRaw = npmResult.stdout;
let npmTree = null;
try {
  npmTree = JSON.parse(npmRaw);
} catch {
  // Fall back to the npm launcher on PATH, which is what a toolbin/manager install actually provides.
  const viaPath = runNpmLs(process.platform === "win32" ? "npm.cmd" : "npm", npmArguments, { shell: false });
  if (!viaPath.error && viaPath.stdout) {
    npmResult = viaPath;
    npmRaw = viaPath.stdout;
    try { npmTree = JSON.parse(npmRaw); } catch { npmTree = null; }
  }
}
const npmResolution = { npmCli: npmCli ?? "on-PATH", resolved: npmTree !== null, nodeExecutable: process.execPath };
if (npmTree === null) {
  // A07 cannot be decided without the dependency tree. Say which input is missing rather than pretend the
  // lockfile alone proved the rule, and keep writing the evidence file so the run is still inspectable.
  console.error(`static-acceptance: npm ls produced no parseable tree (npmCli=${npmResolution.npmCli}, `
    + `status=${npmResult.status}, stderr=${String(npmResult.stderr ?? "").slice(0, 200)}); `
    + "set PI_SUPERAGENT_NPM_CLI to the npm-cli.js path on this host");
}
const npmExitCode = npmResult.status ?? 1;
const lockRaw = readFileSync(path.join(root, "package-lock.json"), "utf8");
const lock = JSON.parse(lockRaw);
const packageNames = Object.keys(lock.packages ?? {}).filter(Boolean).map((key) => key.replace(/^.*node_modules\//, ""));
const forbiddenPackageNames = packageNames.filter((name) => /(?:^|\/)(?:@octokit(?:\/|$)|[^/]*(?:feishu|larksuite|docker|dsh)[^/]*$)/i.test(name));
const forbiddenSourceFiles = sourceImplementations.filter((file) => /(?:github|feishu|docker|dsh)/i.test(file));
// A07 = the tested adapter rule (external SDKs only from the approved list, no rival tier in the lockfile) plus
// the donor-pinning probe and a working `npm ls`. `adapterImports` and `forbiddenPackageNames` above are kept as
// recorded observations only: they matched the words github|feishu|docker inside this repository's own relative
// module names, which is why the gate could never pass after M3-B and why they no longer decide anything.
const adapterProbe = unity && unity.checkAdapterDependencies
  ? unity.checkAdapterDependencies(unityFiles, packageNames)
  : null;
const a07Pass = Boolean(unityReport && adapterProbe)
  && a07Findings.length === 0
  && adapterProbe.findings.length === 0
  && npmExitCode === 0
  && forbiddenPackageNames.length === 0;
// The literal phase fences that used to decide A06/A07 are gone; see the re-anchored checks above. These two
// lists stay in the evidence as observations only, because a reader comparing this artifact with a pre-M3 one
// should be able to see what the old rule would have said without the old rule deciding anything.

writeFileSync(path.join(outputDir, "npm-ls.json"), npmRaw);
writeFileSync(path.join(outputDir, "npm-ls.stderr.txt"), npmResult.stderr);
const evidence = {
  schemaVersion: "0.1",
  collectedAt: new Date().toISOString(),
  root,
  // Without a host and a candidate identity this artifact could not be told apart from the
  // same probe run against another machine or another commit, which is exactly how a stale
  // PASS ended up being read as a current one.
  host: hostname(),
  candidate: candidateIdentity(root),
  simulated: false,
  matrix: [
    { id: "A06", status: a06Pass ? "PASS" : "FAIL", evidence: "One ControlPlane, one Agent Core, one Session Store, one Policy authority (architecture-unity, re-anchored 2026-11-29)" },
    { id: "A07", status: a07Pass ? "PASS" : "FAIL", evidence: "Donor pinning to one commit each plus npm ls --all and lock package identities" },
  ],
  unity: unityReport ? {
    scannedFiles: unityFiles.size,
    donorsKnown: donorInventory.length,
    probes: unityReport.probes.map((probe) => ({
      probe: probe.probe,
      question: probe.question,
      observations: probe.observations,
      findings: probe.findings,
    })),
  } : { error: "apps/server/dist/tooling/architecture-unity.js was absent, so the re-anchored gates could not be evaluated; that is a FAIL rather than a silent pass" },
  source: {
    implementations: sourceImplementations,
    instantiated: sourceKinds,
    imports: sourceImports,
    forbiddenFiles: forbiddenSourceFiles,
  },
  dependencies: {
    lockfileVersion: lock.lockfileVersion,
    lockSha256: sha256(lockRaw),
    packageCount: packageNames.length,
    forbiddenPackageNames,
    forbiddenImports: adapterImports,
    npmArguments,
    production,
    npmExitCode,
    npmName: npmTree?.name ?? null,
    npmVersion: npmTree?.version ?? null,
    npmResolution,
    npmEvidenceSha256: sha256(npmRaw),
    repositoryUrlsIgnored: true,
    adapterProbe: adapterProbe ? { observations: adapterProbe.observations, findings: adapterProbe.findings } : { error: "unity module absent" },
    legacyLiteralObservationsRetained: { adapterImports, forbiddenPackageNames },
  },
};
writeFileSync(path.join(outputDir, "static-acceptance.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence, null, 2));
