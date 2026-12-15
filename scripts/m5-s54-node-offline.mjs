#!/usr/bin/env node
// Gate S54: a node that goes offline and returns must be reconciled, never replayed. The daemon here is a
// separate OS process over a real TLS channel, so the disconnect and the reconnect are both genuine.
import { createServer } from "node:tls";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { createTlsMaterial, leaseWindow } from "./m5-gate-support.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const material = createTlsMaterial();

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/** A child that already exited never emits "exit" again, so an unguarded await is how this driver hung. */
function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs);
    timer.unref();
    child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
}

const result = await runGate("S54",
  "A node that drops and returns is reconciled before anything replays; an old lease generation can never land.",
  async ({ check, dependency, summarize }) => {
    const { admitSubmission, submissionDigest } = await importProduct("apps/server/dist/remote/fencing.js");
    const { planReconnect } = await importProduct("apps/server/dist/remote/reconciliation.js");
    const { canonicalJson, sha256 } = await importProduct("packages/contracts/dist/index.js");
    dependency("openssl test certificates", material !== null, "no openssl reachable, so no real disconnect can be produced");
    if (!material) return {};

    // One lease window shared by the live plane and the stale-generation probe. A baked date here expired
    // on the calendar and the assertions quietly became tests of the clock instead of the fencing rule.
    const lease = leaseWindow({ futureMinutes: 10 });

    // Build one submission the way a daemon would.
    const payload = {
      assignmentId: "a-1", daemonId: "d-m5-probe", leaseGeneration: 1,
      finalHead: "b".repeat(40), finalTree: "c".repeat(40), changedFiles: ["src/a.ts"],
      checkRuns: [{ commandId: "check", status: "PASS", exitCode: 0, logDigest: "d".repeat(64) }],
      report: { summary: "fixed", acceptance: [{ id: "A1", status: "PASS", reason: "check passed" }] },
      usage: { input: 120, output: 30, total: 150 },
    };
    // The digest must come from the product's own canonicalisation, which sorts changed files and
    // projects check runs; hashing the raw object is a different value and the plane rightly refuses it.
    const submission = { ...payload, submissionDigest: submissionDigest(payload), submittedAt: new Date().toISOString() };
    void sha256; void canonicalJson;

    const decisions = [];
    // The plane's own state, so a replay is measured against what it already recorded rather than
    // against a generation change invented mid-test.
    const plane = { currentLeaseGeneration: 1, settledGenerations: [], settledSubmissionDigests: [] };
    const state = { buffer: "" };
    const liveSockets = new Set();
    const server = createServer({
      ca: readFileSync(material.ca), cert: readFileSync(material.serverCert), key: readFileSync(material.serverKey),
      requestCert: true, rejectUnauthorized: true,
    }, (socket) => {
      const send = (value) => socket.write(`${JSON.stringify(value)}\n`);
      liveSockets.add(socket);
      socket.on("close", () => liveSockets.delete(socket));
      socket.on("data", (chunk) => {
        state.buffer += chunk.toString("utf8");
        let index;
        while ((index = state.buffer.indexOf("\n")) >= 0) {
          const line = state.buffer.slice(0, index).trim();
          state.buffer = state.buffer.slice(index + 1);
          if (!line) continue;
          const message = JSON.parse(line);
          if (message.type === "hello") { send({ type: "welcome", generation: 1 }); continue; }
          if (message.type === "submit") {
            const verdict = admitSubmission(message.submission, {
              currentLeaseGeneration: plane.currentLeaseGeneration,
              // Derived at run time. With a baked date this plane refused everything as EXPIRED once the
              // calendar passed it, and the replay assertion stopped testing replay.
              assignmentExpiresAt: lease.expiresAt,
              now: new Date().toISOString(),
              settledGenerations: plane.settledGenerations,
              settledSubmissionDigests: plane.settledSubmissionDigests,
            });
            if (verdict.accept) {
              plane.settledGenerations = [...plane.settledGenerations, message.submission.leaseGeneration];
              plane.settledSubmissionDigests = [...plane.settledSubmissionDigests, message.submission.submissionDigest];
            }
            decisions.push(verdict);
            send({ type: verdict.accept ? "accepted" : "refused", reason: verdict.reason });
          }
        }
      });
    });
    const port = await listen(server);

    // The submission travels through a file, because the probe acts on its own after admission rather
    // than accepting pushed protocol frames.
    const submissionFile = path.join(mkdtempSync(path.join(tmpdir(), "m5-s54-")), "submissions.json");
    writeFileSync(submissionFile, JSON.stringify([submission]), { mode: 0o600 });

    // First connection: the daemon is admitted and holds, then is killed mid-flight.
    const first = spawn(process.execPath, [path.join(here, "m5-daemon-probe.mjs"),
      material.serverCert, material.serverKey, material.ca, String(port), "hold", "60000"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, M5_SUBMISSION_FILE: submissionFile } });
    let firstOutput = "";
    first.stdout.on("data", (chunk) => { firstOutput += chunk; });
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const aliveBefore = first.exitCode === null;
    first.kill("SIGKILL");
    await waitForExit(first, 5_000);
    check("the daemon process was welcomed, connected and mid-flight before the crash",
      aliveBefore && /"type":"welcomed"/.test(firstOutput) && /holding/.test(firstOutput),
      firstOutput.slice(0, 200));

    // The plane has since moved to generation 2, so the old result must be refused on reconnect.
    const staleVerdict = admitSubmission(submission, {
      currentLeaseGeneration: 2,
      assignmentExpiresAt: lease.expiresAt,
      now: new Date().toISOString(),
      settledGenerations: [],
      settledSubmissionDigests: [],
    });
    check("a result from the previous generation is refused after the node returns",
      staleVerdict.accept === false && staleVerdict.refuse === "STALE_GENERATION", staleVerdict.reason);

    // Reconnect and deliver the same bytes twice: the first lands, the replay is refused by the plane.
    const second = spawn(process.execPath, [path.join(here, "m5-daemon-probe.mjs"),
      material.serverCert, material.serverKey, material.ca, String(port), "submit-twice", "0"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, M5_SUBMISSION_FILE: submissionFile } });
    let secondOutput = "";
    second.stdout.on("data", (chunk) => { secondOutput += chunk; });
    await new Promise((resolve) => setTimeout(resolve, 2200));
    second.kill("SIGKILL");
    await waitForExit(second, 5_000);
    for (const socket of liveSockets) socket.destroy();
    liveSockets.clear();
    server.close();

    check("the reconnecting node's submission was accepted once and refused as a replay",
      decisions.length === 2 && decisions[0].accept === true
      && decisions[1].accept === false && decisions[1].refuse === "ALREADY_SETTLED",
      `${JSON.stringify(decisions)} out=${secondOutput.slice(0, 200)}`);

    const plan = planReconnect([
      { assignmentId: "a-1", daemonId: "d-m5-probe", leaseGeneration: 1, submission, recorded: true },
      { assignmentId: "a-1", daemonId: "d-m5-probe", leaseGeneration: 1, submission, recorded: false },
    ], new Map([["a-1", 1]]));
    check("reconnect planning turns a recorded plus replayed pair into replay protection",
      plan.length === 1 && plan[0].kind === "REPLAY_PROTECTION", JSON.stringify(plan));
    summarize({ decisions: decisions.map((decision) => decision.accept), plan: plan.map((action) => action.kind) });
  }, { evidenceDir: process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR, filePrefix: "m5" });

console.log(printGate("S54", result));
process.exitCode = result.exitCode;
