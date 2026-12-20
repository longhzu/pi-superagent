const fs = await import('node:fs/promises');
const secret = (await fs.readFile(process.env.TEMP + '/pi-browser-secret.txt', 'utf8')).trim();
const origin = 'http://127.0.0.1:4399';
const login = await fetch(origin + '/api/auth/login', {
  method: 'POST', headers: { origin, 'content-type': 'application/json' },
  body: JSON.stringify({ secret }),
});
const cookie = login.headers.get('set-cookie')?.split(';')[0];
const { csrf } = await login.json();
const headers = { origin, cookie, 'x-csrf-token': csrf, 'x-superagent-protocol': '0.2' };
const home = await (await fetch(origin + '/api/assistant/home', { headers })).json();
console.log(JSON.stringify({ counts: home.counts, focus: home.focus ? { title: home.focus.title, state: home.focus.state, done: home.focus.done, total: home.focus.total } : null, coverage: home.coverage }, null, 1));
