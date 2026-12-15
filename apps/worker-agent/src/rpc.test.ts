import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
  buildPiArguments, buildPiEnvironment, clearPiAgentCredentials, PiRpcClient, piToolsForRole,
  preparePiAgentDirectory, promptFailureMessage, type RpcOptions,
} from "./rpc.js";

function options(): RpcOptions {
  return {
    role: "Reviewer",
    workspacePath: "C:\\work\\T-1\\verify",
    mandatePath: "C:\\PiSuperAgent\\control\\exports\\T-1\\mandate.json",
    runtimePath: "C:\\PiSuperAgent\\control\\exports\\T-1\\commands.json",
    approvalHash: "a".repeat(64),
    assignmentId: "00000000-0000-4000-8000-000000000001",
    leaseGeneration: 7,
    brokerToken: "short-lived-broker-token",
    brokerPort: 4318,
    soulPath: "C:\\PiSuperAgent\\app\\config\\SOUL.md",
    gateExtensionPath: "C:\\PiSuperAgent\\app\\apps\\worker-agent\\dist\\boundary-gate.js",
    piCliPath: "C:\\PiSuperAgent\\runtime\\pi-1.5.2\\cli.js",
    nodeExecutable: "C:\\node.exe",
    powerShellExecutable: "C:\\powershell.exe",
    workerHome: "C:\\Users\\pi-worker",
    environment: {
      PATH: "C:\\Windows\\System32",
      PATHEXT: ".EXE;.CMD",
      SYSTEMROOT: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      UPSTREAM_API_KEY: "administrator-secret",
      GITHUB_TOKEN: "remote-write-secret",
    },
    onPendingAction: () => {},
    onSettled: () => {},
    onFailure: () => {},
  };
}

