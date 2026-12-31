// A loop on several machines (#227): whether it runs in parallel or is refused, the machine ends exactly as one does.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { ok } from './helpers.mjs';
import { Machine } from '../js/core/machine.js';
import { LoopPool } from '../js/core/loops/pool.js';

const N = 20000;

/** `body` for DI = 0 .. N-1 between `pixel:` and `after:`, then HLT. */
const program = (body, { init = '', data = '', tail = '' } = {}) => `org 100h
        fninit
        ${init}
        xor di, di
pixel:  ${body}
        inc di
        cmp di, ${N}
        jb pixel
after:  cli
        hlt
${tail}
align 8
x dw 0
total dd 0
k dd 0.37
bins db 256 dup (0)
${data}
buf db ${N} dup (0)`;

const RARE = (op) => `mov ax, di
        mov byte [buf + di], al
        test di, 8191
        jnz .s
        pusha
        ${op}
        popa
.s:     nop`;

// loops whose iterations stand alone
const PARALLEL = {
  'temporaries left in registers': program('mov ax, di\n imul ax, ax\n mov bx, ax\n shr bx, 3\n xor al, bl\n mov byte [buf + di], al'),
  'the FPU, with temporaries in memory': program(`mov word [x], di
        fild word [x]
        fmul dword [k]
        fsqrt
        fistp word [x]
        mov al, byte [x]
        mov byte [buf + di], al`),
  'a call, an inner loop and the stack': program(`pusha
        mov ax, di
        mov cx, 5
.a:     add ax, cx
        loop .a
        call put
        popa`, { tail: 'put: mov byte [buf + di], al\n ret' }),
  'a counter in memory': program('mov ax, [x]\n mov byte [buf + di], ah\n add word [x], 3'),
  'a BIOS call now and then': program(RARE('int 12h')),
  'a port now and then': program(RARE('in al, 61h')),
  // (BX holds the pixel before's value at the head; it's moved to AX and AH, AL, which are overwritten unread)
  'leftovers passed from register to register': program(`mov ax, di
        xchg ax, bx
        xchg al, ch
        mov dx, ax
        mov ax, di
        mov bx, ax
        mov cx, ax
        mov dx, ax
        mov byte [buf + di], bl`),
  'timer interrupts meanwhile': program('mov ax, di\n imul ax, ax\n mov byte [buf + di], ah\n mov cx, 30\n.a: loop .a', { init: 'sti' }),
};

// loops that must not run in parallel
const REFUSED = {
  'a running total': [program('mov ax, di\n add word [total], ax\n mov byte [buf + di], al'), /reads what an earlier/],
  'a pixel made from the one before': [program('mov al, byte [buf + di - 1]\n add al, 3\n mov byte [buf + di], al'), /reads what an earlier/],
  'a histogram': [program('mov bx, di\n and bx, 255\n inc byte [bins + bx]\n mov al, byte [bins + bx]\n mov byte [buf + di], al'), /reads what an earlier/],
  'one late iteration that reads an early one': [program(`mov byte [buf + di], 7
        cmp di, 15000
        jne .s
        mov al, byte [buf + 100]
        mov byte [total], al
.s:     nop`), /reads what an earlier/],
  'a value passed on through two registers': [program('mov ax, bx\n xchg ax, cx\n mov byte [buf + di], cl\n mov bx, di'), /register or flag/],
  'a value left in a register': [program('imul bx, bx, 75\n add bx, 74\n mov byte [buf + di], bh'), /register or flag/],
  'a carry from one iteration to the next': [program('adc al, 100\n mov byte [buf + di], al', { init: 'mov al, 0\n stc' }), /register or flag/],
  'a register that only some iterations set, read after the loop': [program(`test di, 4095
        jnz .s
        mov dx, di
.s:     mov byte [buf + di], 1`), /register or flag/],
  'a total on the FPU stack': [program('fld1\n faddp st1, st0\n mov byte [buf + di], 1', { init: 'fldz' }), /FPU/],
  'code that writes itself, behind STI': [program('sti\n mov ax, di\n mov byte [.p + 1], al\n.p: mov bl, 0\n mov byte [buf + di], bl'), /own code|reads what|register/],
  'code that the pixel before patched': [program('mov al, 0\n.p equ $ - 1\n mov byte [buf + di], al\n mov byte [.p], al\n inc byte [.p]'), /own code|reads what|register|did not come/],
  'code that writes itself': [program('mov ax, di\n mov byte [.p + 1], al\n.p: mov bl, 0\n mov byte [buf + di], bl'), /own code|reads what|register/],
  'a BIOS call every time': [program('pusha\n int 12h\n popa\n mov byte [buf + di], 1'), /stops too often/],
};

const state = (m) => {
  let digest = 0;
  for (let i = 0; i < 0x100000; i++) digest = (Math.imul(digest, 31) + m.mem[i]) | 0;
  return { r: [...m.cpu.r], s: [...m.cpu.s], ip: m.cpu.ip, fl: m.cpu.fl, icount: m.cpu.icount, digest };
};

describe('a loop on several machines', () => {
  let pool;
  before(() => {
    pool = new LoopPool(() => {
      const w = new Worker(new URL('../js/core/loops/node-helper.js', import.meta.url));
      return { post: (d) => w.postMessage(d), onmessage: (f) => w.on('message', f), terminate: () => w.terminate() };
    }, 4, { chunk: 20000 });
  });
  after(() => pool.close());

  /** Runs `src` on one machine and with the pool; both to the HLT. */
  async function both(src) {
    const r = ok(src);
    const make = () => { const m = new Machine(); m.load(r.bytes, r.org); m.jitEnabled = true; m.ipf = 1e7; return m; };
    const one = make();
    assert.equal(one.run(1e8), 'halt', one.cpu.error);
    const m = make(), result = await pool.run(m, { cs: m.cpu.s[1], head: r.symbols.get('pixel').v, exit: r.symbols.get('after').v });
    assert.equal(m.run(1e8), 'halt', `${m.cpu.error} ${JSON.stringify(result)}`);
    assert.deepEqual(state(m), state(one), JSON.stringify(result));
    return result;
  }

  for (const [name, src] of Object.entries(PARALLEL)) {
    it(`runs on the helpers: ${name}`, async () => {
      const r = await both(src);
      assert.equal(r.status, 'done', JSON.stringify(r));
      // (a chunk that stops is finished on the real machine)
      assert.ok(r.iterations > N * (/now and then/.test(name) ? 0.4 : 0.8), `most of it on the helpers: ${JSON.stringify(r)}`);
    });
  }
  for (const [name, [src, why]] of Object.entries(REFUSED)) {
    it(`refuses, and ends the same: ${name}`, async () => {
      const r = await both(src);
      assert.equal(r.status, 'rejected', JSON.stringify(r));
      assert.match(r.reason, why);
    });
  }
});
