// Browser tests for the UI (headless Chromium via playwright-core). Run with `npm run test:e2e`.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skipReason, startServer, launch, openApp, setSource, app, waitForStop } from './harness.mjs';
import { EXAMPLES } from '../../js/examples.js';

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
        await page.click('#btn-run');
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
        await page.click('#btn-run');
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
        const c = document.querySelector('#screen'), d = c.getContext('2d').getImageData(x0, y0, w, h).data, rows = [];
        for (let y = 0; y < h; y++) { let s = ''; for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; s += d[i] | d[i + 1] | d[i + 2] ? '#' : '.'; } rows.push(s); }
        return rows;
      }, [x0, y0, w, h]);
      const runAndWait = async (src) => {
        await setSource(page, src);
        await page.click('#btn-run');
        await page.waitForFunction(() => window.__pocketasm.machine.cpu.waiting);
        await page.waitForTimeout(100);
      };

      it('draws text mode pixel-exact with the VGA font in 9-dot cells (720x400)', async () => {
        await runAndWait('org 100h\n  push 0B800h\n  pop es\n  mov word [es:0], 0FC4h\n  mov word [es:2], 0FC4h\n  mov word [es:4], 0F41h\n  xor ax, ax\n  int 16h\n');
        assert.deepEqual(await page.evaluate(() => [document.querySelector('#screen').width, document.querySelector('#screen').height]), [720, 400]);
        // the horizontal line (C4h) runs through both cells without a gap, including the 9th column
        const line = await cell(0, 0, 18, 16);
        assert.ok(line.includes('##################'), line.join('\n'));
        // 'A' (VGA 8x16): row 2 = 10h, row 7 = FEh; the 9th column stays blank
        const a = await cell(18, 0, 9, 16);
        assert.equal(a[2], '...#.....');
        assert.equal(a[7], '#######..');
        // shown below 2x (720 canvas pixels in a ~600 px wide box): scaled smoothly, so no pixel columns get dropped
        assert.ok(await page.evaluate(() => { const c = document.querySelector('#screen'); return c.clientWidth < 1440 && c.classList.contains('smooth'); }));
      });

      it('shows a glyph the program redefines with INT 10h AX=1100h', async () => {
        await runAndWait('org 100h\n  push 0B800h\n  pop es\n  mov word [es:0], 0F41h\n  push cs\n  pop es\n  mov ax, 1100h\n  mov bp, solid\n  mov cx, 1\n  mov dx, 41h\n  mov bx, 1000h\n  int 10h\n  xor ax, ax\n  int 16h\nsolid db 16 dup (0FFh)\n');
        assert.deepEqual(await cell(0, 0, 8, 16), Array(16).fill('########'));
      });

      it('shows INT 21h text in mode 13h', async () => {
        await runAndWait("org 100h\n  mov ax, 13h\n  int 10h\n  mov ah, 9\n  mov dx, msg\n  int 21h\n  xor ax, ax\n  int 16h\nmsg db 'A$'\n");
        assert.deepEqual(await page.evaluate(() => [document.querySelector('#screen').width, document.querySelector('#screen').height]), [320, 200]);
        // 'A' in the 8x8 font: 30h 78h CCh CCh FCh CCh CCh 00h
        assert.deepEqual(await cell(0, 0, 8, 8), ['..##....', '.####...', '##..##..', '##..##..', '######..', '##..##..', '##..##..', '........']);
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

      it('sends the PC speaker samples to the audio worklet while the melody plays', async () => {
        await setSource(page, EXAMPLES.find((e) => e.id === 'music').code);
        await page.click('#btn-run');
        await page.waitForFunction(() => window.__pocketasm.machine.audioSent > 4800, null, { timeout: 5000 });
        assert.equal(await app(page, (p) => p.machine.audioCtx?.state), 'running');
        // the melody has short gaps between the notes: the audio stream must keep playing through them
        const before = (await page.evaluate(() => window.__pocketasm.machine.audioStats())).underruns;
        await page.waitForTimeout(3000);
        const after = (await page.evaluate(() => window.__pocketasm.machine.audioStats())).underruns;
        assert.ok(after - before <= 1, `${after - before} audio underruns in 3 s`);
        await page.click('#btn-pause');
      });
    });

    describe('help', () => {
      it('opens the contents with the ? button and follows links', async () => {
        await page.click('#btn-help');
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
        assert.match(await page.locator('#panel-run .bar:not(.io)').ariaSnapshot(), /button "(Continue|Pause)"/);
        assert.match(await page.locator('#panel-run .bar:not(.io)').ariaSnapshot(), /button "Restart"/);
      });
    });

    describe('snippets and templates', () => {
      it('shows and inserts the snippets in FASM syntax in FASM mode (macro parameters named, comments kept)', async () => {
        page.once('dialog', (d) => d.dismiss()); // don't convert the current program
        await page.selectOption('#syntax', 'fasm');
        await page.click('[data-tab=snippets]');
        await page.fill('#snipsearch', 'setdac');
        await page.waitForFunction(() => /macro setdac index, r, g, b/.test(document.querySelector('#sniplist').textContent));
        await setSource(page, '');
        await page.click('#sniplist li:has-text("setdac")');
        const code = await app(page, (p) => p.editor.value);
        assert.match(code, /macro setdac index, r, g, b \{\s*; index, r, g, b/);
        assert.doesNotMatch(code, /%macro|%1/);
        await page.selectOption('#syntax', 'nasm'); // (no question when switching to NASM)
        await page.evaluate(() => { const i = document.querySelector('#snipsearch'); i.value = ''; i.dispatchEvent(new Event('input')); });
      });

      const insertSkeleton = async () => {
        await page.click('[data-tab=snippets]');
        await page.locator('#sniplist li', { hasText: 'COM program skeleton' }).click();
        return app(page, (p) => p.editor.value);
      };

      it('inserts the COM skeleton without a second org into existing code', async () => {
        await setSource(page, 'org 100h\n        nop\n');
        const text = await insertSkeleton();
        assert.equal((text.match(/^\s*org\b/gm) || []).length, 1, text);
      });

      it('inserts the full COM skeleton, ending with ret, into an empty editor', async () => {
        await setSource(page, '');
        const text = await insertSkeleton();
        assert.match(text, /org 100h/);
        assert.match(text, /\bret\b/);
        assert.doesNotMatch(text, /4C00h/i);
      });

      it('starts a new program that ends with ret', async () => {
        page.once('dialog', (d) => d.accept());
        await page.click('#btn-new');
        const text = await app(page, (p) => p.editor.value);
        assert.match(text, /\bret\b/);
        assert.doesNotMatch(text, /4C00h/i);
      });
    });

    it('restores the source after a reload (soft save)', async () => {
      await setSource(page, 'org 100h\n; soft save marker\n        ret\n');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.reload();
      await page.waitForFunction(() => window.__pocketasm);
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
      await page.click('#btn-run');
      await waitForStop(page, 3);
      assert.ok(await page.locator('#srcpane').isVisible());
      assert.match(await page.locator('#srcpane .sl.cur').innerText(), /inc\s+ax/);
    });

    it('opens a file through the file input', async () => {
      await page.click('[data-tab=code]');
      const file = join(dir, 'upload.asm');
      writeFileSync(file, 'org 100h\n; uploaded file\n        ret\n');
      page.once('dialog', (d) => d.accept());
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btn-open')]);
      await chooser.setFiles(file);
      await page.waitForFunction(() => /uploaded file/.test(window.__pocketasm.editor.value));
      assert.equal(await page.inputValue('#filename'), 'upload.asm');
    });

    it('saves by downloading the source', async () => {
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btn-save')]);
      const out = join(dir, 'downloaded.asm');
      await dl.saveAs(out);
      assert.equal(dl.suggestedFilename(), 'upload.asm');
      assert.match(readFileSync(out, 'utf8'), /uploaded file/);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });

  describe('File System Access API (mocked pickers)', () => {
    let page;
    before(async () => {
      page = await openApp(browser, server.url);
      await page.evaluate(() => {
        window.__written = [];
        const handle = (name, text) => ({
          name, kind: 'file',
          getFile: async () => new File([text], name),
          queryPermission: async () => 'granted',
          createWritable: async () => ({ write: async (t) => window.__written.push([name, t]), close: async () => {} }),
        });
        window.showOpenFilePicker = async () => [handle('disk.asm', 'org 100h\n; from disk\n ret\n')];
        window.showSaveFilePicker = async () => handle('saved-as.asm', '');
      });
      page.once('dialog', (d) => d.accept());
      await page.click('#btn-open');
      await page.waitForFunction(() => /from disk/.test(window.__pocketasm.editor.value));
    });
    after(async () => { await page.context().close(); });

    const written = () => page.evaluate(() => window.__written);

    it('writes back to the opened file with Ctrl+S', async () => {
      await setSource(page, 'org 100h\n; edited\n ret\n');
      await page.keyboard.press('Control+s');
      await page.waitForFunction(() => window.__written.length === 1);
      const [[name, text]] = await written();
      assert.equal(name, 'disk.asm');
      assert.match(text, /edited/);
    });

    it('saves as a new file with Ctrl+Shift+S', async () => {
      await page.keyboard.press('Control+Shift+S');
      await page.waitForFunction(() => window.__written.length === 2);
      assert.equal((await written())[1][0], 'saved-as.asm');
      assert.equal(await page.inputValue('#filename'), 'saved-as.asm');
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
      await page.dispatchEvent('#midiout', 'pointerdown');
      await page.waitForFunction(() => document.querySelectorAll('#midiout option').length === 3);
      assert.equal(await page.locator('#midiin option').count(), 2);
    });

    it('sends complete MIDI messages with timestamps to the chosen device', async () => {
      await page.selectOption('#midiout', 'dev:out1');
      assert.equal(await app(page, (p) => p.machine.midiMode), 'external');
      assert.equal(await page.evaluate(() => localStorage.getItem('pocketasm.midiout')), 'dev:out1');
      await setSource(page, EXAMPLES.find((e) => e.id === 'midi').code);
      await page.click('#btn-run');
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
      await page.dispatchEvent('#midiin', 'pointerdown');
      await page.selectOption('#midiin', 'dev:in1');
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
      await page.click('#btn-run');
      await page.waitForFunction(() => window.__midiInput.onmidimessage && window.__pocketasm.machine.coreRunning);
      await page.waitForTimeout(200); // the program is polling the MPU-401 now
      await page.evaluate(() => window.__midiInput.onmidimessage({ data: new Uint8Array([0x99]) }));
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
      assert.equal(await app(page, (p) => p.machine.cpu.r[3] & 0xff), 0x99);
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });
  describe('DOS files, standard input and the command line', () => {
    let page;
    before(async () => {
      page = await openApp(browser, server.url, {
        init: () => {
          // "mount folder" picks a folder of the origin private file system (a real FileSystemDirectoryHandle)
          window.showDirectoryPicker = async () => {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('mnt', { create: true });
            const put = async (name, text) => { const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(text); await w.close(); };
            await put('README.TXT', 'from the host');
            await put('A long file name.txt', 'not visible to DOS');
            return dir;
          };
        },
      });
    });
    after(async () => { await page.context().close(); });

    const runProgram = async (src) => {
      await setSource(page, src);
      await page.click('#btn-run');
      await page.waitForFunction(() => window.__pocketasm.machine.exited);
    };

    it('uploads a file to C: and previews it', async () => {
      await page.click('[data-tab=files]');
      await page.setInputFiles('#fs-file', [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from the upload') }]);
      await page.waitForFunction(() => /NOTES\.TXT/.test(document.querySelector('#fs-list').textContent));
      await page.click('#fs-list button:has-text("NOTES.TXT")');
      await page.waitForFunction(() => /hello from the upload/.test(document.querySelector('#fs-preview').textContent));
    });

    it('lets a program read uploaded files and write new ones, and shows them', async () => {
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
      await page.click('[data-tab=files]');
      await page.waitForFunction(() => /COPY\.TXT/.test(document.querySelector('#fs-list').textContent));
    });

    it('keeps drive C: after a reload', async () => {
      await page.waitForTimeout(800); // saved in the background
      await page.reload();
      await page.waitForFunction(() => window.__pocketasm);
      await page.click('[data-tab=files]');
      await page.waitForFunction(() => /COPY\.TXT/.test(document.querySelector('#fs-list').textContent));
    });

    it('passes the standard input box and the command line to the program', async () => {
      await page.click('[data-tab=run]');
      await page.fill('#cmdline', 'hello args');
      await page.evaluate(() => { document.querySelector('#stdinbox').open = true; });
      await page.fill('#stdin', 'piped text');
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
      assert.ok(await page.locator('#console').isVisible(), 'the console shows standard output in text mode too');
      await page.fill('#stdin', '');
      await page.fill('#cmdline', '');
    });

    it('mounts a folder as D: (8.3 names only) and writes changes back', async () => {
      await page.click('[data-tab=files]');
      await page.click('#fs-mount');
      await page.waitForFunction(() => document.querySelector('#fs-drive').value === 'D' && /README\.TXT/.test(document.querySelector('#fs-list').textContent));
      assert.match(await page.textContent('#status'), /1 entries without a DOS 8\.3 name/);
      await runProgram(`org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, fname
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, 5
  mov dx, text
  int 21h
  mov ah, 3Eh
  int 21h
  ret
fname db 'D:\\RESULT.TXT', 0
text db 'saved'`);
      const onHost = () => page.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mnt');
        try { return await (await (await dir.getFileHandle('RESULT.TXT')).getFile()).text(); } catch { return null; }
      });
      // the file appears (empty) when it's created, and gets its content when the write is closed
      let text = null;
      for (let i = 0; i < 30 && text !== 'saved'; i++) { await page.waitForTimeout(100); text = await onHost(); }
      assert.equal(text, 'saved');
    });

    it('logs no page errors', () => assert.deepEqual(page.errors, []));
  });
});
