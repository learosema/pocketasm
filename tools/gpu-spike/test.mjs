// node tools/gpu-spike/test.mjs [rounds]: checks f64.wgsl on this computer's GPU (Chrome, CHROMIUM=path).
import { startServer, chromiumPath } from '../../test/e2e/harness.mjs';
const { chromium } = await import('playwright-core');

const server = await startServer();
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('page error:', e.message));
const url = server.url.replace('index.html', 'tools/gpu-spike/test.html');
await page.goto(url);
const r = await page.evaluate(async (rounds) => (await import('./page.js')).test(rounds), +process.argv[2] || 2);
console.log('GPU:', r.gpu);
for (const e of r.errors) console.log(e.slice(0, 1500));
for (const x of r.results) console.log(x.op.padEnd(8), `${x.wrong} wrong of ${x.total}`.padEnd(22), `compiled in ${x.compileMs} ms`, x.example ? JSON.stringify(x.example) : '');
await browser.close();
await server.close();
process.exit(r.errors.length || r.results.some((x) => x.wrong) ? 1 : 0);
