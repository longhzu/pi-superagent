import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, connect as tlsConnect, type TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, it } from "vitest";
import { DaemonRegistry, fingerprintOfCertificate, peerIdentity } from "./daemon-registry.js";

// S51 is proven with a real mTLS handshake, not a mocked "authorized" flag. A throwaway CA and leaf
// certificates are generated in a temporary directory at test time and never committed, so the peer
// verification path in Node is the thing under test.
const OPENSSL_CANDIDATES = [
  "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
  "/usr/bin/openssl",
  "openssl",
];

function openssl(): string | null {
  return OPENSSL_CANDIDATES.find((candidate) => {
    const result = spawnSync(candidate, ["version"], { encoding: "utf8", timeout: 15_000 });
    return result.status === 0;
  }) ?? null;
}

const binary = openssl();
const cleanups: Array<() => void> = [];
afterAll(() => { for (const fn of cleanups.reverse()) fn(); });

interface Material { caFingerprint: string; ca: string; cert: string; key: string; leafFingerprint: string; wrongCa: string; wrongCaFingerprint: string }

function generateMaterial(): Material | null {
  if (!binary) return null;
  const directory = mkdtempSync(path.join(tmpdir(), "psa-mtls-"));
  cleanups.push(() => { /* temp material; the OS reaps it, and nothing here is a real credential */ });
  const run = (args: string[]) => {
    const result = spawnSync(binary, args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr ?? result.stdout}`);
  };
  // openssl wants /type=value, with no leading equals sign.
  const subject = (commonName: string) => ["-subj", `/CN=${commonName}`];
  run(["genrsa", "-out", "ca.key", "2048"]);
  run(["req", "-x509", "-new", "-nodes", "-key", "ca.key", "-sha256", "-days", "2", "-out", "ca.crt", ...subject("Pi SuperAgent Test CA")]);
  run(["genrsa", "-out", "daemon.key", "2048"]);
  run(["req", "-new", "-key", "daemon.key", "-out", "daemon.csr", ...subject("pi-daemon-test-01")]);
  run(["x509", "-req", "-in", "daemon.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-set_serial", "1", "-days", "2", "-out", "daemon.crt", "-extfile", "/dev/null"].filter((arg) => arg !== "-extfile" && arg !== "/dev/null"));
  // A second, unrelated CA, to prove that a certificate from another authority is refused.
  run(["genrsa", "-out", "other-ca.key", "2048"]);
  run(["req", "-x509", "-new", "-nodes", "-key", "other-ca.key", "-sha256", "-days", "2", "-out", "other-ca.crt", ...subject("Pi SuperAgent Other CA")]);
  run(["x509", "-req", "-in", "daemon.csr", "-CA", "other-ca.crt", "-CAkey", "other-ca.key", "-set_serial", "2", "-days", "2", "-out", "daemon-other.crt"]);

  const der = (file: string) => Buffer.from(spawnSync(binary, ["x509", "-in", file, "-outform", "DER"], { encoding: "buffer", maxBuffer: 1 << 20 }).stdout);
  const ca = path.join(directory, "ca.crt");
  return {
    caFingerprint: fingerprintOfCertificate(der(ca)),
    ca,
    cert: path.join(directory, "daemon.crt"),
    key: path.join(directory, "daemon.key"),
    // Node exposes the peer certificate as DER, so the bound identity is the DER digest, not the PEM file.
    leafFingerprint: fingerprintOfCertificate(der(path.join(directory, "daemon.crt"))),
    wrongCa: path.join(directory, "daemon-other.crt"),
    wrongCaFingerprint: fingerprintOfCertificate(der(path.join(directory, "daemon-other.crt"))),
  };
}

const material = generateMaterial();

function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

function handshake(options: { rejectUnauthorized: boolean; requestCert: boolean }, client: { cert: string; key: string; ca: string }): Promise<{ identity: ReturnType<typeof peerIdentity>; error?: Error }> {
  if (!material) throw new Error("no certificate material");
  return new Promise((resolve, reject) => {
    const server = createServer({
      ca: readFileSync(material.ca),
      cert: readFileSync(material.cert),
      key: readFileSync(material.key),
      requestCert: options.requestCert,
      rejectUnauthorized: options.rejectUnauthorized,
    }, (socket: TLSSocket) => {
      resolve({ identity: peerIdentity(socket) });
      socket.end();
    });
    server.on("error", reject);
    cleanups.push(() => server.close());
    void listen(server).then((port) => {
      const socket = tlsConnect({
        host: "127.0.0.1",
        port,
       servername: "pi-daemon-test-01",
        cert: readFileSync(client.cert),
        key: readFileSync(client.key),
        ca: readFileSync(client.ca),
        rejectUnauthorized: false,
      });
      socket.on("error", (error) => reject(error));
    });
  });
}

const describeTls = material ? describe : describe.skip;

describeTls("mTLS peer identity (S51)", () => {
  it("verifies a daemon certificate against the trusted CA and derives its fingerprint", async () => {
    assert.ok(material);
    const { identity } = await handshake(
      { rejectUnauthorized: true, requestCert: true },
      { cert: material!.cert, key: material!.key, ca: material!.ca },
    );
    assert.equal(identity.authorized, true);
    assert.equal(identity.fingerprint, material!.leafFingerprint, "the bound identity is the leaf DER fingerprint");
    assert.equal(identity.subject, "pi-daemon-test-01");
  });

  it("refuses a certificate that the trusted CA did not issue", async () => {
    assert.ok(material);
    // The server trusts the first CA; the client presents a leaf signed by an unrelated CA.
    const rejected = await new Promise<{ authorized: boolean; message: string }>((resolve) => {
      const server = createServer({
        ca: readFileSync(material!.ca),
        cert: readFileSync(material!.cert),
        key: readFileSync(material!.key),
        requestCert: true,
        rejectUnauthorized: true,
      });
      server.on("tlsClientError", (error) => resolve({ authorized: false, message: error.message }));
      server.on("secureConnection", () => resolve({ authorized: true, message: "" }));
      cleanups.push(() => server.close());
      void listen(server).then((port) => {
        const socket = tlsConnect({
          host: "127.0.0.1",
          port,
          servername: "pi-daemon-test-01",
          cert: readFileSync(material!.wrongCa),
          key: readFileSync(material!.key),
          rejectUnauthorized: false,
        });
        socket.on("error", () => { /* expected on the client side */ });
      });
    });
    assert.equal(rejected.authorized, false, "a foreign-CA leaf must not complete a verified handshake");
  });

  it("registers only against a verified peer and binds the identity", () => {
    assert.ok(material);
    const registry = new DaemonRegistry({ trustedCaFingerprint: material.caFingerprint });
    const refused = registry.register(
      { daemonId: "d1", displayName: "Node 1", capabilities: ["pi-rpc"], minDataPolicyVersion: "minimum-v1" },
      { fingerprint: material.leafFingerprint, subject: "pi-daemon-test-01", issuer: null, validTo: null, authorized: false },
    );
    assert.equal(refused.accepted, false);
    assert.equal(refused.code, "UNAUTHORIZED");

    const accepted = registry.register(
      { daemonId: "d1", displayName: "Node 1", capabilities: ["pi-rpc", "git"], minDataPolicyVersion: "minimum-v1" },
      { fingerprint: material.leafFingerprint, subject: "pi-daemon-test-01", issuer: "Pi SuperAgent Test CA", validTo: null, authorized: true },
    );
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.daemon?.certificateFingerprint, material.leafFingerprint);
    assert.equal(accepted.daemon?.outboundOnly, true);

    // One certificate may not become two daemons.
    const clash = registry.register(
      { daemonId: "d2", displayName: "Node 2", capabilities: ["pi-rpc"], minDataPolicyVersion: "minimum-v1" },
      { fingerprint: material.leafFingerprint, subject: "x", issuer: null, validTo: null, authorized: true },
    );
    assert.equal(clash.code, "IDENTITY_CONFLICT");

    const wrongPolicy = registry.register(
      { daemonId: "d3", displayName: "Node 3", capabilities: ["pi-rpc"], minDataPolicyVersion: "legacy-full-dump" },
      { fingerprint: createHash("sha256").update("other").digest("hex"), subject: "x", issuer: null, validTo: null, authorized: true },
    );
    assert.equal(wrongPolicy.code, "POLICY", "a daemon that has not agreed the minimum-data policy cannot register");

    assert.equal(registry.expect("d1", material.leafFingerprint).ok, true);
    assert.equal(registry.expect("d1", "f".repeat(64)).ok, false);
    assert.ok(existsSync(material.cert));
  });

  it("ages a silent daemon out without deleting it, and refuses its stale heartbeat", () => {
    assert.ok(material);
    let nowMs = Date.parse("2026-11-26T10:00:00.000Z");
    const registry = new DaemonRegistry({
      trustedCaFingerprint: material.caFingerprint,
      staleAfterMs: 60_000,
      now: () => new Date(nowMs),
    });
    registry.register(
      { daemonId: "d1", displayName: "Node 1", capabilities: ["pi-rpc"], minDataPolicyVersion: "minimum-v1" },
      { fingerprint: material.leafFingerprint, subject: "x", issuer: null, validTo: null, authorized: true },
    );
    nowMs += 120_000;
    assert.deepEqual(registry.sweepStale(), ["d1"]);
    assert.equal(registry.get("d1")?.state, "OFFLINE");
    assert.equal(registry.heartbeat("d1", "a".repeat(64)).accepted, false, "a heartbeat with another certificate is refused");
    assert.equal(registry.heartbeat("d1", material.leafFingerprint).daemon?.state, "REGISTERED");
    registry.drain("d1");
    assert.equal(registry.get("d1")?.state, "DRAINING");
    assert.equal(registry.list().length, 1, "sweeping and draining never erase history");
  });
});
