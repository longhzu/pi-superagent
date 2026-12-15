import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

// CARD-OS-RERUN: the eleven literal host refusals became an approved-host list. Re-anchoring must
// not weaken the fence, so most cases here assert a refusal: an unapproved host, an empty list and
// an all-blank list must all stay closed.
//
// Corrected 2026-11-29 after CARD-HOST-IDENTITY-MISINSTALL. An earlier edit here claimed the target had been
// renamed to this workstation and rewrote these assertions to match, which is exactly backwards: the fence
// exists so that the machine running the code CANNOT satisfy a target-only gate by being the machine running
// the code. The original assertion - the default must refuse this host - was correct and is restored.
//
// The assertions stay host-independent, which is the one thing worth keeping from the bad edit: they must
// pass identically on the workstation, on pi-prod-host and on the real target, so they derive the expected answer
// from the target constant rather than assuming which machine is executing.
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..", "..");
const CURRENT_HOST = hostname().toLowerCase();
const TARGET_HOST = "acceptance-node-01";
const WORKSTATION = "workstation-node";
const OTHER_HOST = "unapproved-other-pc";

// The helper is plain .mjs, so it is exercised through a child process the way the other acceptance
// scripts are, rather than imported into the typed workspace.
function probeHelper(expression: string, targetHosts?: string): string {
  const env = { ...process.env };
  delete env.PI_SUPERAGENT_TARGET_HOSTS;
  if (targetHosts !== undefined) env.PI_SUPERAGENT_TARGET_HOSTS = targetHosts;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { approvedTargetHosts, currentHostIsApproved, isApprovedTargetHost, normalizeHost, offTargetReason } `
    + `from ${JSON.stringify(new URL(`file://${repoRoot}/scripts/target-host.mjs`).href)};\n`
    + `try { console.log(JSON.stringify(${expression})); } catch (e) { console.log('THREW: ' + e.message); }`,
  ], { cwd: repoRoot, env, encoding: "utf8", timeout: 60_000 });
  return `${result.stdout ?? ""}`.trim();
}

describe("approved target host fence", () => {
  it("defaults to the single acceptance target and admits nothing else", () => {
    assert.equal(probeHelper("approvedTargetHosts()"), JSON.stringify([TARGET_HOST]));
    // Approval of the running host must follow from its name against the target, never from it being the host.
    assert.equal(probeHelper("currentHostIsApproved()"), CURRENT_HOST === TARGET_HOST ? "true" : "false");
    assert.equal(probeHelper(`isApprovedTargetHost("${OTHER_HOST}")`), "false");
  });

  it("never lets the Windows workstation satisfy a target-only gate", () => {
    // This is the regression CARD-HOST-IDENTITY-MISINSTALL exists for. The workstation is where the agent
    // session runs; it is not the acceptance target, and no default, no rename and no "this is the box I am on"
    // reasoning may ever make it one.
    assert.notEqual(TARGET_HOST, WORKSTATION, "the target constant must never be a workstation name");
    assert.equal(probeHelper(`isApprovedTargetHost("${WORKSTATION}")`), "false",
      "WORKSTATION-NODE must not be approved as an acceptance target");
    assert.equal(probeHelper("approvedTargetHosts()").includes(WORKSTATION), false);
  });

  it("admits a host the operator approved, case-insensitively", () => {
    assert.equal(probeHelper("currentHostIsApproved()", hostname().toUpperCase()), "true");
    assert.equal(probeHelper(`isApprovedTargetHost("  ${CURRENT_HOST}  ")`, CURRENT_HOST), "true");
  });

  it("admits an approved host inside a multi-host list", () => {
    const list = `${OTHER_HOST}, ${CURRENT_HOST}`;
    assert.equal(probeHelper("approvedTargetHosts()", list), JSON.stringify([OTHER_HOST, CURRENT_HOST]));
    assert.equal(probeHelper("currentHostIsApproved()", list), "true");
  });

  it("refuses a host that is not on the approved list", () => {
    assert.equal(probeHelper("currentHostIsApproved()", OTHER_HOST), "false");
  });

  it("treats an empty approved list as a hard failure, not an allow-all default", () => {
    for (const value of ["", " ", " , ", "unknown", " , unknown , "]) {
      assert.match(probeHelper("approvedTargetHosts()", value),
        /^THREW: A target host must be approved through PI_SUPERAGENT_TARGET_HOSTS/);
      assert.match(probeHelper("currentHostIsApproved()", value),
        /^THREW: A target host must be approved through PI_SUPERAGENT_TARGET_HOSTS/);
    }
  });

  it("never resolves a blank or unknown host name to an approval", () => {
    for (const value of ['""', '"   "', '"unknown"', "null", "undefined", "42"]) {
      assert.equal(probeHelper(`isApprovedTargetHost(${value})`, CURRENT_HOST), "false");
    }
    assert.equal(probeHelper('normalizeHost("unknown")', CURRENT_HOST), "null");
  });

  it("names the approved list and the actual host in the refusal reason", () => {
    // Forced off-target: with the default now matching this machine, the refusal message has to be produced by
    // an explicit list that excludes it, which is also the case a real unapproved host is in.
    const reason = JSON.parse(probeHelper('offTargetReason("A05")', OTHER_HOST)) as string;
    assert.match(reason, /Production A05 evidence/);
    assert.match(reason, new RegExp(OTHER_HOST));
    assert.match(reason, new RegExp(CURRENT_HOST));
  });
});

describe.skipIf(process.platform !== "win32")("PowerShell approved host fence", () => {
  const runPowerShell = (script: string): { status: number; stdout: string } => {
    const result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
      cwd: repoRoot, encoding: "utf8", timeout: 120_000,
    });
    return { status: result.status ?? -1, stdout: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  };

  const assertHost = (args: string): string => {
    const { stdout } = runPowerShell(
      `. ./deployment/target-host.ps1; try { Assert-SuperAgentApprovedHost ${args}; 'ALLOWED' } `
      + `catch { 'REFUSED: ' + $_.Exception.Message }`,
    );
    return stdout.trim();
  };

  it("refuses this host by default and admits it only when an operator says so", () => {
    // Restored after the misidentification. This Windows box is the workstation, so the default target list
    // must refuse it; an explicit approval is still honoured, which keeps the escape hatch operator-owned.
    const onTarget = hostname().toLowerCase() === TARGET_HOST;
    const noArgument = assertHost("");
    if (onTarget) assert.equal(noArgument, "ALLOWED");
    else assert.match(noArgument, /^REFUSED: /,
      "a workstation must not satisfy the default target list by being the machine the shell runs on");
    assert.equal(assertHost(`-ApprovedHosts @('${hostname()}')`), "ALLOWED");
    assert.match(assertHost(`-ApprovedHosts @('${OTHER_HOST}')`), /^REFUSED: /);
  });

  it("refuses an explicitly empty approved list instead of falling back to the default", () => {
    // Regression for a real defect found on 2026-11-29: PowerShell treats @() and @('') as falsy, so the guard
    // used to skip past an explicit empty list and admit the default host. That made "approved by nobody"
    // behave like "approved by the default", which is the opposite of a fence.
    assert.match(assertHost("-ApprovedHosts @()"), /^REFUSED: /);
    assert.match(assertHost("-ApprovedHosts @('')"), /^REFUSED: /);
  });

  it("reads the approved list from PI_SUPERAGENT_TARGET_HOSTS", () => {
    const { stdout } = runPowerShell(
      `$env:PI_SUPERAGENT_TARGET_HOSTS='${hostname()}'; . ./deployment/target-host.ps1; `
      + `try { Assert-SuperAgentApprovedHost; 'ALLOWED' } catch { 'REFUSED: ' + $_.Exception.Message }`,
    );
    assert.equal(stdout.trim(), "ALLOWED");
  });

  // Found on 2026-11-26: the fence read only $env:COMPUTERNAME, which a stripped parent process can
  // leave empty, and an empty name was reported as "this host is not approved". The resolution order is
  // now environment, then MachineName, then the hostname binary, so the machine still recognises itself.
  it("resolves the host name without relying on COMPUTERNAME alone", () => {
    const { stdout } = runPowerShell(
      `Remove-Item Env:COMPUTERNAME -ErrorAction SilentlyContinue; . ./deployment/target-host.ps1; `
      + `$current = Get-SuperAgentCurrentHost; `
      + `if ($current -and $current -eq '${hostname()}'.ToLowerInvariant()) { 'RESOLVED' } else { "UNRESOLVED:$current" }`,
    );
    assert.equal(stdout.trim(), "RESOLVED");

    const admitted = runPowerShell(
      `Remove-Item Env:COMPUTERNAME -ErrorAction SilentlyContinue; . ./deployment/target-host.ps1; `
      + `try { Assert-SuperAgentApprovedHost -ApprovedHosts @('${hostname()}'); 'ALLOWED' } `
      + `catch { 'REFUSED: ' + $_.Exception.Message }`,
    );
    assert.equal(admitted.stdout.trim(), "ALLOWED", "an approved machine must be admitted with COMPUTERNAME unset");
  });

  it("treats an all-blank or unknown approved list as a hard failure", () => {
    for (const list of ["@('  ','')", "@('unknown')"]) {
      const { stdout } = runPowerShell(
        `. ./deployment/target-host.ps1; try { Get-SuperAgentApprovedHosts -ApprovedHosts ${list} | Out-Null; `
        + `'ALLOWED' } catch { 'REFUSED: ' + $_.Exception.Message }`,
      );
      assert.match(stdout.trim(), /^REFUSED: A target host must be approved/);
    }
  });

  it("leaves no literal host refusal in the deployment drivers", () => {
    const drivers = [
      "control-plane.ps1", "workstation-deploy.ps1", "workstation-inspect.ps1",
      "workstation-e2e.ps1", "m1-restart-probe.ps1", "workstation-os-acceptance.ps1",
    ];
    for (const driver of drivers) {
      const { stdout } = runPowerShell(
        `$c = Get-Content -Raw './deployment/${driver}'; `
        + `if ($c -match "COMPUTERNAME\\s*-n(e|otin)\\s*'ACCEPTANCE-NODE-01'") { 'LITERAL' } else { 'CLEAN' }`,
      );
      assert.equal(stdout.trim(), "CLEAN", `${driver} still refuses a literal host name`);
    }
  });
});
