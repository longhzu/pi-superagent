import { hostname } from "node:os";

// Same semantics as scripts/acceptance-summary.mjs: an operator approves hosts through
// PI_SUPERAGENT_TARGET_HOSTS, and an empty approved list is a hard failure rather than a default that admits
// every host.
//
// The default is the acceptance target, not the machine running the code. On 2026-11-29 this was briefly
// changed to this workstation's name under a false belief that the target had been renamed; the operator
// disproved it on site and the value is restored. See CARD-HOST-IDENTITY-MISINSTALL and
// verification/HOST-HYGIENE.md, which now carries the fingerprint table this constant defers to.
//
// Identity rule, because a display name has already misled once: match on mesh address plus hardware
// fingerprint, not on a computer name. A workstation must never be able to satisfy a target-only gate simply
// by being the machine the shell happens to run on.
const DEFAULT_TARGET_HOST = "acceptance-node-01";

export function normalizeHost(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.toLowerCase() !== "unknown" ? normalized.toLowerCase() : null;
}

export function approvedTargetHosts(env = process.env) {
  const hosts = (env.PI_SUPERAGENT_TARGET_HOSTS ?? DEFAULT_TARGET_HOST)
    .split(",")
    .map((value) => normalizeHost(value))
    .filter((value) => value !== null);
  if (hosts.length === 0) {
    throw new Error("A target host must be approved through PI_SUPERAGENT_TARGET_HOSTS.");
  }
  return hosts;
}

export function isApprovedTargetHost(value, env = process.env) {
  const normalized = normalizeHost(value);
  return normalized !== null && approvedTargetHosts(env).includes(normalized);
}

export function currentHostIsApproved(env = process.env) {
  return isApprovedTargetHost(hostname(), env);
}

export function offTargetReason(gateLabel, env = process.env) {
  return `Production ${gateLabel} evidence can only be collected on an approved target host `
    + `(${approvedTargetHosts(env).join(", ")}); this host is ${normalizeHost(hostname()) ?? "unknown"}.`;
}
