import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonicalJson } from "@superagent/contracts";

function sensitive(relative: string): boolean {
  const normalized = relative.replaceAll("\\", "/").toLowerCase();
  return normalized.split("/").some((segment) => [".git", ".ssh", ".aws", ".gnupg", ".netrc", ".npmrc", ".pypirc"].includes(segment) || segment === ".env" || /credential|id_(?:rsa|ed25519)/.test(segment) || /\.(pem|key|p12|pfx)$/.test(segment));
}

export function workspaceDigest(root: string): string {
  const files: Array<{ path: string; sha256: string; size: number }> = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative === ".git" || relative.startsWith(".git/")) continue;
      if (sensitive(relative)) throw new Error(`Sensitive path in workspace: ${relative}`);
      const info = lstatSync(absolute);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw new Error(`Non-regular workspace entry: ${relative}`);
      if (info.isDirectory()) walk(absolute);
      else files.push({ path: relative, sha256: createHash("sha256").update(readFileSync(absolute)).digest("hex"), size: info.size });
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return createHash("sha256").update(canonicalJson(files)).digest("hex");
}
