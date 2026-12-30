// Shared setup for the browser tests: a tiny static server for the app and a Chromium launched via playwright-core.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm' };

const CANDIDATES = [process.env.CHROMIUM, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'].filter(Boolean);
let playwright = null;
try { playwright = await import('playwright-core'); } catch { /* optional dev dependency */ }
// else the Chromium that `npx playwright-core install chromium` downloaded (the dev container does that)
const bundled = (() => { try { return playwright?.chromium.executablePath(); } catch { return null; } })();
export const chromiumPath = [...CANDIDATES, bundled].find((p) => p && existsSync(p)) || null;

/** `skip` option for describe(): a reason string when the browser tests can't run, false otherwise. */
export const skipReason = !playwright ? 'playwright-core is not installed (npm install)'
  : !chromiumPath ? 'no Chromium found (set CHROMIUM=/path/to/chrome)' : false;

/** Serve the repository root on a free port. Resolves to { url, close }. */
export function startServer() {
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
    if (path.startsWith('..')) { res.writeHead(403).end(); return; }
    try {
      const body = await readFile(join(ROOT, path || 'index.html'));
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/index.html`,
    close: () => new Promise((r) => server.close(r)),
  })));
}

// SwiftShader: software WebGL, so the WebGL screen is tested on machines without a GPU (CI)
export const launch = () => playwright.chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

// A real pointer lock takes the mouse of whoever runs the tests, headless or not (seen on Windows). This one only tells
// the app it has the lock. (On the instances: the screen's canvas may be in the screen window's document.)
function fakePointerLock() {
  Element.prototype.requestPointerLock = function () {
    const doc = this.ownerDocument;
    const change = (element) => {
      Object.defineProperty(doc, 'pointerLockElement', { configurable: true, get: () => element });
      queueMicrotask(() => doc.dispatchEvent(new Event('pointerlockchange')));
    };
    doc.exitPointerLock = () => { if (doc.pointerLockElement) change(null); };
    change(this);
    return Promise.resolve();
  };
}

/**
 * Open the app in a fresh context (own localStorage, no service worker). `errors` collects page errors.
 * Options: viewport size, noFSA (remove the File System Access API to test the upload/download fallback),
 * touch (a phone or tablet: the main pointer is a finger), init (a function run in the page before the app loads, e.g. to mock an API).
 */
export async function openApp(browser, url, { width = 1280, height = 900, noFSA = false, init = null, touch = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', acceptDownloads: true, hasTouch: touch, isMobile: touch });
  await ctx.addInitScript(fakePointerLock);
  if (noFSA) await ctx.addInitScript(() => { delete window.showOpenFilePicker; delete window.showSaveFilePicker; });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  // E2E_CPU_THROTTLE=4 runs the page 4x slower (like a slow CI machine), to find races
  const slow = +process.env.E2E_CPU_THROTTLE || 0;
  if (slow > 1) await (await ctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: slow });
  await page.goto(url);
  await ready(page);
  return page;
}

/** The app has started (a project is open, or the landing screen shows) and isn't opening a project. */
export const ready = (page) => page.waitForFunction(() => window.__pocketasm?.settled);

/** Replace the editor content as if the user typed it. */
export const setSource = (page, src) => page.evaluate((s) => {
  const ed = window.__pocketasm.editor;
  ed.value = s;
  ed.ta.dispatchEvent(new Event('input'));
}, src);

/** Read something from the app state, e.g. app(page, (p) => p.machine.cpu.ip). */
export const app = (page, fn) => page.evaluate(`(${fn})(window.__pocketasm)`);

/** Wait until the debugger stopped on `line` (don't wait on #status: the debounced auto-assemble rewrites it). */
export const waitForStop = (page, line) => page.waitForFunction(
  (l) => window.__pocketasm.editor.current === l && document.querySelector('#btn-pause').innerText.includes('Continue'), line);

/** Assemble and run from the start, like the user: the Run button on phones, Ctrl+Enter on desktop (no separate Run button there). */
export async function run(page) {
  if (await page.locator('#btn-run').isVisible()) await page.click('#btn-run');
  else await page.keyboard.press('Control+Enter');
}
