// node tools/gpu-spike/raymarch/workers-test.mjs: frame times with 0 to 16 workers in Chrome, and are the pictures alike?
import { startServer, chromiumPath } from '../../../test/e2e/harness.mjs';
const { chromium } = await import('playwright-core');
const server = await startServer();
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
await page.goto(server.url.replace('index.html', 'tools/gpu-spike/test.html'));
console.log('logical cores:', await page.evaluate(() => navigator.hardwareConcurrency));
let reference = null;
for (const n of [0, 1, 2, 4, 6, 8, 12]) {
  const r = await page.evaluate(async (n) => (await import('./raymarch/workers.js')).measure(n), n);
  reference ??= r.pixels;
  const differ = r.pixels.filter((v, i) => v !== reference[i]).length;
  console.log(`${n || 'no'} workers`.padEnd(12), `${r.ms.toFixed(0)} ms a frame, ${(1000 / r.ms).toFixed(1)} fps, ${differ} pixels differ from one machine`);
}
await browser.close();
await server.close();
