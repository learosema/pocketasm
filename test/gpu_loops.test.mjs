// The loop analysis of the GPU spike (tools/gpu-spike/loops.js, #227): which loops have independent iterations.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';
import { analyzeLoop, findLoops } from '../tools/gpu-spike/loops.js';

/** A program that fills the screen again and again with `body` for each pixel DI; analyzes that loop. */
function analyze(body, { data = '', step = 'inc di' } = {}) {
  const { m, r } = run(`org 100h
        mov ax, 13h
        int 10h
        mov ax, 0a000h
        mov es, ax
        fninit
frame:  xor di, di
pixel:  ${body}
        ${step}
        cmp di, 4000
        jb pixel
after:  jmp frame
a dw 0
sum dw 0
bins db 256 dup (0)
${data}`, { budget: 5000 });
  const at = (name) => ((m.cpu.s[1] << 4) + r.symbols.get(name).v) & 0xfffff;
  return analyzeLoop(m, at('pixel'), at('after'));
}

describe('GPU spike: loop analysis', () => {
  it('approves a loop that computes every pixel on its own, with scratch registers and memory', () => {
    const r = analyze(`mov ax, di
        mov bx, 320
        xor dx, dx
        div bx
        imul ax, dx
        mov [a], ax
        add al, byte [a + 1]
        mov [es:di], al`);
    assert.equal(r.verdict, 'independent', JSON.stringify(r));
    assert.ok(r.trips >= 3999 && r.counters.includes('edi'), JSON.stringify(r));
  });
  it('approves one that does it on the FPU, and finds counters in memory', () => {
    const r = analyze(`fild word [a]
        fsqrt
        fistp word [sum]
        mov al, byte [sum]
        mov [es:di], al
        add word [a], 3`);
    assert.equal(r.verdict, 'independent', JSON.stringify(r));
    assert.ok(r.counters.some((c) => c.startsWith('memory')), JSON.stringify(r));
  });
  it('rejects a running total', () => {
    const r = analyze(`mov ax, di
        mul ax
        add [sum], ax
        mov al, byte [sum]
        mov [es:di], al`);
    assert.equal(r.verdict, 'carried', JSON.stringify(r));
  });
  it('rejects a pixel made from the one before', () => {
    const r = analyze(`mov al, [es:di - 1]
        add al, 3
        ror al, 1
        mov [es:di], al`);
    assert.equal(r.verdict, 'carried', JSON.stringify(r));
  });
  it('rejects a value left in a register, and a histogram', () => {
    assert.equal(analyze(`imul bx, bx, 75
        add bx, 74
        mov [es:di], bh`).verdict, 'carried');
    assert.equal(analyze(`mov bx, di
        and bx, 7
        inc byte [bins + bx]
        mov al, [bins + bx]
        mov [es:di], al`).verdict, 'carried');
  });
  it('reports port access', () => {
    assert.equal(analyze(`mov dx, 3c8h
        mov ax, di
        out dx, al
        mov [es:di], al`).verdict, 'io');
  });
  it('leaves the machine as it was, and finds the loop by itself', () => {
    const { m } = run(`org 100h
l:      mov cx, 2000
p:      mov bx, cx
        mov [bx + 2000h], bl
        loop p
        jmp l`, { budget: 100 });
    const loops = findLoops(m, 20000);
    assert.ok(loops.length, 'found');
    const regs = [...m.cpu.r], ip = m.cpu.ip;
    const r = analyzeLoop(m, loops[0].head, loops[0].exit);
    assert.deepEqual([[...m.cpu.r], m.cpu.ip], [regs, ip]);
    assert.ok(['independent', 'short'].includes(r.verdict), JSON.stringify(r));
  });
});
