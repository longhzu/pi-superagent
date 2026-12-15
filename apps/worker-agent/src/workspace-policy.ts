import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export interface ProtectedWorkspaceSnapshot {
  root: string;
  allowedRoots: string[];
  files: Map<string, string>;
}

function normalizeAllowedRoots(allowedRoots: string[]): string[] {
  const normalized = allowedRoots.map((value) => {
    const candidate = value.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (path.isAbsolute(value) || candidate === ".." || candidate.startsWith("../") || candidate.includes("/../")) {
      throw new Error(`Allowed workspace root is unsafe: ${value}`);
    }
    return candidate === "." ? "" : candidate;
  });
  if (normalized.length === 0) throw new Error("Workspace mutation policy requires at least one allowed root.");
  return [...new Set(normalized)];
}

function isWithin(relativePath: string, root: string): boolean {
  return root === "" || relativePath === root || relativePath.startsWith(`${root}/`);
}

function isAllowed(relativePath: string, allowedRoots: string[]): boolean {
  return allowedRoots.some((root) => isWithin(relativePath, root));
}

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function scanProtectedFiles(root: string, allowedRoots: string[]): Map<string, string> {
  const rootReal = realpathSync.native(root);
  const files = new Map<string, string>();
  let totalSize = 0;
  const walk = (directory: string): void => {
    const directoryReal = realpathSync.native(directory);
    if (!inside(directoryReal, rootReal)) throw new Error("Workspace directory escapes its real root.");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (isAllowed(relative, allowedRoots)) continue;
      const info = lstatSync(absolute);
      if (info.isSymbolicLink()) throw new Error(`Reparse point is not allowed in a task workspace: ${relative}`);
      if (info.isDirectory()) {
        walk(absolute);
        continue;
      }
      if (!info.isFile()) throw new Error(`Non-regular file is not allowed in a task workspace: ${relative}`);
      totalSize += info.size;
      if (info.size > 20 * 1024 * 1024 || totalSize > 250 * 1024 * 1024) {
        throw new Error("Protected workspace file/size limit exceeded.");
      }
      files.set(relative, createHash("sha256").update(readFileSync(absolute)).digest("hex"));
    }
  };
  walk(root);
  return files;
}

export function createProtectedWorkspaceSnapshot(root: string, allowedRoots: string[]): ProtectedWorkspaceSnapshot {
  const normalizedAllowedRoots = normalizeAllowedRoots(allowedRoots);
  return {
    root: path.resolve(root),
    allowedRoots: normalizedAllowedRoots,
    files: scanProtectedFiles(path.resolve(root), normalizedAllowedRoots),
  };
}

export function findProtectedWorkspaceViolations(snapshot: ProtectedWorkspaceSnapshot): string[] {
  const current = scanProtectedFiles(snapshot.root, snapshot.allowedRoots);
  const violations: string[] = [];
  for (const [relativePath, digest] of snapshot.files) {
    const currentDigest = current.get(relativePath);
    if (currentDigest === undefined) violations.push(`DELETED ${relativePath}`);
    else if (currentDigest !== digest) violations.push(`MODIFIED ${relativePath}`);
  }
  for (const relativePath of current.keys()) {
    if (!snapshot.files.has(relativePath)) violations.push(`ADDED ${relativePath}`);
  }
  return violations.sort();
}

