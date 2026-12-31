// Read tracking (the worker experiment, #227): which bytes a run wrote, and which it read before writing them. Compiled
// code must record what the interpreter records.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers.mjs';
import { Machine } from '../js/core/machine.js';

const bytesOf = (bits) => { const out = []; for (let i = 0; i < 0x100000; i++) if (bits[i >> 3] & (1 << (i & 7))) out.push(i); return out; };

/** Runs `src` (ends with HLT) with tracking; returns the sets, the label addresses and the statistics. */
function track(src, jit) {
  const r = ok(src), m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = jit;
  m.tracking = true;
  assert.equal(m.run(5e6), 'halt', m.cpu.error);
  const at = (name) => ((m.cpu.s[1] << 4) + r.symbols.get(name).v) & 0xfffff;
  return { read: bytesOf(m.tracked.read), written: bytesOf(m.tracked.written), at, stats: m.jitStats(), m };
}

/** A loop that goes over its accesses often enough to be compiled. */
const loop = (body) => `org 100h
        fninit
        mov cx, 500
l:      ${body}
        dec cx
        jnz l
        cli
        hlt
align 16
in1 dd 1.5, 2.5
in2 dw 7, 9
tmp dd 0, 0, 0, 0
out1 dw 0, 0, 0, 0
total dw 0
buf db 64 dup (3)
dst db 64 dup (0)`;

describe('read tracking', () => {
  const programs = {
    'bytes, words and double words': loop('mov al, byte [buf]\n mov byte [tmp], al\n mov bx, [in2]\n mov [out1], bx\n mov eax, dword [in1]\n mov dword [tmp + 4], eax\n mov dx, word [tmp + 1]'),
    'the FPU': loop('fild word [in2]\n fmul dword [in1]\n fadd qword [tmp + 8]\n fst qword [tmp + 8]\n fistp dword [tmp]\n fld dword [tmp]\n fsqrt\n fstp dword [tmp + 4]'),
    'the stack and strings': loop('pusha\n mov si, buf\n mov di, dst\n mov cx, 16\n rep movsb\n popa\n push word [in2]\n pop word [out1]\n call .f\n jmp .g\n.f: ret\n.g:'),
    'read and written back': loop('add word [total], 1\n inc byte [tmp + 3]\n xchg ax, [out1 + 2]'),
  };
  for (const [name, src] of Object.entries(programs)) {
    it(`compiled code records what the interpreter does: ${name}`, () => {
      const a = track(src, false), b = track(src, true);
      assert.ok(b.stats.compiled > 0 && b.stats.ran > b.m.cpu.icount / 2, JSON.stringify(b.stats));
      assert.deepEqual(b.written, a.written);
      assert.deepEqual(b.read, a.read);
    });
  }
  it('what is written first and read later is not exposed; what is read first is', () => {
    for (const jit of [false, true]) {
      const t = track(loop('mov word [tmp], cx\n mov ax, word [tmp]\n add [total], ax\n mov bl, byte [buf]\n mov [dst], bl'), jit);
      const has = (set, name, n = 0) => set.includes(t.at(name) + n);
      assert.ok(has(t.written, 'tmp') && !has(t.read, 'tmp'), 'the temporary');
      assert.ok(has(t.written, 'total') && has(t.read, 'total') && has(t.read, 'total', 1), 'the running total');
      assert.ok(has(t.read, 'buf') && !has(t.written, 'buf'), 'the input');
      assert.ok(has(t.written, 'dst') && !has(t.read, 'dst'), 'the output');
    }
  });
});
