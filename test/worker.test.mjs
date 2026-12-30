// The emulator worker's messages, run in this process: the worker module's globals (postMessage, onmessage) are faked.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers.mjs';

const posted = [];
globalThis.postMessage = (msg) => posted.push({ t: performance.now(), msg });
globalThis.onmessage = null; // (the module sets it)
await import('../js/core/worker.js');
const send = (msg) => globalThis.onmessage({ data: msg });
// (Windows' timers are up to 15 ms late, too coarse for these tests: short waits look at the clock)
const sleep = (ms) => new Promise((resolve) => {
  if (ms > 50) { setTimeout(resolve, ms); return; }
  const end = performance.now() + ms, look = () => (performance.now() >= end ? resolve() : setImmediate(look));
  look();
});
const snaps = (from = 0) => posted.slice(from).filter((p) => p.msg.type === 'snap');

// mode 13h, a frame counter in the first pixel at every vertical retrace
const RETRACE_COUNTER = 'org 100h\n  mov ax, 13h\n  int 10h\n  push 0A000h\n  pop es\n  mov dx, 3DAh\nnext:\n.a: in al, dx\n  test al, 8\n  jnz .a\n.b: in al, dx\n  test al, 8\n  jz .b\n  inc bl\n  mov [es:0], bl\n  jmp next\n';

describe('worker: snapshots for the display', () => {
  before(async () => {
    send({ cmd: 'load', bytes: ok(RETRACE_COUNTER).bytes, org: 0x100 });
    send({ cmd: 'speed', ipf: 20000, frameDiv: 1 });
    send({ cmd: 'go' });
    await sleep(300);
  });
  after(() => send({ cmd: 'pause' }));

  it('sends a picture for each display refresh that asks, a fresh frame each time', async () => {
    await sleep(150); // (requests from before don't count)
    const from = posted.length, shown = [];
    for (let i = 0; i < 60; i++) {
      send({ cmd: 'frame' });
      await sleep(1000 / 60);
      const s = snaps(from).at(-1);
      shown.push(s ? s.msg.snap.frame.pixels[0] : -1);
    }
    let repeats = 0, skips = 0;
    for (let i = 1; i < shown.length; i++) { const d = (shown[i] - shown[i - 1] + 256) & 255; if (!d) repeats++; if (d > 2) skips++; }
    // 70 Hz shown at 60 Hz: each refresh moves on by 1 or 2 frames (an idle test runner can still be late now and then)
    assert.ok(repeats <= 6 && skips <= 6, `${repeats} repeats, ${skips} skips in 60 refreshes: ${shown.join(' ')}`);
    assert.ok(snaps(from).length >= 50 && snaps(from).length <= 70, `${snaps(from).length} snapshots for 60 requests`);
  });

  it('keeps sending snapshots by the clock when nobody asks (a hidden tab)', async () => {
    await sleep(150);
    const from = posted.length;
    await sleep(500);
    const n = snaps(from).length;
    assert.ok(n >= 15 && n <= 40, `${n} snapshots in 500 ms`);
  });

  it('leaves out requests that come too close together (a fast display)', async () => {
    await sleep(150);
    const from = posted.length;
    for (let i = 0; i < 100; i++) { send({ cmd: 'frame' }); await sleep(2); }
    const n = snaps(from).length; // ~100 × 2–3 ms: at most one every 8 ms
    assert.ok(n <= 40, `${n} snapshots for 100 requests`);
  });
});

describe('worker: a program renames a folder', () => {
  const load = (files, dirs) => send({ cmd: 'setDrives', letters: { C: { dirs, files: Object.entries(files).map(([path, text]) => ({ path, data: new TextEncoder().encode(text), mtime: 1 })) } } });
  const reply = async (msg, id) => { send({ ...msg, id }); for (;;) { const r = posted.find((p) => p.msg.type === 'reply' && p.msg.id === id); if (r) return r.msg; await sleep(5); } };
  const text = (c) => ({ ...c, ...(c.data ? { data: new TextDecoder().decode(c.data) } : {}) });

  it('reports it as a rename, after the changes before it; a saved state has the files', async () => {
    load({ 'OLD\\A.TXT': 'a' }, ['OLD']);
    const from = posted.length;
    await reply({ cmd: 'load', org: 0x100, bytes: ok(`org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, file
  int 21h
  mov ah, 56h
  mov dx, old
  mov di, new
  int 21h
  mov ah, 0
  int 16h
  ret
file db 'OLD\\B.TXT', 0
old db 'OLD', 0
new db 'NEW', 0`).bytes }, 'load');
    send({ cmd: 'go' });
    await sleep(200);
    const state = (await reply({ cmd: 'saveState' }, 'save')).result;
    send({ cmd: 'pause' });
    const changes = posted.slice(from).filter((p) => p.msg.type === 'fs').flatMap((p) => p.msg.changes.map(text));
    assert.deepEqual(changes.slice(0, 2), [{ letter: 'C', path: 'OLD\\B.TXT', data: '' }, { letter: 'C', path: 'NEW', from: 'OLD' }]);
    // loaded into the project as it was before
    load({ 'OLD\\A.TXT': 'a' }, ['OLD']);
    const at = posted.length;
    assert.equal((await reply({ cmd: 'loadState', state }, 'restore')).error, null);
    const now = new Map(posted.slice(at).filter((p) => p.msg.type === 'fs').flatMap((p) => p.msg.changes.map((c) => [c.path, text(c)])));
    assert.ok(now.get('OLD').deleted && now.get('NEW').dir);
    assert.equal(now.get('NEW\\A.TXT').data, 'a');
    assert.equal(now.get('NEW\\B.TXT').data, '');
  });
});
