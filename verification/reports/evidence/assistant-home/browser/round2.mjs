const task = await useTaskSpace('pi-browser-acceptance');
const page = task.page('p1');
// Inspect the metric buttons and focus card structure.
const info = await page.evaluate(() => {
  const metrics = [...document.querySelectorAll('.metric-button')].map((b) => ({ text: b.innerText, title: b.title }));
  const focus = document.querySelector('.assistant-focus');
  return { metrics, focusHtml: focus ? focus.innerHTML.slice(0, 300) : null, reportText: document.querySelector('.assistant-report')?.innerText?.slice(0, 300) };
});
console.log(info);
// Click the first metric button via CSS.
await page.click("loc=css:.metric-button");
await page.waitForSelector("loc=css:.history-drawer", { timeout: 10000 });
const shot2 = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser/02-metric-drilldown.png' });
console.log({ shot2 });
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 400));
// Evidence/detail drawer via the focus card's first button.
const focusButtons = await page.evaluate(() =>
  [...document.querySelectorAll('.assistant-focus button')].map((b) => b.textContent));
console.log({ focusButtons });
if (focusButtons.length > 0) {
  await page.click("loc=css:.assistant-focus button");
  await page.waitForSelector("loc=css:.evidence-drawer", { timeout: 10000 });
  const shot3 = await page.screenshot({ path: 'C:/PiArcaWork/pi-superagent/verification/reports/evidence/assistant-home/browser/03-detail-evidence.png' });
  console.log({ shot3 });
  await page.keyboard.press('Escape');
  await new Promise((r) => setTimeout(r, 400));
}
console.log({ tabs: await task.tabs() });
