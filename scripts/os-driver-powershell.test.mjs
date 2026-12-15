#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./os-acceptance-freshness.pesterless.test.ps1', import.meta.url));
const command = os.platform() === 'win32' ? 'powershell.exe' : 'pwsh';
const available = spawnSync(command, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8' });
if (available.error?.code === 'ENOENT') {
  console.log('OS driver PowerShell regression: SKIP (PowerShell unavailable on this platform)');
  process.exit(0);
}
if (available.status !== 0) throw new Error(`PowerShell availability check failed: ${available.stderr}`);
const result = spawnSync(command, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(script)], { encoding: 'utf8' });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
if (result.status !== 0) process.exit(result.status ?? 1);
