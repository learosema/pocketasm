// Browser tests for the UI (headless Chromium via playwright-core). Run with `npm run test:e2e`.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skipReason, startServer, launch, openApp, setSource, app, waitForStop, ready, run } from './harness.mjs';
import { part, demo, demoExe } from '../parts_demo.mjs';
import { EXAMPLES } from '../../js/examples.js';
import { assemble } from '../../js/asm.js';
import { makeZip } from '../../js/zip.js';

/** Desktop: opens a sidebar view (a click on the open one would close the sidebar). */
async function openView(page, view) {
  if (!(await page.locator(`#activity [data-view=${view}].active`).count())) await page.click(`#activity [data-view=${view}]`);
}

/** Desktop: picks an item of the menu bar. */
async function menu(page, top, item) {
  await page.click(`#menubar > button:has-text("${top}")`);
  await page.click(`.menu-drop button:has-text("${item}")`);
}

/** Opens the settings dialog, runs `fn`, closes it again. */
async function settings(page, fn) {
  await page.click('#btn-settings');
  await page.waitForFunction(() => document.querySelector('#settings').open);
  try { await fn(); } finally { await page.click('#settings-close'); }
}

const LOOP = `org 100h
        mov     cx, 3
again:  inc     ax
        loop    again
        ret`;

const CALL = `org 100h
        call    sub1
        mov     bx, 1
        ret
sub1:   mov     dx, 7
        ret`;

