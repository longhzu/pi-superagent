// Node 24. Run from the Pi repository root after building all four workspaces.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

for (const file of ['apps/server/dist/index.js','apps/web/dist/index.html',
  'packages/contracts/dist/index.js','apps/worker-agent/dist/boundary-gate.js']) await access(file);
const config = JSON.parse(await readFile('config/external-sources.json','utf8'));
assert.equal(config.enabled, false, 'Use a clean checkout with external sources disabled');
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const close = server => new Promise(resolve => server.close(resolve));
const dir = await mkdtemp(join(tmpdir(), 'pi-assist-smoke-'));
const api = createServer(), broker = createServer();
let attempts = 0;
const deny = createServer((req, res) => { attempts++; res.writeHead(503); res.end(); });
let child, exited;
try {
  const port = await listen(api), brokerPort = await listen(broker), denyPort = await listen(deny);
  const origin = 'http://127.0.0.1:' + port;
  const projects = join(dir, 'projects.yaml');
  await writeFile(projects, 'schemaVersion: "0.1"\nprojects: []\n');
  await mkdir(join(dir,'control','agent'), {recursive:true});
  await writeFile(join(dir,'control','agent','auth.json'), JSON.stringify({caopi:{type:'api_key',key:randomUUID()}}), {mode:0o600});
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(k)));
  Object.assign(env, {
    PI_SUPERAGENT_HOME:dir, PI_SUPERAGENT_PROJECTS:projects, PI_SUPERAGENT_PORT:String(port),
    PI_SUPERAGENT_BROKER_PORT:String(brokerPort), PI_SUPERAGENT_SIMULATED:'1',
    PI_SUPERAGENT_ASSISTANT_HOME_V2:process.argv.includes('--p0') ? '1' : '0',
    PI_SUPERAGENT_UPSTREAM_URL:'http://127.0.0.1:' + denyPort + '/disabled',
    PI_SUPERAGENT_WORKER_PIPE:process.platform === 'win32' ? '\\\\.\\pipe\\pi-smoke-' + randomUUID() : join(dir,'w.sock')
  });
  await Promise.all([close(api),close(broker)]);
  child = spawn(process.execPath, ['apps/server/dist/index.js'], {env, windowsHide:true, stdio:['ignore','ignore','inherit']});
  exited = once(child, 'exit');
  const request = (path, init={}) => fetch(origin + path, {signal:AbortSignal.timeout(3000), redirect:'error', ...init});
  let ready = false;
  for (let i=0; i<100; i++) {
    assert.equal(child.exitCode, null, 'Control plane exited at startup');
    const health = await request('/api/health').catch(() => null);
    if (health?.ok) {
      const h = await health.json();
      assert.equal(h.pid, child.pid); assert.equal(h.status,'ok'); ready=true; break;
    }
    await delay(120);
  }
  assert.ok(ready, 'Health timeout');
  const page = await request('/');
  assert.ok(page.ok); assert.match(await page.text(), /id=["']root["']/);
  assert.equal((await request('/api/assistant/brief')).status, 401);
  const secret = (await readFile(join(dir,'control','panel','bootstrap.secret'),'utf8')).trim();
  const login = await request('/api/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({secret})});
  assert.equal(login.status,200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0]; assert.ok(cookie);
  const get = async path => {
    const response = await request(path, {headers:{cookie}});
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(path + ': expected HTTP 200, got ' + response.status);
    }
    return response.json();
  };
  assert.deepEqual((await get('/api/assistant/brief')).brief.activeTickets,[]);
  assert.equal((await get('/api/assistant/stats')).stats.tickets.total,0);
  if (process.argv.includes('--p0')) {
    const home = await get('/api/assistant/home');
    assert.equal(home.focus,null); assert.equal(home.counts.active,0);
    assert.equal((await get('/api/assistant/work-items?metric=created&period=today')).total,0);
  }
  assert.equal(attempts,0,'Read paths attempted a model call');
  console.log('PASS: isolated Pi panel, health, auth, assistant reads, no upstream calls' + (process.argv.includes('--p0') ? ', P0 empty-state API' : ' (baseline)'));
} catch (error) {
  console.error('FAIL: ' + error.message);
  process.exitCode = 1;
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const done = await Promise.race([exited.then(()=>true),delay(3000,false,{ref:false})]);
    if (!done) { child.kill('SIGKILL'); await exited; }
  }
  await Promise.all([api,broker,deny].filter(s=>s.listening).map(close));
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});
}
