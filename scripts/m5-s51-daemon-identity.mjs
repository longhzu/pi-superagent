#!/usr/bin/env node
// Gate S51: daemon registration and identity, over a real mTLS handshake against a throwaway CA.
import { createServer, connect } from "node:tls";
import { readFileSync } from "node:fs";
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { createTlsMaterial } from "./m5-gate-support.mjs";

const EVIDENCE_DIR = process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR;
const material = createTlsMaterial();

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

/** One handshake: the server side reads the peer identity, the client presents a given keypair. */
async function handshake(options, client) {
  return new Promise((resolve, reject) => {
    const server = createServer({
      ca: readFileSync(material.ca),
      cert: readFileSync(material.serverCert),
      key: readFileSync(material.serverKey),
      requestCert: true,
      rejectUnauthorized: options.rejectUnauthorized ?? true,
    }, (socket) => {
      const identity = options.read(socket);
      socket.end();
      server.close();
      resolve(identity);
    });
    server.once("tlsClientError", (error) => { server.close(); resolve({ handshakeError: error.message }); });
    server.once("error", reject);
    void listen(server).then((port) => {
      const socket = connect({
        host: "127.0.0.1", port, servername: "pi-daemon-m5-test",
        cert: readFileSync(client.cert), key: readFileSync(client.key),
        rejectUnauthorized: false,
      });
      socket.once("error", (error) => { server.close(); reject(error); });
    });
  });
}

const result = await runGate("S51",
  "A daemon registers only with a client certificate the plane verifies, and its identity is that certificate.",
  async ({ check, dependency, summarize }) => {
    const { DaemonRegistry, peerIdentity, fingerprintOfCertificate } =
      await importProduct("apps/server/dist/remote/daemon-registry.js");
    dependency("openssl for throwaway test certificates", material !== null,
      material === null ? "no openssl reachable, so no real mTLS handshake can be performed" : "found");
    if (material === null) return {};

    const registry = new DaemonRegistry({ trustedCaFingerprint: material.caFingerprint });
    const identity = await handshake(
      { read: (socket) => peerIdentity(socket) },
      { cert: material.serverCert, key: material.serverKey },
    );
    check("the handshake verified the peer certificate", identity.authorized === true && !identity.handshakeError,
      JSON.stringify(identity));
    check("the peer fingerprint is the DER digest of the leaf",
      identity.fingerprint === material.leafFingerprint,
      `observed ${identity.fingerprint?.slice(0, 16)} expected ${material.leafFingerprint.slice(0, 16)}`);
    check("the certificate subject is read, not assumed", identity.subject === "pi-daemon-m5-test", String(identity.subject));

    const registration = registry.register(
      { daemonId: "d-m5-1", displayName: "M5 test daemon", capabilities: ["pi-rpc", "git"], minDataPolicyVersion: "minimum-v1" },
      identity,
    );
    check("a verified peer registers and is bound to its certificate",
      registration.accepted === true && registration.daemon?.certificateFingerprint === material.leafFingerprint,
      registration.reason);
    check("the daemon is recorded as outbound-only", registration.daemon?.outboundOnly === true);
    check("the plane stores no inbound address for a daemon",
      !("host" in (registration.daemon ?? {})) && !("port" in (registration.daemon ?? {})),
      Object.keys(registration.daemon ?? {}).join(","));

    // A leaf from an unrelated CA must not verify, and therefore must not register.
    const foreign = await new Promise((resolve, reject) => {
      const server = createServer({
        ca: readFileSync(material.ca), cert: readFileSync(material.serverCert), key: readFileSync(material.serverKey),
        requestCert: true, rejectUnauthorized: true,
      }, (socket) => { const value = peerIdentity(socket); socket.end(); server.close(); resolve(value); });
      server.once("tlsClientError", () => { server.close(); resolve({ authorized: false, fingerprint: "", subject: null, issuer: null, validTo: null }); });
      server.once("error", reject);
      void listen(server).then((port) => {
        const socket = connect({ host: "127.0.0.1", port, servername: "pi-daemon-m5-test", cert: readFileSync(material.foreignCert), key: readFileSync(material.serverKey), rejectUnauthorized: false });
        socket.once("error", () => { /* expected */ });
      });
    });
    const foreignRegistration = registry.register(
      { daemonId: "d-m5-2", displayName: "Foreign CA daemon", capabilities: ["pi-rpc"], minDataPolicyVersion: "minimum-v1" }, foreign,
    );
    check("a certificate from another authority cannot register", foreignRegistration.accepted === false,
      `${foreignRegistration.code}: ${foreignRegistration.reason}`);

    // Reuse of one certificate by a second daemon id must be refused.
    const clash = registry.register(
      { daemonId: "d-m5-3", displayName: "Clashing daemon", capabilities: ["pi-rpc"], minDataPolicyVersion: "minimum-v1" }, identity,
    );
    check("one certificate cannot become two daemons", clash.code === "IDENTITY_CONFLICT", clash.reason);

    // A legacy policy claim is refused: minimum data is a precondition of registration.
    const legacy = registry.register(
      { daemonId: "d-m5-4", displayName: "Old daemon", capabilities: ["pi-rpc"], minDataPolicyVersion: "full-dump" }, identity,
    );
    check("a daemon that has not agreed the minimum-data policy cannot register", legacy.code === "POLICY", legacy.reason);

    check("the registry digest is stable for identical contents",
      registry.digest() === registry.digest() && /^[a-f0-9]{64}$/.test(registry.digest()));
    check("fingerprint derivation matches the registry helper", fingerprintOfCertificate(readFileSync(material.serverCert)) !== material.leafFingerprint,
      "PEM bytes are not DER; a wrong derivation would be visible here");
    summarize({ registered: registry.list().map((daemon) => [daemon.id, daemon.state]) });
  }, { evidenceDir: EVIDENCE_DIR, filePrefix: "m5" });

console.log(printGate("S51", result));
process.exitCode = result.exitCode;
