const fs = await import('node:fs/promises');
const secret = (await fs.readFile(process.env.TEMP + '/pi-browser-secret.txt', 'utf8')).trim();
const task = await createTaskSpace('pi-browser-acceptance');
const page = task.page('p1');
await page.goto('http://127.0.0.1:4399/');
const snap = await page.snapshot();
if (snap.includes('textbox')) {
  await page.fill('loc=role:textbox', secret);
  await page.click("loc=role:button[name='登录']");
  await page.waitForFunction(() => !document.querySelector('#secret'), undefined, { timeout: 10000 });
}
await page.click("loc=role:button[name='哆啦A屁']");
await page.waitForSelector("loc=css:.assistant-report", { timeout: 10000 });
await page.waitForFunction(() => document.querySelector('.assistant-focus') !== null, undefined, { timeout: 10000 });
const shot1 = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser/01-current-task.png' });
console.log({ shot1 });
// Statistics drill-down.
await page.click("loc=role:button[name='新交代']");
await page.waitForSelector("loc=css:.history-drawer", { timeout: 10000 });
const shot2 = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser/02-metric-drilldown.png' });
console.log({ shot2 });
await page.keyboard.press('Escape');
await delay(300);
// Evidence/detail drawer via the focus card's detail button.
const focusButtons = await page.evaluate(() =>
  [...document.querySelectorAll('.assistant-focus button')].map((b) => b.textContent));
console.log({ focusButtons });
await page.click("loc=css:.assistant-focus button");
await page.waitForSelector("loc=css:.evidence-drawer", { timeout: 10000 });
const shot3 = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser/03-detail-evidence.png' });
console.log({ shot3 });
await page.keyboard.press('Escape');
await delay(300);
const text = await page.evaluate(() => document.querySelector('.assistant-report')?.innerText?.slice(0, 500));
console.log({ reportText: text });
console.log({ tabs: await task.tabs() });
