#!/usr/bin/env node
// Mint a repository-scoped installation token and run an M3 gate with it supplied by environment NAME.
// The token exists only in this process and its child's environment; nothing prints or stores it.
import { spawnSync } from "node:child_process";
import process from "node:process";
import { mintInstallationToken } from "./m3-installation-token.mjs";

const argv = process.argv.slice(2);
if (argv.length === 0) {
  console.error("usage: node scripts/m3-run-with-token.mjs <gate-script> [args...]");
  process.exit(2);
}
const minted = await mintInstallationToken();
const env = {
  ...process.env,
  PI_SUPERAGENT_M3_TOKEN_ENV: "PSA_M3_INSTALLATION_TOKEN",
  PSA_M3_INSTALLATION_TOKEN: minted.token,
};
const child = spawnSync(process.execPath, argv, { stdio: "inherit", env });
console.log(JSON.stringify({
  tokenMinted: true,
  tokenExpiresAt: minted.expiresAt,
  repository: minted.repository,
  child: argv[0],
  childExitCode: child.status,
}, null, 2));
process.exitCode = child.status ?? 1;
