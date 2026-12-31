// The loop finder (#227): a program runs as on one machine, and its heavy independent loops run on helpers, found on
// the way.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { ok } from './helpers.mjs';
import { Machine } from '../js/core/machine.js';
import { LoopPool } from '../js/core/loops/pool.js';
import { LoopRunner } from '../js/core/loops/runner.js';

/** `frames` times: the loop `body` for DI = 0 .. n-1; then HLT. */
const frames = (body, { n = 30000, count = 6, data = '', tail = '' } = {}) => `org 100h
        fninit
frame:  xor di, di
pixel:  ${body}
        inc di
        cmp di, ${n}
        jb pixel
        inc word [t]
        cmp word [t], ${count}
        jb frame
        cli
        hlt
${tail}
t dw 0
x dw 0
total dd 0
${data}
buf db ${n} dup (0)`;

// a pixel with some work of its own, and a loop inside (which alone is too short to be worth anything)
const PIXEL = `mov ax, di
        mov cx, 20
.a:     add ax, cx
        rol ax, 3
        loop .a
        add ax, [t]
        mov byte [buf + di], al`;

const state = (m) => {
  let digest = 0;
  for (let i = 0; i < 0x100000; i++) digest = (Math.imul(digest, 31) + m.mem[i]) | 0;
  return { r: [...m.cpu.r], s: [...m.cpu.s], ip: m.cpu.ip, fl: m.cpu.fl, icount: m.cpu.icount, digest };
};

describe('the loop finder', () => {
  let pool;
  const spawn = () => {
    const w = new Worker(new URL('../js/core/loops/node-helper.js', import.meta.url));
    return { post: (d) => w.postMessage(d), onmessage: (f) => w.on('message', f), terminate: () => w.terminate() };
  };
  before(() => { pool = new LoopPool(spawn, 3, { chunk: 100_000 }); });
  after(() => pool.close());

  /** Runs `src` to its HLT on one machine, and with the runner; they must end alike. */
  async function both(src, options = {}) {
    const r = ok(src);
    const make = () => { const m = new Machine(); m.load(r.bytes, r.org); m.jitEnabled = true; m.ipf = 1e7; return m; };
    const one = make();
    let res = one.run(5e8);
    assert.equal(res, 'halt', one.cpu.error);
    const m = make(), log = [];
    const runner = new LoopRunner(m, pool, { slice: 100_000, atLeast: 200_000, log: (t) => log.push(t), ...options });
    res = 'ok';
    for (let i = 0; res === 'ok' && i < 1000; i++) res = await runner.run(1e6);
    assert.equal(res, 'halt', `${res} ${m.cpu.error} ${log.join('; ')}`);
    assert.deepEqual(state(m), state(one), log.join('; '));
    return { stats: runner.stats, log, m };
  }

  it('finds a pixel loop and runs it on the helpers, frame after frame', async () => {
    const { stats, log } = await both(frames(PIXEL));
    assert.ok(stats.iterations > 30000 * 2, `${JSON.stringify(stats)} ${log.join('; ')}`);
  });
  it('does so with a routine called for every pixel, and with timer interrupts', async () => {
    const { stats, log } = await both(frames('sti\n pusha\n call put\n popa', { tail: `put: ${PIXEL}\n ret` }));
    assert.ok(stats.iterations > 30000 * 2, `${JSON.stringify(stats)} ${log.join('; ')}`);
  });
  it("doesn't give a loop up while the CPU is slow, as Max is at a program's start", async () => {
    const r = ok(frames(PIXEL, { count: 30 }));
    const make = () => { const m = new Machine(); m.load(r.bytes, r.org); m.jitEnabled = true; m.ipf = 100000; return m; };
    const usual = new LoopPool(spawn, 2); // (chunks as large as the app's)
    const m = make(), log = [], runner = new LoopRunner(m, usual, { slice: 100_000, atLeast: 200_000, log: (t) => log.push(t) });
    for (let i = 0; i < 20; i++) assert.equal(await runner.run(1e6), 'ok');
    m.ipf = 1e7; // (the speed has found its level)
    let res = 'ok';
    for (let i = 0; res === 'ok' && i < 1000; i++) res = await runner.run(1e6);
    assert.equal(res, 'halt', `${res} ${m.cpu.error}`);
    await usual.close();
    assert.ok(runner.stats.iterations > 30000 * 3, `${JSON.stringify(runner.stats)} ${log.join('; ')}`);
  });
  it('gives up on a loop that carries a value, once', async () => {
    const { stats, log } = await both(frames('mov ax, di\n mov cx, 20\n.a: add ax, cx\n loop .a\n add word [total], ax\n mov byte [buf + di], al'));
    // (what runs on helpers before the conflict shows is checked like any other, and right)
    assert.ok(stats.iterations < 30000, JSON.stringify(stats));
    assert.equal(log.filter((l) => /reads what/.test(l)).length, 1, log.join('; '));
  });
  it('leaves alone loops that are short, poll a port or wait for the retrace', async () => {
    const { stats, log } = await both(`org 100h
        mov word [t], 0
again:  mov cx, 8
.a:     mov bx, cx
        mov byte [b + bx], cl
        loop .a
        mov dx, 3dah
.w:     in al, dx
        test al, 8
        jz .w
.v:     in al, dx
        test al, 8
        jnz .v
        inc word [t]
        cmp word [t], 30
        jb again
        cli
        hlt
t dw 0
b db 16 dup (0)`);
    assert.equal(stats.iterations, 0, log.join('; '));
    assert.ok(stats.given_up <= 4, log.join('; '));
  });
  it('leaves a loop that waits for the timer to the idle skipping', async () => {
    const { stats, log } = await both(`org 100h
        xor ax, ax
        mov es, ax
        mov bp, 4
again:  mov bx, word [es:46ch]
        add bx, 2
w:      mov ax, word [es:46ch]
        cmp ax, bx
        jb w
        dec bp
        jnz again
        cli
        hlt`);
    assert.equal(stats.iterations, 0, log.join('; '));
  });
  it('gives up on a loop that ends soon after it starts, and finds that the frames around it stand alone', async () => {
    const { stats } = await both(frames('mov byte [buf + di], 1', { n: 2000, count: 200 }));
    assert.ok(stats.iterations < 200, `frames, not pixels: ${JSON.stringify(stats)}`);
  });
});
