import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const checker = path.resolve(import.meta.dirname, 'verify-evidence-durability.mjs');
const fixture = mkdtempSync(path.join(tmpdir(), 'psa-evidence-drift-'));
const git = (...args) => execFileSync('git', ['-C', fixture, ...args], { encoding: 'utf8' });
const dir = path.join(fixture, 'verification/reports/evidence');
const body = path.join(dir, 'sample.txt');
const seal = (text) => {
  writeFileSync(body, text.replaceAll('\n', '\r\n'));
  writeFileSync(body + '.sha256', createHash('sha256').update(text).digest('hex') + '\r\n');
};
const check = () => spawnSync(process.execPath, [checker, fixture], { encoding: 'utf8',
  env: { ...process.env, PI_SUPERAGENT_VERIFY_REPORT_DIR: path.join(fixture, 'reports') } });
try {
  git('init');
  git('config', 'core.autocrlf', 'true');
  git('config', 'core.safecrlf', 'false');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(fixture, '.gitattributes'), '*.txt text\n*.sha256 text\n');
  seal('original\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  assert.equal(check().status, 0, 'tracked CRLF checkout with LF candidate seal must pass');
  writeFileSync(body, 'unstaged tampering\r\n');
  const drift = check();
  assert.notEqual(drift.status, 0, 'unstaged tracked body drift must fail (old checker incorrectly passes)');
  const report = readFileSync(path.join(fixture, 'reports/EVIDENCE-DURABILITY-PROBLEMS.txt'), 'utf8');
  assert.match(report, /working-tree drift.*sample\.txt/);
  seal('candidate\n');
  git('add', 'verification');
  const staged = check();
  assert.equal(staged.status, 0, staged.stdout + staged.stderr);
  writeFileSync(body, 'candidate changed after staging\r\n');
  assert.notEqual(check().status, 0, 'staged candidate must not mask later working-tree drift');
  console.log('PASS: CRLF checkout, tracked unstaged drift, staged candidate, post-stage drift');
} finally {
  // Only the unique directory created by mkdtemp above is removed.
  rmSync(fixture, { recursive: true, force: true });
}
