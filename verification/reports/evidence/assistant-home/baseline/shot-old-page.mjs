const fs = await import('node:fs/promises');
const secret = (await fs.readFile(process.env.TEMP + '/pi-iso-secret.txt', 'utf8')).trim();
const entry = (await listTaskSpaces()).find((s) => s.name === 'pi-baseline-old-assistant');
const task = entry ? await useTaskSpace('pi-baseline-old-assistant') : await createTaskSpace('pi-baseline-old-assistant');
const page = task.page('p1');
await page.goto('http://127.0.0.1:57856/');
const snap = await page.snapshot();
console.log(snap.slice(0, 1200));
if (snap.includes('textbox')) {
  await page.fill('loc=role:textbox', secret);
  await page.click("loc=role:button[name='登录']");
  await page.waitForFunction(() => !document.querySelector('#secret'), undefined, { timeout: 10000 });
}
await page.click("loc=role:button[name='哆啦A屁']");
await page.waitForSelector("loc=css:h1", { timeout: 10000 });
const snap2 = await page.snapshot();
console.log(snap2.slice(0, 1200));
const shot = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/baseline/old-assistant-page.png' });
console.log({ screenshot: shot });
await task.finish({ keep: [] });