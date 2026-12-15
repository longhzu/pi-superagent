import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalJson } from "@superagent/contracts";

export interface FileEntry { path: string; sha256: string; size: number }
export interface WorkspaceManifest { files: FileEntry[]; digest: string }

export function isSensitiveRelative(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").toLowerCase();
  return normalized.split("/").some((segment) =>
    [".git", ".ssh", ".aws", ".gnupg", ".netrc", ".npmrc", ".pypirc"].includes(segment) ||
    segment === ".env" || (segment.startsWith(".env.") && !/\.(example|sample|template)$/.test(segment)) ||
    /credential|id_(?:rsa|dsa|ecdsa|ed25519)/.test(segment) || /\.(pem|key|p12|pfx)$/.test(segment)
  );
}

export function buildManifest(root: string): WorkspaceManifest {
  const files: FileEntry[] = [];
  const rootReal = realpathSync.native(root);
  let totalSize = 0;
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative === ".git" || relative.startsWith(".git/")) continue;
      if (isSensitiveRelative(relative)) throw new Error(`Sensitive file is not allowed in a task workspace: ${relative}`);
      const info = lstatSync(absolute);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw new Error(`Reparse point or non-regular file is not allowed: ${relative}`);
      if (info.isDirectory()) {
        if (!realpathSync.native(absolute).startsWith(rootReal)) throw new Error(`Directory escapes workspace: ${relative}`);
        walk(absolute);
        continue;
      }
      totalSize += info.size;
      if (info.size > 20 * 1024 * 1024 || totalSize > 250 * 1024 * 1024) throw new Error("Task workspace file/size limit exceeded.");
      files.push({ path: relative, sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"), size: info.size });
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, digest: createHash("sha256").update(canonicalJson(files)).digest("hex") };
}

export function diffManifests(base: WorkspaceManifest, actual: WorkspaceManifest): { changed: string[]; deleted: string[] } {
  const baseFiles = new Map(base.files.map((entry) => [entry.path, entry]));
  const actualFiles = new Map(actual.files.map((entry) => [entry.path, entry]));
  const changed = actual.files.filter((entry) => baseFiles.get(entry.path)?.sha256 !== entry.sha256).map((entry) => entry.path);
  const deleted = base.files.filter((entry) => !actualFiles.has(entry.path)).map((entry) => entry.path);
  return { changed, deleted };
}