describe("Pi role and environment boundary", () => {
  it("grants Reviewer only read-only tools", () => {
    assert.equal(piToolsForRole("Reviewer"), "read,grep,find,ls");
    assert.doesNotMatch(piToolsForRole("Reviewer"), /write|edit|shell|powershell/);
    assert.equal(piToolsForRole("Worker", "read_only"), "read,grep,find,ls,delegate_agent,agent_status,cancel_agent");
    const args = buildPiArguments(options());
    assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
    assert.match(args.at(-1) ?? "", /^superagent-reviewer-/);
  });

  it("grants a coordinator only the read and TeamPlan control tools", () => {
    const coordinator = options();
    coordinator.role = "Worker";
    coordinator.agentMode = "read_only";
    coordinator.agentRole = "coordinator";
    const tools = piToolsForRole(coordinator.role, coordinator.agentMode, coordinator.agentRole);
    assert.match(tools, /submit_team_plan/);
    assert.match(tools, /request_finalization/);
    assert.doesNotMatch(tools, /write|edit|powershell|delegate_agent|background_job/);
    const args = buildPiArguments(coordinator);
    assert.match(args[args.indexOf("--tools") + 1] ?? "", /submit_team_plan/);
    const environment = buildPiEnvironment(coordinator);
    assert.equal(environment.PI_SUPERAGENT_AGENT_ROLE, "coordinator");
    assert.equal(environment.PI_SUPERAGENT_AGENT_MODE, "read_only");
  });

  it("drops administrator credentials and keeps only the scoped Worker environment", () => {
    const environment = buildPiEnvironment(options());
    assert.equal(environment.UPSTREAM_API_KEY, undefined);
    assert.equal(environment.GITHUB_TOKEN, undefined);
    assert.equal(environment.PATH, "C:\\Windows\\System32");
    assert.equal(environment.USERPROFILE, "C:\\Users\\pi-worker");
    assert.equal(environment.PI_SUPERAGENT_LEASE_GENERATION, "7");
  });

  it("supports an isolated Pi agent directory without changing the default", () => {
    const isolated = options();
    isolated.piAgentDir = "C:\\work\\a02\\agent";
    assert.equal(buildPiEnvironment(isolated).PI_CODING_AGENT_DIR, "C:\\work\\a02\\agent");
    assert.equal(buildPiEnvironment(options()).PI_CODING_AGENT_DIR, "C:\\Users\\pi-worker\\agent");
  });

  it("isolates and clears short-lived broker credentials per AgentNode", () => {
    const workerHome = mkdtempSync(path.join(tmpdir(), "pi-agent-directory-"));
    const source = path.join(workerHome, "agent");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "models.json"), '{"providers":{}}\n');
    writeFileSync(path.join(source, "settings.json"), "{}\n");
    try {
      const first = preparePiAgentDirectory(workerHome, "00000000-0000-4000-8000-000000000001", "first-broker-token");
      const second = preparePiAgentDirectory(workerHome, "00000000-0000-4000-8000-000000000002", "second-broker-token");
      assert.notEqual(first, second);
      assert.deepEqual(JSON.parse(readFileSync(path.join(first, "auth.json"), "utf8")), {
        upstream: { type: "api_key", key: "first-broker-token" },
      });
      assert.deepEqual(JSON.parse(readFileSync(path.join(second, "auth.json"), "utf8")), {
        upstream: { type: "api_key", key: "second-broker-token" },
      });
      assert.equal(readFileSync(path.join(first, "models.json"), "utf8"), '{"providers":{}}\n');
      clearPiAgentCredentials(first);
      assert.equal(existsSync(path.join(first, "auth.json")), false);
      assert.equal(existsSync(path.join(second, "auth.json")), true);
    } finally {
      rmSync(workerHome, { recursive: true, force: true });
    }
  });

  it("distinguishes RPC rejection from a handled prompt and redacts credentials", () => {
    const rejected = promptFailureMessage({
      success: false,
      data: { disposition: "handled", error: "Bearer secret-token\nauthorization: another-secret" },
    });
    assert.match(rejected, /success=false, disposition=handled/);
    assert.match(rejected, /Bearer \[REDACTED\]/);
    assert.doesNotMatch(rejected, /secret-token|another-secret/);

    const handled = promptFailureMessage({ success: true, data: { disposition: "handled" } });
    assert.match(handled, /without starting it/);
    assert.doesNotMatch(handled, /success=false/);
  });

  it("retains sanitized extension errors in RPC diagnostics", () => {
    const client = new PiRpcClient(options());
    const record = {
      type: "extension_error",
      extensionPath: "C:\\PiSuperAgent\\boundary-gate.js",
      error: "Bearer extension-secret\ntoken=another-secret",
    };
    (client as any).drain(`${JSON.stringify(record)}\n`);
    const diagnostics = client.getDiagnostics();
    assert.match(diagnostics, /boundary-gate\.js/);
    assert.match(diagnostics, /Bearer \[REDACTED\]/);
    assert.doesNotMatch(diagnostics, /extension-secret|another-secret/);
  });

  it("fails an RPC turn on provider errors instead of reporting it settled", () => {
    let settledCalls = 0;
    let failure = "";
    const client = new PiRpcClient({
      ...options(),
      onSettled: () => { settledCalls += 1; },
      onFailure: (error) => { failure = error; },
    });
    (client as any).drain(`${JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "Bearer provider-secret rejected the request" },
    })}\n`);
    (client as any).drain(`${JSON.stringify({ type: "agent_settled" })}\n`);

    assert.match(failure, /Bearer \[REDACTED\] rejected the request/);
    assert.doesNotMatch(failure, /provider-secret/);
    assert.equal(settledCalls, 0);
  });

  it("serializes follow-up prompts and leaves initial prompts in fail-closed mode", async () => {
    const client = new PiRpcClient(options());
    const commands: Record<string, unknown>[] = [];
    (client as any).send = async (command: Record<string, unknown>) => {
      commands.push(command);
      return { success: true, data: { disposition: "queued" } };
    };

    await client.prompt("queued work", "followUp");
    await client.prompt("initial work");

    assert.deepEqual(commands, [
      { type: "prompt", message: "queued work", streamingBehavior: "followUp" },
      { type: "prompt", message: "initial work" },
    ]);
  });
});
