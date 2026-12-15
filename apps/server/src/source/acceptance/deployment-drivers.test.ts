import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// The workstation drivers used to describe exactly one machine: one install root, one task root, one port pair,
// one named pipe, and a pi-worker password that they rotated themselves. That is fine while the host runs one
// plane and fatal when it runs two, because the "second" deployment would stop the legacy tasks, fail to
// bind, attach to the wrong pipe, and strand the credential the legacy Worker task authenticates with.
//
// These assertions are text-shape checks rather than executions: running a deploy driver is a system-level
// action and belongs to an approved acceptance run, not to a unit test. What is proven here is that the four
// identifiers are parameters whose defaults are still today's literals, and that the credential rotation
// sits behind a guard an operator can close.
// Six levels up from the FILE, matching the sibling fence test. My first draft wrapped this in
// new URL(".", ...) and kept six, which pointed one level above the repository: every read would have failed
// with ENOENT rather than passing vacuously, which is the only reason this was caught now instead of later.
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..", "..");

function readDriver(name: string): string {
  return readFileSync(path.join(repoRoot, "deployment", name), "utf8").replace(/\r\n/g, "\n");
}

function runPowerShell(script: string): { status: number; stdout: string } {
  const result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
    cwd: repoRoot, encoding: "utf8", timeout: 120_000,
  });
  return { status: result.status ?? -1, stdout: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

describe.skipIf(process.platform !== "win32")("workstation drivers support an isolated second deployment", () => {
  it("parameterises root, task root, ports and pipe without moving any default", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const plane = readDriver("control-plane.ps1");
    const suite = readDriver("workstation-os-acceptance.ps1");

    const shared: Array<[string, string]> = [["workstation-deploy.ps1", deploy], ["control-plane.ps1", plane], ["workstation-os-acceptance.ps1", suite]];
    for (const [name, text] of shared) {
      assert.match(text, /\[string\] \$InstallRoot = 'C:\\PiSuperAgent'/, name + " lost its default install root");
      assert.match(text, /\[string\] \$TaskRoot = '\\PiSuperAgent\\'/, name + " lost its default task root");
    }
    assert.match(deploy, /\[int\] \$ControlPort = 4317/);
    assert.match(deploy, /\[int\] \$BrokerPort = 4318/);
    assert.match(deploy, /\[string\] \$WorkerPipe = 'pi-superagent-worker'/);
    assert.match(deploy, /\$root = \$InstallRoot/, "deploy must resolve its root from the parameter");
    assert.match(deploy, /-TaskPath \$TaskRoot -TaskName 'ControlPlane'/);
    assert.match(deploy, /Invoke-RestMethod -Uri "http:\/\/127\.0\.0\.1:\$ControlPort\/api\/health"/,
      "the health probe must follow the port the deployment was given");
    assert.match(plane, /\$env:PI_SUPERAGENT_PORT = \[string\]\$ControlPort/);
    assert.match(plane, /\$env:PI_SUPERAGENT_BROKER_PORT = \[string\]\$BrokerPort/);
    // PowerShell takes backslashes literally, so this has to be the single-backslash Windows pipe form
    // that config.ts accepts; writing it with doubled backslashes would be rejected by the server itself.
    assert.match(plane, /\$env:PI_SUPERAGENT_WORKER_PIPE = "\\\\\.\\pipe\\\$WorkerPipe"/);
    assert.match(suite, /\$base = "http:\/\/127\.0\.0\.1:\$ControlPort"/);
    assert.match(suite, /\$taskPath = \$TaskRoot/);
    // A leftover one-machine toolchain PATH is why a re-pointed plane could not start on the real target.
    assert.equal(plane.includes("D:\\CodexTools"), false, "control-plane.ps1 still bakes a toolchain path");
  });

  it("never addresses a task through a literal task root outside the parameter default", () => {
    for (const name of ["workstation-deploy.ps1", "workstation-os-acceptance.ps1"]) {
      const offenders = readDriver(name)
        .split("\n")
        .filter((line) => line.includes("-TaskPath '\\PiSuperAgent\\'"));
      assert.deepEqual(offenders, [], name + " still stops, registers or reads a task by literal path");
    }
  });

  it("re-points the Worker model base URL instead of letting it reach another plane", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    assert.match(deploy, /if \(\$BrokerPort -ne 4318\) \{/);
    assert.match(deploy, /127\\\.0\\\.0\\\.1:4318/, "the rewrite must target the baked default only");
    // "providers" is an object keyed by name; enumerating it directly yields one object, not its members,
    // which would rewrite nothing and still report success.
    assert.match(deploy, /\$models\.providers\.PSObject\.Properties\.Name/);
    assert.match(deploy, /if \(\$rewritten -eq 0\) \{ throw/, "a silent no-op rewrite must stop the deploy");
  });

  it("leaves the shared account alone when a credential file is supplied", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const suite = readDriver("workstation-os-acceptance.ps1");

    for (const [name, text] of [["workstation-deploy.ps1", deploy], ["workstation-os-acceptance.ps1", suite]] as Array<[string, string]>) {
      assert.match(text, /\[string\] \$WorkerPasswordFile = ''/, name + " cannot take a credential file");
      assert.match(text, /if \(\$WorkerPasswordFile\)/, name + " does not branch on the supplied credential");
      const rotations = text.split("\n").filter((line) => /Set-LocalUser -Name 'pi-worker' -Password/.test(line));
      assert.equal(rotations.length, 1, name + " should rotate in exactly one guarded place");
      const guard = text.indexOf("if ($WorkerPasswordFile)");
      const rotate = text.indexOf("Set-LocalUser -Name 'pi-worker' -Password");
      assert.ok(guard >= 0 && rotate > guard, name + " can rotate a password the operator supplied");
      assert.match(text, /Get-SuperAgentWorkerTaskPassword -Path \$WorkerPasswordFile/,
        name + " does not go through the shared reader");
      // The value must never reach a sink. The first draft of this assertion banned any "$taskPassword |",
      // which is wrong: `-Password $taskPassword | Out-Null` pipes the cmdlet's own output, not the secret,
      // and rejecting it would have failed a correct script. What is banned is writing the variable itself.
      for (const pattern of [
        /Write-Output[^\n]*\$taskPassword/,
        /(Out-File|Add-Content|Set-Content|Tee-Object|Out-Grid)[^\n]*\$taskPassword/,
        /(^|[^-])>>?\s*\$taskPassword/,
        /ConvertFrom-SecureString\s+\$taskPassword/,
      ]) {
        assert.equal(pattern.test(text), false, name + " writes the credential somewhere: " + pattern.source);
      }
    }
    // The suite disposed of rotation objects unconditionally, which made the file path throw during cleanup
    // and turned a successful run into a failure after the evidence was written.
    assert.match(suite, /if \(\$random\) \{ \$random\.Dispose\(\) \}/);
    assert.match(suite, /if \(\$passwordBytes\) \{ \[Array\]::Clear/);
  });

  it("reads a supplied credential in both shapes and refuses unusable files loudly", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "psa-cred-"));
    const dpapi = path.join(dir, "dpapi.txt").replace(/\\/g, "\\\\");
    const plain = path.join(dir, "plain.txt").replace(/\\/g, "\\\\");
    try {
      // The fixture is built with the DPAPI primitive itself rather than ConvertFrom-SecureString, because in
      // a fresh non-interactive host the Microsoft.PowerShell.Security module can fail to autoload while
      // ProtectedData works - measured while writing this test. Same bytes as the installer produced:
      // UTF-16 text with a trailing NUL, protected for the current user.
      const roundTrip = runPowerShell(
        // The fixture builds a DPAPI blob itself, so this script needs the assembly before its first use. The
        // reader under test loads it on its own, which is the behaviour the guard was written for.
        "Add-Type -AssemblyName System.Security; . ./deployment/target-host.ps1;"
        + "$u = [Text.Encoding]::Unicode.GetBytes('unit-test-secret' + [char]0);"
        + "[IO.File]::WriteAllText('" + dpapi + "', [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($u, $null, 'CurrentUser')));"
        + "[IO.File]::WriteAllText('" + plain + "', 'literal-secret');"
        + "$a = Get-SuperAgentWorkerTaskPassword -Path '" + dpapi + "';"
        + "$b = Get-SuperAgentWorkerTaskPassword -Path '" + plain + "';"
        + "if ($a -eq 'unit-test-secret' -and $b -eq 'literal-secret') { 'READER_OK' } else { 'READER_MISMATCH' }",
      );
      assert.equal(roundTrip.stdout.trim(), "READER_OK");

      // A blob that looks protected but cannot be unwrapped has to be a refusal. Returning its own base64 as
      // if it were the password would produce a rejected registration with nothing to explain it.
      const corrupt = runPowerShell(
        ". ./deployment/target-host.ps1; $f = '" + dpapi + ".bad';"
        // The file must hold base64 TEXT with a DPAPI header, which is what a real protected credential file
        // looks like. My first draft wrote raw bytes, which are not valid base64 at all: the reader then
        // treated it as a literal password and the assertion proved nothing about the refusal path.
        + "$raw = [byte[]](1,0,0,0,13,3,0,0,0,0,0,0,1,0,0,0,97,98,99,100,101,102,103,104);"
        + "[IO.File]::WriteAllText($f, [Convert]::ToBase64String($raw));"
        + "try { $v = Get-SuperAgentWorkerTaskPassword -Path $f; 'SILENT' } catch { 'REFUSED: ' + $_.Exception.Message }",
      );
      assert.match(corrupt.stdout.trim(), /REFUSED: Worker password file is a DPAPI blob/,
        "an ununwrapable protected blob must not be handed back as a password");

      const absent = runPowerShell(
        ". ./deployment/target-host.ps1; try { Get-SuperAgentWorkerTaskPassword -Path 'C:\\no-such-psa-file.txt' | Out-Null; 'READ' }"
        + " catch { 'REFUSED: ' + $_.Exception.Message }",
      );
      assert.match(absent.stdout.trim(), /REFUSED: Worker password file is missing/,
        "a missing credential file must fail rather than fall back to a generated password");

      const blank = runPowerShell(
        ". ./deployment/target-host.ps1; $p = '" + plain + "'; [IO.File]::WriteAllText($p, '   ');"
        + "try { Get-SuperAgentWorkerTaskPassword -Path $p | Out-Null; 'READ' } catch { 'REFUSED: ' + $_.Exception.Message }",
      );
      assert.match(blank.stdout.trim(), /REFUSED: Worker password file is empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Carded after an incident on 2026-11-30: a .cmd packaging helper deleted seven tracked files at the
  // repository root. A batch file is read in the OEM codepage, the workspace path contains Chinese
  // characters, and the quoting around a %ZIP% expansion was destroyed, so `del /q` ran against the working
  // directory. The replacement is PowerShell-only and takes its paths as parameters.
  it("packages a candidate without ever invoking cmd", () => {
    const packager = readDriver("m3-package.ps1");
    // Invocation forms only. The packager's own header narrates the incident and says the word, and a guard
    // that fails on prose teaches nobody anything - it just gets loosened later.
    const invocation = [
      /^\s*cmd(\.exe)?\s/i,
      /&\s*cmd(\.exe)?\b/i,
      /\bcmd\s*\/c\b/i,
      /spawnSync\(\s*["']cmd/i,
      /Start-Process\s+(-FilePath\s+)?["']?cmd\b/i,
    ];
    for (const pattern of invocation) {
      assert.equal(pattern.test(packager), false, "the packager shells out to cmd: " + pattern.source);
    }
    assert.match(packager, /Refusing to package a dirty worktree/, "a package must not be attributed to a moving tree");
    assert.match(packager, /git archive --format=zip -o \$srcZip HEAD/, "tracked content must come from git, not from a copy");
    assert.match(packager, /apps\\server\\dist/, "build output must be included explicitly, dist is gitignored");
    assert.match(packager, /Package is missing required members/, "the zip's contents are verified, not assumed");
    assert.match(packager, /\$Zip\.sha256/, "the digest is written beside the package");
  });

  // The operator's answer to the credential problem is a passwordless S4U registration, which the target
  // refuses today because no account holds SeTcbPrivilege. The drivers therefore need the mode to exist for the
  // day it is opened - and, more importantly, they must never turn a refused S4U into a password rotation.
  it("supports a passwordless S4U worker registration with no fallback to rotation", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const suite = readDriver("workstation-os-acceptance.ps1");

    for (const [name, text] of [["workstation-deploy.ps1", deploy], ["workstation-os-acceptance.ps1", suite]] as Array<[string, string]>) {
      assert.match(text, /\[ValidateSet\('Password','S4U'\)\]\[string\] \$WorkerLogonType = 'Password'/,
        name + " must offer S4U while defaulting to today's behaviour");
      // S4U is tested first, so neither the credential file nor the rotation can be reached in that mode.
      const s4u = text.indexOf("if ($WorkerLogonType -eq 'S4U') {");
      const fileRead = text.indexOf("} elseif ($WorkerPasswordFile) {");
      const rotate = text.indexOf("Set-LocalUser -Name 'pi-worker' -Password");
      assert.ok(s4u >= 0, name + " has no S4U branch");
      assert.ok(fileRead > s4u, name + " does not put S4U ahead of the credential file");
      assert.ok(rotate > fileRead, name + " can rotate a password from the S4U or file path");
      assert.match(text, /-ErrorAction Stop/, name + " treats a refusal as non-terminating and would report OK");
    }
    // The S4U registration must use a principal, and the recorded mode must survive into the deployment record.
    assert.match(deploy, /New-ScheduledTaskPrincipal -UserId "\$env:COMPUTERNAME\\pi-worker" -LogonType S4U -RunLevel Limited/);
    assert.match(deploy, /workerLogonTypeRequested = \$WorkerLogonType/);
    assert.match(suite, /Register-ScheduledTask -TaskPath \$taskPath -TaskName \$probeTaskName .*-Principal \$probePrincipal/);
    // In S4U mode the suite must not re-credential the deployed worker task at all.
    assert.match(suite, /if \(\$WorkerLogonType -ne 'S4U'\) \{/);
  });

  // The ControlPlane task runs as SYSTEM, whose PATH does not contain the toolchain on the target. When the
  // baked D:\CodexTools literal was removed in favour of Get-Command, the interactive shell still resolved node
  // but the scheduled task could not, and two deploys died at the health check. The resolved paths therefore
  // have to travel into the task action, and this asserts that they do.
  it("carries the resolved toolchain into the SYSTEM-started plane task", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const plane = readDriver("control-plane.ps1");

    assert.ok(deploy.includes("-NodePath") && deploy.includes("-GitPath"),
      "the deploy must name both tool paths somewhere");
    // Backtick-quoted interpolation inside the argument string, which is how the task action is assembled.
    assert.match(deploy, /-InstallRoot `"?\$root`?"? -ControlPort/, "plane arguments must start from the parameters");
    assert.ok(/-NodePath[\s\S]{0,240}-GitPath/.test(deploy.split("$planeArguments =")[1] ?? ""),
      "the ControlPlane task action must receive the tools the deploy already resolved");
    assert.ok((deploy.split("$workerAction =")[1] ?? "").slice(0, 600).includes("-PipeName"),
      "the Worker task action must receive the pipe it was given");
    assert.match(plane, /\$env:PI_SUPERAGENT_NODE = if \(\$NodePath\)/, "control-plane must honour -NodePath first");
    assert.equal(plane.includes("D:\\CodexTools"), false, "control-plane.ps1 must not bake a machine-specific drive");
  });

  // Executed, not grepped: PowerShell 5.1 does not reject unknown -File parameters, so the guard itself has to
  // be observed firing. Each script throws before it dots in the host fence or touches anything, so these calls
  // are safe to run on any machine.
  it("refuses an argument it does not declare, instead of silently continuing", () => {
    for (const script of ["workstation-deploy.ps1", "workstation-os-acceptance.ps1", "control-plane.ps1"]) {
      const { stdout, status } = runPowerShell(
        `. ./deployment/${script} -WorkerLogonTypeWhoseNameIsWrong S4U 2>&1 | Out-String`,
      );
      const text = stdout.trim();
      assert.ok(/Unrecognised arguments/.test(text), `${script} accepted an unknown parameter silently: ${text.slice(0, 160)}`);
      // A refusal that exits 0 is a refusal nobody can see from a script, so the exit code is part of the
      // assertion. My first draft asserted the opposite and failed for the right reason.
      assert.notEqual(status, 0, `${script} refused but exited 0, so a caller would read it as success`);
    }
  });

  // Windows argument parsing turns a trailing backslash before a closing quote into an escaped quote, which
  // shifts every later parameter. That is what broke the ControlPlane task three times on 2026-12-01: the
  // task XML clearly carried -NodePath, yet the plane reported "No Node runtime resolved", because
  // -TaskRoot "\PiSuperAgent-M3\" ate the quote and everything after it landed in the wrong slots.
  // Measured failure: A05 came back NOT_RUN, its result carried no snapshots field, and `@($null)` produced
  // an array of one null element rather than an empty array. The loop then called GetFullPath('') and aborted
  // the whole OS suite after seven rows had already returned data. Missing data must grade as NOT_RUN, not
  // crash the run.
  // The crash moved from line 917 to line 950 after the first guard, which is the lesson: patching one
  // call site is not fixing a class. Every probe-derived path now goes through a helper that returns
  // nothing for nothing, and this asserts no bare GetFullPath([string]$x.path) survives anywhere.
  it("routes every probe-derived path through the null-safe helper", () => {
    const suite = readDriver("workstation-os-acceptance.ps1");
    assert.match(suite, /function Resolve-ProbePath \{/, "the helper must exist");
    assert.equal(suite.includes("GetFullPath([string]"), false, "a bare GetFullPath of a probe field survived");
    assert.ok((suite.match(/Resolve-ProbePath /g) ?? []).length >= 3, "expected the helper at every former site");
  });

  it("treats an absent probe collection as empty, not as one null element", () => {
    const suite = readDriver("workstation-os-acceptance.ps1");
    assert.match(suite, /\$a05Snapshots = if \(\$probe\.a05\.snapshots\) \{ @\(\$probe\.a05\.snapshots\) \} else \{ @\(\) \}/,
      "snapshots must be guarded against a missing field");
    assert.match(suite, /\$a05SnapshotInputs = if \(\$probe\.a05\.resultSha256Inputs\)/,
      "resultSha256Inputs must be guarded the same way");
    const unguarded = suite
      .split("\n")
      .filter((line) => /^\$[A-Za-z0-9_]+ = @\(\$probe\.[A-Za-z0-9_.]+\)\s*$/.test(line.trim()) && line.trim().startsWith("$"));
    assert.deepEqual(unguarded, [], `probe collections still unwrapped directly: ${JSON.stringify(unguarded)}`);
  });

  it("never hands the SYSTEM task a quoted argument ending in a backslash", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const assignment = deploy.split("$planeArguments =")[1] ?? "";
    const quoted = [...assignment.slice(0, 500).matchAll(/`"([^`"]*)`"/g)].map((m) => String(m[1]));
    assert.ok(quoted.length >= 3, `expected quoted values in the plane arguments, found ${quoted.length}`);
    for (const value of quoted) {
      assert.equal(/\\$/.test(value), false, `quoted value ends in a backslash: ${value}`);
    }
    assert.equal(assignment.slice(0, 400).includes("-TaskRoot"), false,
      "-TaskRoot ends with a backslash and control-plane.ps1 never reads it");
  });

  it("requires rotation to be named explicitly", () => {
    const deploy = readDriver("workstation-deploy.ps1");
    const suite = readDriver("workstation-os-acceptance.ps1");

    for (const [name, text] of [["workstation-deploy.ps1", deploy], ["workstation-os-acceptance.ps1", suite]] as Array<[string, string]>) {
      assert.match(text, /\[switch\] \$AllowWorkerPasswordRotation/, name + " has no explicit rotation opt-in");
      assert.match(text, /\} elseif \(\$AllowWorkerPasswordRotation\) \{/, name + " still rotates on an untaken default branch");
      // The dangerous shape: Set-LocalUser reachable with no guard above it.
      const rotate = text.indexOf("Set-LocalUser -Name 'pi-worker' -Password");
      const optIn = text.indexOf("} elseif ($AllowWorkerPasswordRotation) {");
      assert.ok(optIn >= 0 && rotate > optIn, name + " can rotate without the switch");
    }
  });
});

// Why this block exists: the OS suite builds the worker-side probe by writing a here-string out to a script
// and running it as pi-worker through a scheduled task. Anything that here-string reads from the parent scope
// is simply absent there. A05 and A46 both graded NOT_RUN on the real target because the probe assigned
// `PI_SUPERAGENT_EXPECTED_WORKER_SID = $workerSid`, a variable that exists only in the parent, so the two
// identity rows never ran. A03's fifth probe read a model audit file that a plane with a placeholder
// credential never writes, and scored "not denied" for a path that did not exist. Both are harness bugs, and
// both are worth pinning textually because they can only be observed on a target that costs wall clock.
describe("workstation OS suite forwards identity and seeds its own denial targets", () => {
  const suite = readDriver("workstation-os-acceptance.ps1");

  function probeHereString(): string {
    const start = suite.indexOf("$workerProbe = @'\n");
    assert.ok(start >= 0, "the worker probe here-string is no longer identifiable");
    const end = suite.indexOf("\n'@\n", start);
    assert.ok(end > start, "the worker probe here-string is unterminated");
    return suite.slice(start, end);
  }

  it("carries the approved worker SID in by substitution, not by a parent-scope read", () => {
    const probe = probeHereString();
    // Only the assignments matter; the here-string also saves and restores the variable through
    // `$env:... = $env:...`, which is inert in the worker context.
    const assignments = probe.split("\n")
      .filter((line) => /^\s*\$env:PI_SUPERAGENT_EXPECTED_WORKER_SID =/.test(line));
    assert.ok(assignments.length >= 2,
      `expected the SID to reach both A05 and A46, found ${assignments.length} assignment(s)`);
    for (const line of assignments) {
      assert.ok(/PI_SUPERAGENT_EXPECTED_WORKER_SID = '__EXPECTED_WORKER_SID__'/.test(line),
        `SID must arrive through the substituted placeholder: ${line.trim()}`);
      assert.equal(line.includes("$workerSid"), false,
        "the probe reads a parent-scope variable that cannot exist as pi-worker");
    }
    assert.match(suite, /\.Replace\('__EXPECTED_WORKER_SID__', \$workerSid\)/,
      "the placeholder is never substituted, so the probe would receive the literal token");
  });

  it("leaves no here-string placeholder unsubstituted", () => {
    const probe = probeHereString();
    const tokens = [...new Set([...probe.matchAll(/__[A-Z0-9_]+__/g)].map((match) => match[0]))];
    assert.ok(tokens.length >= 4, `expected the substitution scheme to still be in use, found ${tokens.length}`);
    const parentScope = suite.slice(suite.indexOf("\n'@\n"));
    for (const token of tokens) {
      assert.ok(parentScope.includes(`Replace('${token}'`), `${token} has no matching Replace call`);
    }
  });

  it("seeds the A03 model audit target before the worker probe runs, and grades it as a denial", () => {
    const seeding = suite.indexOf('$modelLogPath = "$root\\data\\model-usage.jsonl"');
    const registration = suite.indexOf("Register-ScheduledTask -TaskPath $taskPath -TaskName $probeTaskName");
    assert.ok(seeding >= 0, "the model-log canary is no longer seeded");
    assert.ok(registration > seeding,
      "the model-log canary must be written before the probe task runs, or A03 tests an absent file again");
    assert.match(suite, /\$modelLogProbe\.Count -eq 1/, "A03 no longer requires the model-log entry to exist");
    assert.match(suite, /\$modelLogProbe\[0\]\.errorType -eq 'System\.UnauthorizedAccessException'/,
      "A03 accepts any non-read for the model audit instead of a genuine access denial");
    assert.match(suite, /modelLog = \[ordered\]@\{/,
      "the artifact must record whether the fifth path was seeded or pre-existing");
  });
});
