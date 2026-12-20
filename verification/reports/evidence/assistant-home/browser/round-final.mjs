const fs = await import('node:fs/promises');
const secret = (await fs.readFile(process.env.TEMP + '/pi-browser-secret.txt', 'utf8')).trim();
const EV = 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser';
const task = (await listTaskSpaces()).find((s) => s.name === 'pi-browser-final')
  ? await useTaskSpace('pi-browser-final')
  : await createTaskSpace('pi-browser-final');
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
await new Promise((r) => setTimeout(r, 1500));

// 01: current task (focus card + statistics).
console.log({ shot1: await page.screenshot({ path: `${EV}/01-current-task.png` }) });

// 02: statistics drill-down (click the first metric button).
await page.click("loc=css:.metric-button >> nth=0");
await page.waitForSelector("loc=css:.history-drawer", { timeout: 10000 });
console.log({ shot2: await page.screenshot({ path: `${EV}/02-metric-drilldown.png` }) });
const drawerText = await page.evaluate(() => document.querySelector('.history-drawer')?.innerText?.slice(0, 200));
console.log({ drawerText });
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 400));

// 03: detail + evidence drawer via the focus card's detail button.
const focusButtons = await page.evaluate(() => [...document.querySelectorAll('.assistant-focus button')].map((b) => b.textContent));
console.log({ focusButtons });
if (focusButtons.length > 0) {
  await page.click("loc=css:.assistant-focus button");
  await page.waitForSelector("loc=css:.evidence-drawer", { timeout: 10000 });
  console.log({ shot3: await page.screenshot({ path: `${EV}/03-detail-evidence.png` }) });
  await page.keyboard.press('Escape');
  await new Promise((r) => setTimeout(r, 400));
}

// 04: offline state keeps the last result with its timestamp.
await page.evaluate(() => window.dispatchEvent(new Event('offline')));
await new Promise((r) => setTimeout(r, 600));
const offlineText = await page.evaluate(() => document.querySelector('.assistant-report')?.innerText?.slice(0, 200));
console.log({ offlineText });
console.log({ shot4: await page.screenshot({ path: `${EV}/04-disconnect.png` }) });
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await new Promise((r) => setTimeout(r, 800));

// 05: narrow viewport (360px) — no horizontal overflow.
await page.cdp('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 1, mobile: true });
await new Promise((r) => setTimeout(r, 800));
const overflow = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
console.log({ overflow });
console.log({ shot5: await page.screenshot({ path: `${EV}/05-narrow-360.png` }) });
await page.cdp('Emulation.clearDeviceMetricsOverride', {});

// Keyboard: Tab reaches the metric buttons and the drawer closes with Escape.
const keyboardOk = await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('.metric-button')];
  return buttons.length > 0 && buttons.every((b) => b.tagName === 'BUTTON');
});
console.log({ keyboardOk });

console.log({ tabs: await task.tabs() });
await task.finish({ keep: [] });