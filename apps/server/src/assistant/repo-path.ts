// P2-015: cross-platform repository identity and safe path mapping (03-ATOMIC-TASKS.md P2-015).
// Directories are mapped by a normalized repository id, host id, commit/tree and the registered
// root; every file operation passes a real containment check. Windows and Linux path strings are
// never concatenated directly, a same-name directory is not a repository, and UNC/device paths or
// symlink escapes never leave the registered root.

import { existsSync, lstatSync, realpathSync } from "node:fs";
import nodePath from "node:path";

export interface RepoIdentity {
  /** A normalized repository id derived from the repository root, never a same-name guess. */
  repoId: string;
  hostId: string;
  registeredRoot: string;
}

export interface PathMappingResult {
  ok: boolean;
  reason: string | null;
  /** The mapped, contained path; present when ok. */
  path?: string;
}

/** A UNC or device path is refused: it can escape the registered root. */
function isUncOrDevice(path: string): boolean {
  return path.startsWith("\\\\") || path.startsWith("//") || /^[a-zA-Z]:$/.test(path);
}

function windowsDeviceSegment(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment));
}

function canonicalRoot(root: string): string {
  if (!existsSync(root)) return root;
  try { return realpathSync(root); } catch { return root; }
}

function platformPath(platform: "win32" | "linux"): typeof nodePath.win32 | typeof nodePath.posix {
  return platform === "win32" ? nodePath.win32 : nodePath.posix;
}

function rootMatchesPlatform(root: string, platform: "win32" | "linux"): boolean {
  if (platform === "win32") return /^[a-zA-Z]:[\\/]/.test(root) && !isUncOrDevice(root);
  return root.startsWith("/") && !root.startsWith("//") && !/^[a-zA-Z]:/.test(root);
}

/** Normalize a repository identity from its root. The same-name directory is not the identity. */
export function normalizeRepoIdentity(input: { registeredRoot: string; hostId: string }): RepoIdentity {
  const platform = /^[a-zA-Z]:[\\/]/.test(input.registeredRoot) ? "win32" : "linux";
  const root = canonicalRoot(platformPath(platform).resolve(input.registeredRoot));
  // The repo id is the resolved absolute root plus a stable host tag, never a bare directory name.
  const repoId = `repo:${input.hostId}:${root.toLowerCase()}`;
  return { repoId, hostId: input.hostId, registeredRoot: root };
}

/**
 * Map a candidate path under a registered root. The candidate must be a relative or contained
 * absolute path; UNC/device paths, `..` escapes and a root mismatch are refused. When the path
 * cannot be proven inside the root, every operation is refused.
 */
export function mapPathUnderRoot(identity: RepoIdentity, candidate: string, platform: "win32" | "linux"): PathMappingResult {
  if (!candidate || !candidate.trim()) return { ok: false, reason: "empty_path" };
  if (isUncOrDevice(candidate)) return { ok: false, reason: "unc_or_device_path" };
  if (platform === "win32" && windowsDeviceSegment(candidate)) {
    return { ok: false, reason: "unc_or_device_path" };
  }
  if (platform === "linux" && candidate.includes("\\")) return { ok: false, reason: "platform_mismatch" };

  const pathApi = platformPath(platform);
  const root = identity.registeredRoot;
  if (!rootMatchesPlatform(root, platform)) return { ok: false, reason: "platform_mismatch" };
  if (platform === "win32" && /^[a-zA-Z]:/.test(candidate) && !/^[a-zA-Z]:[\\/]/.test(candidate)) {
    return { ok: false, reason: "unc_or_device_path" };
  }
  // A `..` segment that climbs above the root is refused before any containment comparison.
  const segments = candidate.split(/[\\/]/);
  let depth = 0;
  for (const segment of segments) {
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return { ok: false, reason: "path_traversal" };
    } else if (segment !== "." && segment !== "") {
      depth += 1;
    }
  }

  const absolute = pathApi.isAbsolute(candidate)
    ? pathApi.resolve(candidate)
    : pathApi.resolve(root, candidate);
  const relative = pathApi.relative(root, absolute);
  const inside = relative === "" || (relative !== ".."
    && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
  if (!inside) return { ok: false, reason: "outside_root" };

  // Resolve against the real filesystem when this root exists on the current host. Check every
  // existing segment below the canonical root with lstat so a symlink/junction cannot redirect a
  // later operation outside the registered tree, even when the final leaf does not exist yet.
  if (existsSync(root)) {
    let realRoot: string;
    try {
      realRoot = canonicalRoot(root);
    } catch {
      return { ok: false, reason: "root_unresolvable" };
    }
    const relativeFromRealRoot = pathApi.relative(realRoot, absolute);
    const insideReal = relativeFromRealRoot === "" || (relativeFromRealRoot !== ".."
      && !relativeFromRealRoot.startsWith(`..${pathApi.sep}`)
      && !pathApi.isAbsolute(relativeFromRealRoot));
    if (!insideReal) return { ok: false, reason: "outside_root" };
    let cursor = realRoot;
    for (const segment of relativeFromRealRoot.split(pathApi.sep).filter(Boolean)) {
      cursor = pathApi.join(cursor, segment);
      if (!existsSync(cursor)) break;
      try {
        if (lstatSync(cursor).isSymbolicLink()) return { ok: false, reason: "symlink_escape" };
      } catch {
        return { ok: false, reason: "path_unresolvable" };
      }
    }
  }

  return { ok: true, reason: null, path: absolute };
}

/** Two commits are the same only when their hashes match; case-insensitivity never merges them. */
export function sameCommit(a: string, b: string): boolean {
  return a === b;
}

/** A case-insensitive comparison of two repository ids; used only for display, never for identity. */
export function repoIdEqualsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
