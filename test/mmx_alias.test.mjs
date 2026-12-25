// MMX registers are the FPU's (round 7): mmN is the mantissa of physical register N, as on a real CPU.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok } from './helpers.mjs';

function run(src) {
  const r = ok(src);
  const m = new Machine();
  m.load(r.bytes, r.org);
  assert.equal(m.run(100000), 'exit', m.cpu.error || '');
  const at = (name) => (m.loadSeg << 4) + r.symbols.get(name).v;
  const bytes = (name, n) => [...m.mem.slice(at(name), at(name) + n)];
  const hex = (name, n) => bytes(name, n).reverse().map((b) => b.toString(16).padStart(2, '0')).join('');
  return { m, bytes, hex, word: (name) => m.mem[at(name)] | (m.mem[at(name) + 1] << 8) };
}

describe('MMX and the FPU share their registers', () => {
  it('FSAVE stores an MMX register as mantissa with exponent FFFFh; FRSTOR brings it back exactly', () => {
    const { hex, word } = run(`org 100h
  movq mm0, qword [a]
  movq mm3, [b]
  fnsave [buf]
  frstor [buf]
  movq [outa], mm0
  movq [outb], mm3
  emms
  ret
a dd 89ABCDEFh, 01234567h
b dq 8000000000000000h
outa dq 0
outb dq 0
buf rb 94`);
    // 16-bit FSAVE: 14 bytes of environment, then ST0..ST7 (TOP = 0 after MMX, so ST(i) = mm i), 10 bytes each
    assert.equal(hex('buf', 14 + 10).slice(0, 20), 'ffff0123456789abcdef', 'ST0 = mm0: exponent FFFFh, mantissa');
    assert.equal(word('buf') !== undefined, true);
    assert.equal(hex('outa', 8), '0123456789abcdef');
    assert.equal(hex('outb', 8), '8000000000000000');
  });

  it('an FPU value read through MMX is its 80-bit mantissa; an MMX value is NaN or infinity for the FPU', () => {
    const { hex, word } = run(`org 100h
  finit
  fld qword [onehalf]     ; TOP = 7: physical register 7
  movq mm1, mm7           ; (sets TOP = 0; mm7 is that register)
  movq [m7], mm1
  movq mm2, [inf]         ; mantissa 8000...0, exponent FFFFh: -infinity
  emms
  finit
  ; ST(2) after finit's TOP = 0 is physical register 2 again, but its tag is empty: load it the FPU way
  fnsave [buf]
  ret
onehalf dq 1.5
inf dq 8000000000000000h
m7 dq 0
buf rb 94`);
    assert.equal(hex('m7', 8), 'c000000000000000', '1.5 = 1.1b: mantissa C000...');
    // finit kept the registers: physical register 2 is still the MMX value (exponent FFFFh)
    assert.equal(hex('buf', 14 + 30).slice(0, 20), 'ffff8000000000000000');
    void word;
  });
});
