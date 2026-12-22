/* Temporary: finds out why the first screen sometimes never appears in Edge on
   Windows. Loads the app many times and reports every failed or slow request. */
const { chromium } = require('@playwright/test');
const base = process.argv[2];
const seconds = Number(process.argv[3] || 100);
(async () => {
  const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
  const until = Date.now() + seconds * 1000;
  let loads = 0; let blank = 0; const times = []; const slow = {}; const failed = {};
  while (Date.now() < until) {
    const context = await browser.newContext();
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    const page = await context.newPage();
    const pending = new Map(); const events = []; const begun = Date.now();
    page.on('request', (r) => pending.set(r, Date.now()));
    page.on('requestfinished', (r) => {
      const took = Date.now() - pending.get(r); pending.delete(r);
      if (took > 1000) { const k = new URL(r.url()).pathname; slow[k] = Math.max(slow[k] || 0, took); events.push(`slow ${k} ${took} ${JSON.stringify(r.timing())}`); }
    });
    page.on('requestfailed', (r) => {
      pending.delete(r); const k = `${new URL(r.url()).pathname} ${r.failure().errorText}`;
      failed[k] = (failed[k] || 0) + 1; events.push(`failed ${k}`);
    });
    page.on('pageerror', (e) => events.push(`pageerror ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && events.push(`console ${m.text()}`));
    await page.route('**/api/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"preferences":{"experience":"some"},"draft":null,"templates":[]}' }));
    await page.goto(base);
    const seen = await page.locator('#step-load').waitFor({ timeout: 5000 }).then(() => true, () => false);
    loads += 1; times.push(Date.now() - begun);
    if (!seen) {
      blank += 1;
      console.log(`BLANK load ${loads} pending=${JSON.stringify([...pending.keys()].map((r) => r.url()))} events=${JSON.stringify(events)}`);
    } else if (events.length) console.log(`load ${loads}: ${JSON.stringify(events)}`);
    await context.tracing.stop(); await context.close();
  }
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ base, loads, blank, median: times[loads >> 1], p95: times[Math.floor(loads * 0.95)], max: times.at(-1), slow, failed }));
  await browser.close();
})();
