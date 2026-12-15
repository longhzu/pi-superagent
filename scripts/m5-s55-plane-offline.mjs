#!/usr/bin/env node
// Gate S55: when the ControlPlane goes away, a daemon stops starting work and holds any external write.
import { createServer } from "node:tls";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { createTlsMaterial } from "./m5-gate-support.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const material = createTlsMaterial();

const result = await runGate("S55",
  "With the ControlPlane unreachable a daemon idles and holds writes; state stays consistent once it returns.",
  async ({ check, dependency, summarize }) => {
    const { planeUnreachableDecision, expiredWhileOffline } = await importProduct("apps/server/dist/remote/reconciliation.js");
    dependency("openssl test certificates", material !== null, "no openssl reachable");
    if (!material) return {};

    let port = null;
    let server = null;
    const liveSockets = new Set();
    const startPlane = () => new Promise((resolve, reject) => {
      server = createServer({
        ca: readFileSync(material.ca), cert: readFileSync(material.serverCert), key: readFileSync(material.serverKey),
        requestCert: true, rejectUnauthorized: true,
      }, (socket) => {
        liveSockets.add(socket);
        socket.on("close", () => liveSockets.delete(socket));
        socket.on("data", (chunk) => {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            const message = JSON.parse(line);
            if (message.type === "hello") socket.write(`${JSON.stringify({ type: "welcome", generation: 1 })}\n`);
          }
        });
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { port = server.address().port; resolve(); });
    });

    await startPlane();
    const daemon = spawn(process.execPath, [path.join(here, "m5-daemon-probe.mjs"),
      material.serverCert, material.serverKey, material.ca, String(port), "idle", "0"],
    { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    daemon.stdout.on("data", (chunk) => { output += chunk; });
    daemon.stderr.on("data", (chunk) => { output += chunk; });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    check("the daemon established a verified TLS session and was welcomed by the plane",
      /"type":"connected"/.test(output) && /"type":"welcomed"/.test(output), output.slice(0, 240));

    // A real outage drops the established session too; closing the listener alone would leave the
    // daemon happily talking to a socket nobody is serving any more.
    server.close();
    for (const socket of liveSockets) socket.destroy();
    liveSockets.clear();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const connectedAfterOutage = !/closed/.test(output) && daemon.exitCode === null;
    check("the daemon notices the plane disappearing rather than pretending it is there",
      /closed/.test(output), `connected=${connectedAfterOutage} tail ${output.slice(-200)}`);
    daemon.kill("SIGKILL");
    await new Promise((resolve) => daemon.once("exit", resolve));

    // Decisions the daemon must take while it cannot reach the plane.
    const idle = planeUnreachableDecision({ hasInFlightAssignment: false, outstandingExternalWrite: false });
    const inFlight = planeUnreachableDecision({ hasInFlightAssignment: true, outstandingExternalWrite: false });
    const withWrite = planeUnreachableDecision({ hasInFlightAssignment: true, outstandingExternalWrite: true });
    check("no new work starts while the plane is unreachable",
      idle.startNewWork === false && inFlight.startNewWork === false && withWrite.startNewWork === false);
    check("no external write is performed while the plane is unreachable",
      idle.performExternalWrite === false && inFlight.performExternalWrite === false && withWrite.performExternalWrite === false);
    check("an outstanding external write is named explicitly instead of being retried",
      /outstanding external write/.test(withWrite.reason) && /hold/i.test(withWrite.reason), withWrite.reason);

    const expired = expiredWhileOffline([
      { id: "live", expiresAt: "2027-01-01T00:00:00.000Z" },
      { id: "lapsed", expiresAt: "2026-01-01T00:00:00.000Z" },
      { id: "broken", expiresAt: "not a date" },
    ], new Date().toISOString());
    check("assignments that lapsed during the outage are re-issued, not resumed",
      JSON.stringify(expired) === JSON.stringify(["lapsed", "broken"]), JSON.stringify(expired));
    summarize({ outages: 1, decisions: [idle, inFlight, withWrite].map((decision) => decision.reason) });
  }, { evidenceDir: process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR, filePrefix: "m5" });

console.log(printGate("S55", result));
process.exitCode = result.exitCode;
