import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
  buildCodexExecArguments,
  buildCodexInvocation,
  CodexRuntimeAdapter,
  parseCodexUsage,
  prepareCodexRunHome,
  type CodexRuntimeOptions,
} from "./codex-adapter.js";

function options(cliPath: string): CodexRuntimeOptions {
  return {
    cliPath,
    sourceHomePath: "C:\\profile",
    runHomePath: "C:\\worker\\codex-runtime\\agent",
    workspacePath: "C:\\work\\ticket",
    model: "gpt-6-astra",
    reasoning: "xhigh",
    sandbox: "workspace-write",
    nodeExecutable: "C:\\node.exe",
    powerShellExecutable: "C:\\powershell.exe",
    environment: {},
    callbacks: {
      onPendingAction: () => {},
      onSettled: () => {},
      onFailure: () => {},
    },
  };
}

describe("Codex runtime command boundary", () => {
  it("uses machine-readable ephemeral exec with a fixed sandbox and model", () => {
    const args = buildCodexExecArguments(options("codex.exe"));
    assert.ok(args.includes("--json"));
    assert.ok(args.includes("--ephemeral"));
    assert.ok(args.includes("--skip-git-repo-check"));
    assert.ok(args.includes("-C"));
    assert.ok(args.includes("-s"));
    assert.ok(args.includes("workspace-write"));
    assert.ok(args.includes("-m"));
    assert.ok(args.includes("gpt-6-astra"));
    assert.ok(args.includes('model_reasoning_effort="xhigh"'));
    assert.ok(!args.includes("--dangerously-bypass-approvals-and-sandbox"));
    assert.equal(args.at(-1), "-");
  });

  it("executes a PowerShell shim without a command shell", () => {
    const invocation = buildCodexInvocation(options("C:\\tools\\codex.ps1"), ["--version"]);
    assert.equal(invocation.executable, "C:\\powershell.exe");
    assert.deepEqual(invocation.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
    assert.equal(invocation.shell, false);
  });

  it("rejects shell shims that would make argument quoting part of the security boundary", () => {
    assert.throws(
      () => buildCodexInvocation(options("C:\\tools\\codex.cmd"), ["--version"]),
      /shims are not accepted/,
    );
  });

  it("creates a minimal run home without plugins, MCP servers, project trust, or notify hooks", () => {
    const source = mkdtempSync(path.join(tmpdir(), "superagent-codex-source-"));
    const run = path.join(source, "run-home");
    writeFileSync(path.join(source, "catalog.json"), "{\"models\":[]}\n");
    writeFileSync(path.join(source, "auth.json"), "{\"test\":true}\n");
    writeFileSync(path.join(source, "config.toml"), [
      "model = \"gpt-6-astra\"",
      "model_provider = \"custom\"",
      "model_catalog_json = \"catalog.json\"",
      "notify = [",
      "  \"C:\\\\tools\\\\notify.exe\",",
      "  \"turn-ended\"",
      "]",
      "[model_providers.custom]",
      "name = \"custom\"",
      "[marketplaces.openai]",
      "source = \"https://example.invalid/plugins.git\"",
      "[plugins.\"example@market\"]",
      "enabled = true",
      "[mcp_servers.example]",
      "command = \"example.exe\"",
      "[projects.'c:\\\\work']",
      "trust_level = \"trusted\"",
      "[desktop]",
      "enabled = true",
      "[windows]",
      "sandbox = \"elevated\"",
      "",
    ].join("\n"));

    prepareCodexRunHome(source, run);
    const config = readFileSync(path.join(run, "config.toml"), "utf8");
    assert.match(config, /model_provider = "custom"/);
    assert.match(config, /model_catalog_json = "catalog.json"/);
    assert.match(config, /\[windows\]/);
    assert.doesNotMatch(config, /notify|marketplaces|plugins|mcp_servers|projects|desktop/);
    assert.ok(existsSync(path.join(run, "catalog.json")));
    assert.ok(existsSync(path.join(run, "auth.json")));
    rmSync(source, { recursive: true, force: true });
  });

  it("strictly parses Codex raw usage and preserves cached and reasoning counters", () => {
    assert.deepEqual(parseCodexUsage({
      input_tokens: 12840,
      cached_input_tokens: 12544,
      output_tokens: 53,
      reasoning_output_tokens: 41,
    }), {
      inputTokens: 12840,
      cachedInputTokens: 12544,
      outputTokens: 53,
      reasoningOutputTokens: 41,
    });
    assert.equal(parseCodexUsage({
      input_tokens: 10,
      cached_input_tokens: 11,
      output_tokens: 1,
      reasoning_output_tokens: 0,
    }), null);
    assert.equal(parseCodexUsage({
      input_tokens: 10,
      cached_input_tokens: 2,
      output_tokens: 1,
      reasoning_output_tokens: 2,
    }), null);
  });

  it("reports turn usage before settling a successful Codex execution", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-codex-runtime-"));
    const sourceHome = path.join(root, "source-home");
    const runHome = path.join(root, "run-home");
    const workspace = path.join(root, "workspace");
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(sourceHome, "config.toml"), "model = \"gpt-6-astra\"\n");
    const cliPath = path.join(root, "fake-codex.mjs");
    writeFileSync(cliPath, `
if (process.argv.includes("--version")) {
  console.log("fake-codex 1.0.0");
  process.exit(0);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-usage" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "usage-ok" } }));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: {
    input_tokens: 12840,
    cached_input_tokens: 12544,
    output_tokens: 53,
    reasoning_output_tokens: 41
  }
}));
setInterval(() => {}, 1000);
`);
    const events: string[] = [];
    const runtime = new CodexRuntimeAdapter({
      ...options(cliPath),
      sourceHomePath: sourceHome,
      runHomePath: runHome,
      workspacePath: workspace,
      nodeExecutable: process.execPath,
      callbacks: {
        onPendingAction: () => {},
        onExecutorUsage: (usage) => events.push(`usage:${usage.cachedInputTokens}`),
        onSettled: (text) => events.push(`settled:${text}`),
        onFailure: (error) => events.push(`failure:${error}`),
      },
    });
    try {
      await runtime.start();
      await runtime.prompt("Return usage.");
      const deadline = Date.now() + 10_000;
      while (!events.some((event) => event.startsWith("settled:")) && !events.some((event) => event.startsWith("failure:")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(events, ["usage:12544", "settled:usage-ok"]);
    } finally {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("fails closed when Codex completes without usage", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-codex-runtime-missing-"));
    const sourceHome = path.join(root, "source-home");
    const runHome = path.join(root, "run-home");
    const workspace = path.join(root, "workspace");
    mkdirSync(sourceHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(sourceHome, "config.toml"), "model = \"gpt-6-astra\"\n");
    const cliPath = path.join(root, "fake-codex.mjs");
    writeFileSync(cliPath, `
if (process.argv.includes("--version")) {
  console.log("fake-codex 1.0.0");
  process.exit(0);
}
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "missing-usage" } }));
console.log(JSON.stringify({ type: "turn.completed" }));
setInterval(() => {}, 1000);
`);
    const events: string[] = [];
    const runtime = new CodexRuntimeAdapter({
      ...options(cliPath),
      sourceHomePath: sourceHome,
      runHomePath: runHome,
      workspacePath: workspace,
      nodeExecutable: process.execPath,
      callbacks: {
        onPendingAction: () => {},
        onSettled: () => events.push("settled"),
        onFailure: (error) => events.push(`failure:${error}`),
      },
    });
    try {
      await runtime.start();
      await runtime.prompt("Return without usage.");
      const deadline = Date.now() + 10_000;
      while (!events.some((event) => event.startsWith("failure:")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(events.some((event) => event === "settled"), false);
      assert.match(events.find((event) => event.startsWith("failure:")) ?? "", /did not include valid token usage/);
    } finally {
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
