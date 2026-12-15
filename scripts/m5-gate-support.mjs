import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Certificate material for the M5 drivers. A throwaway CA and leaf pair are generated per run in a
// temporary directory: the drivers must exercise a real mTLS handshake, because a hand-ised
// "authorized: true" object would only prove that the code believes whatever it is told.
const OPENSSL_CANDIDATES = [
  "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
  "/usr/bin/openssl",
  "/opt/homebrew/bin/openssl",
  "openssl",
];

export function findOpenSsl() {
  return OPENSSL_CANDIDATES.find((candidate) => spawnSync(candidate, ["version"], { encoding: "utf8", timeout: 15_000 }).status === 0) ?? null;
}

/**
 * Lease instants for the fencing fixtures, derived from the moment the driver runs.
 *
 * Two M5 drivers used to hard-code `assignmentExpiresAt: "2026-11-26T23:00:00.000Z"` while passing
 * `now: new Date()`. That fixture was correct the day it was written and silently wrong afterwards: by
 * 2026-11-27 the lease had expired, every submission was refused with EXPIRED, S53 lost a check and S54
 * flipped from PASS to FAIL. Neither outcome said anything about the product. A fixture whose verdict
 * depends on the wall clock is not testing the rule it names, so expiry is now computed against the same
 * `now` the adjudicator receives, and the expired case is asserted deliberately rather than left to arrive
 * by accident.
 */
export function leaseWindow({ futureMinutes = 10, pastSeconds = 60 } = {}) {
  const now = new Date();
  return {
    now: now.toISOString(),
    expiresAt: new Date(now.getTime() + futureMinutes * 60_000).toISOString(),
    expiredAt: new Date(now.getTime() - pastSeconds * 1000).toISOString(),
  };
}

/** SHA-256 over the DER form of a PEM certificate, which is what Node exposes to the registry. */
export function fingerprintOfFile(binary, certificateFile) {
  const der = spawnSync(binary, ["x509", "-in", certificateFile, "-outform", "DER"], { encoding: "buffer", maxBuffer: 1 << 20 });
  if (der.status !== 0) throw new Error(`unable to read ${certificateFile} as DER`);
  return createHash("sha256").update(der.stdout).digest("hex");
}

/** Returns null when no openssl is reachable, so a caller can report the dependency as unmet. */
export function createTlsMaterial(validDays = "2") {
  const binary = findOpenSsl();
  if (!binary) return null;
  const directory = mkdtempSync(path.join(tmpdir(), "psa-m5-tls-"));
  const run = (args) => {
    const result = spawnSync(binary, args, { cwd: directory, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${(result.stderr ?? result.stdout ?? "").slice(0, 400)}`);
  };
  const subject = (commonName) => [`-subj`, `/CN=${commonName}`];
  run(["genrsa", "-out", "ca.key", "2048"]);
  run(["req", "-x509", "-new", "-nodes", "-key", "ca.key", "-sha256", "-days", validDays, "-out", "ca.crt", ...subject("Pi SuperAgent M5 Test CA")]);
  run(["genrsa", "-out", "daemon.key", "2048"]);
  run(["req", "-new", "-key", "daemon.key", "-out", "daemon.csr", ...subject("pi-daemon-m5-test")]);
  run(["x509", "-req", "-in", "daemon.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-set_serial", "1", "-days", validDays, "-out", "daemon.crt"]);
  // A second CA, so "signed by somebody" cannot be mistaken for "signed by us".
  run(["genrsa", "-out", "other-ca.key", "2048"]);
  run(["req", "-x509", "-new", "-nodes", "-key", "other-ca.key", "-sha256", "-days", validDays, "-out", "other-ca.crt", ...subject("Pi SuperAgent M5 Other CA")]);
  run(["x509", "-req", "-in", "daemon.csr", "-CA", "other-ca.crt", "-CAkey", "other-ca.key", "-set_serial", "2", "-days", validDays, "-out", "daemon-other.crt"]);
  const file = (name) => path.join(directory, name);
  return {
    directory,
    binary,
    ca: file("ca.crt"),
    caKey: file("ca.key"),
    serverCert: file("daemon.crt"),
    serverKey: file("daemon.key"),
    foreignCert: file("daemon-other.crt"),
    caFingerprint: fingerprintOfFile(binary, file("ca.crt")),
    leafFingerprint: fingerprintOfFile(binary, file("daemon.crt")),
    exists: () => existsSync(file("daemon.crt")),
    read: (name) => readFileSync(file(name)),
  };
}
