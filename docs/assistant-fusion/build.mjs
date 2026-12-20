// From the repository root: npm ci, then node docs/assistant-fusion/build.mjs [options].
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const flags = new Set(process.argv.slice(2));
for (const key of flags) {
  if (!['--native-web','--verify','--p0'].includes(key)) throw new Error('Unknown option: '+key);
}
const pkg = JSON.parse(readFileSync('package.json','utf8'));
if (pkg.name !== 'pi-superagent-mvp') throw new Error('Run from the Pi SuperAgent repository root');
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node 24+ required');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
function run(binary,args,cwd=process.cwd()) {
  console.log('> '+[binary,...args].join(' '));
  // cmd only receives the fixed npm commands below; no user-supplied arguments.
  const onCmd = binary === 'npm.cmd';
  const result = spawnSync(onCmd ? 'cmd.exe' : binary, onCmd ? ['/d','/c',binary,...args] : args,
    {cwd, windowsHide:true, stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const version = spawnSync(process.platform==='win32'?'cmd.exe':npm,
  process.platform==='win32'?['/d','/c','npm.cmd','--version']:['--version'],{encoding:'utf8',windowsHide:true});
if (version.status !== 0 || !(parseInt(version.stdout,10)>=11)) throw new Error('npm 11+ required');
console.log('Node '+process.version+', npm '+version.stdout.trim());
run(npm,['run','typecheck']);
if (!flags.has('--native-web')) run(npm,['run','build']);
else {
  for (const name of ['contracts','worker-agent','server']) run(npm,['run','build','--workspace','@superagent/'+name]);
  const web = resolve('apps/web');
  run(process.execPath,[resolve('node_modules/typescript/bin/tsc'),'-p','tsconfig.json'],web);
  run(process.execPath,[resolve('node_modules/vite/bin/vite.js'),'build','--configLoader','native'],web);
}
const full = flags.has('--verify') || flags.has('--p0');
if (full) {
  run(npm,['test']);
  run(npm,['run','verify:harness']);
}
run(process.execPath,[fileURLToPath(new URL('./smoke.mjs',import.meta.url)),...(flags.has('--p0')?['--p0']:[])]);
console.log('PASS: '+(full?'verification + smoke':'build + smoke only; full suite NOT_RUN'));
