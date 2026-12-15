import { createHash } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { canonicalJson, sha256, type ExecutionDaemon } from "@superagent/contracts";

// Registration and identity for execution daemons (gate S51). Trust comes from a client certificate the
// plane verifies against its own CA, and the pinned identity is the SHA-256 of the leaf DER, not a
// hostname and not a shared secret that could be replayed from another box. A daemon always dials out;
// the plane never connects back, so no inbound port exists on the node.
export interface PeerIdentity {
  /** DER fingerprint of the peer's certificate, lowercase hex. */
  fingerprint: string;
  subject: string | null;
  issuer: string | null;
  validTo: string | null;
  /** True only when Node verified the chain against the CA the plane was configured with. */
  authorized: boolean;
}

export interface RegistrationRequest {
  daemonId: string;
  displayName: string;
  capabilities: string[];
  minDataPolicyVersion: string;
}

const FINGERPRINT = /^[a-f0-9]{64}$/;

export function fingerprintOfCertificate(der: { raw: Buffer } | Buffer): string {
  const raw = Buffer.isBuffer(der) ? der : der.raw;
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Reads a verified peer certificate into the identity record the registry binds a daemon to. Only the two
 * socket members actually used are required, so a test can pass a stand-in socket.
 */
export function peerIdentity(socket: Pick<TLSSocket, "getPeerCertificate"> & { authorized?: boolean }): PeerIdentity {
  const certificate = unknownRecord(socket.getPeerCertificate(true));
  const raw = certificate.raw as Buffer | undefined;
  if (!raw) {
    return { fingerprint: "", subject: null, issuer: null, validTo: null, authorized: false };
  }
  const validity = certificate.valid_to;
  return {
    fingerprint: fingerprintOfCertificate(raw),
    subject: cnOf(certificate.subject),
    issuer: cnOf(certificate.issuer),
    validTo: typeof validity === "string" ? validity : null,
    authorized: socket.authorized === true,
  };
}

function cnOf(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const commonName = (value as Record<string, unknown>).CN;
  return typeof commonName === "string" && commonName !== "" ? commonName : null;
}

// Node's DetailedPeerCertificate is a closed interface, so widening it for the optional fields the
// socket form actually carries goes through unknown rather than a lie about the type.
function unknownRecord(value: unknown): Record<string, unknown> & { raw?: Buffer } {
  return value as Record<string, unknown> & { raw?: Buffer };
}

export interface RegisterOutcome {
  daemon?: ExecutionDaemon;
  accepted: boolean;
  reason: string;
  code?: "UNAUTHORIZED" | "UNKNOWN_DAEMON" | "IDENTITY_CONFLICT" | "EXPIRED_CERTIFICATE" | "POLICY" | "CAPABILITY";
}

export class DaemonRegistry {
  private readonly daemons = new Map<string, ExecutionDaemon>();
  private readonly byFingerprint = new Map<string, string>();

  constructor(private readonly options: {
    /** SHA-256 of the CA certificate the plane trusts; every daemon must present a leaf under it. */
    trustedCaFingerprint: string;
    staleAfterMs?: number;
    now?: () => Date;
  }) {
    if (!FINGERPRINT.test(options.trustedCaFingerprint)) throw new Error("trustedCaFingerprint must be a SHA-256 of the CA certificate.");
  }

  list(): ExecutionDaemon[] {
    return [...this.daemons.values()];
  }

  get(daemonId: string): ExecutionDaemon | null {
    return this.daemons.get(daemonId) ?? null;
  }

  /**
   * Binds a registration to the TLS peer. An unverified or absent client certificate is refused outright,
   * and a certificate may not be reused by a different daemon id.
   */
  register(request: RegistrationRequest, identity: PeerIdentity): RegisterOutcome {
    const now = (this.options.now?.() ?? new Date()).toISOString();
    if (!identity.authorized) return { accepted: false, reason: "The peer certificate was not verified against the trusted CA.", code: "UNAUTHORIZED" };
    if (!FINGERPRINT.test(identity.fingerprint)) return { accepted: false, reason: "The peer presented no certificate.", code: "UNAUTHORIZED" };
    if (!request.daemonId.trim() || !request.displayName.trim()) return { accepted: false, reason: "daemonId and displayName are required.", code: "POLICY" };
    if (request.minDataPolicyVersion !== "minimum-v1") {
      return { accepted: false, reason: `Unsupported minimum-data policy ${request.minDataPolicyVersion}.`, code: "POLICY" };
    }
    if (identity.validTo && Date.parse(identity.validTo) < Date.parse(now)) {
      return { accepted: false, reason: "The daemon certificate has expired.", code: "EXPIRED_CERTIFICATE" };
    }
    const holder = this.byFingerprint.get(identity.fingerprint);
    if (holder && holder !== request.daemonId) {
      return { accepted: false, reason: `This certificate is already bound to daemon ${holder}.`, code: "IDENTITY_CONFLICT" };
    }
    const existing = this.daemons.get(request.daemonId);
    if (existing && existing.certificateFingerprint !== identity.fingerprint) {
      return { accepted: false, reason: "Daemon identity changed; re-registration requires removal first.", code: "IDENTITY_CONFLICT" };
    }
    const daemon: ExecutionDaemon = {
      id: request.daemonId,
      displayName: request.displayName,
      certificateFingerprint: identity.fingerprint,
      caFingerprint: this.options.trustedCaFingerprint,
      capabilities: [...new Set(request.capabilities)].sort(),
      minDataPolicyVersion: request.minDataPolicyVersion,
      state: existing?.state === "DRAINING" ? "DRAINING" : "REGISTERED",
      registeredAt: existing?.registeredAt ?? now,
      lastSeenAt: now,
      outboundOnly: true,
    };
    if (daemon.capabilities.length === 0) return { accepted: false, reason: "A daemon must declare at least one capability.", code: "CAPABILITY" };
    this.daemons.set(daemon.id, daemon);
    this.byFingerprint.set(daemon.certificateFingerprint, daemon.id);
    return { accepted: true, reason: "Registered.", daemon };
  }

  heartbeat(daemonId: string, certificateFingerprint: string): { accepted: boolean; reason: string; daemon?: ExecutionDaemon } {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) return { accepted: false, reason: "Unknown daemon." };
    if (daemon.certificateFingerprint !== certificateFingerprint) {
      return { accepted: false, reason: "Heartbeat certificate does not match the registered identity." };
    }
    daemon.lastSeenAt = (this.options.now?.() ?? new Date()).toISOString();
    if (daemon.state === "OFFLINE") daemon.state = "REGISTERED";
    return { accepted: true, reason: "Seen.", daemon };
  }

  /** A daemon is assumed gone when its heartbeat lapses; nothing is deleted, so the audit trail holds. */
  sweepStale(): string[] {
    const staleAfterMs = this.options.staleAfterMs ?? 90_000;
    const now = (this.options.now?.() ?? new Date()).getTime();
    const swept: string[] = [];
    for (const daemon of this.daemons.values()) {
      if (daemon.state === "REMOVED") continue;
      if (now - Date.parse(daemon.lastSeenAt) > staleAfterMs && daemon.state !== "OFFLINE") {
        daemon.state = "OFFLINE";
        swept.push(daemon.id);
      }
    }
    return swept;
  }

  drain(daemonId: string): ExecutionDaemon | null {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) return null;
    daemon.state = "DRAINING";
    return daemon;
  }

  remove(daemonId: string): boolean {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) return false;
    this.daemons.delete(daemonId);
    this.byFingerprint.delete(daemon.certificateFingerprint);
    return true;
  }

  /** The identity a submission must present to be considered from the registered daemon. */
  expect(daemonId: string, certificateFingerprint: string): { ok: boolean; reason: string } {
    const daemon = this.daemons.get(daemonId);
    if (!daemon) return { ok: false, reason: "Unknown daemon." };
    if (daemon.certificateFingerprint !== certificateFingerprint) {
      return { ok: false, reason: "Presentation identity does not match the registered certificate." };
    }
    if (daemon.state !== "REGISTERED") return { ok: false, reason: `Daemon is ${daemon.state}.` };
    return { ok: true, reason: "Identity matches." };
  }

  digest(): string {
    return sha256(canonicalJson(this.list().map((daemon) => [daemon.id, daemon.certificateFingerprint, daemon.state, daemon.lastSeenAt])));
  }
}
