// node tools/gpu-spike/compile-time.mjs shader.wgsl ... : how long each takes to compile in Chrome
import { readFileSync } from 'node:fs';
import { startServer, chromiumPath } from '../../test/e2e/harness.mjs';
const { chromium } = await import('playwright-core');
const server = await startServer();
for (const file of process.argv.slice(2)) {
  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--enable-unsafe-webgpu', '--enable-gpu', ...(process.env.DAWN ? [`--enable-dawn-features=${process.env.DAWN}`] : [])] });
  const page = await browser.newPage();
  await page.goto(server.url.replace('index.html', 'tools/gpu-spike/test.html'));
  console.log(file.split(/[\\/]/).pop().padEnd(20), await page.evaluate(async (code) => {
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const t = performance.now();
    try { await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } }); } catch (e) { return e.message.slice(0, 300); }
    return `${((performance.now() - t) / 1000).toFixed(1)} s`;
  }, readFileSync(file, 'utf8')));
  await browser.close();
}
await server.close();