describe('UI (browser)', { skip: skipReason }, () => {
  let server, browser;
  before(async () => { server = await startServer(); browser = await launch(); });
  after(async () => { await browser?.close(); await server?.close(); });

  describe('wide screen', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });

    it('has no password field (Chrome username autofill trigger) and no gist tab', async () => {
      assert.equal(await page.locator('input[type=password]').count(), 0);
      assert.equal(await page.locator('[data-tab=gist]').count(), 0);
    });

    describe('debugger', () => {
      it('continues from a breakpoint with the play button', async () => {
        await setSource(page, LOOP);
        await app(page, (p) => { p.editor.breakpoints.clear(); p.editor.toggleBreakpoint(3); });
        await run(page);
        await waitForStop(page, 3);
        const ax = () => app(page, (p) => p.machine.cpu.r[0] & 0xffff);
        assert.equal(await ax(), 0);
        for (let hit = 1; hit <= 2; hit++) {
          await page.click('#btn-pause');
          await page.waitForFunction((n) => (window.__pocketasm.machine.cpu.r[0] & 0xffff) === n, hit);
          await waitForStop(page, 3);
        }
        await page.click('#btn-pause');
        await page.waitForFunction(() => window.__pocketasm.machine.exited);
        assert.equal(await ax(), 3);
      });

      it('starts the memory view at the entry point', async () => {
        assert.equal(await page.inputValue('#memaddr'), 'cs:0100');
      });

      it('toggles a breakpoint on the cursor line with F2', async () => {
        await app(page, (p) => p.editor.breakpoints.clear());
        await setSource(page, CALL);
        await page.evaluate(() => { const ta = window.__pocketasm.editor.ta; const i = ta.value.indexOf('mov     bx'); ta.focus(); ta.setSelectionRange(i, i); });
        await page.keyboard.press('F2');
        assert.ok(await app(page, (p) => p.editor.breakpoints.has(3)));
        await page.keyboard.press('F2');
        assert.ok(!(await app(page, (p) => p.editor.breakpoints.has(3))));
      });

      it('steps over with F8, resets with Ctrl+F2 and steps into with F7', async () => {
        await page.click('#btn-reset');
        await page.keyboard.press('F8');
        await page.waitForFunction(() => window.__pocketasm.machine.cpu.ip === 0x103);
        await page.keyboard.press('Control+F2');
        await page.keyboard.press('F7');
        // the machine runs in a worker: wait for the step's result to arrive
        await page.waitForFunction(() => window.__pocketasm.machine.cpu.ip === 0x107);
      });

      it('highlights the bytes of the current instruction in the memory view', async () => {
        // mov dx, 7 = 3 bytes, marked in the hex and in the ASCII column
        assert.equal(await page.locator('#mem mark').count(), 6);
      });

      it('hides the mini source pane on wide screens (the editor is visible)', async () => {
        assert.ok(!(await page.locator('#srcpane').isVisible()));
      });
    });

    describe('running', () => {
      // the play/pause button toggles; these bring it into a known state
      const isRunning = async () => (await page.innerText('#btn-pause')).includes('Pause');
      const ensureRunning = async () => { if (!(await isRunning())) await page.click('#btn-pause'); await page.waitForFunction(() => window.__pocketasm.machine.coreRunning); };
      const ensurePaused = async () => { if (await isRunning()) await page.click('#btn-pause'); await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning); };
      before(async () => {
        let long = 'org 100h\nstart:\n';
        for (let i = 0; i < 200; i++) long += `        nop ; line ${i}\n`;
        await setSource(page, long + '        jmp     start\n');
        await run(page);
        await page.waitForTimeout(300);
      });

      it('lets the editor scroll while the program runs', async () => {
        await page.evaluate(() => { document.querySelector('.ed-scroll').scrollTop = 0; });
        await page.waitForTimeout(800);
        assert.equal(await page.evaluate(() => document.querySelector('.ed-scroll').scrollTop), 0);
        assert.ok(await app(page, (p) => p.editor.current) > 0, 'current line is still tracked');
      });

      it('reveals the current line again when paused', async () => {
        await page.click('#btn-pause');
        await page.waitForFunction(() => document.querySelector('#status').textContent === 'Paused');
        // the current line is in view (the editor scrolls only when it isn't; possibly a frame after the status changes)
        const visible = () => {
          const ed = window.__pocketasm.editor, sc = document.querySelector('.ed-scroll');
          const lh = ed.lineHeight(), y = (ed.current - 1) * lh;
          return ed.current === 0 || (y >= sc.scrollTop && y + lh <= sc.scrollTop + sc.clientHeight);
        };
        await page.waitForFunction(visible, null, { timeout: 2000 }).catch(() => {});
        const state = await page.evaluate(() => ({ line: window.__pocketasm.editor.current, top: document.querySelector('.ed-scroll').scrollTop }));
        assert.ok(await page.evaluate(visible), `line ${state.line}, scrollTop ${state.top}`);
      });

      it('applies speed changes to a running program', async () => {
        await page.click('#btn-pause');
        await page.selectOption('#speed', '500000');
        assert.equal(await app(page, (p) => p.machine.ipf), 500000);
      });

      it('paces the machine by real time: Normal runs about 1.4 million instructions per second', async () => {
        await page.selectOption('#speed', '20000');
        await ensureRunning();
        await page.waitForTimeout(200);
        const ic = () => app(page, (p) => p.machine.cpu.icount);
        const a = await ic();
        await page.waitForTimeout(1000);
        const perSecond = (await ic()) - a; // 20,000 instructions × 70 virtual frames, whatever the display's refresh rate
        assert.ok(perSecond > 1_000_000 && perSecond < 1_800_000, `${perSecond} instructions/s`);
      });

      it('keeps the UI responsive at Turbo (the machine runs in a worker)', async () => {
        await page.selectOption('#speed', '500000');
        await ensureRunning();
        const maxGap = await page.evaluate(() => new Promise((resolve) => {
          let last = performance.now(), max = 0;
          const t0 = last;
          const tick = () => {
            const now = performance.now();
            max = Math.max(max, now - last); last = now;
            if (now - t0 < 1000) setTimeout(tick, 0); else resolve(max);
          };
          setTimeout(tick, 0);
        }));
        assert.ok(maxGap < 100, `main thread blocked for ${maxGap.toFixed(0)} ms`);
        assert.ok(await app(page, (p) => p.machine.cpu.icount) > 0);
      });

      it('runs the whole machine 20 times slower in Slow-mo, paced by real time', async () => {
        await page.selectOption('#speed', 'slowmo');
        await ensureRunning();
        await page.waitForTimeout(200); // let snapshots from before the switch (at Turbo) pass
        const ic = () => app(page, (p) => p.machine.cpu.icount);
        const a = await ic();
        await page.waitForTimeout(1000);
        const perSecond = (await ic()) - a; // 20,000 × 70 / 20 = 70,000; Normal would be 1,400,000
        assert.ok(perSecond > 10000 && perSecond < 200000, `${perSecond} instructions/s`);
        await page.selectOption('#speed', '20000');
        await ensurePaused();
      });
    });

    describe('screen', () => {
      /** Canvas pixels of a character cell as '#'/'.' rows (not black / black). */
      const cell = (x0, y0, w, h) => page.evaluate(([x0, y0, w, h]) => {
        const c = window.__pocketasm.canvas, d = c.getContext('2d').getImageData(x0, y0, w, h).data, rows = [];
        for (let y = 0; y < h; y++) { let s = ''; for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; s += d[i] | d[i + 1] | d[i + 2] ? '#' : '.'; } rows.push(s); }
        return rows;
      }, [x0, y0, w, h]);
      const runAndWait = async (src) => {
        await setSource(page, src);
        await run(page);
        // this program waits for a key (not the one before it, which may still be there right after Run)
        await page.waitForFunction((bytes) => {
          const m = window.__pocketasm.machine, base = (m.loadSeg << 4) + 0x100;
          return m.cpu.waiting && bytes.every((b, i) => m.mem[base + i] === b);
        }, [...assemble(src).bytes]);
        await page.waitForTimeout(100); // drawn
      };
      /** The cell once it's drawn as expected (the picture follows the machine by a frame or more), or as it is after 5 s. */
      const drawnCell = async (at, expected) => {
        const end = Date.now() + 5000;
        for (;;) { const c = await cell(...at); if (expected(c) || Date.now() > end) return c; await page.waitForTimeout(20); }
      };

      it('draws text mode pixel-exact with the VGA font in 9-dot cells (720x400)', async () => {
        await runAndWait('org 100h\n  push 0B800h\n  pop es\n  mov word [es:0], 0FC4h\n  mov word [es:2], 0FC4h\n  mov word [es:4], 0F41h\n  xor ax, ax\n  int 16h\n');
        assert.deepEqual(await page.evaluate(() => [window.__pocketasm.canvas.width, window.__pocketasm.canvas.height]), [720, 400]);
        // the horizontal line (C4h) runs through both cells without a gap, including the 9th column
        const line = await drawnCell([0, 0, 18, 16], (c) => c.includes('##################'));
        assert.ok(line.includes('##################'), line.join('\n'));
        // 'A' (VGA 8x16): row 2 = 10h, row 7 = FEh; the 9th column stays blank
        const a = await cell(18, 0, 9, 16);
        assert.equal(a[2], '...#.....');
        assert.equal(a[7], '#######..');
        // shown below 2x (720 canvas pixels in a ~600 px wide box): scaled smoothly, so no pixel columns get dropped
        assert.ok(await page.evaluate(() => window.__pocketasm.display.webgl), 'drawn with WebGL');
      });

      it('shows a glyph the program redefines with INT 10h AX=1100h', async () => {
        await runAndWait('org 100h\n  push 0B800h\n  pop es\n  mov word [es:0], 0F41h\n  push cs\n  pop es\n  mov ax, 1100h\n  mov bp, solid\n  mov cx, 1\n  mov dx, 41h\n  mov bx, 1000h\n  int 10h\n  xor ax, ax\n  int 16h\nsolid db 16 dup (0FFh)\n');
        const solid = Array(16).fill('########');
        assert.deepEqual(await drawnCell([0, 0, 8, 16], (c) => c.join() === solid.join()), solid);
      });

      it('shows Mode X (320x240) and scrolls it with the start address', async () => {
        await setSource(page, EXAMPLES.find((e) => e.id === 'modex').code);
        await run(page);
        await page.waitForFunction(() => window.__pocketasm.canvas.height === 240, null, { timeout: 10000 });
        assert.equal(await page.evaluate(() => window.__pocketasm.canvas.width), 320);
        const shot = () => page.evaluate(() => [...window.__pocketasm.canvas.getContext('2d').getImageData(0, 0, 8, 1).data].join());
        const a = await shot();
        await page.waitForFunction((a) => [...window.__pocketasm.canvas.getContext('2d').getImageData(0, 0, 8, 1).data].join() !== a, a, { timeout: 5000 });
        await page.click('#btn-pause');
      });

      it('shows the console in full, draws the pause sign, and hides the quick keys without a touch screen', async () => {
        await setSource(page, "org 100h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n.l: jmp .l\nmsg db 'line 1', 13, 10, 'line 2$'\n");
        await run(page);
        await page.waitForFunction(() => /line 2/.test(window.__pocketasm.screen.ownerDocument.getElementById('console').textContent));
        const c = await page.evaluate(() => { const e = window.__pocketasm.screen.ownerDocument.getElementById('console'); return [e.scrollHeight, e.clientHeight]; });
        assert.ok(c[1] >= c[0] - 1, `console squashed: ${c}`);
        assert.ok(await page.locator('#btn-pause svg').count(), 'the pause sign is an SVG (the U+23F8 character is missing from many fonts)');
        assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#quick')).display), 'none');
        await page.click('#btn-pause');
      });

      it('shows INT 21h text in mode 13h', async () => {
        await runAndWait("org 100h\n  mov ax, 13h\n  int 10h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  xor ax, ax\n  int 16h\nmsg db 'A$'\n");
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 320 && window.__pocketasm.canvas.height === 200); // drawn by the next display frame
        // 'A' in the 8x8 font: 30h 78h CCh CCh FCh CCh CCh 00h
        assert.deepEqual(await cell(0, 0, 8, 8), ['..##....', '.####...', '##..##..', '##..##..', '######..', '##..##..', '##..##..', '........']);
      });

      it('shows the other video modes: 640x480 in 16 colours (12h), 40-column text (01h), CGA (04h), VESA 800x600 (103h), 320x200 in 65,536 (10Eh) and 16.8 million colours (10Fh), 8-bit palette', async () => {
        await runAndWait('org 100h\n  mov ax, 12h\n  int 10h\n  mov ax, 0C0Eh\n  mov cx, 639\n  mov dx, 479\n  int 10h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 640 && window.__pocketasm.canvas.height === 480); // drawn by the next display frame
        const px = (x, y) => page.evaluate(([x, y]) => [...window.__pocketasm.canvas.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3), [x, y]);
        assert.deepEqual(await px(639, 479), [255, 255, 85], 'yellow (colour 14) in the corner');
        await runAndWait('org 100h\n  mov ax, 1\n  int 10h\n  mov ax, 0E41h\n  int 10h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 360 && window.__pocketasm.canvas.height === 400); // drawn by the next display frame
        assert.equal((await cell(0, 0, 9, 16))[7], '#######..', "'A' in the first of 40 cells");
        await runAndWait('org 100h\n  mov ax, 4\n  int 10h\n  push 0B800h\n  pop es\n  mov byte [es:0], 0C0h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 320 && window.__pocketasm.canvas.height === 200); // drawn by the next display frame
        assert.deepEqual(await px(0, 0), [255, 255, 255], 'CGA colour 3 of palette 1: white');
        await runAndWait('org 100h\n  mov ax, 4F02h\n  mov bx, 103h\n  int 10h\n  mov ax, 0C0Fh\n  mov cx, 799\n  mov dx, 599\n  int 10h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 800 && window.__pocketasm.canvas.height === 600); // drawn by the next display frame
        assert.deepEqual(await px(799, 599), [255, 255, 255], 'colour 15 in the corner');
        await runAndWait('org 100h\n  mov ax, 4F02h\n  mov bx, 10Eh\n  int 10h\n  push 0A000h\n  pop es\n  mov word [es:2], 0FC00h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.canvas.width === 320 && window.__pocketasm.canvas.height === 200); // drawn by the next display frame
        assert.deepEqual(await px(1, 0), [255, 130, 0], 'orange: a 16-bit pixel');
        await runAndWait('org 100h\n  mov ax, 4F02h\n  mov bx, 10Fh\n  int 10h\n  push 0A000h\n  pop es\n  mov dword [es:4], 0FF8123h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.machine.frame?.bits === 32 && window.__pocketasm.canvas.getContext('2d').getImageData(1, 0, 1, 1).data[2] === 0x23);
        assert.deepEqual(await px(1, 0), [0xff, 0x81, 0x23], 'a 32-bit pixel');
        await runAndWait('org 100h\n  mov ax, 4F02h\n  mov bx, 101h\n  int 10h\n  mov ax, 4F08h\n  mov bx, 0800h\n  int 10h\n  mov ax, 1010h\n  mov bx, 9\n  mov dh, 0F1h\n  mov cx, 8123h\n  int 10h\n  mov ax, 0C09h\n  mov cx, 3\n  xor dx, dx\n  int 10h\n  xor ax, ax\n  int 16h\n');
        await page.waitForFunction(() => window.__pocketasm.machine.frame?.palBits === 8 && window.__pocketasm.canvas.width === 640 && window.__pocketasm.canvas.getContext('2d').getImageData(3, 0, 1, 1).data[0] > 0);
        assert.deepEqual(await px(3, 0), [0xf1, 0x81, 0x23], 'a palette colour with 8 bits each');
      });
    });

    describe('sound', () => {
      it('toggles the sound with the speaker button and remembers it', async () => {
        assert.equal(await page.getAttribute('#btn-sound', 'aria-pressed'), 'true');
        await page.click('#btn-sound');
        assert.equal(await page.getAttribute('#btn-sound', 'aria-pressed'), 'false');
        assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.sound')), 'off');
        assert.ok(await app(page, (p) => p.machine.muted));
        await page.click('#btn-sound');
        assert.ok(!(await app(page, (p) => p.machine.muted)));
      });

      it('a program that ends with an error code: the status line names the file it didn\'t find (#186)', async () => {
        const fresh = await openApp(browser, server.url);
        await setSource(fresh, "org 100h\n  mov dx, f\n  mov ax, 3D00h\n  int 21h\n  mov ax, 4C02h\n  int 21h\nf db 'U2A.00M', 0\n");
        await run(fresh);
        await fresh.waitForFunction(() => /it looked for C:\\U2A\.00M, which isn't there \(it ran in C:\\\)/.test(document.querySelector('#status').textContent));
        await fresh.context().close();
      });

      it('starts the audio output in the click on Run itself, as Safari wants it (#245)', async () => {
        const fresh = await openApp(browser, server.url, { init: () => {
          window.AudioContext = class extends AudioContext { constructor(...a) { super(...a); window.__audioMadeIn = window.event?.type ?? 'later'; } };
        } });
        await setSource(fresh, 'org 100h\n  ret\n');
        await fresh.waitForFunction(() => window.__pocketasm.result?.ok);
        await fresh.click('#btn-pause');
        assert.equal(await fresh.evaluate(() => window.__audioMadeIn), 'click');
        assert.deepEqual(fresh.errors, []);
        await fresh.context().close();
      });

      it('sends the PC speaker samples to the audio worklet while the melody plays', async () => {
        await setSource(page, EXAMPLES.find((e) => e.id === 'music').code);
        await run(page);
        await page.waitForFunction(() => window.__pocketasm.machine.audioSent > 4800, null, { timeout: 5000 });
        assert.equal(await app(page, (p) => p.machine.audioCtx?.state), 'running');
        // the melody has short gaps between the notes: the audio stream must keep playing through them
        const before = (await page.evaluate(() => window.__pocketasm.machine.audioStats())).underruns;
        await page.waitForTimeout(3000);
        const after = (await page.evaluate(() => window.__pocketasm.machine.audioStats())).underruns;
        await page.click('#btn-pause'); // (first: a melody that goes on would take the next tests' keys)
        assert.ok(after - before <= 1, `${after - before} audio underruns in 3 s`);
      });
    });

    describe('help', () => {
      it('opens the contents with the ? button and follows links', async () => {
        await menu(page, 'Help', 'Contents');
        await page.waitForFunction(() => document.querySelector('#help').open && /PocketASM documentation/.test(document.querySelector('#help-body').textContent));
        await page.click('#help-body a[href="debugger.md"]');
        await page.waitForFunction(() => /Breakpoints/.test(document.querySelector('#help-body h2')?.textContent || ''));
        await page.click('#help-close');
        assert.ok(!(await page.evaluate(() => document.querySelector('#help').open)));
      });

      it('shows the INT 21h function under the cursor on F1', async () => {
        await setSource(page, 'org 100h\n        mov dx, msg\n        mov ah, 09h\n        int 21h\n        ret\nmsg db "hi$"\n');
        await page.evaluate(() => { const ta = window.__pocketasm.editor.ta; const i = ta.value.indexOf('int 21h'); ta.focus(); ta.setSelectionRange(i, i); });
        await page.keyboard.press('F1');
        await page.waitForFunction(() => document.querySelector('#help-body tr.found'));
        assert.match(await page.textContent('#help-body tr.found'), /write a string/);
        await page.keyboard.press('Escape');
      });

      it('shows the instruction under the cursor on F1', async () => {
        await page.evaluate(() => { const ta = window.__pocketasm.editor.ta; const i = ta.value.indexOf('ret'); ta.focus(); ta.setSelectionRange(i, i); });
        await page.keyboard.press('F1');
        await page.waitForFunction(() => /subroutines/.test(document.querySelector('#help-body tr.found')?.textContent || ''));
        await page.keyboard.press('Escape');
      });
    });

    describe('accessibility', () => {
      it('hides button symbols from screen readers and gives the buttons text labels', async () => {
        assert.equal(await page.locator('#btn-pause [aria-hidden=true], #btn-reset [aria-hidden=true], #btn-run [aria-hidden=true]').count(), 3);
        const snap = await page.locator('header').ariaSnapshot();
        assert.match(snap, /button "Run"/);
        assert.match(await page.locator('#runbar').ariaSnapshot(), /button "(Continue|Pause)"/);
        assert.match(await page.locator('#runbar').ariaSnapshot(), /button "Restart"/);
      });
    });

    describe('snippets and templates', () => {
      it('shows the snippets in FASM syntax in FASM mode (macro parameters named, comments kept)', async () => {
        page.once('dialog', (d) => d.dismiss()); // don't convert the current program
        await settings(page, () => page.check('#set-syntax input[value=fasm]'));
        await openView(page, 'snippets');
        await page.fill('#snipsearch', 'setdac');
        await page.click('#sniplist li:has-text("setdac")');
        const code = await page.textContent('#snippage code');
        assert.match(code, /macro setdac index, r, g, b \{\s*; index, r, g, b/);
        assert.doesNotMatch(code, /%macro|%1/);
        assert.equal(await page.textContent('.snip-bar span'), 'FASM');
        await settings(page, () => page.check('#set-syntax input[value=nasm]')); // (no question when switching to NASM)
        assert.match(await page.textContent('#snippage code'), /%macro setdac 4/); // (the open page follows)
        await page.fill('#snipsearch', '');
      });

      it('a source with an error is not converted to FASM: the syntax stays, and a message says where', async () => {
        const src = 'org 100h\n%rmacro m 1\n  m %1\n%endmacro\n  m 1';
        await setSource(page, src);
        const messages = [], answer = (d) => { messages.push(d.message()); d.accept(); };
        page.on('dialog', answer);
        await settings(page, async () => {
          await page.click('#set-syntax input[value=fasm]');
          assert.equal(await page.isChecked('#set-syntax input[value=nasm]'), true);
        });
        page.off('dialog', answer);
        assert.match(messages[1], /can't be converted\. Line 5: macro nesting too deep/);
        assert.equal(await app(page, (p) => p.editor.value), src);
      });

      it('a click opens a page: the text, the code, Copy, related ones; the source stays as it is', async () => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        const src = 'org 100h\n        nop\n';
        await setSource(page, src);
        await openView(page, 'snippets');
        await page.click('#sniplist li:has-text("COM program skeleton")');
        assert.ok(await page.locator('#snippage').isVisible() && await page.locator('#editor').isHidden());
        assert.match(await page.textContent('#snippage'), /The start of a \.COM program\..*Changes.*nothing.*See also/s);
        await page.click('#snippage [data-snip=copy]');
        await page.waitForFunction(() => /^Copied “COM program skeleton”$/.test(document.getElementById('status').textContent));
        const copied = (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'); // (Windows' clipboard has its own line ends)
        assert.match(copied, /^org 100h\nbits 16\n[^]*\bret\b/);
        assert.equal(copied.trimEnd(), await page.textContent('#snippage code'));
        await page.click('#snippage [data-snip=see]:has-text("Exit to DOS")');
        assert.match(await page.textContent('#snippage h2'), /Exit to DOS/);
        assert.equal(await page.locator('.edtab:has-text("COM program skeleton")').count(), 0); // (one tab for the snippets)
        await page.click('#snippage [data-tag=dos]');
        assert.equal(await page.inputValue('#snipsearch'), 'dos');
        await page.fill('#snipsearch', '');
        await page.click('.edtab button[aria-label^="Close Exit to DOS"]');
        assert.ok(await page.locator('#editor').isVisible() && await page.locator('#snippage').isHidden());
        assert.equal(await app(page, (p) => p.editor.value), src);
      });

      it('your own snippets have a description to edit, and are deleted on their page', async () => {
        const src = 'org 100h\n        inc ax\n        ret\n';
        await setSource(page, src);
        page.once('dialog', (d) => d.accept('My <own> one'));
        await openView(page, 'snippets');
        await page.click('#btn-snip-save');
        assert.equal(await page.textContent('#snippage h2'), 'My <own> one');
        assert.equal(await page.textContent('#snippage code'), src.trimEnd());
        await page.fill('#snippage textarea', 'Adds one. Twice is two.');
        assert.match(await page.textContent('#sniplist li:first-child'), /My <own> oneyours · Adds one\.$/);
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('pocketasm.snippets'))[0].description), 'Adds one. Twice is two.');
        page.once('dialog', (d) => d.accept());
        await page.click('#snippage [data-snip=delete]');
        assert.equal(await page.locator('#sniplist li:has-text("My <own> one")').count(), 0);
        assert.ok(await page.locator('#editor').isVisible());
      });
    });

    it('restores the source after a reload (soft save)', async () => {
      await setSource(page, 'org 100h\n; soft save marker\n        ret\n');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.reload();
      await ready(page);
      assert.match(await app(page, (p) => p.editor.value), /soft save marker/);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('settings and themes', () => {
    const theme = (p) => p.evaluate(() => document.documentElement.dataset.theme);
    const bg = (p) => p.evaluate(() => getComputedStyle(document.body).backgroundColor);

    it('switches the theme in the settings dialog and keeps it after a reload', async () => {
      const page = await openApp(browser, server.url);
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await page.click('#btn-settings');
      assert.ok(await page.evaluate(() => document.querySelector('#settings').open));
      assert.ok(await page.isChecked('#theme-choice input[value=system]'));
      await page.check('#theme-choice input[value=light]');
      assert.equal(await theme(page), 'light');
      assert.equal(await bg(page), 'rgb(243, 244, 247)');
      assert.equal(await page.getAttribute('meta[name=theme-color]', 'content'), 'rgb(255, 255, 255)', 'browser UI follows the header');
      await page.keyboard.press('Escape');
      assert.ok(!(await page.evaluate(() => document.querySelector('#settings').open)));
      await page.reload();
      await page.waitForFunction(() => window.__pocketasm);
      assert.equal(await theme(page), 'light');
      await page.click('#btn-settings');
      await page.check('#theme-choice input[value=blue]');
      assert.equal(await bg(page), 'rgb(0, 0, 128)');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('shows the version in Help → About, and copies it for bug reports', async () => {
      const page = await openApp(browser, server.url);
      await page.evaluate(() => { navigator.clipboard.writeText = async (t) => { window.copied = t; }; });
      await menu(page, 'Help', 'About PocketASM');
      assert.ok(await page.locator('#about').isVisible());
      assert.equal(await page.locator('#about-version').innerText(), 'Local copy');
      assert.ok(await page.locator('#about-date-row').isHidden(), 'a local copy has no date');
      await page.click('#about-copy');
      await page.waitForFunction(() => document.querySelector('#about-copied').textContent === 'Copied');
      assert.match(await page.evaluate(() => window.copied), /^PocketASM \(local copy\)\nMozilla/);
      // (the tests block service workers, so there's nothing to look with)
      await page.click('#about-update');
      await page.waitForFunction(() => /Reloading the page|Couldn't check/.test(document.querySelector('#about-updated').textContent));
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#about').isHidden());
      await page.click('#btn-settings');
      await page.locator('#set-about').scrollIntoViewIfNeeded();
      assert.match(await page.locator('#set-about').innerText(), /About PocketASM\s+Local copy$/, 'the settings show the version too');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('opens About from the end of the settings on a phone, and closing it returns there', async () => {
      const page = await openApp(browser, server.url, { width: 390, height: 844 });
      await page.route('**/js/version.js', (r) => r.fulfill({ contentType: 'text/javascript', body: "export const VERSION = { version: '20261226201210.0.0-g5688d0c-123-1', channel: 'release' };" }));
      await page.reload();
      await page.waitForFunction(() => window.__pocketasm);
      await page.click('#btn-settings');
      assert.match(await page.locator('#set-about').innerText(), /About PocketASM\s+20261226201210\.0\.0-g5688d0c$/);
      await page.click('#set-about');
      assert.match(await page.locator('#about').innerText(), /Released\s+26 December 2026/);
      const fits = await page.evaluate(() => { const b = document.querySelector('.about-body'); return b.scrollWidth <= b.clientWidth; });
      assert.ok(fits, 'no sideways scrolling');
      assert.match(await page.locator('#about').innerText(), /Made with love by Lea, supported and sponsored by Angela/);
      assert.ok((await page.locator('#about').boundingBox()).height < 400, 'as high as its content');
      await page.click('#about-close');
      assert.ok(await page.locator('#about').isHidden() && await page.locator('#settings').isVisible());
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('follows the OS colour scheme while "System" is chosen', async () => {
      const page = await openApp(browser, server.url);
      await page.emulateMedia({ colorScheme: 'light' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await page.context().close();
    });

    it('applies the stored theme before the first paint (no flash of the dark theme)', async () => {
      const ctx = await browser.newContext({ serviceWorkers: 'block' });
      await ctx.addInitScript(() => localStorage.setItem('pocketasm.theme', 'light'));
      const page = await ctx.newPage();
      // app.js can't run (its module request fails), so only the inline script in <head> can have set the theme
      await page.route('**/js/app.js', (r) => r.abort());
      await page.goto(server.url);
      assert.equal(await theme(page), 'light');
      await ctx.close();
    });
  });

  describe('desktop: menu bar, sidebar views, Export tab, status bar, the screen window', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });

    it('has no tab strip, but a menu bar, an activity bar and a status bar', async () => {
      assert.ok(await page.locator('#tabs').isHidden());
      assert.ok(await page.locator('#menubar').isVisible() && await page.locator('#activity').isVisible() && await page.locator('#statusbar').isVisible());
      await page.click('#menubar > button:has-text("File")');
      assert.ok(await page.locator('.menu-drop button:has-text("Close project")').isVisible());
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.menu-drop').count(), 0);
    });

    it('switches the sidebar views; a click on the open one closes the sidebar', async () => {
      await openView(page, 'snippets');
      assert.ok(await page.locator('#sniplist').isVisible());
      await openView(page, 'debug');
      assert.ok(await page.locator('#regs').isVisible());
      await page.click('#activity [data-view=debug]');
      assert.ok(await page.locator('#side').isHidden());
      await openView(page, 'files');
      assert.ok(await page.locator('#ex-tree').isVisible());
    });

    it('shows Export as a read-only editor tab next to the source', async () => {
      await page.click('#activity [data-view=export]');
      await page.waitForFunction(() => /0100/.test(document.querySelector('#exportout').value));
      assert.ok(await page.locator('#exportout').isVisible());
      assert.ok(await page.locator('#editor').isHidden());
      await page.click('.edtab button:has-text("main.asm")');
      assert.ok(await page.locator('#editor').isVisible());
      await page.click('.edtab button[aria-label="Close Export"]');
      assert.equal(await page.locator('.edtab:has-text("Export")').count(), 0);
    });

    it('Build writes the open source file\'s program next to it, without running it', async () => {
      const files = () => app(page, (p) => [...p.project.files.keys()].filter((f) => /\.(com|exe|img)$/i.test(f)).sort());
      const open = (name, src) => app(page, `(p) => { p.project.write('${name}', ${JSON.stringify(src)}); p.explorer.render(); p.openFile('${name}'); }`);
      // every message of the status line: the delayed auto-assemble soon writes its own over Build's
      await page.evaluate(() => { const said = window.__said = []; new MutationObserver((l) => { for (const r of l) for (const n of r.addedNodes) said.push(n.textContent); }).observe(document.getElementById('status'), { childList: true }); });
      const says = (re) => page.waitForFunction((s) => { const i = window.__said.findIndex((t) => new RegExp(s).test(t)); return i >= 0 && window.__said.splice(0, i + 1); }, re.source);
      const mainFile = await app(page, (p) => p.project.config.main);
      await open('sub/mode13.asm', 'org 100h\n mov ax, 13h\n int 10h\n ret\n');
      await page.click('#btn-build');
      await says(/^MODE13\.COM built, 6 bytes$/);
      assert.deepEqual(await app(page, (p) => [...p.project.read('sub/MODE13.COM')]), [0xb8, 0x13, 0, 0xcd, 0x10, 0xc3]);
      assert.equal(await app(page, (p) => p.project.config.main), mainFile);
      assert.equal(await app(page, (p) => !!p.machine.coreRunning), false);
      // changed (typed, not saved yet) and built again with the key: its own file is replaced without a question
      const asked = [];
      let answer = false;
      const onDialog = (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); };
      page.on('dialog', onDialog);
      await setSource(page, 'org 100h\n mov ax, 3\n int 10h\n nop\n ret\n');
      await page.keyboard.press('Control+Shift+B');
      await says(/^MODE13\.COM built, 7 bytes$/);
      assert.deepEqual(asked, []);
      // one that Build didn't write: it asks
      await app(page, (p) => p.project.write('sub/MODE13.COM', new Uint8Array([0x90, 0xc3])));
      await page.click('#btn-build');
      await says(/^MODE13\.COM kept as it is$/);
      assert.match(asked[0], /There is a MODE13\.COM already, and Build didn’t write it \(2 bytes\)/);
      assert.equal(await app(page, (p) => p.project.read('sub/MODE13.COM').length), 2);
      answer = true;
      await page.click('#btn-build');
      await says(/^MODE13\.COM built, 7 bytes$/);
      page.off('dialog', onDialog);
      // a boot sector, an .exe (from the menu), an error
      await open('boot.asm', 'org 7C00h\n jmp $\n');
      await page.click('#btn-build');
      await says(/^BOOT\.IMG built/);
      await open('big.asm', 'segment code\n..start: mov ax, 4C00h\n int 21h\nsegment stack stack\n resb 64\n');
      await app(page, (p) => p.project.setConfig({ files: { 'big.asm': { format: 'mz' } } }));
      await page.click('#menubar > button:has-text("Run")');
      await page.click('.menu-drop button:has-text("Build")');
      await says(/^BIG\.EXE built/);
      await open('bad.asm', 'org 100h\n nop\n bogus\n');
      await page.click('#btn-build');
      await says(/^bad\.asm not built: line 3: /);
      assert.deepEqual(await files(), ['BIG.EXE', 'BOOT.IMG', 'sub/MODE13.COM']);
      // a file that the main file includes: the main file is built, with the name in "output"
      await open('part.asm', ' nop\n');
      await app(page, (p) => { p.project.write('whole.asm', 'org 100h\n%include "part.asm"\n ret\n'); p.project.setConfig({ main: 'whole.asm', output: 'bin/GAME.COM' }); p.openFile('part.asm'); });
      await page.click('#btn-build');
      await says(/^GAME\.COM built, 2 bytes$/);
      // back to how the other tests need it
      await app(page, `(p) => { p.project.setConfig({ main: ${JSON.stringify(mainFile)}, output: undefined, files: undefined }); for (const f of ['sub', 'bin', 'boot.asm', 'BOOT.IMG', 'big.asm', 'BIG.EXE', 'bad.asm', 'part.asm', 'whole.asm']) p.project.remove(f); p.explorer.render(); p.openFile('main.asm'); }`);
      assert.deepEqual(page.errors, []);
    });

    it('counts the problems in the status bar and goes to the first one', async () => {
      await setSource(page, 'org 100h\n  nop\n  bogus\n  ret\n');
      await page.waitForFunction(() => document.querySelector('#sb-problems').textContent === '1 problem');
      await page.click('#sb-problems');
      assert.equal(await app(page, (p) => p.editor.cursorLine()), 3);
      await setSource(page, 'org 100h\n  nop\n  ret\n');
      await page.waitForFunction(() => document.querySelector('#sb-problems').textContent === 'No problems');
    });

    it('lists the breakpoints in the Debug view and removes them there', async () => {
      await app(page, (p) => p.editor.toggleBreakpoint(2));
      await openView(page, 'debug');
      assert.match(await page.textContent('#bplist'), /main\.asm, line 2/);
      await page.click('#bplist .bpx');
      assert.equal(await app(page, (p) => p.editor.breakpoints.size), 0);
    });

    it('runs the program in a screen window of its own; closing it pauses the program', async () => {
      await setSource(page, 'org 100h\nstart:  inc ax\n        jmp start\n');
      const [popup] = await Promise.all([page.context().waitForEvent('page'), run(page)]);
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning && window.__pocketasm.screenWindow);
      assert.ok(await popup.locator('#screen').isVisible(), 'the screen is in the new window');
      assert.ok(await popup.locator('button[title=Step]').isVisible(), 'with its own toolbar');
      assert.equal(await page.locator('#screen').count(), 0, 'and no longer in the main window');
      assert.ok(parseFloat(await popup.evaluate(() => getComputedStyle(document.getElementById('screen')).outlineOffset)) >= 0,
        'the focus ring is drawn outside the canvas, not over the picture');
      await popup.click('[data-scale="2"]');
      assert.equal(await popup.evaluate(() => document.getElementById('screen').getBoundingClientRect().width), 2 * await page.evaluate(() => window.__pocketasm.canvas.width));
      await popup.close();
      await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning && !window.__pocketasm.screenWindow);
      assert.match(await page.textContent('#sb-status'), /Paused/);
    });

    it('screen window: the keyboard button captures the keys (Esc and Ctrl+C reach the program), Ctrl+Alt releases them', async () => {
      // AL of each key at 1000h+, the count at 0FFEh
      await setSource(page, 'org 100h\n  xor di, di\nagain:\n  xor ax, ax\n  int 16h\n  mov [1000h+di], ax\n  add di, 2\n  mov [0FFEh], di\n  jmp again\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.bytes[0] === 0x31);
      const [popup] = await Promise.all([page.context().waitForEvent('page'), run(page)]);
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning && window.__pocketasm.screenWindow);
      assert.match(await popup.textContent('#sw-hint'), /Click the screen/);
      await popup.click('#sw-capture');
      assert.equal(await popup.getAttribute('#sw-capture', 'aria-pressed'), 'true');
      assert.match(await popup.textContent('#sw-hint'), /Ctrl\+Alt releases/);
      await popup.keyboard.press('Escape');
      await popup.keyboard.press('Control+c');
      await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = window.__pocketasm.machine.loadSeg << 4; return (m[b + 0xffe] | (m[b + 0xfff] << 8)) >= 4; });
      const got = await app(page, (p) => { const m = p.machine.mem, b = p.machine.loadSeg << 4; return [m[b + 0x1000] | (m[b + 0x1001] << 8), m[b + 0x1002] | (m[b + 0x1003] << 8)]; });
      assert.equal(got[0], 0x011b, 'Esc');
      assert.equal(got[1] >> 8, 0x2e, 'C (with Ctrl)');
      await popup.keyboard.down('Control'); await popup.keyboard.down('Alt'); await popup.keyboard.up('Alt'); await popup.keyboard.up('Control');
      assert.equal(await popup.getAttribute('#sw-capture', 'aria-pressed'), 'false');
      await popup.close();
      await page.waitForFunction(() => !window.__pocketasm.screenWindow);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  it('says to allow pop-ups when the browser blocks the screen window', async () => {
    const page = await openApp(browser, server.url, { init: () => { window.open = () => null; } });
    await page.click('#btn-screen');
    assert.match(await page.textContent('#sb-status'), /allow pop-ups/);
    await page.context().close();
  });

  it('phone: Import takes any file (Android greys out files a picker filter doesn\'t name): a .COM becomes a project and runs', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    assert.equal(await page.getAttribute('#ld-file', 'accept'), null, 'no filter on the Import picker');
    const com = assemble('org 100h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  ret\nmsg db "demo$"\n').bytes;
    // a zip from a download site often comes as application/octet-stream
    await page.setInputFiles('#ld-file', [{ name: 'DEMO.COM', mimeType: 'application/octet-stream', buffer: Buffer.from(com) }]);
    await page.waitForFunction(() => window.__pocketasm.project?.config?.main === 'DEMO.COM' && window.__pocketasm.settled);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === 'demo', null, { timeout: 5000 });
    await page.context().close();
  });

  it('Import: a START.BAT next to a program becomes the main file; Run works through it (#98)', async () => {
    const page = await openApp(browser, server.url);
    const com = assemble('org 100h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  ret\nmsg db "demo$"\n').bytes;
    await page.setInputFiles('#ld-file', [
      { name: 'DEMO.COM', mimeType: 'application/octet-stream', buffer: Buffer.from(com) },
      { name: 'START.BAT', mimeType: 'application/octet-stream', buffer: Buffer.from('@echo off\r\necho go\r\ndemo\r\n') },
    ]);
    await page.waitForFunction(() => window.__pocketasm.project?.config?.main === 'START.BAT' && window.__pocketasm.settled);
    assert.match(await page.textContent('#sb-status'), /START\.BAT is the main file/);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === 'go\r\ndemo', null, { timeout: 5000 });
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('phone and tablet: the editor uses the height above the device\'s keyboard, the cursor line stays in view (#169)', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true, init: () => {
      let h = 0;
      const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get;
      Object.defineProperty(visualViewport, 'height', { get() { return real.call(this) - h; } });
      window.keyboardHeight = (n) => { h = n; visualViewport.dispatchEvent(new Event('resize')); };
    } });
    await setSource(page, 'org 100h\n' + '        nop\n'.repeat(120));
    /** The cursor's line on the page: top and bottom. */
    const cursor = () => page.evaluate(() => {
      const ed = window.__pocketasm.editor, r = ed.ta.getBoundingClientRect(), lh = ed.lineHeight(), box = ed.scroll.getBoundingClientRect();
      const top = r.top + (ed.cursorLine() - 1) * lh;
      return { line: ed.cursorLine(), top, bottom: top + lh, from: box.top, to: box.bottom };
    });
    const inView = async (limit, what) => {
      const c = await cursor();
      assert.ok(c.top >= c.from - 1 && c.bottom <= c.to + 1 && c.to <= limit, `${what}: ${JSON.stringify(c)}`);
      return c;
    };
    const full = (await cursor()).to;
    // a tap near the lower end, where the keyboard opens
    const box = await page.locator('#editor').boundingBox();
    await page.touchscreen.tap(200, box.y + box.height - 30);
    const line = (await cursor()).line;
    assert.ok(line > 15, `line ${line}`);
    await page.evaluate(() => window.keyboardHeight(336));
    assert.equal((await inView(508, 'keyboard open')).line, line);
    // new lines, indented like the one before
    for (let i = 0; i < 8; i++) await page.keyboard.press('Enter');
    assert.equal((await inView(508, 'after Enter')).line, line + 8);
    // sideways there is little room: the header and the tabs give way
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => window.keyboardHeight(200));
    const low = await inView(190, 'sideways');
    assert.ok(low.to - low.from >= 60, `${low.to - low.from}px for the code`);
    assert.ok(await page.locator('header').isHidden());
    // closed: the page as before, also when the field keeps the focus (Android's back button)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.keyboardHeight(0));
    assert.equal((await cursor()).to, full);
    assert.ok(await page.locator('header').isVisible());
    // a tablet held sideways
    await page.setViewportSize({ width: 1180, height: 740 });
    await page.evaluate(() => { window.__pocketasm.editor.ta.focus(); window.keyboardHeight(400); });
    await inView(340, 'tablet');
    await page.evaluate(() => document.activeElement.blur());
    assert.ok((await cursor()).to > 600, 'without the focus, the page has its height back');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('tablet held sideways: a key among the on-screen keys opens the device\'s keyboard, the screen stays above it (#244)', async () => {
    const page = await openApp(browser, server.url, { width: 1180, height: 820, touch: true, init: () => {
      let h = 0;
      const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get;
      Object.defineProperty(visualViewport, 'height', { get() { return real.call(this) - h; } });
      window.keyboardHeight = (n) => { h = n; visualViewport.dispatchEvent(new Event('resize')); };
    } });
    await setSource(page, 'org 100h\n  mov ah, 0\n  int 16h\n  mov [0FFEh], ax\n  jmp $\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    const key = page.locator('#pad .type');
    assert.ok(await page.locator('#run-keys').isHidden() && await key.isVisible());
    // it's the first of the keys, with its name; a long press on the picture selects nothing; no Build button here
    assert.equal(await key.textContent(), ' Keyboard');
    assert.ok(await key.evaluate((b) => b === document.querySelector('#pad').firstElementChild));
    assert.equal(await page.locator('#screen').evaluate((c) => getComputedStyle(c).userSelect), 'none');
    assert.ok(await page.locator('#btn-build').isHidden());
    assert.equal(await page.locator('#pad [data-code=ArrowUp]').first().evaluate((b) => getComputedStyle(b).userSelect), 'none');
    await key.tap();
    await page.evaluate(() => window.keyboardHeight(400));
    assert.equal(await page.evaluate(() => document.activeElement.id), 'typing');
    const s = await page.locator('#screen').boundingBox();
    assert.ok(s.height > 150 && s.y + s.height <= 420, JSON.stringify(s));
    assert.ok(await page.locator('#pad').isHidden());
    await page.tap('#screen');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'typing', 'a tap on the picture keeps the keyboard open');
    await page.keyboard.insertText('x');
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = window.__pocketasm.machine.loadSeg << 4; return m[b + 0xffe] === 0x78; });
    await page.evaluate(() => { document.activeElement.blur(); window.keyboardHeight(0); });
    assert.ok(await page.locator('#pad').isVisible());
    assert.equal(await page.evaluate(() => document.body.style.height), '', 'the page has its height back');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('phone: the device\'s keyboard types into the program; tapped Ctrl holds for one key; F1… has F-keys and Tab (#162)', async () => {
    // (headless Chromium has no on-screen keyboard: the test sets the height it would leave)
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true, init: () => {
      let h = 0;
      const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get;
      Object.defineProperty(visualViewport, 'height', { get() { return real.call(this) - h; } });
      window.keyboardHeight = (n) => { h = n; visualViewport.dispatchEvent(new Event('resize')); };
    } });
    // stores each key (AX from INT 16h) at 1000h, the count at 0FFEh
    await setSource(page, 'org 100h\n  xor di, di\nagain:\n  mov ah, 10h\n  int 16h\n  mov [1000h+di], ax\n  add di, 2\n  mov [0FFEh], di\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.waitForFunction(() => document.querySelector('#run-status').textContent === 'Waiting for a key…');
    let n = 0;
    const keys = async (count) => {
      n += count;
      await page.waitForFunction((n) => { const m = window.__pocketasm.machine.mem, b = window.__pocketasm.machine.loadSeg << 4; return (m[b + 0xffe] | (m[b + 0xfff] << 8)) === n * 2; }, n, { timeout: 5000 });
      return page.evaluate(([n, count]) => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1000; return Array.from({ length: count }, (_, i) => { const o = b + (n - count + i) * 2; return (m[o] | (m[o + 1] << 8)).toString(16).padStart(4, '0'); }); }, [n, count]);
    };
    const pad = page.locator('#pad'), box = (sel) => page.locator(sel).boundingBox();
    const open = async (h) => { await page.tap('#run-keys'); await page.evaluate((h) => window.keyboardHeight(h), h); };
    // F1…: the second page is as high as the first
    const height = (await box('#pad')).height;
    await pad.getByText('F1…').tap();
    await pad.getByText('F10', { exact: true }).tap();
    await pad.getByText('Tab', { exact: true }).tap();
    assert.deepEqual(await keys(2), ['4400', '0f09']);
    // what is below stays there; if the F-keys need another row than the others, it moves instead of covering them
    const now = (await box('#pad')).height, rows = await pad.locator('.p2').evaluateAll((k) => new Set(k.map((b) => b.offsetTop)).size);
    assert.ok(Math.abs(now - Math.max(height, rows * 44 - 4)) < 2, `${rows} rows, ${height} px before, ${now} px now`);
    await pad.getByText('Back').tap();
    // a tap on Ctrl holds it for the next key, a second tap releases it
    const ctrl = pad.locator('.p1[data-code=ControlLeft]');
    await ctrl.tap();
    assert.equal(await page.textContent('#run-held'), 'Ctrl + next key…');
    await ctrl.tap();
    assert.ok(await page.locator('#run-held').isHidden());
    await pad.getByText('Y', { exact: true }).tap();
    assert.deepEqual(await keys(1), ['1579']);
    // Ctrl, then the keyboard: Ctrl+C, once
    await ctrl.tap();
    await open(300);
    assert.equal(await page.getAttribute('#run-keys', 'aria-pressed'), 'true');
    assert.ok(await pad.isHidden() && await page.locator('#debugview').isHidden());
    await page.keyboard.insertText('c');
    await page.keyboard.insertText('c');
    assert.deepEqual(await keys(2), ['2e03', '2e63']);
    assert.ok(await page.locator('#run-held').isHidden());
    await page.keyboard.insertText('Hi?');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    assert.deepEqual((await keys(6)).map((k) => k.toLowerCase()), ['2348', '1769', '353f', '0e08', '1c0d', '4800']);
    // the whole picture is above the keyboard; a tap on it doesn't close the keyboard
    let s = await box('#screen');
    assert.ok(s.width > 350 && Math.abs(s.width / s.height - 4 / 3) < 0.02 && s.y + s.height <= 544, JSON.stringify(s));
    await page.tap('#screen');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'typing');
    // a lower one: the bar with Step gives way
    await page.evaluate(() => window.keyboardHeight(480));
    assert.ok(await page.locator('#runbar').isHidden());
    // Android's back button closes the keyboard, the field keeps the focus
    await page.evaluate(() => window.keyboardHeight(0));
    await page.waitForFunction(() => !document.body.classList.contains('typing') && document.activeElement.id !== 'typing');
    assert.ok(await pad.isVisible() && await page.locator('#runbar').isVisible());
    // one keyboard button; a key of a connected keyboard hides the on-screen keys, and a second button brings them back
    assert.ok(await page.locator('#btn-keys').isHidden());
    await page.locator('#screen').focus();
    await page.keyboard.press('q');
    await keys(1);
    assert.ok(await pad.isHidden());
    await page.tap('#btn-keys');
    assert.ok(await pad.isVisible() && await page.locator('#btn-keys').isHidden());
    // sideways: the picture has the full height, Back and the button beside it
    await page.setViewportSize({ width: 844, height: 390 });
    await open(200);
    s = await box('#screen');
    const back = await box('#run-back'), btn = await box('#run-keys');
    assert.ok(Math.abs(s.height - 190) < 2 && Math.abs(s.width / s.height - 4 / 3) < 0.02 && s.y >= 0, JSON.stringify(s));
    assert.ok(back.x + back.width <= s.x && btn.x >= s.x + s.width && btn.y + btn.height <= 190);
    await page.tap('#run-keys');
    assert.equal(await page.getAttribute('#run-keys', 'aria-pressed'), 'false', 'the button closes it');
    // pausing closes it too
    await open(200);
    await app(page, (p) => document.getElementById('btn-pause').click());
    await page.waitForFunction(() => !document.body.classList.contains('typing'));
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('Sections: the list of routines and data; a click jumps there; the cursor\'s section is marked; phones: a button (#119)', async () => {
    const src = ['  org 100h', 'start:', '  call print', '  ret', '', ...Array(60).fill('; filler'), '', '; Prints <SI>', 'print:', '  lodsb', '  ret', 'map:', ...Array(20).fill('  db 1')].join('\n') + '\n';
    const rows = (page) => page.$$eval('#seclist li', (l) => l.map((x) => [...x.querySelectorAll('b, i, small')].map((e) => e.textContent).join('|')));
    const marked = (page, name) => page.waitForFunction((n) => (document.querySelector('#seclist [aria-current] b')?.textContent ?? null) === n, name);
    const inView = (page, line) => page.evaluate((n) => { const e = window.__pocketasm.editor, y = (n - 1) * e.lineHeight() - e.scroll.scrollTop; return y >= 0 && y < e.scroll.clientHeight; }, line);
    const page = await openApp(browser, server.url);
    await setSource(page, src);
    await page.click('#activity [data-view=sections]');
    assert.deepEqual(await rows(page), ['start|2', 'print|68|Prints <SI>', 'map|71|data, 21 lines']);
    await page.click('#seclist li:nth-child(2) button');
    assert.equal(await app(page, (p) => p.editor.cursorLine()), 68);
    assert.ok(await inView(page, 68));
    assert.equal(await page.evaluate(() => document.activeElement.className), 'ed-ta', 'type on there');
    await marked(page, 'print');
    await app(page, (p) => p.editor.goto(3));
    await marked(page, 'start');
    // the list follows what is typed
    await app(page, (p) => p.editor.insert('  call extra\nextra:\n  nop\n'));
    await page.waitForFunction(() => document.querySelectorAll('#seclist li').length === 4);
    // another file
    await app(page, (p) => p.openFile('pasm.json'));
    await page.waitForFunction(() => /No routines/.test(document.querySelector('#seclist').textContent));
    assert.deepEqual(page.errors, []);
    await page.context().close();

    const phone = await openApp(browser, server.url, { width: 390, height: 844 });
    await setSource(phone, src);
    assert.ok(await phone.locator('#sections').isHidden());
    await phone.click('#btn-sections');
    assert.equal((await rows(phone)).length, 3);
    await phone.click('#seclist li:nth-child(2) button');
    assert.ok(await phone.locator('#sections').isHidden());
    assert.ok(await inView(phone, 68));
    assert.notEqual(await phone.evaluate(() => document.activeElement.className), 'ed-ta', 'the keyboard stays closed');
    await phone.click('#btn-sections');
    await phone.mouse.click(60, 700);
    assert.ok(await phone.locator('#sections').isHidden(), 'a tap elsewhere closes it');
    assert.deepEqual(phone.errors, []);
    await phone.context().close();
  });

  it('folding: arrows, one line with the description, typing, undo, copy, marks, the debugger, search, Fold all (#119)', async () => {
    const src = ['  org 100h', 'start:', '  call print', '  call wait', '  ret', '', '; Prints an A', 'print:', '  mov ah, 2', "  mov dl, 'A'", '  int 21h', '  ret', '', 'wait:', '  nop', '  ret', ''].join('\n');
    const page = await openApp(browser, server.url);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await setSource(page, src);
    const field = () => app(page, (p) => p.editor.ta.value), text = () => app(page, (p) => p.editor.value);
    const arrow = (line) => page.locator(`.gl[data-line="${line}"] .fold`), numbers = () => page.$$eval('.gl', (l) => l.map((x) => +x.textContent));
    await page.waitForSelector('.gl[data-line="8"] .fold svg');
    await arrow(8).click();
    assert.equal(await field(), src.replace(/; Prints an A\n(print:)[^]*?ret/, '$1'));
    assert.equal(await text(), src);
    assert.deepEqual(await numbers(), [1, 2, 3, 4, 5, 6, 8, 13, 14, 15, 16, 17]);
    assert.equal(await page.textContent('.hl.folded'), 'print:6 linesPrints an A');
    // the lines, their numbers and the text field stay one above the other
    const at = await page.evaluate(() => { const y = (e) => e.getBoundingClientRect().top; return [y(document.querySelector('.gl[data-line="14"]')), y([...document.querySelectorAll('.hl')].find((e) => /^wait/.test(e.textContent)))]; });
    assert.ok(Math.abs(at[0] - at[1]) < 1);
    // the assembler, the program and the file have the whole text
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    // typing below and above; undo goes back, the fold stays
    await app(page, (p) => p.editor.goto(15));
    await page.keyboard.press('End');
    await page.keyboard.type(' ; x');
    await page.keyboard.press('Enter');
    assert.equal(await text(), src.replace('  nop', '  nop ; x\n  '));
    assert.equal(await app(page, (p) => p.editor.cursorLine()), 16);
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    assert.equal(await text(), src);
    await page.keyboard.press('Control+y');
    assert.equal(await text(), src.replace('  nop', '  nop ; x'));
    await page.keyboard.press('Control+Shift+Z'); await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    assert.equal(await text(), src);
    assert.equal(await page.locator('.hl.folded').count(), 1);
    // copy and cut take the hidden lines along
    const line = (n) => src.split('\n').slice(0, n).join('\n').length + (n ? 1 : 0);
    await app(page, `(p) => p.editor.select(${line(5)}, ${line(13)})`);
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), src.slice(line(5), line(13)));
    await page.keyboard.press('Control+x');
    assert.equal(await text(), src.slice(0, line(5)) + src.slice(line(13)));
    await page.keyboard.press('Control+v');
    assert.equal(await text(), src);
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    assert.equal(await text(), src);
    // typing in the folded line opens it
    await page.waitForSelector('.gl[data-line="8"] .fold svg');
    await arrow(8).click();
    await app(page, (p) => p.editor.select(p.editor.value.indexOf('print:') + 6));
    await page.locator('.ed-ta').focus();
    await page.keyboard.type('X');
    assert.equal(await field(), src.replace('print:\n', 'print:X\n'));
    await page.keyboard.press('Backspace');
    assert.equal(await field(), src);
    // a breakpoint inside marks the folded line; a click on the mark opens it
    await app(page, (p) => p.editor.toggleBreakpoint(10));
    await page.waitForSelector('.gl[data-line="8"] .fold svg');
    await arrow(8).click();
    assert.ok(await page.locator('.gl.bp[data-line="8"]').count());
    await page.locator('.gl[data-line="8"]').click({ position: { x: 5, y: 5 } });
    assert.equal(await field(), src);
    assert.deepEqual(await app(page, (p) => [...p.editor.breakpoints]), [10]);
    // the debugger opens the part it stops in; "6 lines" opens it too
    await arrow(8).click();
    await run(page);
    await waitForStop(page, 10);
    assert.ok(await page.locator('.gl.cur[data-line="10"]').isVisible());
    await arrow(8).click();
    // (measured in the page in one go: the editor may draw the line anew between finding the element and measuring it)
    const pill = await (await page.waitForFunction(() => { const r = document.querySelector('.pill')?.getBoundingClientRect(); return r?.width ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })).jsonValue();
    await page.mouse.click(pill.x + pill.width / 2, pill.y + pill.height / 2);
    assert.equal(await field(), src);
    // keys, the menu, and Ctrl+F, which opens everything for the browser's search
    await app(page, (p) => p.editor.goto(15));
    await page.keyboard.press('Control+Shift+BracketLeft');
    assert.equal(await app(page, (p) => p.editor.cursorLine()), 14);
    assert.deepEqual((await numbers()).slice(-2), [14, 17]);
    await page.keyboard.press('Control+Shift+BracketRight');
    assert.equal(await field(), src);
    await page.click('#menubar button:has-text("Edit")');
    await page.click('.menu-drop button:has-text("Fold all")');
    assert.deepEqual(await numbers(), [1, 2, 6, 8, 13, 14, 17]);
    await page.locator('.ed-ta').focus();
    await page.keyboard.press('Control+f');
    assert.equal(await field(), src);
    assert.deepEqual(page.errors, []);
    await page.context().close();

    const phone = await openApp(browser, server.url, { width: 390, height: 844, touch: true });
    await setSource(phone, src);
    await phone.tap('#btn-sections');
    await phone.tap('#btn-foldall');
    assert.equal(await phone.locator('.hl.folded').count(), 3);
    await phone.locator('.gl[data-line="8"] .fold').tap();
    assert.equal(await phone.locator('.hl.folded').count(), 2);
    // a phone's keyboard composes words: typed in a folded line, the fold opens after the word
    const cdp = await phone.context().newCDPSession(phone);
    await app(phone, (p) => { p.editor.ta.focus(); p.editor.select(p.editor.value.indexOf('start:') + 6); });
    for (const w of ['x', 'xy', 'xyz']) await cdp.send('Input.imeSetComposition', { text: w, selectionStart: w.length, selectionEnd: w.length });
    assert.equal(await phone.locator('.hl.folded').count(), 2);
    await cdp.send('Input.insertText', { text: 'xyz' });
    assert.equal(await phone.locator('.hl.folded').count(), 1);
    assert.equal(await app(phone, (p) => p.editor.value), src.replace('start:', 'start:xyz'));
    assert.deepEqual(phone.errors, []);
    await phone.context().close();
  });

  it('captures the keyboard with a click on the screen: Alt, Esc and F7 go to the program; Ctrl+Alt or a click elsewhere releases it', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    // stores each key (AX from INT 16h) at 1000h, the count at 0FFEh
    await setSource(page, 'org 100h\n  xor di, di\nagain:\n  xor ax, ax\n  int 16h\n  mov [1000h+di], ax\n  add di, 2\n  mov [0FFEh], di\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => document.querySelector('#btn-pause').innerText.includes('Pause'));
    const keys = () => app(page, (p) => { const m = p.machine.mem, b = (p.machine.loadSeg << 4); const n = m[b + 0xffe] | (m[b + 0xfff] << 8); const o = []; for (let i = 0; i < n; i += 2) o.push(m[b + 0x1000 + i] | (m[b + 0x1001 + i] << 8)); return o; });
    const hint = () => page.evaluate(() => { const h = document.querySelector('#capturehint'); return h.hidden ? null : h.dataset.kind; });
    assert.equal(await hint(), 'click');
    await page.click('#screen');
    assert.ok(await page.evaluate(() => document.querySelector('#screenwrap').classList.contains('captured')));
    assert.equal(await hint(), 'captured');
    await page.keyboard.press('F7'); // to the program, not the debugger
    await page.keyboard.press('Alt+f');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = window.__pocketasm.machine.loadSeg << 4; return (m[b + 0xffe] | (m[b + 0xfff] << 8)) >= 6; });
    const got = await keys();
    assert.equal(got[0] >> 8, 0x41, 'F7');
    assert.equal(got[1] >> 8, 0x21, 'F (with Alt)');
    assert.equal(got[2], 0x011b, 'Esc');
    assert.ok(await page.evaluate(() => document.querySelector('#btn-pause').innerText.includes('Pause')), 'still running: F7 didn\'t step');
    // Ctrl+Alt releases
    await page.keyboard.down('Control'); await page.keyboard.down('Alt'); await page.keyboard.up('Alt'); await page.keyboard.up('Control');
    assert.ok(!(await page.evaluate(() => document.querySelector('#screenwrap').classList.contains('captured'))));
    assert.equal(await hint(), 'click');
    // (the shift state comes with a snapshot after the key-ups reached the worker: wait for it, don't read it at once)
    await page.waitForFunction(() => (window.__pocketasm.machine.mem[0x417] & 0x0c) === 0, null, { timeout: 3000 })
      .catch(async () => assert.fail(`Ctrl and Alt are still held in the program: ${await app(page, (p) => p.machine.mem[0x417])}`));
    await page.keyboard.press('Alt+g'); // not captured: Alt combinations stay the browser's
    await page.waitForTimeout(150);
    assert.equal((await keys()).length, 3);
    // a click outside the screen releases it too
    await page.click('#screen');
    assert.ok(await page.evaluate(() => document.querySelector('#screenwrap').classList.contains('captured')));
    await page.click('#run-status');
    assert.ok(!(await page.evaluate(() => document.querySelector('#screenwrap').classList.contains('captured'))));
    await page.context().close();
  });

  it('mouse (INT 33h): the first click on the screen only captures (#161), the next is a left click there, a two-finger tap a right click; the DOS cursor replaces the pointer', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    // left presses at 1000h, their x/y at 1002h/1004h, right presses at 1006h
    await setSource(page, 'org 100h\n  xor ax, ax\n  int 33h\n  mov ax, 1\n  int 33h\nagain:\n  mov ax, 5\n  xor bx, bx\n  int 33h\n  add [1000h], bx\n'
      + '  test bx, bx\n  jz .r\n  mov [1002h], cx\n  mov [1004h], dx\n.r:\n  mov ax, 5\n  mov bx, 1\n  int 33h\n  add [1006h], bx\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse?.visible);
    const w = (a) => app(page, `(p) => { const m = p.machine.mem, b = (p.machine.loadSeg << 4) + ${a}; return m[b] | (m[b + 1] << 8); }`);
    const box = await page.locator('#screen').boundingBox();
    // the click that captures: the program sees the pointer there, but no button
    await page.mouse.click(box.x + box.width * 0.75 + 2, box.y + box.height * 0.25 + 2);
    await page.waitForFunction(() => document.querySelector('#screenwrap').classList.contains('captured') && window.__pocketasm.machine.mouse.x === 480);
    const t0 = await app(page, (p) => p.machine.ticks);
    await page.waitForFunction((t) => window.__pocketasm.machine.ticks > t + 20, t0);
    assert.equal(await w(0x1000), 0, 'the capturing click is no click for the program');
    await page.mouse.down(); await page.mouse.up();
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1000; return m[b] > 0; });
    assert.equal(await w(0x1002), 480);
    assert.equal(await w(0x1004), 48);
    assert.equal(await page.evaluate(() => document.querySelector('#screen').style.cursor), 'none');
    // two fingers: a right click (and no left click)
    await page.evaluate(({ x, y }) => {
      const c = document.querySelector('#screen');
      const ev = (type, id, dx) => c.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', pointerId: id, clientX: x + dx, clientY: y, bubbles: true, isPrimary: id === 11 }));
      ev('pointerdown', 11, 0); ev('pointerdown', 12, 30); ev('pointerup', 12, 30); ev('pointerup', 11, 0);
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1006; return m[b] > 0; });
    assert.equal(await w(0x1000), 1, 'still one left click');
    await page.context().close();
  });

  it('a click shorter than a video frame (tap to click) still reaches a program that looks at the button once per frame', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    // waits for the retrace, reads the buttons; counts at 1000h how often the left one has gone down
    await setSource(page, 'org 100h\n  xor ax, ax\n  int 33h\nframe:\n  mov dx, 3dah\n.a:\n  in al, dx\n  test al, 8\n  jnz .a\n.b:\n  in al, dx\n  test al, 8\n  jz .b\n'
      + '  mov ax, 3\n  int 33h\n  and bl, 1\n  cmp bl, [1002h]\n  je frame\n  mov [1002h], bl\n  add [1000h], bl\n  jmp frame\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse?.installed);
    const seen = () => app(page, '(p) => p.machine.mem[(p.machine.loadSeg << 4) + 0x1000]');
    const frames = async (n) => { const t = await app(page, (p) => p.machine.ticks); await page.waitForFunction((v) => window.__pocketasm.machine.ticks > v, t + n); };
    const box = await page.locator('#screen').boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2); // captures
    await frames(5);
    for (let i = 0; i < 10; i++) {
      // press and release in the same task, as close together as they can be
      await page.evaluate(() => {
        const c = document.querySelector('#screen');
        for (const [type, buttons] of [['pointerdown', 1], ['pointerup', 0]]) c.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, button: 0, buttons, bubbles: true }));
      });
      await frames(5);
    }
    assert.equal(await seen(), 10);
    await page.context().close();
  });

  it('tablet: the screen is a tab with the on-screen keys, not a window; it stays when the tablet is turned; closing it pauses (#163)', async () => {
    const page = await openApp(browser, server.url, { width: 1180, height: 740, touch: true });
    let windows = 0;
    page.context().on('page', () => windows++);
    // counts the keys at 1000h, the last one at 1001h
    await setSource(page, 'org 100h\nagain:\n  mov ah, 1\n  int 16h\n  jz again\n  mov ah, 0\n  int 16h\n  inc byte [1000h]\n  mov [1001h], al\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    const key = (n, c) => page.waitForFunction(([n, c]) => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1000; return m[b] === n && m[b + 1] === c; }, [n, c], { timeout: 5000 });
    const running = () => app(page, (p) => p.machine.coreRunning);
    const pane = () => page.getAttribute('#codemain', 'data-pane');
    const pad = page.locator('#pad');
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    assert.equal(await pane(), 'screen');
    // the picture and the keys are in view, 4:3
    const s = await page.locator('#screen').boundingBox(), k = await pad.boundingBox();
    assert.ok(s.width > 400 && Math.abs(s.width / s.height - 4 / 3) < 0.02, `${s.width} x ${s.height}`);
    assert.ok(k.y >= s.y + s.height && k.y + k.height <= 740, 'the keys are below the picture, in view');
    await pad.getByText('Y', { exact: true }).tap();
    await key(1, 0x79);
    assert.ok(await pad.isVisible(), 'a tap on them leaves them there');
    // a key of a real keyboard reaches the program and hides them; the button brings them back
    await page.keyboard.press('a');
    await key(2, 0x61);
    assert.ok(await pad.isHidden());
    assert.ok((await page.locator('#screen').boundingBox()).height > s.height, 'the picture gets their space');
    await page.click('#btn-keys');
    assert.ok(await pad.isVisible());
    // the code, and back: the program goes on
    await page.click('#edtabs .edtab:first-child button');
    assert.equal(await pane(), 'editor');
    assert.ok(await running());
    // turned: out of the Screen tab or in it, the running program stays in view
    await page.setViewportSize({ width: 820, height: 1100 });
    await page.waitForFunction(() => document.body.classList.contains('runscreen'));
    assert.ok(await page.locator('#screen').isVisible() && await pad.isVisible() && await running());
    await page.setViewportSize({ width: 1180, height: 740 });
    await page.waitForFunction(() => document.querySelector('#codemain').dataset.pane === 'screen');
    assert.ok(await page.locator('#screen').isVisible() && await running());
    // paused: the tab stays, with the source below the picture
    assert.ok(await page.locator('#srcpane').isHidden());
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.equal(await pane(), 'screen');
    assert.ok(await page.locator('#srcpane').isVisible());
    await page.click('#btn-pause');
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.click('[aria-label="Close Screen"]');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.equal(await pane(), 'editor');
    assert.equal(windows, 0, 'no window was opened');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  for (const real of [true, false]) {
    it(`tablet and phone: ${real ? 'full screen' : 'without the Fullscreen API, full screen fills the page'}, with the on-screen keys at the sides of the picture (#163)`, async () => {
      const page = await openApp(browser, server.url, { width: 1180, height: 740, touch: true, init: real ? null : () => {
        Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false });
      } });
      await setSource(page, 'org 100h\nagain:\n  mov ah, 1\n  int 16h\n  jz again\n  mov ah, 0\n  int 16h\n  inc byte [1000h]\n  mov [1001h], ah\n  jmp again\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok);
      const key = (n, c) => page.waitForFunction(([n, c]) => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1000; return m[b] === n && m[b + 1] === c; }, [n, c], { timeout: 5000 });
      const box = (sel) => page.locator(sel).boundingBox(), pad = page.locator('#pad');
      const isFull = () => page.evaluate(() => document.fullscreenElement?.id ?? null);
      /** All visible keys are on the page, at least 40px, beside the picture and not on top of each other. */
      const keysFit = async (what) => {
        const s = await box('#screen'), vp = page.viewportSize(), all = [];
        assert.ok(Math.abs(s.width / s.height - 4 / 3) < 0.02, `${what}: 4:3, ${s.width} x ${s.height}`);
        for (const b of await pad.locator('button:visible').all()) all.push({ ...(await b.boundingBox()), name: await b.textContent() });
        assert.ok(all.length >= 14, `${what}: ${all.length} keys`);
        const apart = (a, b) => a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
        all.forEach((b, i) => {
          assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width && b.y + b.height <= vp.height && b.width >= 40 && b.height >= 38, `${what}: ${b.name} ${JSON.stringify(b)}`);
          assert.ok(apart(b, s), `${what}: ${b.name} is beside the picture`);
          for (const c of all.slice(i + 1)) assert.ok(apart(b, c), `${what}: ${b.name} and ${c.name}`);
        });
        return { s, all };
      };
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
      const small = await box('#screen');
      await page.tap('#btn-large');
      if (real) await page.waitForFunction(() => document.fullscreenElement?.id === 'large');
      else assert.equal(await isFull(), null);
      let { s, all } = await keysFit('tablet');
      assert.ok(s.width > small.width, 'larger than in the tab');
      assert.ok(all.some((b) => b.x < s.x) && all.some((b) => b.x > s.x + s.width), 'keys at both sides');
      await pad.locator('.p1[data-code=ArrowUp]').tap();
      await key(1, 0x48);
      await pad.getByText('F1…').tap();
      await keysFit('F-keys');
      await pad.getByText('F12', { exact: true }).tap();
      await pad.getByText('F1', { exact: true }).tap();
      await pad.getByText('Back').tap();
      // a connected keyboard: the keys go, the picture grows; the button brings them back
      await page.keyboard.press('a');
      await page.waitForFunction(() => document.body.classList.contains('nopad'));
      assert.ok(await pad.isHidden() && (await box('#screen')).height > s.height);
      await page.tap('#btn-keys');
      assert.ok(await pad.isVisible());
      // turned: it stays in full screen, the keys below the picture; and a phone sideways
      await page.setViewportSize({ width: 820, height: 1100 });
      await page.waitForFunction(() => document.body.classList.contains('runscreen'));
      ({ s, all } = await keysFit('upright'));
      assert.ok(all.every((b) => b.y >= s.y + s.height));
      await page.setViewportSize({ width: 667, height: 375 });
      await keysFit('small phone sideways');
      await page.setViewportSize({ width: 1180, height: 740 });
      await page.waitForFunction(() => document.querySelector('#codemain').dataset.pane === 'screen');
      if (real) assert.equal(await isFull(), 'large');
      assert.ok(await app(page, (p) => p.machine.coreRunning));
      // back: everything is where it was, also when the browser itself leaves full screen
      await page.tap('#large-close');
      await page.waitForFunction(() => !document.fullscreenElement);
      assert.ok(await page.locator('#large').isHidden() && await page.locator('#btn-step').isVisible() && await pad.isVisible());
      assert.ok(Math.abs((await box('#screen')).width - small.width) < 2);
      if (real) {
        await page.tap('#btn-large');
        await page.waitForFunction(() => document.fullscreenElement?.id === 'large');
        await page.evaluate(() => document.exitFullscreen());
        await page.waitForFunction(() => document.querySelector('#large').hidden);
        assert.ok(await page.locator('#screenpane #screen').isVisible());
      }
      assert.ok(await app(page, (p) => p.machine.coreRunning));
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });
  }

  it('hides the pointer over the screen while the mouse is captured, also when the program draws its own cursor (#132)', async () => {
    const page = await openApp(browser, server.url, { width: 800, height: 900 }); // (wide: the canvas moves to the screen window)
    // the program only reads the mouse: no reset, and the driver's cursor is never shown; no Pointer Lock (it isn't always granted, and it hides the pointer itself)
    await page.evaluate(() => { document.querySelector('#screen').requestPointerLock = () => Promise.reject(new Error('refused')); });
    const cursor = (want) => page.waitForFunction((c) => document.querySelector('#screen').style.cursor === c, want, { timeout: 5000 });
    await setSource(page, 'org 100h\nagain:\n  mov ax, 3\n  int 33h\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse?.installed);
    await cursor(''); // not captured: it stays
    await page.click('#screen');
    await cursor('none');
    await page.keyboard.down('Control'); await page.keyboard.down('Alt'); await page.keyboard.up('Alt'); await page.keyboard.up('Control');
    await cursor('');
    await page.click('#screen');
    await cursor('none');
    await page.click('#btn-pause');
    await cursor('');
    await page.context().close();
  });

  it('touch mouse: a key below the screen switches Touchpad and Direct while a program uses the mouse (#194)', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true });
    const key = page.locator('#pad .mousemode');
    await setSource(page, 'org 100h\n  xor ax, ax\n  int 33h\n  jmp $\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await key.waitFor();
    assert.equal(await key.textContent(), 'Mouse: Touchpad');
    await key.tap();
    assert.equal(await key.textContent(), 'Mouse: Direct');
    assert.equal(await app(page, (p) => p.touchMode), 'direct');
    assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.touchmouse')), 'direct');
    assert.equal(await page.inputValue('#set-touch'), 'direct');
    // it stays when a connected keyboard hides the other keys
    await page.locator('#screen').focus();
    await page.keyboard.press('q');
    assert.ok(await key.isVisible() && await page.locator('#pad [data-code=Enter]').isHidden());
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('touch mouse: the screen is a trackpad (moves without clicking, tap = click, two-finger tap = right click, tap and move = drag); Direct as a setting', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    // left presses at 1000h, right presses at 1006h; the driver tracks the position and buttons itself
    await setSource(page, 'org 100h\n  xor ax, ax\n  int 33h\n  mov ax, 1\n  int 33h\nagain:\n  mov ax, 5\n  xor bx, bx\n  int 33h\n  add [1000h], bx\n'
      + '  mov ax, 5\n  mov bx, 1\n  int 33h\n  add [1006h], bx\n  jmp again\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse?.visible);
    assert.equal(await app(page, (p) => p.touchMode), 'trackpad', 'trackpad by default');
    const w = (a) => app(page, `(p) => { const m = p.machine.mem, b = (p.machine.loadSeg << 4) + ${a}; return m[b] | (m[b + 1] << 8); }`);
    const box = await page.locator('#screen').boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    /** Touch events: [type, id, x, y, wait ms before it] */
    const touch = (steps) => page.evaluate(async (steps) => {
      const c = document.querySelector('#screen');
      for (const [type, id, x, y, ms] of steps) {
        if (ms) await new Promise((r) => setTimeout(r, ms));
        c.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', pointerId: id, clientX: x, clientY: y, bubbles: true, isPrimary: id === 1 }));
      }
    }, steps);
    const x0 = (await app(page, (p) => p.machine.mouse)).x;
    // a slow move to the right, away from the cursor: the cursor follows by the movement, nothing is pressed
    const move = [['pointerdown', 1, cx - 120, cy + 100]];
    for (let i = 1; i <= 20; i++) move.push(['pointermove', 1, cx - 120 + i * 3, cy + 100, 16]);
    move.push(['pointerup', 1, cx - 60, cy + 100]);
    await touch(move);
    await page.waitForFunction((x0) => window.__pocketasm.machine.mouse.x > x0 + 60, x0);
    // the last move arrived: the cursor stays put for 300 ms (under load a snapshot can come late)
    await page.waitForFunction(() => new Promise((r) => { const x = window.__pocketasm.machine.mouse.x; setTimeout(() => r(window.__pocketasm.machine.mouse.x === x), 300); }));
    const m1 = await app(page, (p) => p.machine.mouse);
    assert.ok(m1.x > x0 + 60 && m1.x < x0 + 200, `moved right by the movement (${x0} -> ${m1.x}), not to the finger`);
    assert.equal(await w(0x1000), 0, 'moving is not a click');
    // a tap: a left click where the cursor is
    await touch([['pointerdown', 1, cx, cy], ['pointerup', 1, cx, cy, 30]]);
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1000; return m[b] > 0; });
    assert.equal((await app(page, (p) => p.machine.mouse)).x, m1.x, `a tap does not move the cursor (${m1.x})`);
    await page.waitForTimeout(400); // not a drag
    // two fingers: a right click
    await touch([['pointerdown', 1, cx, cy], ['pointerdown', 2, cx + 30, cy], ['pointerup', 2, cx + 30, cy, 30], ['pointerup', 1, cx, cy]]);
    await page.waitForFunction(() => { const m = window.__pocketasm.machine.mem, b = (window.__pocketasm.machine.loadSeg << 4) + 0x1006; return m[b] > 0; });
    assert.equal(await w(0x1000), 1, 'still one left click');
    await page.waitForTimeout(400);
    // tap, then touch again and move: the left button is held while moving
    await touch([['pointerdown', 1, cx, cy], ['pointerup', 1, cx, cy, 30], ['pointerdown', 1, cx, cy, 120], ['pointermove', 1, cx, cy + 10, 16], ['pointermove', 1, cx, cy + 20, 16]]);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse.buttons === 1);
    await touch([['pointerup', 1, cx, cy + 20]]);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse.buttons === 0);
    // Direct: the finger is the cursor
    await page.evaluate(() => { const s = document.getElementById('set-touch'); s.value = 'direct'; s.dispatchEvent(new Event('change')); });
    assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.touchmouse')), 'direct');
    await touch([['pointerdown', 1, box.x + box.width * 0.75 + 2, box.y + box.height * 0.25 + 2], ['pointerup', 1, box.x + box.width * 0.75 + 2, box.y + box.height * 0.25 + 2, 100]]);
    await page.waitForFunction(() => window.__pocketasm.machine.mouse.x === 480);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('debugger: protected mode shows CPL, the task register and the GDT/IDT decoded (open lists stay open)', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 900 });
    await app(page, (p) => p.project.setConfig({ run: { segment: '1000h' } }));
    await setSource(page, `org 100h
        cli
        lgdt [gdtr]
        lidt [idtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp dword 08h:10000h + pm32
bits 32
pm32:   mov ax, 10h
        mov ds, ax
        mov ss, ax
        mov esp, 90000h
        mov ax, 18h
        ltr ax
.l:     jmp .l
align 8
tss:    times 26 dd 0
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh
        dw 0FFFFh, 0, 9200h, 0CFh
        dw 67h, (10000h + tss) & 0FFFFh, 8901h, 0
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt
idt:    times 13 dq 0
        dw 1234h, 08h, 8E00h, 1
idt_end:
idtr:   dw idt_end - idt - 1
        dd 10000h + idt`);
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await page.click('[data-view="debug"]');
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('#btn-pause')]);
    await page.waitForFunction(() => window.__pocketasm.machine.pm?.tr === 0x18);
    await page.click('#btn-pause'); // pause
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    await page.waitForSelector('#pm details.pmtab[data-tab=gdt]');
    assert.match(await page.textContent('#pm'), /cpl 0/);
    assert.match(await page.textContent('#pm'), /tr {2}0018/);
    await page.click('#pm details.pmtab[data-tab=gdt] summary');
    await page.click('#pm details.pmtab[data-tab=idt] summary');
    const gdt = await page.textContent('#pm details.pmtab[data-tab=gdt]');
    assert.match(gdt, /GDT · 4 entries/);
    assert.match(gdt, /0008 code32 readable base 00000000 limit FFFFFFFF dpl 0/);
    assert.match(gdt, /0018 386 TSS \(busy\)/);
    assert.match(await page.textContent('#pm details.pmtab[data-tab=idt]'), /0Dh 386 interrupt gate → 0008:00011234/);
    // still open after the debugger updates (a step)
    await page.evaluate(() => window.__pocketasm.stepInto());
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => document.querySelector('#pm details.pmtab[data-tab=gdt]').open));
    await popup.close();
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('debugger: an FPU section appears once the program used the FPU (ST0-ST7, status, rounding); changed values are marked', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 800 });
    await setSource(page, 'org 100h\n  nop\n  fld qword [r]\n  fld1\n  ret\nr dq 2.5\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await page.click('[data-view="debug"]');
    const step = async (ip) => { await page.evaluate(() => window.__pocketasm.stepInto()); await page.waitForFunction((x) => window.__pocketasm.machine.cpu.ip === x, ip); };
    await step(0x101);
    assert.ok(await page.locator('#fpu').isHidden(), 'no FPU section before the program uses it');
    await step(0x105);
    await page.waitForFunction(() => !document.querySelector('#fpu').hidden);
    assert.match(await page.textContent('#fpu'), /st0 2\.5/);
    assert.match(await page.textContent('#fpu'), /st1 empty/);
    await step(0x107);
    await page.waitForFunction(() => /st0 1/.test(document.querySelector('#fpu').textContent));
    assert.match(await page.textContent('#fpu'), /st1 2\.5/);
    assert.match(await page.textContent('#fpu'), /top 6/);
    assert.match(await page.textContent('#fpu'), /round: nearest/);
    assert.equal(await page.locator('#fpu .chg').count(), 2, 'st0 and st1 changed');
    assert.equal(await page.getAttribute('#fpu .fst span:first-child', 'title'), 'as 80 bits: 3FFF 8000000000000000');
    await page.context().close();
  });

  it('debugger: an SSE section appears once the program used SSE (xmm0-xmm7 as floats, hex or doubles; MXCSR); changed registers are marked', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 800 });
    await setSource(page, 'org 100h\n  nop\n  movups xmm0, [v]\n  divss xmm0, [t]\n  ret\nv dd 1.0, 2.0, 3.0, 4.0\nt dd 0.0\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await page.click('[data-view="debug"]');
    const step = async (ip) => { await page.evaluate(() => window.__pocketasm.stepInto()); await page.waitForFunction((x) => window.__pocketasm.machine.cpu.ip === x, ip); };
    await step(0x101);
    assert.ok(await page.locator('#sse').isHidden(), 'no SSE section before the program uses it');
    await step(0x106);
    await page.waitForFunction(() => !document.querySelector('#sse').hidden);
    assert.equal(await page.textContent('#sse .xr:first-child'), 'xmm01234', 'lane 0 first, as floats');
    await step(0x10c);
    await page.waitForFunction(() => /^xmm0inf/.test(document.querySelector('#sse .xr').textContent));
    assert.match(await page.textContent('#sse'), /ZE1/, 'divide by zero flag');
    assert.match(await page.textContent('#sse'), /round: nearest/);
    assert.match(await page.textContent('#sse'), /all masked/);
    assert.equal(await page.locator('#sse .xr.chg').count(), 1, 'xmm0 changed');
    await page.click('#sse-h button[data-fmt=hex]');
    assert.equal(await page.textContent('#sse .xr:first-child'), 'xmm07F800000400000004040000040800000');
    await page.click('#sse-h button[data-fmt=pd]');
    assert.equal(await page.locator('#sse .xr:first-child .lanes span').count(), 2, 'two doubles');
    assert.equal(await page.getAttribute('#sse-h button[data-fmt=pd]', 'aria-pressed'), 'true');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('speed Max: the worker finds the speed this device keeps up with, and the list shows it', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 800 });
    await setSource(page, 'org 100h\n.l: inc ax\n  jmp .l\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await page.selectOption('#speed', 'max');
    await run(page);
    await page.waitForFunction(() => /^Max \(\d+ M\/s\)$/.test([...document.querySelectorAll('#speed option')].find((o) => o.value === 'max').textContent), null, { timeout: 15000 });
    await page.waitForFunction(() => window.__pocketasm.machine.liveIpf !== 300000, null, { timeout: 15000 });
    assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.speed')), 'max');
    await page.selectOption('#speed', '20000');
    await page.waitForFunction(() => window.__pocketasm.machine.liveIpf === 20000);
    assert.equal(await page.textContent('#speed option[value=max]'), 'Max');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('debugger: registers, flags and memory can be edited while paused (hex fields; two digits move to the next byte)', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 800 });
    await setSource(page, 'org 100h\n  nop\n  mov bx, [val]\n  adc bx, ax\n  ret\nval dw 1\n');
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await page.click('[data-view="debug"]');
    await page.evaluate(() => window.__pocketasm.stepInto());
    await page.waitForFunction(() => window.__pocketasm.machine.cpu.ip === 0x101);
    // ax = 10h
    await page.click('#regs [data-reg="0"] .rv');
    await page.fill('#regs input.ed', '10');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (window.__pocketasm.machine.cpu.r[0] & 0xffff) === 0x10);
    // CF on
    await page.click('#flags [data-flag="1"]');
    await page.waitForFunction(() => window.__pocketasm.machine.cpu.fl & 1);
    // val = 1234h: two bytes typed one after the other
    await page.fill('#memaddr', 'cs:108');
    await page.waitForFunction(() => /^0108 01 00/.test(document.querySelector('#mem').textContent));
    await page.click('#mem .mb');
    await page.keyboard.type('3412'); // (fast: the next byte's field is there at once)
    await page.waitForFunction(() => /^0108 34 12/.test(document.querySelector('#mem').textContent));
    await page.keyboard.press('Escape');
    // the program uses them: bx = 1234h + 10h + CF
    for (const ip of [0x105, 0x107]) { await page.evaluate(() => window.__pocketasm.stepInto()); await page.waitForFunction((x) => window.__pocketasm.machine.cpu.ip === x, ip); }
    assert.equal(await page.evaluate(() => window.__pocketasm.machine.cpu.r[3] & 0xffff), 0x1245);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('debugger: the memory view shows linear addresses beyond 1 MB, and protected-mode segments by their base', async () => {
    const page = await openApp(browser, server.url, { width: 1280, height: 800 });
    await app(page, (p) => p.project.setConfig({ run: { segment: '1000h' } }));
    await setSource(page, ['org 100h', '        cli', '        in al, 92h', '        or al, 2', '        out 92h, al', '        lgdt [gdtr]', '        mov eax, cr0', '        or al, 1', '        mov cr0, eax',
      '        jmp dword 08h:10000h + pm32', 'bits 32', 'pm32:   mov ax, 10h', '        mov ds, ax', '        mov dword [200000h], 0DDCCBBAAh', '        mov esi, 200000h', '        jmp $',
      'gdt:    dq 0', '        dw 0FFFFh, 0, 9A00h, 0CFh', '        dw 0FFFFh, 0, 9200h, 0CFh', 'gdtr:   dw $ - gdt - 1', '        dd 10000h + gdt', ''].join('\n'));
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await app(page, (p) => p.editor.toggleBreakpoint(16)); // jmp $
    await run(page);
    await waitForStop(page, 16);
    await page.click('[data-view="debug"]');
    await page.fill('#memaddr', '200000');
    await page.waitForFunction(() => /^200000 AA BB CC DD/.test(document.querySelector('#mem').textContent));
    await page.fill('#memaddr', 'ds:esi');
    await page.waitForFunction(() => /^200000 AA BB CC DD/.test(document.querySelector('#mem').textContent));
    await page.fill('#memaddr', 'cs:10100'); // (the code segment's base is 0: the program is at 10100h)
    await page.waitForFunction(() => /^010100 FA E4 92 0C 02/.test(document.querySelector('#mem').textContent));
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('debugger in protected mode: a breakpoint in 32-bit code stops on its line; the Protected mode section shows CR0 and the descriptors', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    await app(page, (p) => p.project.setConfig({ run: { segment: '1000h' } }));
    await setSource(page, ['org 100h', '        cli', '        lgdt [gdtr]', '        mov eax, cr0', '        or al, 1', '        mov cr0, eax',
      '        jmp dword 08h:10000h + pm32', 'bits 32', 'pm32:   mov ax, 10h', '        mov ds, ax', '        mov byte [0B8000h], 50h', '        jmp $',
      'gdt:    dq 0', '        dw 0FFFFh, 0, 9A00h, 0CFh', '        dw 0FFFFh, 0, 9200h, 0CFh', 'gdtr:   dw $ - gdt - 1', '        dd 10000h + gdt', ''].join('\n'));
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await app(page, (p) => p.editor.toggleBreakpoint(11)); // mov byte [0B8000h], 50h (in 32-bit code)
    assert.ok(await page.locator('#pm').isHidden());
    await run(page);
    await waitForStop(page, 11);
    await page.waitForFunction(() => !document.querySelector('#pm').hidden);
    const text = await page.textContent('#pm');
    assert.match(text, /cr0 00000011/);
    assert.match(text, /cs 0008 00000000 FFFFFFFF 32/);
    assert.match(text, /ds 0010 00000000 FFFFFFFF/);
    assert.match(await page.textContent("#regs"), /eip 0001011C/);
    await page.context().close();
  });

  it('fits a 360 px phone without sideways scrolling (header with the project menu and icon buttons)', async () => {
    const page = await openApp(browser, server.url, { width: 360, height: 760 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    assert.ok(await page.locator('#btn-run').isVisible());
    await page.context().close();
  });

  it('fits narrow desktops and phones in landscape without sideways scrolling (one run button)', async () => {
    const page = await openApp(browser, server.url, { width: 915, height: 412 });
    for (const w of [900, 915, 960, 1000, 1100]) {
      await page.setViewportSize({ width: w, height: 412 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), w, `no sideways scrolling at ${w} px`);
      // the window title is the header's stretchy part: room left there means the header fits even with wider fonts (CI)
      assert.ok(await page.evaluate(() => document.getElementById('win-title').getBoundingClientRect().width) >= 40, `room to spare at ${w} px`);
    }
    assert.ok(await page.locator('#btn-run').isHidden(), 'no separate Run button on desktop');
    assert.equal((await page.innerText('#btn-pause')).trim(), 'Run');
    await page.context().close();
  });

  it('desktop: the one run button runs, pauses, continues, and starts over when the code changed', async () => {
    const page = await openApp(browser, server.url);
    const label = async () => (await page.innerText('#btn-pause')).trim();
    await setSource(page, 'org 100h\nstart:  inc ax\n        jmp start\n');
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('#btn-pause')]);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    assert.equal(await label(), 'Pause');
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.equal(await label(), 'Continue');
    const ax = await app(page, (p) => p.machine.cpu.r[0]);
    assert.ok(ax > 0);
    // unchanged code: continues where it stopped
    await page.click('#btn-pause');
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.ok(await app(page, (p) => p.machine.cpu.r[0]) !== ax || ax === 0xffff, 'kept running from where it was');
    assert.ok(await app(page, (p) => p.machine.cpu.r[3]) === 0, 'bx untouched');
    // changed code: starts over with the new program
    await setSource(page, 'org 100h\n        mov bx, 1234h\nstart:  inc ax\n        jmp start\n');
    await page.click('#btn-pause');
    await page.waitForFunction(() => window.__pocketasm.machine.cpu.r[3] === 0x1234);
    await popup.close();
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('WebGL screen: every pixel gets the same width at 2.7x (sharp scaling); whole factors and the effects draw too', async () => {
    const page = await openApp(browser, server.url);
    // a white column every 8 pixels in mode 13h
    await setSource(page, 'org 100h\n  mov ax, 13h\n  int 10h\n  push 0A000h\n  pop es\n  xor di, di\n  mov cx, 32000\n.l: mov ax, di\n  and ax, 7\n  cmp ax, 4\n  mov al, 0\n  jne .s\n  mov al, 15\n.s: stosb\n  loop .l\n  mov cx, 32000\n.m: stosb\n  loop .m\n  xor ax, ax\n  int 16h\n');
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('#btn-pause')]);
    await page.waitForFunction(() => window.__pocketasm.machine.cpu.waiting && window.__pocketasm.canvas.width === 320);
    await popup.setViewportSize({ width: 1000, height: 900 });
    const sums = async () => {
      await popup.evaluate(() => { const c = document.getElementById('screen'); c.style.width = '864px'; c.style.maxWidth = 'none'; c.style.flex = 'none'; });
      await popup.waitForFunction(() => document.getElementById('screen').width === 864);
      await popup.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const png = await popup.locator('#screen').screenshot();
      return popup.evaluate(async (b64) => {
        const im = new Image(); im.src = 'data:image/png;base64,' + b64; await im.decode();
        const cv = document.createElement('canvas'); cv.width = im.width; cv.height = im.height;
        const g = cv.getContext('2d'); g.drawImage(im, 0, 0);
        const row = g.getImageData(0, Math.floor(im.height / 4), im.width, 1).data; // the columns fill the top half
        // brightness summed per 8-pixel period (21.6 device pixels): one white column each
        const out = [], runs = [];
        for (let p = 0; p < 39; p++) { let t = 0; for (let x = Math.round(p * 21.6); x < Math.round((p + 1) * 21.6); x++) t += row[x * 4]; out.push(+(t / 255).toFixed(2)); }
        // and the lengths of the white runs (for whole factors: no blended edges)
        for (let x = 0, n = 0; x <= im.width; x++) { if (x < im.width && row[x * 4] > 0) n++; else if (n) { runs.push(n); n = 0; } }
        return { out, runs };
      }, png.toString('base64'));
    };
    assert.ok(await page.evaluate(() => window.__pocketasm.display.webgl), 'WebGL2 available');
    const { out: s } = await sums();
    for (const v of s) assert.ok(Math.abs(v - 2.7) < 0.35, `each white column ~2.7 device pixels of white: ${s.join(' ')}`);
    // whole factors: 2x (640 wide) centred in the 864 px canvas, a black border
    await page.evaluate(() => window.__pocketasm.display.setOptions({ scaling: 'integer' }));
    const { runs } = await sums();
    assert.ok(runs.length === 40 && runs.every((n) => n === 2), `2 device pixels per column: ${runs.join(' ')}`);
    // scanlines on 200 lines (648 device pixels high): darker between the picture lines, down a white column
    await page.evaluate(() => window.__pocketasm.display.setOptions({ effect: 'scanlines' }));
    await sums();
    const col = await popup.evaluate(async (b64) => {
      const im = new Image(); im.src = 'data:image/png;base64,' + b64; await im.decode();
      const cv = document.createElement('canvas'); cv.width = im.width; cv.height = im.height;
      const g = cv.getContext('2d'); g.drawImage(im, 0, 0);
      const row = g.getImageData(0, 100, im.width, 1).data;
      let x = 0; while (x < im.width && row[x * 4] < 250) x++; // a white column
      x++;
      return [...g.getImageData(x, 20, 1, 260).data].filter((_, i) => i % 4 === 0);
    }, (await popup.locator('#screen').screenshot()).toString('base64'));
    assert.ok(Math.min(...col) < 0.75 * Math.max(...col), `scanlines: ${Math.min(...col)}..${Math.max(...col)}`);
    for (const effect of ['scanlines', 'crt']) {
      await page.evaluate((e) => window.__pocketasm.display.setOptions({ scaling: 'sharp', effect: e }), effect);
      assert.ok((await sums()).out.some((v) => v > 0.5), `${effect}: the picture is still there`);
    }
    await popup.close();
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('saved states: save into a slot, load it back (paused), refuse a changed program; Run continues where you left off after a reload', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    const SRC = 'org 100h\n.l: inc dword [1000h]\n  mov cx, 50\n.w: loop .w\n  jmp .l\n';
    await setSource(page, SRC);
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    const cnt = () => app(page, (p) => { const m = p.machine.mem, b = (p.machine.loadSeg << 4) + 0x1000; return m[b] | (m[b + 1] << 8) | (m[b + 2] << 16); });
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.waitForTimeout(300);
    await page.click('#run-states');
    await page.click('#states-list li[data-slot="1"] [data-act=save]');
    await page.waitForFunction(() => /State saved in slot 1/.test(document.getElementById('status').textContent));
    assert.ok(await app(page, (p) => p.machine.coreRunning), 'saving does not stop the program');
    await page.waitForSelector('#states-list li[data-slot="1"] img[src^="data:image/png"]');
    await page.waitForTimeout(300);
    await page.click('#states-close');
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    const later = await cnt();
    await page.click('#run-states');
    await page.click('#states-list li[data-slot="1"] [data-act=load]');
    await page.waitForFunction(() => !document.getElementById('states').open);
    const saved = await cnt();
    assert.ok(saved > 0 && saved < later, `back to the saved counter (${saved}, it was at ${later})`);
    assert.match(await page.textContent('#status'), /State loaded/);
    await page.click('#btn-pause'); // continue
    await page.waitForFunction((s) => window.__pocketasm.machine.coreRunning, saved);
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    // a changed program can't continue an old state
    await setSource(page, SRC.replace('mov cx, 50', 'mov cx, 60'));
    await page.click('#run-states');
    await page.click('#states-list li[data-slot="1"] [data-act=load]');
    await page.waitForSelector('#states-list li[data-slot="1"] .note');
    assert.match(await page.textContent('#states-list li[data-slot="1"] .note'), /program changed/);
    await page.click('#states-close');
    // resume: leaving saves the machine; after a reload, Run continues there
    await setSource(page, SRC);
    await page.waitForFunction(() => window.__pocketasm.result?.ok);
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.waitForTimeout(500);
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    const left = await cnt();
    await app(page, (p) => p.saveResume());
    await page.reload();
    await ready(page);
    await page.waitForFunction(() => window.__pocketasm.pendingResume);
    assert.match(await page.textContent('#status'), /Run continues where you left off/);
    await page.click('#btn-run');
    await page.waitForFunction(() => /Continued where you left off/.test(document.getElementById('status').textContent));
    await page.click('#btn-pause');
    await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    assert.ok(await cnt() >= left, `continued from the counter it had (${left})`);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('a packed executable: unpack it into a new file, ask before replacing one, say so when it fails', async () => {
    const page = await openApp(browser, server.url);
    // packed by hand: "PKLITE", the program with every byte + 1, and an unpacker that runs from 9000h
    const inner = assemble("org 100h\n mov ah, 9\n mov dx, msg\n int 21h\n ret\n times 64 db 'x'\nmsg db 'Hi!$'\n", { syntax: 'nasm' }).bytes;
    const packed = (body) => [...assemble(`org 100h\n jmp start\n db 'PKLITE'\nstart: mov si, 100h\n mov di, 9000h\n mov cx, 400h\n cld\n rep movsb\n mov ax, high_-100h+9000h\n jmp ax\nhigh_: ${body}\n mov si, data_-100h+9000h\n mov di, 100h\n mov cx, ${inner.length}\nl: lodsb\n dec al\n stosb\n loop l\n mov ax, 100h\n push ax\n ret\ndata_: db ${[...inner].map((b) => (b + 1) & 255).join(',')}\n`, { syntax: 'nasm' }).bytes];
    await app(page, `(p) => { p.project.write('HELLO.COM', new Uint8Array(${JSON.stringify(packed(''))})); p.project.write('BROKEN.COM', new Uint8Array(${JSON.stringify(packed('int 20h'))})); p.explorer.render(); p.openFile('HELLO.COM'); }`);
    await page.waitForSelector('#pairbar [data-pair=unpack]');
    assert.match(await page.textContent('#pairbar'), /HELLO\.COM is packed with PKLITE: only its unpacker is readable\.Unpack to HELLO_U\.COMCreate HELLO\.ASM from it/);
    await page.click('#pairbar [data-pair=unpack]');
    await page.waitForFunction(() => /^HELLO_U\.COM: HELLO\.COM unpacked/.test(document.getElementById('status').textContent));
    assert.deepEqual(await app(page, `(p) => [...p.project.read('HELLO_U.COM').slice(0, ${inner.length})]`), [...inner]);
    // the new file is open, and isn't packed
    await page.waitForFunction(() => /No source for HELLO_U\.COM/.test(document.getElementById('pairbar').textContent));
    assert.equal(await page.locator('#pairbar [data-pair=unpack]').count(), 0);
    // again: it asks first
    await app(page, (p) => { p.project.write('HELLO_U.COM', new Uint8Array([0xc3])); p.openFile('HELLO.COM'); });
    await page.click('#pairbar [data-pair=unpack]');
    assert.match(await page.textContent('#pairbar'), /There is a HELLO_U\.COM already/);
    await page.click('#pairbar [data-pair=replace-no]');
    assert.equal(await app(page, (p) => p.project.read('HELLO_U.COM').length), 1);
    await page.click('#pairbar [data-pair=unpack]');
    await page.click('#pairbar [data-pair=unpack-yes]');
    await page.waitForFunction(() => window.__pocketasm.project.read('HELLO_U.COM').length > 1);
    // one that ends before it's unpacked
    await app(page, (p) => p.openFile('BROKEN.COM'));
    await page.click('#pairbar [data-pair=unpack]');
    await page.waitForFunction(() => /Couldn’t unpack BROKEN\.COM: the program ended before it was unpacked/.test(document.getElementById('status').textContent));
    assert.equal(await app(page, (p) => p.project.files.has('BROKEN_U.COM')), false);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('programs inside an .exe: collect them while it runs, stop, collect again, one that stays packed', async () => {
    const page = await openApp(browser, server.url);
    const put = (name, exe) => app(page, `(p) => { p.project.write('${name}', Uint8Array.from(atob('${Buffer.from(exe).toString('base64')}'), (c) => c.charCodeAt(0))); p.explorer.render(); p.openFile('${name}'); }`);
    const says = (re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('status').textContent), re.source);
    const inner = part('one'), demos = demoExe(demo(inner, { wait: true }), 70000);
    await put('DEMO.EXE', demos);
    await page.waitForSelector('#pairbar [data-pair=collect]');
    assert.match(await page.textContent('#pairbar'), /Behind the program in DEMO\.EXE are 68 KB of data\./);
    assert.equal(await page.locator('#pairbar [data-pair=unpack]').count(), 0);
    await page.click('#pairbar [data-pair=collect]');
    // it runs and waits for a key: the bar and the status line count
    await says(/Waiting for a key….* · 2 programs collected/);
    assert.match(await page.textContent('#pairbar'), /Collecting from DEMO\.EXE: 2 programs so far/);
    await page.click('#pairbar [data-pair=collect-stop]');
    await says(/^DEMO_P: the main program and 1 program that DEMO\.EXE started$/);
    assert.equal(await app(page, (p) => p.machine.coreRunning), false);
    const files = () => app(page, (p) => [...p.project.files.keys()].filter((f) => f.startsWith('DEMO_P')).sort());
    assert.deepEqual(await files(), ['DEMO_P/MAIN.EXE', 'DEMO_P/PART01.EXE']);
    assert.deepEqual(await app(page, (p) => [...p.project.read('DEMO_P/PART01.EXE')]), [...inner]);
    assert.equal(await app(page, (p) => p.project.read('DEMO_P/MAIN.EXE').length), demos.length - 70000); // (without the data)
    // again, up to the end of the program: nothing is saved twice
    await page.click('#pairbar [data-pair=collect]');
    await says(/Waiting for a key….* · 2 programs collected/);
    await app(page, (p) => { p.machine.key('Enter', 'Enter', true); p.machine.key('Enter', 'Enter', false); });
    await says(/^DEMO_P: .* \(0 new\)$/);
    assert.equal((await files()).length, 2);
    // a plain run collects nothing
    await page.click('#btn-pause');
    await says(/^Waiting for a key…(?!.*collected)/);
    await page.click('#btn-pause');
    await says(/^Paused$/); // (pausing shows the paused program's tab: only then open another)
    // the part says where it comes from
    await app(page, (p) => p.openFile('DEMO_P/PART01.EXE'));
    await page.waitForFunction(() => /PART01\.EXE was started by DEMO\.EXE\. It may not run on its own\.Create PART01\.ASM from it/.test(document.getElementById('pairbar').textContent));
    // one that looks packed and can't be unpacked is saved as it is
    await put('odd.exe', demoExe(demo(part('PKLITE')), 70000));
    await page.click('#pairbar [data-pair=collect]');
    await says(/^odd_p: the main program and 1 program that odd\.exe started\. Still packed, unpacking failed: part01\.exe$/);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('snippets on a phone: the page takes the place of the list, the back arrow returns to it', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true });
    const src = await app(page, (p) => p.editor.value);
    await page.click('#tabs [data-tab=snippets]');
    await page.click('#sniplist li:has-text("Wait for vertical retrace")');
    assert.ok(await page.locator('#snippage').isVisible() && await page.locator('#sniplist').isHidden());
    assert.match(await page.textContent('#snippage code'), /3DAh/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.click('#snippage [data-snip=back]');
    assert.ok(await page.locator('#sniplist').isVisible() && await page.locator('#snippage').isHidden());
    // turned to a wide layout while a page is open, and back
    await page.click('#sniplist li:has-text("Wait for vertical retrace")');
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.waitForSelector('.edtab.active button:has-text("Wait for vertical retrace")');
    assert.ok(await page.locator('#codemain > #snippage').isVisible());
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#tabs [data-tab=snippets]');
    assert.ok(await page.locator('#panel-snippets > #snippage').isVisible() && await page.locator('#sniplist').isHidden());
    assert.equal(await app(page, (p) => p.editor.value), src);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('building on a phone: in the Export tab, for the open file', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true });
    assert.ok(await page.locator('#btn-build').isHidden());
    await app(page, (p) => { p.project.write('mode13.asm', 'org 100h\n mov ax, 13h\n int 10h\n ret\n'); p.explorer.render(); p.openFile('mode13.asm'); });
    await page.click('#tabs [data-tab=export]');
    await page.click('#btn-build-file:has-text("Build mode13.asm into the project")');
    await page.waitForFunction(() => /^MODE13\.COM built, 6 bytes$/.test(document.getElementById('status').textContent));
    assert.ok(await app(page, (p) => p.project.files.has('MODE13.COM')));
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('collecting on a phone: the count on the run screen, Stop in the bar behind the back arrow', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844, touch: true });
    await app(page, `(p) => { p.project.write('DEMO.EXE', Uint8Array.from(atob('${Buffer.from(demoExe(demo(part('one'), { wait: true }), 70000)).toString('base64')}'), (c) => c.charCodeAt(0))); p.explorer.render(); p.openFile('DEMO.EXE'); }`);
    await page.click('#pairbar [data-pair=collect]');
    await page.waitForFunction(() => /2 programs collected/.test(document.getElementById('run-status').textContent));
    assert.ok(await page.locator('#run-status').isVisible());
    await page.click('#run-back');
    await page.click('#pairbar [data-pair=collect-stop]');
    await page.waitForFunction(() => /^DEMO_P: the main program and 1 program/.test(document.getElementById('status').textContent));
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('an executable and its source: create the source from it (same bytes), see that it matches; a changed source differs, with options', async () => {
    const page = await openApp(browser, server.url);
    const bytes = [...assemble("org 100h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  ret\nmsg db 'Hi!$'\n", { syntax: 'nasm' }).bytes];
    await app(page, `(p) => { p.project.write('HELLO.COM', new Uint8Array(${JSON.stringify(bytes)})); p.explorer.render(); p.openFile('HELLO.COM'); }`);
    await page.waitForSelector('#pairbar:not([hidden])');
    assert.match(await page.textContent('#pairbar'), /No source for HELLO\.COM/);
    await page.click('#pairbar [data-pair=create]');
    await page.waitForFunction(() => window.__pocketasm.activePath === 'HELLO.ASM');
    assert.match(await page.textContent('#status'), /assembles to exactly HELLO\.COM/);
    assert.match(await app(page, (p) => p.editor.value), /mov {5}dx, dat_\w+/);
    assert.match(await app(page, (p) => p.editor.value), /int {5}0x21 +; DOS: write a text: "Hi!"/);
    assert.ok(await page.locator('#pairbar').isHidden(), 'no bar above a matching source');
    // back to the executable: it matches
    await app(page, (p) => p.openFile('HELLO.COM'));
    await page.waitForFunction(() => /builds exactly this file/.test(document.getElementById('pairbar').textContent));
    // change the source: the bar above it says it differs, and lists the differences
    await app(page, (p) => p.openFile('HELLO.ASM'));
    await setSource(page, (await app(page, (p) => p.editor.value)).replaceAll('Hi!', 'Ho!'));
    await page.waitForFunction(() => /doesn’t build HELLO\.COM: 1 byte differs/.test(document.getElementById('pairbar').textContent));
    await page.click('#pairbar [data-pair=diffs]');
    assert.equal(await page.locator('#pairbar .pairdiffs tbody tr').count(), 1);
    assert.match(await page.textContent('#pairbar .pairdiffs'), /0109h\s*69\s*6F/i);
    // build the executable from the source: now they match
    await page.click('#pairbar [data-pair=build]');
    await page.waitForFunction(() => document.getElementById('pairbar').hidden);
    assert.equal(await app(page, (p) => p.project.read('HELLO.COM')[9]), 0x6f, 'HELLO.COM rebuilt');
    // disassemble again: asks first, then replaces the source
    await setSource(page, (await app(page, (p) => p.editor.value)).replaceAll('Ho!', 'Hu!'));
    await page.waitForSelector('#pairbar:not([hidden])');
    await page.click('#pairbar [data-pair=replace]');
    await page.click('#pairbar [data-pair=replace-yes]');
    await page.waitForFunction(() => /'Ho!\$'/.test(window.__pocketasm.editor.value));
    assert.ok(await page.locator('#pairbar').isHidden());
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('an .EXE with a lot of data behind its program: the source includes it from a .DAT file, and matches (#181)', async () => {
    const page = await openApp(browser, server.url);
    const exe = [...assemble('..start:\n  mov ax, 4C00h\n  int 21h', { syntax: 'nasm', format: 'mz' }).bytes];
    await app(page, `(p) => { const b = new Uint8Array(${exe.length} + 70000).fill(7); b.set(${JSON.stringify(exe)}); p.project.write('DEMO.EXE', b); p.explorer.render(); p.openFile('DEMO.EXE'); }`);
    await page.click('#pairbar [data-pair=create]');
    await page.waitForFunction(() => window.__pocketasm.activePath === 'DEMO.ASM');
    assert.match(await app(page, (p) => p.editor.value), /incbin 'DEMO\.DAT'/);
    assert.equal(await app(page, (p) => p.project.read('DEMO.DAT').length), 70000);
    await app(page, (p) => p.openFile('DEMO.EXE'));
    await page.waitForFunction(() => document.getElementById('pairbar').hidden || /builds exactly this file/.test(document.getElementById('pairbar').textContent));
    // the data changes: the source builds something else now
    await app(page, (p) => p.project.write('DEMO.DAT', new Uint8Array(70000)));
    await app(page, (p) => p.openFile('DEMO.EXE'));
    await page.waitForFunction(() => /doesn’t build DEMO\.EXE/.test(document.getElementById('pairbar').textContent));
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('a big executable: the page stays usable while it is disassembled, and the editor draws only the lines in view', async () => {
    const page = await openApp(browser, server.url);
    let src = 'org 100h\n';
    for (let i = 0; i < 6000; i++) src += `  cmp ax, ${i}\n  jz .n${i}\n  inc bx\n.n${i}:\n`;
    const bytes = Buffer.from(assemble(src + '  ret\n', { syntax: 'nasm' }).bytes).toString('base64');
    await app(page, `(p) => { p.project.write('BIG.COM', Uint8Array.from(atob('${bytes}'), (c) => c.charCodeAt(0))); p.explorer.render(); p.openFile('BIG.COM'); }`);
    await page.click('#pairbar [data-pair=create]');
    // (a page that blocks would answer only when it's done)
    assert.match(await page.textContent('#pairbar'), /Disassembling BIG\.COM…/);
    assert.equal(await page.locator('#pairbar button').count(), 0);
    assert.equal(await app(page, (p) => p.project.files.has('BIG.ASM')), false);
    await page.waitForFunction(() => window.__pocketasm.activePath === 'BIG.ASM', null, { timeout: 60000 });
    assert.match(await page.textContent('#status'), /assembles to exactly BIG\.COM/);
    const lines = await app(page, (p) => p.editor.value.split('\n').length);
    assert.ok(lines > 20000, `${lines} lines`);
    assert.ok(await page.locator('.ed-hl .hl').count() < 500);
    // scrolled into the middle: the right lines, at the right place, and breakpoints and the current line work there
    await app(page, (p) => p.editor.goto(15000));
    await page.waitForSelector('.gl[data-line="15000"]');
    const at = await page.evaluate(() => {
      const ed = window.__pocketasm.editor, g = document.querySelector('.gl[data-line="15000"]'), h = ed.hl.children[14999 - ed.first], ta = ed.ta.getBoundingClientRect();
      return { text: h.textContent, line: ed.value.split('\n')[14999], dy: [g, h].map((e) => Math.round(e.getBoundingClientRect().top - ta.top - 14999 * ed.lineHeight())) };
    });
    assert.equal(at.text.trimEnd(), at.line.trimEnd());
    assert.deepEqual(at.dy, [0, 0], 'the number and the highlighted text are on the line');
    await page.click('.gl[data-line="15000"]');
    assert.ok(await app(page, (p) => p.editor.breakpoints.has(15000)));
    await app(page, (p) => p.editor.setCurrent(15003));
    assert.ok(await page.locator('.gl.bp[data-line="15000"]').count() && await page.locator('.gl.cur[data-line="15003"]').count());
    await app(page, (p) => { p.editor.scroll.scrollTop = 0; });
    await page.waitForSelector('.gl[data-line="1"]');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('source written while the executable is disassembled is kept', async () => {
    const page = await openApp(browser, server.url);
    await app(page, (p) => { p.project.write('HI.COM', Uint8Array.of(0xb4, 0x4c, 0xcd, 0x21)); p.explorer.render(); p.openFile('HI.COM'); });
    await page.waitForSelector('#pairbar [data-pair=create]');
    // (both in one go: the worker can't have answered yet)
    await app(page, (p) => { document.querySelector('#pairbar [data-pair=create]').click(); p.project.write('HI.ASM', '; mine\n'); });
    await page.waitForFunction(() => /changed while HI\.COM was disassembled/.test(document.querySelector('#status').textContent));
    assert.equal(await app(page, (p) => p.project.readText('HI.ASM')), '; mine\n');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  it('an .EXE and its source: create it (the MZ header, segments, seg_XXXX), it matches, and the source runs as an .EXE', async () => {
    const page = await openApp(browser, server.url);
    const exe = assemble(`format MZ
entry main:start
stack 100h
segment main
start:  mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        mov ax, 4c00h
        int 21h
segment text
msg db 'Hi from an EXE$'`, { syntax: 'fasm' });
    await app(page, `(p) => { p.project.write('MTV.EXE', new Uint8Array(${JSON.stringify([...exe.bytes])})); p.explorer.render(); p.openFile('MTV.EXE'); }`);
    await page.waitForSelector('#pairbar:not([hidden])');
    assert.match(await page.textContent('#pairbar'), /No source for MTV\.EXE/);
    await page.click('#pairbar [data-pair=create]');
    await page.waitForFunction(() => window.__pocketasm.activePath === 'MTV.ASM');
    assert.match(await page.textContent('#status'), /assembles to exactly MTV\.EXE/);
    const text = await app(page, (p) => p.editor.value);
    assert.match(text, /db 'MZ'/);
    assert.match(text, /mov {5}ax, seg_0002\n/);
    await app(page, (p) => p.openFile('MTV.EXE'));
    await page.waitForFunction(() => /builds exactly this file/.test(document.getElementById('pairbar').textContent));
    // the source runs as an .exe
    await app(page, (p) => p.openFile('MTV.ASM'));
    await settings(page, () => page.selectOption('#set-main', 'MTV.ASM'));
    await page.waitForFunction(() => window.__pocketasm.result?.main === 'MTV.ASM' && window.__pocketasm.result.format === 'mz');
    await run(page);
    await page.waitForFunction(() => window.__pocketasm.machine.exited);
    assert.match(await app(page, (p) => p.machine.output), /Hi from an EXE/);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  describe('phone without the File System Access API', () => {
    let page, dir;
    before(async () => {
      page = await openApp(browser, server.url, { width: 390, height: 844, noFSA: true });
      dir = mkdtempSync(join(tmpdir(), 'pocketasm-e2e-'));
    });
    after(async () => { await page.context().close(); });

    it('shows the source around the current line in the Run tab while paused', async () => {
      await setSource(page, LOOP);
      await app(page, (p) => p.editor.toggleBreakpoint(3));
      await run(page);
      await waitForStop(page, 3);
      assert.ok(await page.locator('#srcpane').isVisible());
      assert.match(await page.locator('#srcpane .sl.cur').innerText(), /inc\s+ax/);
    });

    it('shows Run as a screen of its own: no Run tab, its own top bar, back pauses and returns', async () => {
      assert.ok(await page.locator('#tabs [data-tab=run]').isHidden(), 'no Run tab on phones');
      assert.ok(await page.locator('header').isHidden() && await page.locator('#tabs').isHidden());
      assert.equal(await page.textContent('#run-file'), 'main.asm');
      await app(page, (p) => p.editor.toggleBreakpoint(3));
      await setSource(page, 'org 100h\nstart:  inc ax\n        jmp start\n'); // runs until paused
      await page.click('#btn-reset');
      await page.click('#btn-pause'); // continue
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
      await page.click('#run-back');
      await page.waitForFunction(() => !document.body.classList.contains('runscreen'));
      assert.ok(await page.locator('#panel-code').isVisible());
      await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
      // the phone's back button leaves it too
      await run(page);
      await page.waitForFunction(() => document.body.classList.contains('runscreen'));
      await page.goBack();
      await page.waitForFunction(() => !document.body.classList.contains('runscreen'));
      assert.ok(await page.locator('#tabs').isVisible());
    });

    it('adds a file from the device to the project and opens it', async () => {
      await page.click('[data-tab=files]');
      const file = join(dir, 'upload.asm');
      writeFileSync(file, 'org 100h\n; uploaded file\n        ret\n');
      await page.setInputFiles('#ex-file', file);
      await page.waitForFunction(() => /upload\.asm/.test(document.querySelector('#ex-tree').textContent));
      await page.click('#ex-tree button:has-text("upload.asm")');
      await page.waitForFunction(() => /uploaded file/.test(window.__pocketasm.editor.value));
      assert.equal(await app(page, (p) => p.activePath), 'upload.asm');
      assert.ok(await page.locator('#panel-code').isVisible(), 'the editor comes to the front');
    });

    it('downloads a file of the project', async () => {
      // tapping a file opened it in the editor; back in Files, its actions show
      await page.click('[data-tab=files]');
      assert.match(await page.textContent('#ex-name'), /upload\.asm/);
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#ex-download')]);
      const out = join(dir, 'downloaded.asm');
      await dl.saveAs(out);
      assert.equal(dl.suggestedFilename(), 'upload.asm');
      assert.match(readFileSync(out, 'utf8'), /uploaded file/);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('projects', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });

    it('opens a first project "Scratch" with the first example on a fresh start', async () => {
      assert.equal(await app(page, (p) => p.project.name), 'Scratch');
      assert.match(await app(page, (p) => p.editor.value), /Hello from PocketASM/);
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['main.asm', 'pasm.json']);
      assert.equal(await page.textContent('#proj-name'), 'Scratch');
    });

    it('goes to the list of projects with the logo, and creates a new project that ends with ret', async () => {
      await page.click('#btn-home');
      await page.waitForFunction(() => document.body.classList.contains('landing'));
      assert.match(await page.textContent('#ld-recent'), /Scratch/);
      page.once('dialog', (d) => d.accept('Game'));
      await page.click('#ld-new');
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'Game' && window.__pocketasm.settled);
      const text = await app(page, (p) => p.editor.value);
      assert.match(text, /\bret\b/);
      assert.doesNotMatch(text, /4C00h/i);
      assert.equal(await app(page, (p) => JSON.parse(p.project.readText('pasm.json')).main), 'main.asm');
    });

    it('assembles include files, shows their errors, and stops at a breakpoint inside one', async () => {
      await app(page, (p) => {
        p.project.write('lib/print.inc', 'print:\n  mov ah, 9\n  int 21h\n  ret\n');
        p.openFile('main.asm');
      });
      await setSource(page, 'org 100h\n  mov dx, msg\n  call print\n  ret\n%include "lib/print.inc"\nmsg db "hi$"\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.bytes.length === 15);
      // a breakpoint on "int 21h" in the include file: the debugger opens that file when it stops there
      await app(page, (p) => { p.openFile('lib/print.inc'); p.editor.toggleBreakpoint(3); p.openFile('main.asm'); });
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.activePath === 'lib/print.inc' && window.__pocketasm.editor.current === 3, null, { timeout: 10000 })
        .catch(async () => assert.fail('no stop at the breakpoint: ' + JSON.stringify(await app(page, (p) => ({ path: p.activePath, line: p.editor.current,
          exited: p.machine.exited, out: p.machine.output, status: document.querySelector('#status').textContent, ok: p.result?.ok })))));
      assert.ok(await page.locator('.edtab.active:has-text("print.inc")').count());
      await page.click('#btn-pause'); // continue to the end
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.output), 'hi');
      // an error in the include file is reported with its name and line
      await app(page, (p) => p.openFile('lib/print.inc'));
      await setSource(page, 'print:\n  mov ah, 9\n  bogus\n  ret\n');
      await page.waitForFunction(() => /^Line 3: /.test(document.querySelector('#errors').textContent));
      await app(page, (p) => p.openFile('main.asm'));
      await page.waitForFunction(() => /lib\/print\.inc, line 3/.test(document.querySelector('#errors').textContent));
      await app(page, (p) => p.openFile('lib/print.inc'));
      await setSource(page, 'print:\n  mov ah, 9\n  int 21h\n  ret\n');
    });

    it('starts a program in its own folder: it opens files next to it by name (pasm.json run.cwd overrides)', async () => {
      const src = 'org 100h\n  mov ax, 3D00h\n  mov dx, fname\n  int 21h\n  jc fail\n  mov bx, ax\n  mov ah, 3Fh\n  mov cx, 2\n  mov dx, buf\n  int 21h\n'
        + '  mov ah, 9\n  mov dx, buf\n  int 21h\nfail:\n  ret\nfname db "LEVEL.DAT", 0\nbuf db "--$"\n';
      await app(page, `(p) => { p.project.write('games/tetris/tetris.asm', ${JSON.stringify(src)}); p.project.write('games/tetris/LEVEL.DAT', 'L1');
        p.project.write('games/LEVEL.DAT', 'L2'); p.project.setConfig({ main: 'games/tetris/tetris.asm' }); p.openFile('games/tetris/tetris.asm'); }`);
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.main === 'games/tetris/tetris.asm');
      // (the previous run's "exited" can still be there right after Run: wait for the output)
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === 'L1', null, { timeout: 5000 });
      await app(page, (p) => p.project.setConfig({ run: { cwd: 'Games' } }));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === 'L2', null, { timeout: 5000 });
      await app(page, (p) => p.project.setConfig({ run: { cwd: 'nope' } }));
      await run(page);
      await page.waitForFunction(() => /Current directory: folder “nope” not found/.test(document.querySelector('#status').textContent));
      await app(page, (p) => { p.project.setConfig({ main: 'main.asm', run: { cwd: '' } }); p.openFile('main.asm'); p.project.remove('games'); });
    });

    it('runs the pasm.json "autoexec" programs first: a TSR stays resident and serves the program', async () => {
      const tsr = assemble('org 100h\n  mov ax, 2560h\n  mov dx, handler\n  int 21h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n'
        + '  mov dx, (resident_end + 15) / 16\n  mov ax, 3100h\n  int 21h\nhandler:\n  mov ax, 0E21h\n  int 10h\n  iret\nresident_end:\nmsg db "TSR $"\n').bytes;
      await app(page, `(p) => { p.project.write('drivers/TSR.COM', new Uint8Array(${JSON.stringify([...tsr])})); p.project.setConfig({ autoexec: ['drivers/tsr.com'] }); p.openFile('main.asm'); }`);
      await setSource(page, 'org 100h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  int 60h\n  ret\nmsg db "main$"\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.bytes.length === 15);
      // a breakpoint in the program, which loads above the TSR
      await app(page, (p) => p.editor.toggleBreakpoint(5));
      await run(page);
      await waitForStop(page, 5);
      assert.ok(await app(page, (p) => p.machine.loadSeg > 0x01a2));
      await app(page, (p) => p.editor.toggleBreakpoint(5));
      await page.click('#btn-pause'); // continue
      await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === 'TSR main', null, { timeout: 5000 });
      // the TSR's handler wrote "!" with INT 10h (not standard output): it's on the screen, after "TSR main"
      assert.equal(await app(page, (p) => String.fromCharCode(p.machine.mem[0xb8000 + 16])), '!');
      await app(page, (p) => p.project.setConfig({ autoexec: ['nope.com'] }));
      await run(page);
      await page.waitForFunction(() => /autoexec \(pasm\.json\): “nope\.com” not found/.test(document.querySelector('#status').textContent));
      await app(page, (p) => { p.project.setConfig({ autoexec: null }); p.project.remove('drivers'); });
    });

    it('an autoexec program written in source: breakpoints and the current line in its resident code', async () => {
      const TSR = 'org 100h\n  mov ax, 2560h\n  mov dx, handler\n  int 21h\n  mov dx, (resident_end + 15) / 16\n  mov ax, 3100h\n  int 21h\n'
        + 'handler:\n  mov ax, 0E21h\n  int 10h\n  iret\nresident_end:\n';
      await app(page, `(p) => { p.project.write('drivers/tsr.asm', ${JSON.stringify(TSR)}); p.project.setConfig({ autoexec: ['drivers/tsr.asm'] }); p.openFile('main.asm'); }`);
      await setSource(page, 'org 100h\n  int 60h\n  ret\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.bytes.length === 3);
      // a breakpoint in the TSR's handler (line 9: mov ax, 0E21h)
      await app(page, (p) => p.openFile('drivers/tsr.asm'));
      await app(page, (p) => p.editor.toggleBreakpoint(9));
      await app(page, (p) => p.openFile('main.asm'));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.activePath === 'drivers/tsr.asm' && !window.__pocketasm.machine.coreRunning, null, { timeout: 5000 });
      await waitForStop(page, 9);
      // stepping goes on in its source
      await page.keyboard.press('F8');
      await waitForStop(page, 10);
      await app(page, (p) => { p.editor.toggleBreakpoint(9); });
      await page.click('#btn-pause'); // continue
      await page.waitForFunction(() => window.__pocketasm.machine.exited, null, { timeout: 5000 });
      // an error in it stops the run
      await app(page, (p) => { p.openFile('main.asm'); p.project.write('drivers/tsr.asm', 'org 100h\n  mov ax, nope\n'); });
      await run(page);
      await page.waitForFunction(() => /autoexec \(pasm\.json\): tsr\.asm, line 2/.test(document.querySelector('#status').textContent), null, { timeout: 3000 }).catch(async (e) => { throw new Error('status: ' + await page.textContent('#status')); });
      await app(page, (p) => { p.project.setConfig({ autoexec: null }); p.project.remove('drivers'); p.openFile('main.asm'); });
    });

    it('gives programs XMS and EMS memory; pasm.json "memory" sizes it (0 = no driver)', async () => {
      await app(page, (p) => p.openFile('main.asm'));
      // '+' when INT 67h answers with AH = 0, '-' when there's no driver; then the XMS answer to 4300h ('X' or '-')
      await setSource(page, 'org 100h\n  mov ah, 40h\n  int 67h\n  mov dl, "+"\n  test ah, ah\n  jz .e\n  mov dl, "-"\n.e:\n  mov ah, 2\n  int 21h\n'
        + '  mov ax, 4300h\n  int 2Fh\n  mov dl, "X"\n  cmp al, 80h\n  je .x\n  mov dl, "-"\n.x:\n  mov ah, 2\n  int 21h\n  ret\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok);
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === '+X', null, { timeout: 5000 });
      await app(page, (p) => p.project.setConfig({ memory: { ems: 0, xms: 0 } }));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === '--', null, { timeout: 5000 });
      await app(page, (p) => p.project.setConfig({ memory: null }));
    });

    it('creates, renames and deletes files in the explorer', async () => {
      page.once('dialog', (d) => d.accept('notes.txt'));
      await page.click('#ex-newfile');
      await page.waitForFunction(() => window.__pocketasm.activePath === 'notes.txt');
      page.once('dialog', (d) => d.accept('todo.txt'));
      await page.click('#ex-rename');
      await page.waitForFunction(() => window.__pocketasm.project.files.has('todo.txt') && !window.__pocketasm.project.files.has('notes.txt'));
      page.once('dialog', (d) => d.accept());
      await page.click('#ex-delete');
      await page.waitForFunction(() => !window.__pocketasm.project.files.has('todo.txt'));
      assert.ok(!(await page.locator('.edtab:has-text("todo.txt")').count()), 'its tab is closed');
    });

    it('starts a project from an example and keeps the list in order', async () => {
      await page.click('#btn-home');
      await page.click('#ld-examples button:has-text("Palette bars")');
      await page.waitForFunction(() => /Palette bars/.test(window.__pocketasm.project?.name || '') && window.__pocketasm.settled);
      await page.click('#btn-home');
      await page.waitForFunction(() => document.querySelectorAll('#ld-recent .open').length === 3);
      const names = await page.locator('#ld-recent .open b').allTextContents();
      assert.deepEqual(names.slice(0, 3), ['Palette bars (mode 13h)', 'Game', 'Scratch']);
    });

    it('downloads a project as .zip and imports it again', async () => {
      const [dl] = await Promise.all([page.waitForEvent('download'), (async () => {
        await page.click('#ld-recent li:has-text("Game") summary');
        await page.click('#ld-recent li:has-text("Game") button:has-text("Download .zip")');
      })()]);
      const zip = join(mkdtempSync(join(tmpdir(), 'pocketasm-zip-')), 'Game.zip');
      await dl.saveAs(zip);
      await page.setInputFiles('#ld-file', zip);
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'Game (2)' && window.__pocketasm.settled);
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['lib/print.inc', 'main.asm', 'pasm.json']);
      assert.match(await app(page, (p) => p.project.readText('lib/print.inc')), /int 21h/);
    });

    it('a program finds its files after a reload, also when the emulator loads later than the project', async () => {
      const page = await openApp(browser, server.url);
      // prints DATA.TXT
      const com = assemble('org 100h\n  mov ax, 3D00h\n  mov dx, name\n  int 21h\n  jc none\n  mov bx, ax\n  mov ah, 3Fh\n  mov cx, 5\n  mov dx, buf\n  int 21h\n  mov dx, buf\nshow: mov ah, 9\n  int 21h\n  ret\nnone: mov dx, no\n  jmp show\nname db "DATA.TXT", 0\nno db "no file$"\nbuf db "-----$"\n').bytes;
      const zip = makeZip([{ path: 'SHOW.COM', data: com }, { path: 'DATA.TXT', data: new TextEncoder().encode('hello') }]);
      await page.setInputFiles('#ld-file', [{ name: 'Late.zip', mimeType: 'application/zip', buffer: Buffer.from(zip) }]);
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'Late' && window.__pocketasm.settled);
      await page.waitForTimeout(500); // (saved)
      await page.context().route('**/pocketasm-core.wasm', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
      await page.reload();
      await ready(page);
      assert.equal(await app(page, (p) => p.project.name), 'Late');
      await run(page); // (right away: the emulator isn't there yet)
      await page.waitForFunction(() => window.__pocketasm.machine.exited, null, { timeout: 8000 });
      assert.equal(await app(page, (p) => p.machine.output), 'hello');
      await page.context().close();
    });

    it('reopens the last project after a reload, with its open files', async () => {
      await app(page, (p) => p.openFile('lib/print.inc'));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.reload();
      await ready(page);
      assert.equal(await app(page, (p) => p.project.name), 'Game (2)');
      assert.equal(await app(page, (p) => p.activePath), 'lib/print.inc');
    });

    it('has a project menu in the header: rename, all projects (keeps the project open), close', async () => {
      page.once('dialog', (d) => d.accept('Game renamed'));
      await menu(page, 'File', 'Rename project…');
      await page.waitForFunction(() => document.querySelector('#proj-name').textContent === 'Game renamed');
      assert.ok(!(await page.evaluate(() => document.body.classList.contains('landing'))), 'renaming stays in the project');
      // the logo (or "All projects…") shows the list; the open project is still open, a click brings it back
      await page.click('#btn-home');
      await page.waitForFunction(() => document.body.classList.contains('landing'));
      assert.equal(await app(page, (p) => p.project?.name), 'Game renamed');
      await page.click('#ld-recent li:has-text("Game renamed") .open');
      await page.waitForFunction(() => !document.body.classList.contains('landing'));
      assert.equal(await app(page, (p) => p.activePath), 'lib/print.inc', 'same state as before, not reopened');
      // close
      await menu(page, 'File', 'Close project');
      await page.waitForFunction(() => document.body.classList.contains('landing') && !window.__pocketasm.project);
      assert.equal(await page.textContent('#win-title'), '');
      await page.reload();
      await ready(page);
      assert.ok(await page.evaluate(() => document.body.classList.contains('landing')), 'a closed project isn\'t reopened on start');
      await page.click('#ld-recent li:has-text("Game renamed") .open');
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'Game renamed' && window.__pocketasm.settled);
    });

    it('deletes a browser project', async () => {
      await page.click('#btn-home');
      page.once('dialog', (d) => d.accept());
      await page.click('#ld-recent li:has-text("Game renamed") summary');
      await page.click('#ld-recent li:has-text("Game renamed") button:has-text("Delete")');
      await page.waitForFunction(() => !/Game renamed/.test(document.querySelector('#ld-recent').textContent));
      // after "close project", a reload shows the list instead of reopening a project
      await page.reload();
      await ready(page);
      assert.ok(await page.evaluate(() => document.body.classList.contains('landing')));
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('project settings', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url, { init: () => { if (!localStorage.getItem('pocketasm.migrated')) localStorage.setItem('pocketasm.stdin', 'old box text'); } }); });
    after(async () => { await page.context().close(); });
    const config = () => app(page, (p) => p.project.config);

    it('moves the text of the old standard input box into a file', async () => {
      assert.equal(await app(page, (p) => p.project.readText('STDIN.TXT')), 'old box text');
      assert.equal((await config()).run.stdin, 'STDIN.TXT');
      assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.stdin')), null);
    });

    it('chooses the main file', async () => {
      await app(page, (p) => p.project.write('other.asm', 'org 100h\n  mov ax, 4C05h\n  int 21h\n'));
      await settings(page, () => page.selectOption('#set-main', 'other.asm'));
      assert.equal((await config()).main, 'other.asm');
      await page.waitForFunction(() => window.__pocketasm.result?.main === 'other.asm');
      assert.ok(await page.locator('#ex-tree button:has-text("other.asm") .badge').count(), 'the explorer marks it');
    });

    it('writes the program into the project on Run (output file)', async () => {
      await settings(page, async () => { await page.fill('#set-output', 'OTHER.COM'); });
      assert.equal((await config()).output, 'OTHER.COM', 'saved when the dialog closes');
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.deepEqual(await app(page, (p) => [...p.project.read('OTHER.COM')]), [0xb8, 0x05, 0x4c, 0xcd, 0x21]);
      await settings(page, async () => { await page.fill('#set-output', ''); await page.selectOption('#set-main', ''); });
    });

    it('sets the load segment (run.segment); without it a program is where DOS puts it; a wrong one is an error', async () => {
      const runsAt = async (seg) => { await run(page); await page.waitForFunction((n) => window.__pocketasm.machine.exited && window.__pocketasm.machine.loadSeg === n, seg); };
      await setSource(page, 'org 100h\n  ret\n');
      await page.waitForFunction(() => window.__pocketasm.result?.ok && window.__pocketasm.result.bytes.length === 1);
      await runsAt(0x01a2);
      await settings(page, async () => { await page.fill('#set-segment', '1000h'); });
      assert.equal((await config()).run.segment, '1000h', 'saved when the dialog closes');
      await runsAt(0x1000);
      await settings(page, async () => { await page.fill('#set-segment', 'here'); });
      await run(page);
      await page.waitForFunction(() => /Load segment: “here” is not a segment/.test(document.querySelector('#status').textContent));
      await settings(page, async () => { await page.fill('#set-segment', ''); });
      assert.equal((await config()).run?.segment, undefined);
    });

    it('adds and removes drives', async () => {
      await settings(page, async () => {
        await page.click('#set-drive-add');
        assert.ok(await page.isDisabled('#set-drive-folder'), 'no folder yet');
      });
      await app(page, (p) => { p.project.mkdir('gfx'); p.project.mkdir('sfx'); });
      await settings(page, async () => {
        await page.click('#set-drive-add');
        await page.click('#set-drive-folder');
        await page.waitForFunction(() => document.querySelectorAll('#set-drives .row').length === 1);
        await page.selectOption('#set-drives .row select[aria-label="Folder for D:"]', 'sfx');
        await page.waitForFunction(() => window.__pocketasm.project.config.drives?.D === 'sfx');
        await page.selectOption('#set-drives .row select[aria-label="Drive letter"]', 'G');
        await page.waitForFunction(() => window.__pocketasm.project.config.drives?.G === 'sfx' && !window.__pocketasm.project.config.drives.D);
        await page.click('#set-drives button:has-text("Remove")');
        await page.waitForFunction(() => !window.__pocketasm.project.config.drives);
      });
      assert.equal((await config()).drives, undefined);
    });

    it('sets the start folder (run.cwd) from the folders DOS can reach', async () => {
      await app(page, (p) => { p.project.mkdir('games'); p.project.mkdir('Long folder name'); });
      await settings(page, async () => {
        const opts = await page.$$eval('#set-cwd option', (os) => os.map((o) => o.value));
        assert.ok(opts.includes('games') && !opts.includes('Long folder name'), 'only 8.3 folders: ' + opts.join(','));
        await page.selectOption('#set-cwd', 'games');
        await page.waitForFunction(() => window.__pocketasm.project.config.run?.cwd === 'games');
        await page.selectOption('#set-cwd', '');
        await page.waitForFunction(() => !window.__pocketasm.project.config.run?.cwd);
      });
    });

    it('lists programs that run first (autoexec): add, command line, order, remove', async () => {
      await app(page, (p) => { p.project.write('TSR.COM', new Uint8Array([0xc3])); p.project.write('drv.asm', 'org 100h\nret\n'); });
      await settings(page, async () => {
        await page.click('#set-autoexec-add');
        await page.waitForFunction(() => document.querySelectorAll('#set-autoexec .row').length === 1);
        await page.selectOption('#set-autoexec select[aria-label="Program 1"]', 'TSR.COM');
        await page.fill('#set-autoexec input[aria-label="Command line of program 1"]', '/A220 /I5');
        await page.waitForFunction(() => JSON.stringify(window.__pocketasm.project.config.autoexec) === '["TSR.COM /A220 /I5"]');
        await page.click('#set-autoexec-add');
        await page.waitForFunction(() => document.querySelectorAll('#set-autoexec .row').length === 2);
        await page.selectOption('#set-autoexec select[aria-label="Program 2"]', 'drv.asm');
        await page.click('#set-autoexec button[aria-label="Move program 2 up"]');
        await page.waitForFunction(() => JSON.stringify(window.__pocketasm.project.config.autoexec) === '["drv.asm","TSR.COM /A220 /I5"]');
        await page.click('#set-autoexec button[aria-label="Remove program 1"]');
        await page.click('#set-autoexec button[aria-label="Remove program 1"]');
        await page.waitForFunction(() => window.__pocketasm.project.config.autoexec === undefined);
      });
      assert.equal((await config()).autoexec, undefined);
    });

    it('sets the memory above 1 MB, and refuses more than 15,296 KB together', async () => {
      await settings(page, async () => {
        await page.fill('#set-xms', '1024');
        await page.waitForFunction(() => window.__pocketasm.project.config.memory?.xms === 1024);
        await page.fill('#set-ems', '15000');
        await page.waitForFunction(() => document.querySelector('#set-memory-hint').classList.contains('err'));
        await page.waitForTimeout(700);
        assert.equal(await app(page, (p) => p.project.config.memory?.ems), undefined, 'not saved');
        await page.fill('#set-ems', '0');
        await page.waitForFunction(() => window.__pocketasm.project.config.memory?.ems === 0);
        await page.fill('#set-xms', ''); await page.fill('#set-ems', '');
        await page.waitForFunction(() => window.__pocketasm.project.config.memory === undefined);
      });
    });

    it('changes the editor font size (this device)', async () => {
      await settings(page, () => page.selectOption('#set-font', '18'));
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.ed-ta')).fontSize), '18px');
      assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.edfont')), '18');
      assert.equal(await app(page, (p) => p.editor.lineHeight()), 26);
    });

    it('makes the fields read-only while pasm.json is broken, and shows why', async () => {
      await app(page, (p) => p.project.write('pasm.json', '{ "main": '));
      await settings(page, async () => {
        assert.match(await page.textContent('#set-project-hint'), /pasm\.json: .*Fix the file/);
        assert.ok(await page.isDisabled('#set-main'));
      });
      await app(page, (p) => p.project.write('pasm.json', '{}\n'));
      await settings(page, async () => assert.ok(await page.isEnabled('#set-main')));
    });

    it('compiles hot code unless "Compile hot code (JIT)" is off (this device)', async () => {
      await settings(page, async () => assert.ok(await page.isChecked('#set-jit')));
      await setSource(page, `org 100h\n        mov cx, 0\nl:      add ax, cx\n        loop l\n        jmp l`);
      await run(page);
      await page.waitForFunction(async () => (await window.__pocketasm.machine.jitStats()).ran > 100000, null, { polling: 200 });
      await page.click('#btn-pause');
      await settings(page, () => page.uncheck('#set-jit'));
      assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.jit')), 'off');
      const s = await app(page, (p) => p.machine.jitStats());
      assert.equal(s.on, false);
      assert.equal(s.regions, 0); // (turning it off throws the compiled code away)
      await settings(page, () => page.check('#set-jit'));
      assert.equal((await app(page, (p) => p.machine.jitStats())).on, true);
    });

    it('keeps the speed select\'s width when Max\'s live speed goes from two digits to one', async () => {
      const at = (label) => page.evaluate((t) => {
        const sel = document.querySelector('#speed'), max = [...sel.options].find((o) => o.value === 'max');
        max.text = t; sel.value = 'max';
        return { w: sel.getBoundingClientRect().width, next: document.querySelector('#btn-screen, #speed + *').getBoundingClientRect().left };
      }, label);
      const two = await at('Max (88 M/s)'), one = await at('Max (5 M/s)');
      assert.deepEqual(one, two);
      await page.evaluate(() => { const sel = document.querySelector('#speed'); [...sel.options].find((o) => o.value === 'max').text = 'Max'; sel.value = '20000'; });
    });

    it('hides the folder trust setting for projects in the browser', async () => {
      await settings(page, async () => assert.ok(await page.locator('#set-trust-row').isHidden()));
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  it('moves the program and drive C: of an older version into a project "Scratch"', async () => {
    const page = await openApp(browser, server.url, {
      init: () => {
        localStorage.setItem('pocketasm.src', 'org 100h\n; my old program\n  ret\n');
        localStorage.setItem('pocketasm.name', 'game.asm');
        localStorage.setItem('pocketasm.bps', '[2]');
        // round 2 kept drive C: in this database
        const req = indexedDB.open('pocketasm-drives', 1);
        req.onupgradeneeded = () => {
          const s = req.result.createObjectStore('driveC');
          s.put({ data: new TextEncoder().encode('high scores'), attr: 32, mtime: 0 }, 'SCORES.DAT');
          s.put({ dir: true }, 'LEVELS');
          s.put({ data: new Uint8Array([1, 2, 3]), attr: 32, mtime: 0 }, 'LEVELS\\ONE.LVL');
        };
      },
    });
    // (IndexedDB handles the init script's request before the app's, so the old database is there when the app looks)
    await page.waitForFunction(() => window.__pocketasm.project?.name === 'Scratch');
    const files = await app(page, (p) => p.project.allFiles());
    for (const f of ['game.asm', 'SCORES.DAT', 'LEVELS/ONE.LVL', 'pasm.json']) assert.ok(files.includes(f), `${f} in ${files}`);
    assert.match(await app(page, (p) => p.editor.value), /my old program/);
    assert.deepEqual(await app(page, (p) => [...p.editor.breakpoints]), [2]);
    await page.context().close();
  });

  it('a source file opened from the system: offers to open its folder, where Build writes next to it; a known folder opens directly', async () => {
    const page = await openApp(browser, server.url, { init: () => {
      Object.defineProperty(window, 'launchQueue', { configurable: true, value: { setConsumer: (f) => { window.__launch = f; } } });
      window.showDirectoryPicker = async (o) => { window.__startIn = o.startIn?.name; return (await navigator.storage.getDirectory()).getDirectoryHandle('asm'); };
    } });
    const open = () => page.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('asm', { create: true });
      const file = await dir.getFileHandle('mode13.asm', { create: true });
      const w = await file.createWritable(); await w.write('org 100h\n  ret\n'); await w.close();
      await window.__launch({ files: [file] });
    });
    await open();
    assert.ok(await page.locator('#openfile').isVisible());
    assert.match(await page.textContent('#openfile'), /Open mode13\.asm.*Open its folder.*Only copy it into/s);
    await page.click('#openfile-folder');
    await page.waitForFunction(() => window.__pocketasm.project?.name === 'asm' && window.__pocketasm.activePath === 'mode13.asm');
    assert.equal(await page.evaluate(() => window.__startIn), 'mode13.asm', 'the picker starts in the file\'s folder');
    // again: the folder is known
    await app(page, (p) => p.openFile('main.asm'));
    await open();
    assert.ok(await page.locator('#openfile').isHidden());
    await page.waitForFunction(() => window.__pocketasm.activePath === 'mode13.asm');
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  describe('a folder of the device as project', () => {
    let page;
    const onHost = (path) => page.evaluate(async (path) => {
      let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj');
      const parts = path.split('/');
      try {
        for (const d of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(d);
        return await (await (await dir.getFileHandle(parts.at(-1))).getFile()).text();
      } catch { return null; }
    }, path);
    before(async () => {
      page = await openApp(browser, server.url, {
        init: () => {
          // "Open folder" picks a folder of the origin private file system (a real FileSystemDirectoryHandle)
          window.FileSystemObserver = class { constructor(cb) { window.__folderChanged = cb; } async observe() {} disconnect() { window.__folderChanged = null; } };
          window.showDirectoryPicker = async () => {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('proj', { create: true });
            const put = async (d, name, text) => { const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); };
            await put(dir, 'game.asm', 'org 100h\n; on disk\n  ret\n');
            await put(dir, 'A long file name.txt', 'not visible to DOS');
            await put(await dir.getDirectoryHandle('.git', { create: true }), 'HEAD', 'ref');
            return dir;
          };
        },
      });
      await page.click('#btn-home');
      await page.click('#ld-folder');
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'proj' && window.__pocketasm.settled);
    });
    after(async () => { await page.context().close(); });

    it('lists the files (without .git), dims the ones DOS can\'t see, and opens the .asm file', async () => {
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['A long file name.txt', 'game.asm']);
      assert.equal(await app(page, (p) => p.activePath), 'game.asm');
      assert.ok(await page.locator('#ex-tree button.nodos:has-text("A long file name.txt")').count());
    });

    it('writes edits back to the folder', async () => {
      await setSource(page, 'org 100h\n; edited in PocketASM\n  ret\n');
      await page.keyboard.press('Control+s');
      let text = null;
      for (let i = 0; i < 30 && !/edited/.test(text || ''); i++) { await page.waitForTimeout(100); text = await onHost('game.asm'); }
      assert.match(text, /edited in PocketASM/);
    });

    it('a program that ends soon after it missed a .cfg file: the status line says the browser may hide it (#242)', async () => {
      await setSource(page, "org 100h\n  mov dx, f\n  mov ax, 3D00h\n  int 21h\n  ret\nf db 'DUNE.CFG', 0\n");
      await run(page);
      await page.waitForFunction(() => /it looked for C:\\DUNE\.CFG.*the browser hides \.cfg files/.test(document.querySelector('#status').textContent));
    });

    const writeProgram = (name, text) => `org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, fname
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, ${text.length}
  mov dx, text
  int 21h
  mov ah, 3Eh
  int 21h
  ret
fname db '${name}', 0
text db '${text}'`;
    const waitOnHost = async (path, want) => {
      let text = null;
      for (let i = 0; i < 30 && text !== want; i++) { await page.waitForTimeout(100); text = await onHost(path); }
      return text;
    };

    it('lets programs work on a copy of an untrusted folder: apply writes their changes, discard drops them', async () => {
      await app(page, (p) => { p.project.mkdir('data'); p.project.setConfig({ drives: { D: 'data' } }); });
      await setSource(page, writeProgram('D:\\RESULT.TXT', 'saved'));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      await page.waitForFunction(() => window.__pocketasm.project.readText('data/RESULT.TXT') === 'saved');
      // in the copy only: the bar says so, the explorer marks it, the folder doesn't have it
      assert.ok(await page.locator('#trustbar').isVisible());
      assert.match(await page.textContent('#trust-text'), /Programs changed 1 file/);
      await page.waitForFunction(() => document.querySelector('#ex-tree button.changed'), null, { timeout: 3000 }).catch(() => { throw new Error('no changed mark'); });
      assert.equal(await onHost('data/RESULT.TXT'), null);
      assert.match(await onHost('pasm.json'), /"D": "data"/, 'your own changes (pasm.json) are saved');
      await page.click('#trust-apply');
      assert.equal(await waitOnHost('data/RESULT.TXT', 'saved'), 'saved');
      assert.ok(await page.locator('#trustbar').isHidden());
      // a second run that's discarded
      await setSource(page, writeProgram('C:\\TEMP.TXT', 'junk'));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.project.files.has('TEMP.TXT'), null, { timeout: 5000 }).catch(() => { throw new Error('no TEMP.TXT'); });
      await page.click('#trust-discard');
      await page.waitForFunction(() => !window.__pocketasm.project.files.has('TEMP.TXT'));
      assert.equal(await onHost('TEMP.TXT'), null);
    });

    it('writes straight to a trusted folder', async () => {
      await page.click('#btn-settings');
      assert.ok(await page.locator('#set-trust-row').isVisible());
      await page.check('#set-trust');
      await page.click('#settings-close');
      await setSource(page, writeProgram('C:\\DIRECT.TXT', 'direct'));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await waitOnHost('DIRECT.TXT', 'direct'), 'direct');
      assert.ok(await page.locator('#trustbar').isHidden());
    });

    /** Another program writes (or, with null, deletes) a file in the folder. */
    const outside = (path, text) => page.evaluate(async ([path, text]) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('proj');
      if (text === null) { await dir.removeEntry(path); return; }
      const w = await (await dir.getFileHandle(path, { create: true })).createWritable();
      await w.write(text); await w.close();
    }, [path, text]);
    const comeBack = () => page.evaluate(() => { dispatchEvent(new Event('focus')); });
    const inProject = (path, want) => page.waitForFunction(([path, want]) => window.__pocketasm.project.readText(path) === want, [path, want], { timeout: 8000 })
      .catch(() => { throw new Error(`${path} in the project isn't ${JSON.stringify(want)}`); });

    it('shows what another program changed in the folder: the open file, new and deleted files, the DOS drive', async () => {
      await app(page, (p) => p.openFile('game.asm'));
      await outside('game.asm', 'org 100h\n; from outside\n  int3\n  ret\n');
      await outside('NEW.TXT', 'hello');
      await outside('DIRECT.TXT', null);
      await comeBack();
      await inProject('NEW.TXT', 'hello');
      await inProject('DIRECT.TXT', null);
      assert.match(await app(page, (p) => p.editor.value), /from outside/);
      assert.match(await page.textContent('#status'), /3 files changed in the folder/);
      assert.equal(await app(page, (p) => p.result.bytes.length), 2, 'assembled again');
      await page.waitForSelector('#ex-tree button:has-text("NEW.TXT")');
      assert.ok(await page.locator('#conflictbar').isHidden());
      // a program finds the new file, and writes what it read
      await setSource(page, `org 100h
  mov ax, 3D00h
  mov dx, name1
  int 21h
  jc .no
  mov bx, ax
  mov ah, 3Fh
  mov cx, 5
  mov dx, buf
  int 21h
  mov ah, 3Ch
  xor cx, cx
  mov dx, name2
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, 5
  mov dx, buf
  int 21h
.no: ret
name1 db 'NEW.TXT', 0
name2 db 'COPY.TXT', 0
buf times 5 db 0`);
      await run(page);
      assert.equal(await waitOnHost('COPY.TXT', 'hello'), 'hello');
    });

    it('looks at the folder when the browser reports a change (FileSystemObserver)', async () => {
      await outside('NEW.TXT', 'reported');
      await page.evaluate(() => window.__folderChanged([]));
      await inProject('NEW.TXT', 'reported');
    });

    it('asks when a file changed here and in the folder, and overwrites nothing until then', async () => {
      for (const mine of [true, false]) {
        await outside('game.asm', `; outside ${mine}`);
        await setSource(page, `; here ${mine}`);
        await page.keyboard.press('Control+s');
        await page.waitForSelector('#conflictbar:not([hidden])');
        assert.match(await page.textContent('#conflict-text'), /game\.asm was changed here and in the folder/);
        assert.equal(await onHost('game.asm'), `; outside ${mine}`);
        await page.click(mine ? '#conflict-mine' : '#conflict-folder');
        const want = `; ${mine ? 'here' : 'outside'} ${mine}`;
        assert.equal(await waitOnHost('game.asm', want), want);
        assert.equal(await app(page, (p) => p.editor.value), want);
        assert.ok(await page.locator('#conflictbar').isHidden());
      }
    });

    it('asks before it closes the project with such a file', async () => {
      await outside('game.asm', '; newer');
      await setSource(page, '; unsaved');
      let said = '';
      page.once('dialog', (d) => { said = d.message(); d.dismiss(); });
      await page.evaluate(() => document.getElementById('pm-close').click());
      await page.waitForSelector('#conflictbar:not([hidden])');
      for (let i = 0; i < 30 && !said; i++) await page.waitForTimeout(100);
      assert.match(said, /game\.asm was changed here and in the folder/);
      assert.equal(await app(page, (p) => p.project?.name), 'proj');
      await page.click('#conflict-folder');
      assert.equal(await app(page, (p) => p.editor.value), '; newer');
    });

    it('leaves a file with Windows line ends as it is, and keeps them in an edit', async () => {
      await outside('CRLF.ASM', 'org 100h\r\n  ret\r\n');
      await comeBack();
      await inProject('CRLF.ASM', 'org 100h\r\n  ret\r\n');
      await app(page, (p) => p.openFile('CRLF.ASM'));
      await page.keyboard.press('Control+s');
      await app(page, (p) => p.project.flush());
      assert.equal(await onHost('CRLF.ASM'), 'org 100h\r\n  ret\r\n');
      await setSource(page, 'org 100h\n  nop\n  ret\n');
      await page.keyboard.press('Control+s');
      assert.equal(await waitOnHost('CRLF.ASM', 'org 100h\r\n  nop\r\n  ret\r\n'), 'org 100h\r\n  nop\r\n  ret\r\n');
      await app(page, (p) => p.openFile('game.asm'));
    });

    it('asks when a draft from before the app closed meets a newer file', async () => {
      await outside('game.asm', '; newer than the draft');
      await page.evaluate(() => localStorage.setItem('pocketasm.draft.' + window.__pocketasm.project.id, JSON.stringify({ path: 'game.asm', text: '; draft', base: '1 1' })));
      await page.reload();
      await ready(page);
      await page.waitForSelector('#conflictbar:not([hidden])');
      assert.equal(await app(page, (p) => p.editor.value), '; draft');
      await app(page, (p) => p.project.flush());
      assert.equal(await onHost('game.asm'), '; newer than the draft');
      await page.click('#conflict-folder');
      assert.equal(await app(page, (p) => p.editor.value), '; newer than the draft');
    });

    it('reopens the folder after a reload', async () => {
      await page.reload();
      await ready(page);
      assert.equal(await app(page, (p) => p.project?.name), 'proj');
      assert.equal(await app(page, (p) => p.project.kind), 'folder');
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('MIDI (mocked Web MIDI device)', () => {
    let page;
    before(async () => {
      page = await openApp(browser, server.url, {
        init: () => {
          // a fake MIDI output that records what it gets, and a fake input
          window.__midiSent = [];
          const output = { id: 'out1', name: 'Test Synth', state: 'connected', send: (data, ts) => window.__midiSent.push({ data: [...data], ts }) };
          const input = { id: 'in1', name: 'Test Keyboard', state: 'connected', onmidimessage: null };
          window.__midiInput = input;
          navigator.requestMIDIAccess = async () => ({ outputs: new Map([['out1', output]]), inputs: new Map([['in1', input]]), onstatechange: null });
        },
      });
    });
    after(async () => { await page.context().close(); });

    it('defaults to the built-in OPL2 synth and lists devices only after opening the list', async () => {
      assert.equal(await page.inputValue('#midiout'), 'synth');
      assert.equal(await app(page, (p) => p.machine.midiMode), 'synth');
      assert.equal(await page.locator('#midiout option').count(), 2);
      await settings(page, async () => {
        await page.dispatchEvent('#midiout', 'pointerdown');
        await page.waitForFunction(() => document.querySelectorAll('#midiout option').length === 3);
        assert.equal(await page.locator('#midiin option').count(), 2);
      });
    });

    it('sends complete MIDI messages with timestamps to the chosen device', async () => {
      await settings(page, () => page.selectOption('#midiout', 'dev:out1'));
      assert.equal(await app(page, (p) => p.machine.midiMode), 'external');
      assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.midiout')), 'dev:out1');
      await setSource(page, EXAMPLES.find((e) => e.id === 'midi').code);
      await run(page);
      await page.waitForFunction(() => window.__midiSent.filter((m) => m.data[0] === 0x90).length >= 3, null, { timeout: 5000 });
      const sent = await page.evaluate(() => window.__midiSent);
      assert.deepEqual(sent.find((m) => m.data[0] === 0xc0).data, [0xc0, 0]); // program change, as one message
      const noteOn = sent.find((m) => m.data[0] === 0x90);
      assert.deepEqual(noteOn.data, [0x90, 64, 100]);
      assert.ok(noteOn.ts > 0, 'scheduled with a timestamp');
      await page.click('#btn-pause');
      // pausing sends "all notes off" on every channel
      await page.waitForFunction(() => window.__midiSent.some((m) => m.data[0] === 0xbf && m.data[1] === 123));
    });

    it('passes MIDI input to the program', async () => {
      await settings(page, async () => {
        await page.dispatchEvent('#midiin', 'pointerdown');
        await page.selectOption('#midiin', 'dev:in1');
      });
      await setSource(page, `org 100h
        mov     dx, 331h
        mov     al, 3Fh
        out     dx, al
        dec     dx
        in      al, dx
.wait:  inc     dx
        in      al, dx
        dec     dx
        test    al, 80h
        jnz     .wait
        in      al, dx
        mov     bl, al
        ret`);
      await run(page);
      await page.waitForFunction(() => window.__midiInput.onmidimessage && window.__pocketasm.machine.coreRunning);
      await page.waitForTimeout(200); // the program is polling the MPU-401 now
      await page.evaluate(() => window.__midiInput.onmidimessage({ data: new Uint8Array([0x99]) }));
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.cpu.r[3] & 0xff), 0x99);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });
  describe('a folder of the device as a disk', () => {
    const init = () => {
      // the picker gives a folder of the origin private file system; window.__allowed: the browser's permission
      window.showDirectoryPicker = async () => {
        const disk = await (await navigator.storage.getDirectory()).getDirectoryHandle('dos', { create: true });
        const w = await (await (await disk.getDirectoryHandle('games', { create: true })).getFileHandle('track.dat', { create: true })).createWritable();
        await w.write('the track'); await w.close();
        return disk;
      };
      // (localStorage.__locked: not allowed to read; __write: allowed to write; __no: the user says no)
      const now = (mode) => !localStorage.__locked && (mode !== 'readwrite' || localStorage.__write);
      FileSystemHandle.prototype.queryPermission = async ({ mode }) => (now(mode) ? 'granted' : 'prompt');
      FileSystemHandle.prototype.requestPermission = async ({ mode }) => {
        if (localStorage.__no) return 'denied';
        delete localStorage.__locked; if (mode === 'readwrite') localStorage.__write = '1';
        return 'granted';
      };
    };
    const show = (letter) => `org 100h
  mov ax, 3D00h
  mov dx, name
  int 21h
  mov dx, none
  jc say
  mov bx, ax
  mov ah, 3Fh
  mov cx, 50
  mov dx, buf
  int 21h
  mov dx, buf
say:
  mov ah, 9
  int 21h
  ret
name db '${letter}:\\GAMES\\TRACK.DAT', 0
none db 'none$'
buf times 51 db '$'`;
    const prints = async (page, src, text) => {
      await app(page, (p) => p.openFile('main.asm'));
      await setSource(page, src);
      await run(page);
      await page.waitForFunction((t) => window.__pocketasm.machine.exited && window.__pocketasm.machine.output === t, text);
    };
    const rows = (page) => page.$$eval('#set-drives .row', (r) => r.map((x) => `${x.querySelector('select').value} ${x.querySelector('.disk')?.innerText.replace(/\s+/g, ' ').trim() ?? x.querySelectorAll('select')[1].value}`));
    const addDisk = async (page) => {
      await page.click('#btn-settings');
      await page.click('#set-drive-add');
      await page.click('#set-drive-disk');
      await page.waitForSelector('#set-drives .disk');
    };

    it('is added in the settings, and is there again after a restart, once it\'s allowed', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      assert.deepEqual(await rows(page), ['D dos this device']);
      await page.click('#set-drive-add'); await page.click('#set-drive-disk');
      await page.waitForFunction(() => /dos is D: already/.test(document.getElementById('set-drive-problem').textContent));
      await page.click('#settings-close');
      await prints(page, show('D'), 'the track');
      assert.equal(await app(page, (p) => p.project.config.drives), undefined, 'not in pasm.json');
      assert.ok(await page.isHidden('#diskbar'));

      await page.evaluate(() => { localStorage.__locked = '1'; });
      await page.reload(); await ready(page);
      await page.waitForSelector('#diskbar:not([hidden])');
      assert.match(await page.textContent('#disk-text'), /uses the disk D: dos/);
      await prints(page, show('D'), 'none'); // the project runs without it
      await page.click('#disk-later');
      assert.ok(await page.isHidden('#diskbar'));
      await page.click('#btn-settings');
      assert.deepEqual(await rows(page), ['D dos needs permission']);
      await page.click('#set-drives button:has-text("Allow")');
      await page.waitForFunction(() => /this device/.test(document.querySelector('#set-drives .disk').textContent));
      await page.click('#settings-close');
      await prints(page, show('D'), 'the track');
      await page.click('#btn-settings');
      await page.click('#set-drives button:has-text("Remove")');
      await page.waitForFunction(() => !document.querySelector('#set-drives .row'));
      await page.click('#settings-close');
      await prints(page, show('D'), 'none');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('moves to the next letter when pasm.json uses its own, and keeps what programs wrote', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.click('#settings-close');
      await prints(page, `org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, name
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, 7
  mov dx, text
  int 21h
  ret
name db 'D:\\GAMES\\TRACK.DAT', 0
text db 'changed'`, '');
      await app(page, (p) => { p.project.mkdir('data'); p.project.setConfig({ drives: { D: 'data' } }); });
      await page.waitForFunction(() => /uses D: itself, so the disk dos is E: now/.test(document.getElementById('status').textContent));
      await page.click('#btn-settings');
      assert.deepEqual(await rows(page), ['E dos this device', 'D data']);
      await page.click('#settings-close');
      await prints(page, show('D'), 'none');
      await prints(page, show('E'), 'changed');
      await app(page, (p) => p.project.setConfig({ drives: undefined }));
      await prints(page, show('D'), 'changed');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    const onHost = (page, text) => page.waitForFunction(async (t) => {
      try {
        const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('dos')).getDirectoryHandle('games');
        return (await (await (await dir.getFileHandle('track.dat')).getFile()).text()) === t;
      } catch { return false; } // (it's being written right now: look again)
    }, text);
    const writes = (text) => `org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, name
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, ${text.length}
  mov dx, text
  int 21h
  mov ah, 9          ; (says what it wrote, so the test knows that this program ended, not the one before)
  mov dx, said
  int 21h
  ret
name db 'D:\\GAMES\\TRACK.DAT', 0
said db 'wrote '
text db '${text}$'`;

    it('changes by programs: Apply, Discard, Trust this disk', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.click('#settings-close');
      await prints(page, writes('one'), 'wrote one');
      await page.waitForSelector('#trustbar:not([hidden])');
      assert.match(await page.textContent('#trust-text'), /changed 1 file or folder on D: dos, in a copy/);
      await onHost(page, 'the track');
      // the browser's question is answered with no: nothing is written, the bar stays
      await page.evaluate(() => { localStorage.__no = '1'; });
      await page.click('#trust-apply');
      await page.waitForFunction(() => /may not write to D: dos/.test(document.getElementById('status').textContent));
      assert.ok(await page.isVisible('#trustbar'));
      await page.evaluate(() => { delete localStorage.__no; });
      await page.click('#trust-apply');
      await onHost(page, 'one');
      await page.waitForSelector('#trustbar', { state: 'hidden' });
      await prints(page, show('D'), 'one');

      await prints(page, writes('two'), 'wrote two');
      await page.click('#trust-discard');
      await page.waitForSelector('#trustbar', { state: 'hidden' });
      await prints(page, show('D'), 'one');

      // something else changes the file, too: it asks
      await prints(page, writes('three'), 'wrote three');
      await page.evaluate(async () => {
        const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('dos')).getDirectoryHandle('games');
        const w = await (await dir.getFileHandle('track.dat')).createWritable(); await w.write('from outside'); await w.close();
      });
      page.once('dialog', (d) => { assert.match(d.message(), /TRACK\.DAT was changed on D: dos/); d.dismiss(); });
      await page.click('#trust-apply');
      await page.waitForFunction(() => /1 left/.test(document.getElementById('status').textContent));
      await onHost(page, 'from outside');
      page.once('dialog', (d) => d.accept());
      await page.click('#trust-apply');
      await onHost(page, 'three');

      await prints(page, writes('four'), 'wrote four');
      await page.click('#trust-allow');
      await onHost(page, 'four');
      await prints(page, writes('five'), 'wrote five');
      await onHost(page, 'five');
      await page.waitForSelector('#trustbar', { state: 'hidden' });
      await page.click('#btn-settings');
      assert.ok(await page.isChecked('#set-drives .check input'));
      await page.uncheck('#set-drives .check input');
      await page.click('#settings-close');
      await prints(page, writes('six'), 'wrote six');
      await page.waitForSelector('#trustbar:not([hidden])');
      await onHost(page, 'five');
      // closing the project would lose it: it asks
      const question = page.waitForEvent('dialog');
      await page.click('#menubar > button:has-text("File")');
      const click = page.click('.menu-drop button:has-text("Close project")');
      const asked = await question;
      await asked.dismiss(); await click;
      assert.match(asked.message(), /1 on D: dos/);
      assert.ok(await app(page, (p) => !!p.project));
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('a program that writes all the time doesn\'t have the bar drawn again each time', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.click('#settings-close');
      await app(page, (p) => p.openFile('main.asm'));
      await setSource(page, `org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, name
  int 21h
  mov bx, ax
again:
  mov ah, 40h
  mov cx, 1
  mov dx, name
  int 21h
  hlt
  jmp again
name db 'D:\\LOG.DAT', 0`);
      await run(page);
      await page.waitForSelector('#trustbar:not([hidden])');
      const seen = await page.evaluate(() => new Promise((resolve) => {
        const { machine } = window.__pocketasm, report = machine.onDiskChanges;
        let writes = 0, redraws = 0;
        const watch = new MutationObserver((list) => { redraws += list.length; });
        watch.observe(document.getElementById('trustbar'), { subtree: true, childList: true, characterData: true });
        machine.onDiskChanges = (changed) => {
          report(changed);
          if (++writes < 10) return;
          machine.onDiskChanges = report;
          setTimeout(() => { watch.disconnect(); resolve({ writes, redraws }); });
        };
      }));
      assert.deepEqual(seen, { writes: 10, redraws: 0 });
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('writes nothing any more once a disk isn\'t trusted, not even a change from just before', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.check('#set-drives .check input');
      await page.waitForFunction(() => window.__pocketasm.project.meta.disks[0].trusted);
      const applied = await page.evaluate(async () => {
        const { machine, project } = window.__pocketasm, [disk] = project.meta.disks;
        let n = 0;
        machine.applyDisk = async () => { n++; return { written: 1, conflicts: [], errors: [], denied: false }; };
        machine.onDiskChanges({ [disk.id]: 1 }); // a program changed something: it's written in a moment
        document.querySelector('#set-drives .check input').click(); // off
        await new Promise((r) => setTimeout(r, 800));
        return n;
      });
      assert.equal(applied, 0);
      assert.ok(await page.isVisible('#trustbar'), 'the bar asks instead');
      await page.context().close();
    });

    describe('in the explorer', () => {
      let page;
      const row = (name) => page.locator(`#ex-tree li > button:has(.fn:text-is("${name}"))`);
      const names = () => page.$$eval('#ex-tree li > button:first-child .fn', (f) => f.map((x) => x.textContent));
      const output = (t) => page.waitForFunction((t) => window.__pocketasm.machine.output === t, t);
      const statusSays = (re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('status').textContent), re.source);
      /** Runs tool.com until it waits for a key (the old output goes first: it's the same each time). */
      const startTool = async () => {
        await row('Tool.com').click();
        await app(page, (p) => { p.machine.output = 'old'; });
        await page.click('#ex-run');
        await output('the track');
      };
      before(async () => {
        page = await openApp(browser, server.url, { init });
        // tool.com: prints the start of a file next to it, writes another one, waits for a key
        await page.evaluate(async (src) => {
          const { assemble } = await import('./js/asm.js'), r = assemble(src, { syntax: 'nasm' });
          if (!r.ok) throw new Error(JSON.stringify(r.errors));
          const disk = await window.showDirectoryPicker(), games = await disk.getDirectoryHandle('games');
          const put = async (d, name, data) => { const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(data); await w.close(); };
          await put(games, 'Tool.com', r.bytes); await put(games, 'A long name.txt', 'x'); await put(games, 'play.bat', '@echo off\r\necho batch %0\r\ntool\r\necho end\r\npause\r\n'); await put(disk, 'readme.txt', 'read me');
        }, `org 100h
  mov ax, 3D00h
  mov dx, name
  int 21h
  jc wait
  mov bx, ax
  mov ah, 3Fh
  mov cx, 9
  mov dx, buf
  int 21h
  mov dx, buf
  mov ah, 9
  int 21h
wait:
  mov ah, 0
  int 16h
  mov ah, 3Ch
  xor cx, cx
  mov dx, new
  int 21h
  mov ah, 0
  int 16h
  ret
name db 'TRACK.DAT', 0
new db 'NEW.DAT', 0
buf times 10 db '$'`);
        await page.click('#ex-adddisk');
        await page.waitForFunction(() => /readme\.txt/.test(document.getElementById('ex-tree').textContent));
      });
      after(async () => { assert.deepEqual(page.errors, []); await page.context().close(); });

      it('shows it below the project; folders are read when they\'re opened', async () => {
        assert.deepEqual((await names()).slice(-3), ['dos', 'games', 'readme.txt']);
        assert.match(await page.textContent('#ex-tree li.drive'), /C:.*project/);
        await row('games').click();
        await page.waitForFunction(() => /Tool\.com/.test(document.getElementById('ex-tree').textContent));
        assert.deepEqual((await names()).slice(-6), ['games', 'A long name.txt', 'play.bat', 'Tool.com', 'track.dat', 'readme.txt']);
        assert.ok(await row('A long name.txt').isDisabled(), 'DOS can\'t see it');
        await row('readme.txt').click();
        await page.waitForFunction(() => window.__pocketasm.activePath === 'D:/README.TXT' && window.__pocketasm.editor.value === 'read me');
        assert.match(await page.textContent('#ex-name'), /^D:\\README\.TXT · 7 B$/);
        assert.ok(await page.isHidden('#ex-run') && await page.isVisible('#ex-delete') && await page.isVisible('#ex-rename') && await page.isHidden('#ex-main'));
        await row('track.dat').click(); // no text: a preview
        await page.waitForFunction(() => /the track/.test(document.getElementById('ex-preview').textContent) && !document.getElementById('ex-preview').hidden);
        await row('readme.txt').click();
        const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#ex-download')]);
        assert.equal(dl.suggestedFilename(), 'readme.txt');
      });

      it('runs a program there; the main file stays; Restart starts it again, Run the main file', async () => {
        await app(page, (p) => p.openFile('main.asm'));
        await setSource(page, 'org 100h\n mov ah, 9\n mov dx, t\n int 21h\n ret\nt db "mine$"\n');
        const main = await app(page, (p) => p.project.config.main);
        await row('Tool.com').click();
        await page.waitForSelector('.edtab.exe:has-text("Tool.com"), .edtab.exe:has-text("TOOL.COM")');
        assert.match(await page.textContent('#disasmview'), /not running/);
        await page.click('#ex-run');
        await output('the track'); // (it starts in its own folder)
        await statusSays(/D:\\GAMES\\TOOL\.COM|Waiting for a key/);
        assert.equal(await app(page, (p) => p.project.config.main), main);
        // the editor goes on with the main file: its errors show, Build takes it
        await app(page, (p) => p.openFile('main.asm'));
        await setSource(page, 'org 100h\n bogus\n');
        await page.waitForFunction(() => /1 problem/.test(document.getElementById('sb-problems').textContent));
        await setSource(page, 'org 100h\n mov ah, 9\n mov dx, t\n int 21h\n ret\nt db "mine$"\n');
        await page.waitForFunction(() => /No problems/.test(document.getElementById('sb-problems').textContent));
        assert.equal(await app(page, (p) => p.result.main), 'D:/GAMES/TOOL.COM');
        await page.click('#btn-reset');
        await output('');
        await page.click('#btn-pause');
        await output('the track');
        await run(page);
        await output('mine');
        assert.equal(await app(page, (p) => p.result.main), 'main.asm');
      });

      it('runs a batch file there, also with the disk\'s programs; the main file stays', async () => {
        await app(page, (p) => { p.machine.output = 'old'; });
        const main = await app(page, (p) => p.project.config.main);
        const tidy = (re) => page.waitForFunction((s) => new RegExp(s).test(window.__pocketasm.machine.output.replace(/\r/g, '')), re.source);
        const key = () => app(page, (p) => { p.machine.key('Space', ' ', true); p.machine.key('Space', ' ', false); });
        await row('play.bat').click();
        await page.waitForFunction(() => /echo batch/.test(window.__pocketasm.editor.value));
        assert.ok(await page.isVisible('#ex-run') && await page.isHidden('#ex-main'));
        await page.click('#ex-run');
        await tidy(/^batch D:\\GAMES\\PLAY\.BAT\nthe track$/);
        assert.deepEqual(await app(page, (p) => [p.result.main, p.result.batch, p.project.config.main]), ['D:/GAMES/PLAY.BAT', true, main]);
        // Restart is the batch file again
        await page.click('#btn-reset');
        await output('');
        await page.click('#btn-pause');
        await tidy(/^batch D:\\GAMES\\PLAY\.BAT\nthe track$/);
        await key();
        await page.waitForSelector('#ex-tree button.changed:has-text("NEW.DAT")');
        await key();
        await tidy(/the track\n?end\nPress any key/);
        await key();
        await page.waitForFunction(() => window.__pocketasm.machine.exited);
        await page.click('#trust-discard');
        await page.waitForFunction(() => !/NEW\.DAT/.test(document.getElementById('ex-tree').textContent));
      });

      it('marks what programs changed', async () => {
        await startTool();
        await app(page, (p) => { p.machine.key('Space', ' ', true); p.machine.key('Space', ' ', false); });
        await page.waitForSelector('#ex-tree button.changed:has-text("NEW.DAT")');
        assert.ok(await page.locator('#ex-tree button.changed:has-text("games")').count());
        await page.click('#trust-discard');
        await page.waitForFunction(() => !/NEW\.DAT/.test(document.getElementById('ex-tree').textContent));
      });

      it('goes on with the program on the disk after a restart', async () => {
        await startTool();
        await app(page, (p) => p.saveResume());
        await page.evaluate(() => { localStorage.__locked = '1'; });
        await page.reload(); await ready(page);
        await page.waitForFunction(() => /needs permission/.test(document.getElementById('ex-tree').textContent));
        await page.waitForFunction(() => window.__pocketasm.pendingResume);
        await run(page);
        await page.waitForFunction(() => window.__pocketasm.machine.coreRunning && window.__pocketasm.result?.main === 'D:/GAMES/TOOL.COM');
        await app(page, (p) => { p.machine.key('Space', ' ', true); p.machine.key('Space', ' ', false); });
        await page.waitForFunction(() => /NEW\.DAT/.test(document.getElementById('ex-tree').textContent) || !document.getElementById('trustbar').hidden);
        await page.click('#trust-discard');
      });
    });

    it('a saved program with an open file on the disk goes on after a restart, if the disk is allowed', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.click('#settings-close');
      // reads 4 characters, waits for a key, reads the rest
      const src = `org 100h
  mov ax, 3D00h
  mov dx, name
  int 21h
  mov bp, ax
  mov cx, 4
  call part
  mov ah, 0
  int 16h
  mov cx, 50
  call part
  mov ah, 0
  int 16h
  ret
part:
  mov bx, bp
  mov ah, 3Fh
  mov dx, buf
  int 21h
  mov cx, ax
  jnc .ok
  mov cx, 0
.ok:
  mov bx, 1
  mov ah, 40h
  mov dx, buf
  int 21h
  ret
name db 'D:\\GAMES\\TRACK.DAT', 0
buf times 51 db 0`;
      const output = (t) => page.waitForFunction((t) => window.__pocketasm.machine.output === t, t);
      const restart = async (no) => {
        await page.evaluate((no) => { localStorage.__locked = '1'; if (no) localStorage.__no = '1'; else delete localStorage.__no; }, no);
        await page.reload(); await ready(page);
        await page.waitForFunction(() => window.__pocketasm.pendingResume);
        await run(page);
      };
      await app(page, (p) => p.openFile('main.asm'));
      await setSource(page, src);
      await run(page);
      await output('the ');
      await app(page, (p) => p.saveResume());
      await restart(false);
      await page.waitForFunction(() => /Continued where you left off/.test(document.getElementById('status').textContent) || window.__pocketasm.machine.coreRunning);
      await app(page, (p) => { p.machine.key('Space', ' ', true); p.machine.key('Space', ' ', false); });
      await page.waitForFunction(() => /track$/.test(window.__pocketasm.machine.output));
      await app(page, (p) => p.saveResume());
      // not allowed: it starts from the beginning, without the disk
      await restart(true);
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning && window.__pocketasm.machine.cpu.waiting);
      assert.equal(await app(page, (p) => p.machine.output), '');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    describe('its files are edited in the explorer and the editor', () => {
      let page;
      const row = (name) => page.locator(`#ex-tree li > button:has(.fn:text-is("${name}"))`);
      const active = (path) => page.waitForFunction((p) => window.__pocketasm.activePath === p, path);
      const says = (re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('status').textContent), re.source);
      const type = (text) => setSource(page, text);
      /** Waits until a file in the folder has this text (null: it isn't there). */
      const inFolder = (path, text) => page.waitForFunction(async ([path, text]) => {
        try {
          let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('dos');
          const parts = path.split('/'), name = parts.pop();
          for (const p of parts) dir = await dir.getDirectoryHandle(p);
          return (await (await (await dir.getFileHandle(name)).getFile()).text()) === text;
        } catch (e) { return text === null && e.name === 'NotFoundError'; }
      }, [path, text]);
      const outside = (path, text) => page.evaluate(async ([path, text]) => {
        let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('dos');
        const parts = path.split('/'), name = parts.pop();
        for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
        if (text === null) { await dir.removeEntry(name); return; }
        const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(typeof text === 'string' ? text : new Uint8Array(text)); await w.close();
      }, [path, text]);
      /** The app gets the focus again (it looks at most once a second). */
      const look = async () => { await page.waitForTimeout(1050); await page.evaluate(() => dispatchEvent(new Event('focus'))); };
      const answer = (text) => page.once('dialog', (d) => (text === false ? d.dismiss() : d.accept(text)));
      before(async () => {
        page = await openApp(browser, server.url, { init });
        await page.evaluate(() => window.showDirectoryPicker());
        await outside('games/notes.txt', 'one\r\ntwo\r\n'); await outside('games/umlaut.txt', [0x84, 0x94, 0x81, 13, 10]); await outside('src/a.asm', '; a\n');
        await page.click('#ex-adddisk');
        await row('games').click();
        await row('notes.txt').waitFor();
      });
      after(async () => { assert.deepEqual(page.errors, []); await page.context().close(); });

      it('saves what is typed straight to the folder, and programs read it; line ends stay', async () => {
        await row('notes.txt').click();
        await active('D:/GAMES/NOTES.TXT');
        // no permission to write: it isn't lost, and Ctrl+S asks again
        await page.evaluate(() => { localStorage.__no = '1'; });
        await type('one\nthree\n');
        await says(/may not write to D: dos.*NOTES\.TXT isn’t saved/);
        await inFolder('games/notes.txt', 'one\r\ntwo\r\n');
        await page.evaluate(() => { delete localStorage.__no; });
        await page.keyboard.press('Control+s');
        await inFolder('games/notes.txt', 'one\r\nthree\r\n');
        await says(/Saved D:\\GAMES\\NOTES\.TXT/);
        await type('one\nfour\n');
        await inFolder('games/notes.txt', 'one\r\nfour\r\n');
        assert.ok(await page.isHidden('#trustbar'), 'no change by a program');
        assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['main.asm', 'pasm.json']);
        await prints(page, show('D').replace('TRACK.DAT', 'NOTES.TXT'), 'one\r\nfour\r\n');
      });

      it('doesn\'t edit a text that isn\'t UTF-8: saving would destroy it', async () => {
        await row('umlaut.txt').click();
        await says(/UMLAUT\.TXT has characters/);
        await page.waitForSelector('#ex-preview:not([hidden])');
        assert.notEqual(await app(page, (p) => p.activePath), 'D:/GAMES/UMLAUT.TXT');
      });

      it('makes, renames and deletes files and folders', async () => {
        await row('games').click();
        answer('A long name.txt'); await page.click('#ex-newfile');
        await says(/isn't an 8\.3 name/);
        answer('Work'); await page.click('#ex-newdir');
        await page.waitForSelector('#ex-tree .sel:has-text("Work")');
        assert.match(await page.textContent('#ex-name'), /D:\\GAMES\\WORK\\/);
        assert.ok(await page.isHidden('#ex-rename'));
        answer('new.txt'); await page.click('#ex-newfile');
        await active('D:/GAMES/WORK/NEW.TXT');
        await type('new text');
        answer('Better.txt'); await page.click('#ex-rename');
        await active('D:/GAMES/WORK/BETTER.TXT');
        await inFolder('games/Work/Better.txt', 'new text'); await inFolder('games/Work/new.txt', null);
        await type('after');
        await inFolder('games/Work/Better.txt', 'after');
        answer('BETTER.TXT'); await page.click('#ex-rename');
        await says(/upper and lower case/);
        await page.setInputFiles('#ex-file', { name: 'up.dat', mimeType: 'application/octet-stream', buffer: Buffer.from('up') });
        await inFolder('games/Work/up.dat', 'up');
        await row('Work').click();
        const asked = page.waitForEvent('dialog');
        const click = page.click('#ex-delete');
        const d = await asked;
        assert.match(d.message(), /D:\\GAMES\\WORK and everything in it \(2 files and folders\)/);
        await d.dismiss(); await click;
        await inFolder('games/Work/Better.txt', 'after');
        answer(); await page.click('#ex-delete');
        await row('Work').waitFor({ state: 'detached' });
        await inFolder('games/Work/Better.txt', null);
        assert.equal(await page.locator('.edtab:has-text("BETTER.TXT")').count(), 0, 'its tab is closed');
        await inFolder('games/notes.txt', 'one\r\nfour\r\n');
        // the disk itself: a click on its heading, then new files go there
        await page.click('#ex-tree li.drive .dr:has-text("dos")');
        answer('top.txt'); await page.click('#ex-newfile');
        await inFolder('top.txt', '');
      });

      it('shows what something else changed when the app gets the focus; asks when both changed a file', async () => {
        await row('notes.txt').click();
        await active('D:/GAMES/NOTES.TXT');
        await outside('games/notes.txt', 'from outside'); await outside('games/late.txt', 'x'); await outside('top.txt', null);
        await look();
        await page.waitForFunction(() => window.__pocketasm.editor.value === 'from outside');
        await row('late.txt').waitFor(); await row('top.txt').waitFor({ state: 'detached' });
        await page.waitForFunction(() => ![...document.querySelectorAll('.edtab')].some((t) => /TOP\.TXT/.test(t.textContent)));

        await outside('games/notes.txt', 'theirs, 2');
        await type('mine, 2');
        await page.waitForSelector('#conflictbar:not([hidden])');
        assert.match(await page.textContent('#conflict-text'), /D:\\GAMES\\NOTES\.TXT was changed here and in the folder/);
        await look();
        await inFolder('games/notes.txt', 'theirs, 2');
        await page.click('#conflict-mine');
        await inFolder('games/notes.txt', 'mine, 2');
        await page.waitForSelector('#conflictbar', { state: 'hidden' });
        await outside('games/notes.txt', 'theirs, 3!');
        await type('mine, 3');
        await page.waitForSelector('#conflictbar:not([hidden])');
        await page.click('#conflict-folder');
        await page.waitForFunction(() => window.__pocketasm.editor.value === 'theirs, 3!');
        await inFolder('games/notes.txt', 'theirs, 3!');
      });

      it('a program\'s version shows up in the editor; removing the disk closes its files', async () => {
        await prints(page, writes('prog').replace('TRACK.DAT', 'NOTES.TXT'), 'wrote prog');
        await row('notes.txt').click();
        await active('D:/GAMES/NOTES.TXT');
        await page.waitForFunction(() => window.__pocketasm.editor.value === 'prog');
        await inFolder('games/notes.txt', 'theirs, 3!');
        await page.click('#trust-discard');
        await page.waitForFunction(() => window.__pocketasm.editor.value === 'theirs, 3!');
        await app(page, (p) => { p.project.mkdir('data'); p.project.setConfig({ drives: { D: 'data' } }); });
        await active('E:/GAMES/NOTES.TXT'); // (pasm.json takes D:)
        await type('on E');
        await inFolder('games/notes.txt', 'on E');
        await page.click('#btn-settings');
        await page.click('#set-drives button:has-text("Remove")');
        await page.waitForFunction(() => !/NOTES/.test(document.getElementById('edtabs').textContent));
        await page.click('#settings-close');
        await inFolder('games/notes.txt', 'on E');
      });

      it('asks before the project closes with a text that couldn\'t be saved', async () => {
        await page.click('#ex-adddisk');
        await row('games').click();
        await row('notes.txt').click();
        await page.waitForFunction(() => /NOTES\.TXT$/.test(window.__pocketasm.activePath));
        await page.evaluate(() => { delete localStorage.__write; localStorage.__no = '1'; });
        await type('only here');
        await says(/isn’t saved/);
        const question = page.waitForEvent('dialog');
        await page.click('#menubar > button:has-text("File")');
        const click = page.click('.menu-drop button:has-text("Close project")');
        const d = await question;
        assert.match(d.message(), /NOTES\.TXT: your changes couldn't be saved/);
        await d.dismiss(); await click;
        assert.equal(await app(page, (p) => p.editor.value), 'only here');
        await page.evaluate(() => { delete localStorage.__no; });
        await page.keyboard.press('Control+s');
        await inFolder('games/notes.txt', 'only here');
      });
      it('Build with a source file of the disk open writes its program next to it, with its includes from there', async () => {
        await outside('src/msg.inc', "msg db 'Hi$'\n");
        await outside('src/hello.asm', "org 100h\n  mov dx, msg\n  mov ah, 9\n  int 21h\n  ret\ninclude 'MSG.INC'\n");
        await look();
        await row('src').click();
        await row('hello.asm').click();
        await page.waitForFunction(() => /\/SRC\/HELLO\.ASM$/.test(window.__pocketasm.activePath ?? ''), null, { timeout: 5000 }).catch(async () => assert.fail(`open: ${await page.evaluate(() => window.__pocketasm.activePath + ' | ' + document.getElementById('status').textContent)}`));
        await page.click('#btn-build');
        await says(/HELLO\.COM built, \d+ bytes/).catch(async () => assert.fail(`status: ${await page.textContent('#status')}`));
        assert.deepEqual(await page.evaluate(async () => {
          const src = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('dos')).getDirectoryHandle('src');
          return [...new Uint8Array(await (await (await src.getFileHandle('HELLO.COM')).getFile()).arrayBuffer())];
        }), [0xba, 0x08, 0x01, 0xb4, 0x09, 0xcd, 0x21, 0xc3, 0x48, 0x69, 0x24]);
        await type("org 100h\n  mov ax, nothing\n");
        await page.click('#btn-build');
        await says(/HELLO\.ASM not built: line 2:/);
        await row('src').click();
      });

    });

    describe('instead of a project that would be too big', () => {
      // the picker gives a folder with a file of 65 MB; then the small folder in it
      const big = () => {
        localStorage.__write = '1';
        window.showDirectoryPicker = async (options) => {
          window.__picked = [...(window.__picked ?? []), options];
          const disk = await (await navigator.storage.getDirectory()).getDirectoryHandle('alldos', { create: true });
          const put = async (dir, name, f) => { const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await f(w); await w.close(); };
          const game = await disk.getDirectoryHandle('game', { create: true });
          await put(game, 'game.asm', (w) => w.write('org 100h\n ret\n'));
          if (options.startIn) return game;
          await put(disk, 'big.dat', (w) => w.truncate(65 << 20));
          return disk;
        };
      };
      const listed = (page) => page.evaluate(async () => (await (await import('./js/project.js')).listProjects()).map((p) => p.name).sort());
      const pick = async (page) => {
        await page.click('#btn-home');
        await page.click('#ld-folder');
        await page.waitForSelector('#toobig[open]');
      };
      const opened = (page, name) => page.waitForFunction((n) => window.__pocketasm.project?.name === n && window.__pocketasm.settled, name);

      it('is added to the open project, which stays open', async () => {
        const page = await openApp(browser, server.url, { init: big });
        const id = await app(page, (p) => p.project.id);
        await pick(page);
        assert.match(await page.textContent('#toobig-title'), /“alldos” is too big/);
        assert.match(await page.textContent('#toobig-add'), /Add it to “Scratch” as a disk.*becomes D:/);
        await page.click('#toobig-cancel');
        assert.ok(await app(page, (p) => !!p.project && !p.project.meta.disks), 'Cancel changes nothing');
        await page.click('#ld-folder');
        await page.click('#toobig-add');
        await page.waitForSelector('#ex-tree li.drive:has-text("alldos")');
        assert.ok(await page.isHidden('#landing'));
        assert.equal(await app(page, (p) => p.project.id), id);
        assert.deepEqual(await listed(page), ['Scratch'], 'the folder is no project');
        assert.deepEqual(page.errors, []);
        await page.context().close();
      });

      it('gets a new project, also when none is open', async () => {
        const page = await openApp(browser, server.url, { init: big });
        await page.click('#menubar > button:has-text("File")');
        await page.click('.menu-drop button:has-text("Close project")');
        await page.waitForFunction(() => document.body.classList.contains('landing'));
        await page.click('#ld-folder');
        await page.waitForSelector('#toobig[open]');
        assert.ok(await page.isHidden('#toobig-add'));
        await page.click('#toobig-new');
        await opened(page, 'alldos');
        assert.deepEqual(await app(page, (p) => [p.project.kind, p.project.allFiles(), p.activePath]), ['browser', ['main.asm', 'pasm.json'], 'main.asm']);
        await page.waitForSelector('#ex-tree li.drive:has-text("D:")');
        assert.deepEqual(page.errors, []);
        await page.context().close();
      });

      it('or a smaller folder in it is opened', async () => {
        const page = await openApp(browser, server.url, { init: big });
        await pick(page);
        await page.click('#toobig-smaller');
        await opened(page, 'game');
        assert.equal(await page.evaluate(() => window.__picked.at(-1).startIn.name), 'alldos');
        assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['game.asm']);
        await page.context().close();
      });

      it('a project folder that has grown too big: the dialog comes when it\'s opened again', async () => {
        const page = await openApp(browser, server.url, { init: big });
        await pick(page);
        await page.click('#toobig-smaller');
        await opened(page, 'game');
        await page.evaluate(async () => {
          const w = await (await window.__pocketasm.project.meta.handle.getFileHandle('big.dat', { create: true })).createWritable();
          await w.truncate(65 << 20); await w.close();
        });
        await page.reload(); await ready(page);
        await page.waitForSelector('#toobig[open]');
        assert.ok(await page.isVisible('#landing') && await page.isHidden('#toobig-add'));
        assert.equal(await app(page, (p) => p.project), null);
        assert.deepEqual(page.errors, []);
        await page.context().close();
      });
    });

    it('belongs to its project: another project doesn\'t have it', async () => {
      const page = await openApp(browser, server.url, { init });
      await addDisk(page);
      await page.click('#settings-close');
      page.once('dialog', (d) => d.accept('Other'));
      await page.click('#btn-home');
      await page.click('#ld-new');
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'Other');
      await prints(page, show('D'), 'none');
      await page.context().close();
    });

    it('isn\'t offered where the browser can\'t open folders (Safari)', async () => {
      const page = await openApp(browser, server.url, { init: () => { delete window.showDirectoryPicker; } });
      await app(page, (p) => p.project.mkdir('data'));
      await page.click('#btn-settings');
      assert.equal(await page.locator('#set-drive-disk').count(), 0);
      await page.click('#set-drive-add');
      await page.waitForSelector('#set-drives .row');
      assert.deepEqual(await rows(page), ['D data']);
      await page.context().close();
    });

    it('a program reads it in the worker, and what it writes stays in the copy', async () => {
      const page = await openApp(browser, server.url);
      const src = `org 100h
  mov ax, 3D02h
  mov dx, name
  int 21h
  jc done
  mov bx, ax
  mov ah, 3Fh
  mov cx, 5
  mov dx, buf
  int 21h
  mov ah, 40h        ; (after the 5 bytes)
  mov cx, 3
  mov dx, new
  int 21h
  mov ax, 4200h
  xor cx, cx
  xor dx, dx
  int 21h
  mov ah, 3Fh
  mov cx, 50
  mov dx, buf
  int 21h
  mov cx, ax
  mov bx, 1
  mov ah, 40h
  mov dx, buf
  int 21h
done:
  ret
name db 'D:\\GAMES\\TRACK.DAT', 0
new db 'NEW'
buf rb 50`;
      const r = await page.evaluate(async (src) => {
        const root = await navigator.storage.getDirectory(), disk = await root.getDirectoryHandle('disk', { create: true });
        const games = await disk.getDirectoryHandle('games', { create: true }), fh = await games.getFileHandle('track.dat', { create: true });
        const w = await fh.createWritable(); await w.write('the track'); await w.close();
        const { assemble } = await import('./js/asm.js'), { machine } = window.__pocketasm;
        await machine.setDisks([{ letter: 'D', id: 'x', handle: disk }]);
        await machine.setDrives({ C: { files: [], dirs: [] } }); // (the project's drives are sent again when it changes)
        await machine.load(assemble(src).bytes, 0x100);
        const end = new Promise((ok) => { machine.onStop = ok; });
        machine.go();
        return { how: await end, output: machine.output, file: await (await fh.getFile()).text() };
      }, src);
      assert.deepEqual(r, { how: 'exit', output: 'the tNEWk', file: 'the track' });
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });
  });

  describe('DOS files, standard input and the command line', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });

    const runProgram = async (src) => {
      await app(page, (p) => p.openFile('main.asm'));
      await setSource(page, src);
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
    };

    it('adds a file to the project, which a program sees on C:', async () => {
      await page.setInputFiles('#ex-file', [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from the upload') }]);
      await page.waitForFunction(() => /notes\.txt/.test(document.querySelector('#ex-tree').textContent));
      assert.match(await page.getAttribute('#ex-tree button:has-text("notes.txt")', 'title'), /C:\\NOTES\.TXT/);
    });

    it('lets a program read the project\'s files and write new ones, and shows them', async () => {
      await runProgram(`org 100h
  mov ax, 3D00h
  mov dx, inname
  int 21h
  mov bx, ax
  mov ah, 3Fh
  mov cx, 100
  mov dx, buf
  int 21h
  mov si, ax
  mov ah, 3Eh
  int 21h
  mov ah, 3Ch
  xor cx, cx
  mov dx, outname
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, si
  mov dx, buf
  int 21h
  mov ah, 3Eh
  int 21h
  ret
inname db 'NOTES.TXT', 0
outname db 'COPY.TXT', 0
buf rb 100`);
      await page.waitForFunction(() => /COPY\.TXT/.test(document.querySelector('#ex-tree').textContent));
      assert.equal(await app(page, (p) => p.project.readText('COPY.TXT')), 'hello from the upload');
    });

    it('keeps the files after a reload', async () => {
      await page.waitForTimeout(500); // saved in the background
      await page.reload();
      await ready(page);
      assert.equal(await app(page, (p) => p.project.readText('COPY.TXT')), 'hello from the upload');
    });

    it('keeps all files of a folder that a program renames, also those DOS can\'t see', async () => {
      await app(page, (p) => {
        p.project.write('stuff/old/level.dat', 'one'); p.project.write('stuff/old/Design notes.txt', 'long name'); p.project.write('stuff/old/sub/x.dat', 'x');
        p.project.setConfig({ drives: { D: 'stuff' } });
      });
      await runProgram(`org 100h
  mov ah, 56h
  mov dx, old
  mov di, new
  int 21h
  mov ax, 3D00h
  mov dx, file
  int 21h
  jc done
  mov byte [ok], 'Y'
done:
  mov ah, 2
  mov dl, [ok]
  int 21h
  ret
old db 'C:\\STUFF\\OLD', 0
new db 'C:\\STUFF\\NEW', 0
file db 'C:\\STUFF\\NEW\\SUB\\X.DAT', 0
ok db 'N'`);
      await page.waitForFunction(() => window.__pocketasm.project.files.has('stuff/NEW/level.dat'));
      assert.deepEqual(await app(page, (p) => p.project.allFiles().filter((f) => f.startsWith('stuff/')).map((f) => [f, p.project.readText(f)])),
        [['stuff/NEW/Design notes.txt', 'long name'], ['stuff/NEW/level.dat', 'one'], ['stuff/NEW/sub/x.dat', 'x']]);
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'Y');
      // drive D: shows the same files: the next program finds the folder there under its new name
      await runProgram(`org 100h
  mov ax, 3D00h
  mov dx, file
  int 21h
  mov dl, 'Y'
  jnc done
  mov dl, 'N'
done:
  mov ah, 2
  int 21h
  ret
file db 'D:\\NEW\\LEVEL.DAT', 0`);
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'Y');
      await app(page, (p) => { p.project.setConfig({ drives: undefined }); p.project.remove('stuff'); });
    });

    it('doesn\'t let a program remove a folder that has files DOS can\'t see', async () => {
      const rd = (x) => runProgram(`org 100h
  mov ah, 3Ah
  mov dx, dir
  int 21h
  mov dl, '${x}'
  adc dl, 0
  mov ah, 2
  int 21h
  ret
dir db 'C:\\KEEP', 0`);
      await app(page, (p) => { p.project.mkdir('keep'); p.project.write('keep/Design notes.txt', 'long name'); });
      await rd('A');
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'B'); // (the carry flag: refused)
      assert.equal(await app(page, (p) => p.project.readText('keep/Design notes.txt')), 'long name');
      await app(page, (p) => p.project.remove('keep/Design notes.txt'));
      await rd('C');
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'C');
      await page.waitForFunction(() => !window.__pocketasm.project.exists('keep'));
    });

    it('passes the standard input box and the command line to the program', async () => {
      await app(page, (p) => p.project.write('IN.TXT', 'piped text'));
      await settings(page, async () => {
        await page.fill('#set-args', 'hello args');
        await page.selectOption('#set-stdin', 'IN.TXT');
      });
      await runProgram(`org 100h
  mov ah, 3Fh
  xor bx, bx
  mov cx, 50
  mov dx, buf
  int 21h
  mov cx, ax
  mov ah, 40h
  mov bx, 1
  int 21h
  mov ah, 40h
  mov bx, 1
  mov cl, [80h]
  xor ch, ch
  mov dx, 81h
  int 21h
  ret
buf rb 50`);
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'piped text hello args');
      assert.ok(await app(page, (p) => !p.screen.ownerDocument.getElementById('console').hidden), 'the console shows standard output in text mode too');
      assert.equal(await app(page, (p) => p.project.config.run.args), 'hello args', 'the command line is a project setting (pasm.json)');
      assert.equal(await app(page, (p) => p.project.config.run.stdin), 'IN.TXT');
      await settings(page, async () => { await page.fill('#set-args', ''); await page.selectOption('#set-stdin', ''); });
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('.exe output (MZ)', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });

    const EXE = `segment code
..start:
        mov ax, data
        mov ds, ax
        call far helper:greet
        mov ax, 4c03h
        int 21h

segment helper
greet:  mov dx, msg
        mov ah, 9
        int 21h
        retf

segment data
msg     db 'Hello from an EXE$'

segment stack stack
        resb 256
`;

    it('NASM: the output format is a setting of the main file (pasm.json "files"); Run loads the .exe', async () => {
      await setSource(page, EXE);
      await settings(page, async () => {
        assert.ok(await page.locator('#set-format').isVisible(), 'shown for a NASM main file');
        await page.selectOption('#set-format', 'mz');
      });
      assert.deepEqual(await app(page, (p) => p.project.config.files), { 'main.asm': { format: 'mz' } });
      await page.waitForFunction(() => window.__pocketasm.result?.format === 'mz' && window.__pocketasm.result.ok);
      await app(page, (p) => p.editor.toggleBreakpoint(11)); // mov dx, msg (in the second segment)
      await run(page);
      await waitForStop(page, 11);
      assert.equal(await app(page, (p) => p.machine.cpu.s[1] - p.machine.loadSeg), 0x10 + 1, 'CS is the helper segment (code is 15 bytes), relocated');
      await page.click('#btn-pause');
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.output), 'Hello from an EXE');
      assert.equal(await app(page, (p) => p.machine.exitCode), 3);
    });

    it('steps over a far call and exports a .EXE', async () => {
      await app(page, (p) => p.editor.toggleBreakpoint(11));
      await app(page, (p) => p.editor.toggleBreakpoint(5));
      await run(page);
      await waitForStop(page, 5);
      await page.keyboard.press('F8');
      await waitForStop(page, 6);
      await app(page, (p) => p.editor.toggleBreakpoint(5));
      await openView(page, 'export');
      assert.match(await page.textContent('#exportinfo'), /DOS \.EXE program/);
      assert.equal((await page.textContent('#btn-dl-bin')).trim(), 'Download .EXE');
    });

    it('FASM decides in the source (format MZ): no output format setting', async () => {
      page.once('dialog', (d) => d.dismiss()); // don't convert the current program
      await settings(page, async () => {
        await page.check('#set-syntax input[value=fasm]');
        await page.waitForFunction(() => document.getElementById('set-format').offsetParent === null);
      });
      await settings(page, () => page.check('#set-syntax input[value=nasm]'));
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('running programs without source (.COM, .EXE)', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });
    const bin = (src, opts = { syntax: 'nasm' }) => { const r = assemble(src, opts); assert.deepEqual(r.errors, []); return [...r.bytes]; };
    // a .COM: prints, then counts in a loop (with a call) until a key comes
    const COM = bin(`org 100h
        mov ah, 9
        mov dx, msg
        int 21h
again:  call count
        mov ah, 1
        int 16h
        jz again
        xor ax, ax
        int 16h
        mov ax, 4c05h
        int 21h
count:  inc word [n]
        ret
n       dw 0
msg     db 'binary$'`);
    const writeBin = (name, bytes) => app(page, `(p) => p.project.write(${JSON.stringify(name)}, new Uint8Array(${JSON.stringify(bytes)}))`);

    it('opens a .COM in a tab named after it, decoded from 100h before it runs', async () => {
      await writeBin('VIEW.COM', COM);
      await openView(page, 'files');
      await page.click('#ex-tree button:has-text("VIEW.COM")');
      await page.waitForFunction(() => document.querySelector('#codemain').dataset.pane === 'disasm');
      assert.ok(await page.locator('#edtabs .edtab.exe.active i:text-is("VIEW.COM")').isVisible(), 'its own tab, the name in italics');
      assert.match(await page.textContent('#disasmview .dnote'), /VIEW\.COM · \.COM, \d+ bytes · not running · decoded from 01A2:0100/);
      assert.equal(await page.textContent('#disasmview .dl .ad'), '01A2:0100', 'from the entry point');
      assert.match(await page.textContent('#disasmview .dl .tx'), /^mov ah,0x9/);
      // a breakpoint can be set before it runs (a linear address, where the program will be)
      await page.locator('#disasmview .dl').nth(2).click();
      assert.equal(await app(page, (p) => p.machine.breakpoints.size), 1);
      await page.locator('#disasmview .dl').nth(2).click();
      assert.equal(await app(page, (p) => p.machine.breakpoints.size), 0);
      await page.click('#edtabs button[aria-label="Close VIEW.COM"]');
      assert.equal(await page.locator('#edtabs .edtab.exe').count(), 0);
      assert.equal(await page.evaluate(() => document.querySelector('#codemain').dataset.pane), 'editor');
    });

    it('runs a .COM from the explorer (it becomes the main file)', async () => {
      await writeBin('PROG.COM', COM);
      await openView(page, 'files');
      await page.click('#ex-tree button:has-text("PROG.COM")');
      assert.ok(await page.locator('#ex-run').isVisible(), 'a program gets a Run button');
      const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('#ex-run')]);
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
      assert.equal(await app(page, (p) => p.project.config.main), 'PROG.COM');
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'binary');
      await popup.close();
      await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning);
    });

    it('shows the disassembly where there is no source, with breakpoints on addresses', async () => {
      // paused somewhere in the loop: the Disassembly tab opens on its own, the current line marked
      await page.waitForFunction(() => document.querySelector('#codemain').dataset.pane === 'disasm');
      assert.ok(await page.locator('#edtabs .edtab.exe.active i:text-is("PROG.COM")').isVisible(), 'the tab is named after the file');
      // (paused in the BIOS: the program's instruction it returns to is marked instead)
      const cur = await page.textContent('#disasmview .dl.cur .tx, #disasmview .dl.ret .tx');
      assert.ok(cur.length > 0, 'the current instruction is marked');
      // The pause can land in the BIOS (CS = F000, the INT 16h handler the loop keeps calling: ~15% of stops), where
      // the program's instructions aren't in the view; and it can land on `inc word` itself, where "stopped there"
      // would already be true before Continue. Step until the program's segment, and off `inc word`.
      const step = async () => {
        const at = await app(page, (p) => (p.machine.cpu.s[1] << 16) | p.machine.cpu.ip);
        await page.keyboard.press('F7');
        await page.waitForFunction((v) => ((window.__pocketasm.machine.cpu.s[1] << 16) | window.__pocketasm.machine.cpu.ip) !== v, at);
      };
      for (let k = 0; k < 50 && (await app(page, (p) => p.machine.cpu.s[1])) !== 0x01a2; k++) await step();
      if (/inc word/.test(await page.textContent('#disasmview .dl.cur .tx'))) await step();
      assert.equal(await app(page, (p) => p.machine.cpu.s[1]), 0x01a2, 'back in the program');
      // a breakpoint on `inc word [n]` (count), then continue: it stops there
      const row = page.locator('#disasmview .dl:has-text("inc word")').first();
      await row.click();
      assert.equal(await app(page, (p) => p.machine.breakpoints.size), 1);
      await page.click('#btn-pause');
      await page.waitForFunction(() => !window.__pocketasm.machine.coreRunning && /inc word/.test(document.querySelector('#disasmview .dl.cur')?.textContent || ''));
      await row.click(); // remove it again
      assert.equal(await app(page, (p) => p.machine.breakpoints.size), 0);
    });

    it('steps over a call without source', async () => {
      // step until the call, then step over it: IP lands right after the call (count returned)
      for (let k = 0; k < 12 && !/^call/.test(await page.textContent('#disasmview .dl.cur .tx')); k++) {
        const ip = await app(page, (p) => p.machine.cpu.ip);
        // over the INT 16h (F7 would step into the BIOS, where the program's return line is marked instead)
        await page.keyboard.press(/^int/.test(await page.textContent('#disasmview .dl.cur .tx')) ? 'F8' : 'F7');
        await page.waitForFunction((v) => window.__pocketasm.machine.cpu.ip !== v, ip);
      }
      assert.match(await page.textContent('#disasmview .dl.cur .tx'), /^call/);
      const ip = await app(page, (p) => p.machine.cpu.ip);
      await page.keyboard.press('F8');
      await page.waitForFunction((v) => window.__pocketasm.machine.cpu.ip === v + 3, ip);
    });

    it('stopped in the BIOS: says where, shows the program\'s code it returns to, and the BIOS code on request', async () => {
      const curText = () => page.textContent('#disasmview .dl.cur .tx');
      for (let k = 0; k < 20 && !/^int 0x16/.test(await curText()); k++) {
        const ip = await app(page, (p) => p.machine.cpu.ip);
        await page.keyboard.press('F7');
        await page.waitForFunction((v) => window.__pocketasm.machine.cpu.ip !== v, ip);
      }
      assert.match(await curText(), /^int 0x16/);
      const ret = (await app(page, (p) => p.machine.cpu.ip)) + 2;
      await page.keyboard.press('F7'); // into the BIOS
      await page.waitForFunction(() => window.__pocketasm.machine.cpu.s[1] === 0xf000);
      await page.waitForSelector('#disasmview .dnote.away');
      const note = await page.textContent('#disasmview .dnote');
      assert.match(note, /In the BIOS \(INT 16h\) at F000:FF16 · called from 01A2:[0-9A-F]{4}, continues at 01A2:/);
      assert.equal(await page.textContent('#disasmview .dl.ret .ad'), `01A2:${ret.toString(16).toUpperCase().padStart(4, '0')}`, 'the return line is marked');
      assert.equal(await page.locator('#disasmview .dl.cur').count(), 0);
      await page.click('#disasmview [data-act=cpu]');
      assert.match(await page.textContent('#disasmview .dl.cur .ad'), /^F000:FF16/, 'the code at CS:IP');
      await page.click('#disasmview [data-act=cpu]');
      assert.ok(await page.locator('#disasmview .dl.ret').isVisible(), 'back to the program');
      await page.keyboard.press('F7'); // IRET: back in the program
      await page.waitForFunction(() => window.__pocketasm.machine.cpu.s[1] === 0x01a2);
      await page.waitForFunction(() => !document.querySelector('#disasmview .dnote') && document.querySelector('#disasmview .dl.cur'));
    });

    it('a batch file as the main file: its programs run in order, one from source with a breakpoint; the status line shows the line (#98)', async () => {
      const page = await openApp(browser, server.url);
      const wait = assemble("org 100h\n mov ah, 9\n mov dx, t\n int 21h\n mov ah, 0\n int 16h\n mov ax, 4C03h\n int 21h\nt db 'key?', 13, 10, '$'").bytes;
      await app(page, `(p) => {
        p.project.write('START.BAT', '@echo off\\r\\nset who=you\\r\\necho hello %who%\\r\\nsrc\\\\hi.asm\\r\\nwait\\r\\nif errorlevel 3 echo three\\r\\nsrc\\\\hi.asm > out.txt\\r\\npause\\r\\ntype out.txt\\r\\n');
        p.project.write('src/hi.asm', "org 100h\\n  mov ah, 2\\n  mov dl, '!'\\n  int 21h\\n  ret\\n");
        p.project.write('WAIT.COM', new Uint8Array(${JSON.stringify([...wait])}));
        p.project.setConfig({ main: 'START.BAT' });
        p.openFile('src/hi.asm'); p.editor.toggleBreakpoint(3);
        p.openFile('START.BAT');
      }`);
      const [popup] = await Promise.all([page.context().waitForEvent('page'), run(page)]);
      // the breakpoint in the program that the batch file starts: its source opens there
      await waitForStop(page, 3);
      assert.equal(await app(page, (p) => p.activePath), 'src/hi.asm');
      assert.match(await page.textContent('#sb-status'), /Paused at .* START\.BAT, line 4/);
      assert.equal(await app(page, (p) => p.machine.output), 'hello you\r\n');
      // a step stays in it, then on to the next program
      await page.keyboard.press('F8');
      await page.waitForFunction(() => window.__pocketasm.editor.current === 4);
      await page.click('#btn-pause');
      await page.waitForFunction(() => /Waiting for a key.*START\.BAT, line 5/.test(document.querySelector('#sb-status').textContent));
      await popup.bringToFront();
      await popup.keyboard.press('x');
      // the program from source again, with its output in a file; then PAUSE
      await waitForStop(page, 3);
      await page.click('#btn-pause');
      await page.waitForFunction(() => /Waiting for a key.*START\.BAT, line 8/.test(document.querySelector('#sb-status').textContent));
      await popup.bringToFront();
      await popup.keyboard.press('x');
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      await page.waitForFunction(() => document.querySelector('#sb-status').textContent === 'Batch file ended');
      assert.equal(await app(page, (p) => p.machine.output), 'hello you\r\n!key?\r\nthree\r\nPress any key to continue . . .\r\n!');
      // an error in a source file it names is shown before anything runs
      await setSource(page, 'org 100h\n  nop\n  bogus\n');
      await app(page, (p) => { p.openFile('START.BAT'); p.runFresh(); });
      await page.waitForFunction(() => /^src\/hi\.asm, line 3: /.test(document.querySelector('#sb-status').textContent));
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });

    it('runs an .EXE that is the main file (settings list programs too)', async () => {
      const exe = bin(`format MZ
entry main:start
segment main
start:  mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        mov ax, 4c09h
        int 21h
segment text
msg     db 'exe without source$'`, { syntax: 'fasm' });
      await writeBin('TOOL.EXE', exe);
      await settings(page, () => page.selectOption('#set-main', 'TOOL.EXE'));
      await run(page);
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.output), 'exe without source');
      assert.equal(await app(page, (p) => p.machine.exitCode), 9);
      assert.match(await page.textContent('#sb-status'), /TOOL\.EXE|ended|exit/i);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  it('phone: the run screen shows the disassembly around CS:IP when there is no source', async () => {
    const page = await openApp(browser, server.url, { width: 390, height: 844 });
    const r = assemble('org 100h\nagain: inc ax\n jmp again', { syntax: 'nasm' });
    await app(page, `(p) => { p.project.write('LOOP.COM', new Uint8Array(${JSON.stringify([...r.bytes])})); p.project.setConfig({ main: 'LOOP.COM' }); }`);
    await page.click('#btn-run');
    await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
    await page.click('#btn-pause');
    await page.waitForFunction(() => !document.getElementById('srcpane').hidden && /01A2:010[01]/.test(document.querySelector('#srcpane .sl.cur')?.textContent || ''));
    assert.match(await page.textContent('#srcpane'), /inc ax/);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  describe('opening programs from anywhere', () => {
    let page;
    before(async () => { page = await openApp(browser, server.url); });
    after(async () => { await page.context().close(); });
    const COM = [...assemble('org 100h\n mov ah, 9\n mov dx, m\n int 21h\n mov ax, 4c00h\n int 21h\nm db "from afar$"', { syntax: 'nasm' }).bytes];

    it('Open URL: a GitHub repository becomes a project, its program the main file', async () => {
      // GitHub is mocked: the tests don't go to the network
      await page.route('https://api.github.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ tree: [{ path: 'GAME.COM', type: 'blob', size: COM.length }, { path: 'README.md', type: 'blob', size: 5 }, { path: '.gitignore', type: 'blob', size: 1 }] }) }));
      await page.route('https://raw.githubusercontent.com/**', (r) => r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' },
        body: r.request().url().endsWith('GAME.COM') ? Buffer.from(COM) : 'hello' }));
      page.once('dialog', (d) => d.accept('https://github.com/someone/afar'));
      await menu(page, 'File', 'Open URL…');
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'afar');
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['GAME.COM', 'README.md', 'pasm.json']);
      assert.equal(await app(page, (p) => p.project.config.main), 'GAME.COM');
      const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('#btn-pause')]);
      await page.waitForFunction(() => window.__pocketasm.machine.output === 'from afar');
      await popup.close();
    });

    it('Open URL: a site that blocks it gets a clear message', async () => {
      await page.route('https://blocked.example/**', (r) => r.abort());
      page.once('dialog', (d) => d.accept('https://blocked.example/prod.zip'));
      await menu(page, 'File', 'Open URL…');
      await page.waitForFunction(() => /use Import/.test(document.getElementById('sb-status').textContent));
      page.errors = page.errors.filter((e) => !/net::ERR_FAILED/.test(e)); // the browser logs the blocked request itself
    });

    it('drag and drop: files dropped on an open project are added to it', async () => {
      await page.evaluate((bytes) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], 'DROP.COM'));
        for (const type of ['dragenter', 'dragover', 'drop']) window.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, COM);
      await page.waitForFunction(() => window.__pocketasm.project.files.has('DROP.COM'));
      assert.ok(await page.locator('#dropzone').isHidden());
      assert.equal(await app(page, (p) => p.project.name), 'afar');
    });

    it('drag and drop on the landing screen: a .zip becomes a new project', async () => {
      await page.click('#btn-home');
      await page.waitForFunction(() => !document.getElementById('landing').hidden);
      const zip = [...makeZip([{ path: 'pack/RUN.EXE', data: new Uint8Array([0x4d, 0x5a]) }, { path: 'pack/notes.txt', data: new TextEncoder().encode('hi') }])];
      await page.evaluate((bytes) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], 'pack.zip'));
        window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, zip);
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'pack');
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['RUN.EXE', 'notes.txt', 'pasm.json'], 'the zip\'s one folder is the project');
      assert.equal(await app(page, (p) => p.project.config.main), 'RUN.EXE');
    });

    it('a .zip made on a Mac: its one folder is the project, so the program finds its files', async () => {
      // prints DATA.TXT
      const com = assemble('org 100h\n  mov ax, 3D00h\n  mov dx, name\n  int 21h\n  jc none\n  mov bx, ax\n  mov ah, 3Fh\n  mov cx, 5\n  mov dx, buf\n  int 21h\n  mov dx, buf\nshow: mov ah, 9\n  int 21h\n  ret\nnone: mov dx, no\n  jmp show\nname db "DATA.TXT", 0\nno db "no file$"\nbuf db "-----$"\n').bytes;
      const hello = new TextEncoder().encode('hello'), junk = new Uint8Array([1]);
      const open = async (name, files) => {
        await page.setInputFiles('#ld-file', [{ name: name + '.zip', mimeType: 'application/zip', buffer: Buffer.from(makeZip(files)) }]);
        await page.waitForFunction((n) => window.__pocketasm.project?.name === n && window.__pocketasm.settled, name);
        await run(page);
        await page.waitForFunction(() => window.__pocketasm.machine.exited);
        await page.waitForFunction(() => /terminated/.test(document.getElementById('sb-status').textContent));
        return { output: await app(page, (p) => p.machine.output), status: await page.textContent('#sb-status') };
      };
      const mac = await open('mac', [{ path: 'My Long Folder/SHOW.COM', data: com }, { path: 'My Long Folder/DATA.TXT', data: hello }, { path: '__MACOSX/My Long Folder/._SHOW.COM', data: junk }, { path: '.DS_Store', data: junk }]);
      assert.deepEqual(await app(page, (p) => p.project.allFiles()), ['DATA.TXT', 'SHOW.COM', 'pasm.json']);
      assert.equal(mac.output, 'hello');
      assert.doesNotMatch(mac.status, /DOS can't see/);
      // a folder that DOS can't see: it runs, and the status line says why it fails
      const long = await open('long', [{ path: 'My Long Folder/SHOW.COM', data: com }, { path: 'My Long Folder/DATA.TXT', data: hello }, { path: 'README.TXT', data: hello }]);
      assert.equal(long.output, 'no file');
      assert.match(long.status, /DOS can't see the folder “My Long Folder”/);
      // only the program's own name is long: it starts in its folder and finds its files
      const name = await open('name', [{ path: 'GAMES/showthefile.com', data: com }, { path: 'GAMES/DATA.TXT', data: hello }, { path: 'README.TXT', data: hello }]);
      assert.equal(name.output, 'hello');
      assert.match(name.status, /DOS can't see “showthefile\.com”/);
    });

    it('share target: files shared to the app (kept by the service worker) become a project', async () => {
      await page.evaluate(async (bytes) => {
        const c = await caches.open('pocketasm-shared');
        await c.put(new URL('shared/SHARED.COM', location.href).href, new Response(new Uint8Array(bytes)));
      }, COM);
      await page.goto(server.url + '?share-target');
      await ready(page);
      await page.waitForFunction(() => window.__pocketasm.project?.name === 'SHARED');
      assert.equal(await app(page, (p) => p.project.config.main), 'SHARED.COM');
      assert.equal(await page.evaluate(() => location.search), '', 'the address is clean again');
      assert.equal(await page.evaluate(async () => (await (await caches.open('pocketasm-shared')).keys()).length), 0, 'the shared files are gone from the cache');
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('game input: Shift/Ctrl/Alt on the on-screen keys, game controllers', () => {
    let page;
    before(async () => {
      // a fake controller: window.__pad.pressed is the list of pressed buttons
      page = await openApp(browser, server.url, { width: 390, height: 844, init: () => {
        window.__pad = { pressed: [], axes: [0, 0] };
        navigator.getGamepads = () => [{ id: 'Fake pad', axes: window.__pad.axes, buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: window.__pad.pressed.includes(i) })) }];
      } });
    });
    after(async () => { await page.context().close(); });
    // stores the shift flags (INT 16h AH=02h) until a key comes, then ends with that key's ASCII as the exit code
    const PROG = `org 100h
again:  mov ah, 2
        int 16h
        mov [flags], al
        mov ah, 1
        int 16h
        jz again
        xor ax, ax
        int 16h
        mov ah, 4ch
        int 21h
flags   db 0`;
    const flags = () => app(page, (p) => p.machine.mem[(p.machine.loadSeg << 4) + p.result.symbols.get('flags').v]);

    it('the on-screen keys have Shift, Ctrl, Alt and right Shift, held while touched', async () => {
      await setSource(page, PROG);
      await page.click('#btn-run');
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
      const hold = (label, down) => page.evaluate(([l, d]) => {
        const b = [...document.querySelectorAll('#pad button')].find((x) => x.textContent.trim() === l);
        b.dispatchEvent(new PointerEvent(d ? 'pointerdown' : 'pointerup', { bubbles: true, cancelable: true }));
      }, [label, down]);
      await hold('Ctrl', true);
      await page.waitForFunction(() => window.__pocketasm.machine.mem[0x417] & 4);
      await hold('Alt', true); await hold('R Shift', true);
      await page.waitForFunction(() => (window.__pocketasm.machine.mem[0x417] & 0x0f) === (4 | 8 | 1));
      await page.waitForTimeout(300); // (shorter is a tap, which holds them for the next key)
      for (const l of ['Ctrl', 'Alt', 'R Shift']) await hold(l, false);
      await page.waitForFunction(() => (window.__pocketasm.machine.mem[0x417] & 0x0f) === 0);
      assert.equal(await page.locator('#pad .p1', { hasText: /^Shift$/ }).count(), 1);
    });

    it('a game controller presses keys: Y is Shift, A is Space (the default mapping)', async () => {
      await page.evaluate(() => { const e = new Event('gamepadconnected'); e.gamepad = navigator.getGamepads()[0]; window.dispatchEvent(e); });
      await page.evaluate(() => { window.__pad.pressed = [3]; }); // Y
      await page.waitForFunction(() => window.__pocketasm.machine.mem[0x417] & 2);
      assert.equal((await flags()) & 2, 2, 'the program saw Shift');
      await page.evaluate(() => { window.__pad.pressed = [0]; }); // A
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.exitCode), 0x20, 'Space');
      await page.evaluate(() => { window.__pad.pressed = []; });
    });

    it('the mapping is a project setting (pasm.json "gamepad", only the changes)', async () => {
      await page.click('#run-back'); // phone: settings are in the header, outside the run screen
      await page.waitForFunction(() => !document.body.classList.contains('runscreen'));
      await settings(page, async () => {
        assert.match(await page.textContent('#set-gamepad'), /Connected: Fake pad/);
        await page.selectOption('#set-gamepad select[data-button=a]', 'KeyZ');
      });
      assert.deepEqual(await app(page, (p) => p.project.config.gamepad), { a: 'KeyZ' });
      await page.click('#btn-run');
      await page.waitForFunction(() => window.__pocketasm.machine.coreRunning);
      await page.evaluate(() => { window.__pad.pressed = [0]; });
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.exitCode), 'z'.charCodeAt(0));
      await page.evaluate(() => { window.__pad.pressed = []; });
      await page.click('#run-back');
      await page.waitForFunction(() => !document.body.classList.contains('runscreen'));
      await settings(page, () => page.selectOption('#set-gamepad select[data-button=a]', 'Space'));
      assert.equal(await app(page, (p) => p.project.config.gamepad), undefined, 'back to the default: nothing saved');
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  it('editor tabs are a strip on the editor (design A): no gap, the active tab has the editor\'s colour', async () => {
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      const page = await openApp(browser, server.url, { width, height });
      await app(page, (p) => { p.project.write('two.inc', 'ret\n'); p.openFile('two.inc'); p.openFile('main.asm'); });
      const m = await page.evaluate(() => {
        const bar = document.querySelector('#codemain > .bar').getBoundingClientRect(), ed = document.getElementById('editor');
        const bg = (el) => getComputedStyle(el).backgroundColor;
        const tabs = [...document.querySelectorAll('#edtabs .edtab')];
        return { gap: Math.round(ed.getBoundingClientRect().top - bar.bottom), active: bg(tabs.find((t) => t.classList.contains('active'))),
          other: bg(tabs.find((t) => !t.classList.contains('active'))), editor: bg(ed), editorTop: getComputedStyle(ed).borderTopWidth };
      });
      assert.equal(m.gap, 0, `${width} px: the editor starts right under the tabs`);
      assert.equal(m.active, m.editor, 'the active tab has the editor\'s colour');
      assert.notEqual(m.other, m.editor, 'the other tabs don\'t');
      assert.equal(m.editorTop, '0px', 'one frame: no line between the active tab and the editor');
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });
});
