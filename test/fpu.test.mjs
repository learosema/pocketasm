// The x87 FPU in the machine (the differential test against Unicorn is fpu_vs_unicorn.test.mjs): the docs' example,
// detection, and the usual loops.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';

const word = (m, r, name) => { const a = (m.loadSeg << 4) + r.symbols.get(name).v; return m.mem[a] | (m.mem[a + 1] << 8); };

describe('FPU', () => {
  it('computes pi * r^2 (the example in assembler.md)', () => {
    const { m, r, res } = run(`org 100h
        fld     qword [radius]
        fmul    st0, st0
        fldpi
        fmulp
        fistp   word [area]
        ret
radius  dq 2.5
area    dw 0`);
    assert.equal(res, 'exit');
    assert.equal(word(m, r, 'area'), 20);
  });

  it('is detected: INT 11h bit 1, and the classic fninit / fnstsw test', () => {
    const { m, r } = run(`org 100h
        int 11h
        mov [equip], ax
        mov word [sw], 5A5Ah
        fninit
        fnstsw [sw]
        fnstcw [cw]
        ret
equip   dw 0
sw      dw 0
cw      dw 0`);
    assert.equal(word(m, r, 'equip') & 2, 2);
    assert.equal(word(m, r, 'sw'), 0);
    assert.equal(word(m, r, 'cw'), 0x037f);
  });

  it('fprem reduces a huge argument in steps (C2 = 1 until it is done)', () => {
    const { m, r, res } = run(`org 100h
        fld     qword [two_pi]
        fld     qword [big]
again:  fprem
        fnstsw  ax
        inc     word [steps]
        sahf
        jp      again
        fstp    qword [rem]
        ret
two_pi  dq 6.283185307179586
big     dq 1e30
rem     dq 0
steps   dw 0`);
    assert.equal(res, 'exit');
    assert.ok(word(m, r, 'steps') > 1, 'more than one step');
    const a = (m.loadSeg << 4) + r.symbols.get('rem').v;
    const v = new DataView(m.mem.buffer, m.mem.byteOffset + a, 8).getFloat64(0, true);
    assert.ok(v >= 0 && v < 6.283185307179586, `${v}`);
  });
});
