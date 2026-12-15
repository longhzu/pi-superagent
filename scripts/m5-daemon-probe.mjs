#!/usr/bin/env node
// A stand-in execution daemon used by the S54 and S55 drivers. It runs as a separate OS process, so a
// disconnect is a real process death and a reconnect is a real new connection, not a function call.
// Protocol over the TLS channel, one JSON object per line:
//   {type:"hello", daemonId}  -> {type:"welcome", generation}
//   {type:"submit", submission} -> {type:"accepted"|"refused", reason}
//   {type:"hold", milliseconds} -> the process waits, so a driver can kill it mid-flight
import { connect } from "node:tls";
import { readFileSync } from "node:fs";
import process from "node:process";

const [certPath, keyPath, caPath, port, mode, milliseconds] = process.argv.slice(2);
const socket = connect({
  host: "127.0.0.1",
  port: Number(port),
  servername: "pi-daemon-m5-test",
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
  rejectUnauthorized: false,
});

let buffer = "";
const send = (value) => socket.write(`${JSON.stringify(value)}\n`);

socket.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    respond(message);
  }
});
socket.on("error", (error) => {
  process.stdout.write(`${JSON.stringify({ type: "error", reason: error.message })}\n`);
  process.exitCode = 0;
});
socket.on("close", () => process.stdout.write(`${JSON.stringify({ type: "closed" })}\n`));
// The plane only answers "hello", and the probe used to wait to be asked: both sides sat there and the
// driver saw an empty stream. The handshake starts as soon as TLS is up.
socket.on("secureConnect", () => {
  process.stdout.write(`${JSON.stringify({ type: "connected" })}\n`);
  send({ type: "hello", daemonId: "d-m5-probe" });
});

function respond(message) {
  if (message.type === "welcome") {
    process.stdout.write(`${JSON.stringify({ type: "welcomed", generation: message.generation })}\n`);
    // The probe never reads its own stdin, so a driver cannot push protocol messages in from outside.
    // What it can do is say which mode the session should take, and the probe acts on its own after the
    // plane admits it - which is also closer to what a real daemon does.
    if (mode === "hold") {
      process.stdout.write(`${JSON.stringify({ type: "holding", for: Number(milliseconds) })}\n`);
      return;
    }
    if (mode === "submit") {
      const submissionFile = process.env.M5_SUBMISSION_FILE;
      if (!submissionFile) throw new Error("submit mode requires M5_SUBMISSION_FILE");
      const submissions = JSON.parse(readFileSync(submissionFile, "utf8"));
      const count = Number(process.env.M5_SUBMIT_COUNT ?? 1);
      for (let index = 0; index < count; index += 1) {
        send({ type: "submit", submission: submissions[index % submissions.length] });
      }
      return;
    }
    if (mode === "submit-twice") {
      const submissions = JSON.parse(readFileSync(process.env.M5_SUBMISSION_FILE, "utf8"));
      send({ type: "submit", submission: submissions[0] });
      setTimeout(() => send({ type: "submit", submission: submissions[0] }), 400);
    }
    return;
  }
  if (message.type === "submit") {
    send({ type: "submitted", submission: message.submission });
    return;
  }
  if (message.type === "ping") {
    send({ type: "pong", at: new Date().toISOString() });
  }
}

setTimeout(() => socket.end(), Number(process.env.M5_PROBE_LIFETIME_MS ?? 25_000));
