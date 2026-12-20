// Launch an isolated Pi panel (temp HOME, simulated mode, upstream deny endpoint).
// Prints JSON { port, brokerPort, denyPort, secretFile, dir } once healthy, then stays alive.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const close = (server) => new Promise((resolve) => server.close(resolve));

const dir = await mkdtemp(join(tmpdir(), 'pi-assist-iso-'));
const api = createServer();
const broker = createServer();
let attempts = 0;
const deny = createServer((req, res) => { attempts++; res.writeHead(503); res.end(); });
const port = await listen(api);
const brokerPort = await listen(broker);
const denyPort = await listen(deny);
await Promise.all([close(api), close(broker)]);

const projects = join(dir, 'projects.yaml');
await writeFile(projects, 'schemaVersion: "0.1"\nprojects: []\n');
await mkdir(join(dir, 'control', 'agent'), { recursive: true });
const secretFile = join(dir, 'control', 'agent', 'auth.json');
await writeFile(secretFile, JSON.stringify({ caopi: { type: 'api_key', key: randomUUID() } }), { mode: 0o600 });

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(k)));
Object.assign(env, {
  PI_SUPERAGENT_HOME: dir,
  PI_SUPERAGENT_PROJECTS: projects,
  PI_SUPERAGENT_PORT: String(port),
  PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
  PI_SUPERAGENT_SIMULATED: '1',
  PI_SUPERAGENT_ASSISTANT_HOME_V2: process.argv.includes('--p0') ? '1' : '0',
  PI_SUPERAGENT_UPSTREAM_URL: 'http://127.0.0.1:' + denyPort + '/disabled',
  PI_SUPERAGENT_WORKER_PIPE: process.platform === 'win32' ? '\\\\.\\pipe\\pi-iso-' + randomUUID() : join(dir, 'w.sock'),
});

const child = spawn(process.execPath, ['apps/server/dist/index.js'], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
const exited = once(child, 'exit');
let ready = false;
for (let i = 0; i < 150; i++) {
  const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
  if (health?.ok) { ready = true; break; }
  await delay(200);
}
if (!ready) {
  console.error('FAIL: health timeout');
  child.kill('SIGTERM');
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ port, brokerPort, denyPort, secretFile, dir, pid: child.pid, attempts }));
}

const shutdown = async () => {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const done = await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })]);
    if (!done) { child.kill('SIGKILL'); await exited; }
  }
  await Promise.all([api, broker, deny].filter((s) => s.listening).map(close));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  process.exit(process.exitCode ?? 0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
