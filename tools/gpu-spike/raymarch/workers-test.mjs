// node tools/gpu-spike/raymarch/workers-test.mjs: frame times with 0 to 16 workers in Chrome, and are the pictures alike?
import { startServer, chromiumPath } from '../../../test/e2e/harness.mjs';
const { chromium } = await import('playwright-core');
const server = await startServer();
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
await page.goto(server.url.replace('index.html', 'tools/gpu-spike/test.html'));
console.log('logical cores:', await page.evaluate(() => navigator.hardwareConcurrency));
const measure = (n, options) => page.evaluate(async ({ n, options }) => (await import('./raymarch/workers.js')).measure(n, options), { n, options });
for (const variant of ['', 'dependent']) {
  console.log(variant ? '\nsabotaged: every pixel adds to a running total' : 'raymarch.asm');
  const one = await measure(0, { variant }), reference = one.pixels;
  for (const n of variant ? [4] : [0, 1, 2, 4, 8, 12]) {
    for (const check of n ? [false, true] : [false]) {
      const r = await measure(n, { variant, check });
      const differ = r.pixels.filter((v, i) => v !== reference[i]).length;
      console.log(`${n || 'no'} workers${n ? (check ? ', checked' : ', unchecked') : ''}`.padEnd(22), `${(1000 / r.ms).toFixed(1)} fps, ${differ} pixels differ, ${r.conflicts} batches redone${variant ? `, total ${r.total} (one machine: ${one.total})` : ''}`);
    }
  }
}
await browser.close();
await server.close();
