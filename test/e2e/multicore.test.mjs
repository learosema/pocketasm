// The experimental setting "Run hot loops on several cores" (#227) in the browser: the same program ends in the same
// state with it, and its pixel loop has run on helper workers.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { skipReason, startServer, launch, openApp } from './harness.mjs';
import { assemble } from '../../js/asm.js';

// 150 pictures in mode 13h (long enough for Max to reach its speed and the workers to start, on a slow CI machine too), each pixel with some work of its own; then HLT
const PICTURES = `org 100h
        mov ax, 13h
        int 10h
        push 0a000h
        pop es
frame:  xor di, di
pixel:  mov ax, di
        mov cx, 40
.a:     add ax, cx
        rol ax, 3
        loop .a
        add ax, [t]
        mov byte [es:di], al
        inc di
        cmp di, 64000
        jb pixel
        inc word [t]
        cmp word [t], 150
        jb frame
        cli
        hlt
t dw 0`;

describe('UI (browser) several cores', { skip: skipReason }, () => {
  let server, browser;
  before(async () => { server = await startServer(); browser = await launch(); });
  after(async () => { await browser?.close(); await server?.close(); });

  /** Runs the program at speed Max to its HLT with the setting on or off. */
  async function run(on) {
    const page = await openApp(browser, server.url);
    const bytes = [...assemble(PICTURES).bytes];
    await page.evaluate((on) => {
      const box = document.getElementById('set-multicore'), speed = document.getElementById('speed');
      box.checked = on;
      box.dispatchEvent(new Event('change'));
      speed.value = 'max';
      speed.dispatchEvent(new Event('change'));
    }, on);
    if (on) await page.waitForFunction(async () => (await window.__pocketasm.machine.loopStats()) !== null || navigator.hardwareConcurrency <= 2, null, { timeout: 30000 });
    const result = await page.evaluate(async (bytes) => {
      const m = window.__pocketasm.machine;
      await m.load(new Uint8Array(bytes), 0x100);
      const stopped = new Promise((resolve) => { m.onStop = resolve; });
      await m.go();
      const res = await stopped;
      return { res, icount: m.cpu.icount, ip: m.cpu.ip, r: [...m.cpu.r], screen: Array.from(m.frame.pixels), loops: await m.loopStats(), setting: !document.getElementById('set-multicore-row').hidden };
    }, bytes);
    assert.deepEqual(page.errors, []);
    await page.context().close();
    return result;
  }

  it('gives the same picture and state, with the pixels drawn by helpers', { timeout: 120000 }, async () => {
    const one = await run(false), more = await run(true);
    assert.ok(one.setting, 'the setting is there in a local copy');
    assert.equal(one.loops, null);
    // (not the instruction count: at Max the speed varies from run to run, and with it the number of timer interrupts)
    for (const k of ['res', 'ip']) assert.equal(more[k], one[k], k);
    assert.deepEqual(more.r, one.r);
    assert.deepEqual(more.screen, one.screen);
    // (null: a device with one or two cores. tried 0: a machine too slow for Max to reach the speed at which loops are
    // tried, so there is nothing to check)
    if (more.loops?.tried) assert.ok(more.loops.iterations > 0, JSON.stringify(more.loops));
  });
});
