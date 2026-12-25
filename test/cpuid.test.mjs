// CPUID and how programs detect it (toggling EFLAGS.ID), and MMX next to the FPU (EMMS).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';

const at = (m, r, name) => (m.loadSeg << 4) + r.symbols.get(name).v;
const dword = (m, r, name, i = 0) => { const a = at(m, r, name) + 4 * i; return (m.mem[a] | (m.mem[a + 1] << 8) | (m.mem[a + 2] << 16) | (m.mem[a + 3] << 24)) >>> 0; };

describe('CPUID', () => {
  it('is detected by toggling EFLAGS.ID, and reports a Pentium M with FPU, TSC, CX8, CMOV, CLFSH, MMX, FXSR, SSE and SSE2', () => {
    const { m, r, res } = run(`org 100h
  pushfd
  pop eax
  mov ecx, eax
  xor eax, 200000h
  push eax
  popfd
  pushfd
  pop eax
  xor eax, ecx
  mov [toggled], eax
  xor eax, eax
  cpuid
  mov dword [vendor], ebx
  mov dword [vendor + 4], edx
  mov dword [vendor + 8], ecx
  mov [maxleaf], eax
  mov eax, 1
  cpuid
  mov [sig], eax
  mov [features], edx
  ret
toggled dd 0
maxleaf dd 0
sig dd 0
features dd 0
vendor db 12 dup (0)`);
    assert.equal(res, 'exit');
    assert.equal(dword(m, r, 'toggled'), 0x200000, 'the ID flag can be changed: CPUID exists');
    assert.equal(dword(m, r, 'maxleaf'), 1);
    const v = String.fromCharCode(...m.mem.slice(at(m, r, 'vendor'), at(m, r, 'vendor') + 12));
    assert.equal(v, 'PocketASMx86');
    assert.equal((dword(m, r, 'sig') >> 8) & 15, 6, 'family 6 (Pentium M)');
    const f = dword(m, r, 'features');
    for (const [bit, name] of [[0, 'FPU'], [4, 'TSC'], [8, 'CX8'], [15, 'CMOV'], [19, 'CLFSH'], [23, 'MMX'], [24, 'FXSR'], [25, 'SSE'], [26, 'SSE2']]) assert.ok(f & (1 << bit), name);
  });

  it('MMX code marks the FPU registers in use; EMMS frees them for FPU code', () => {
    const { m, res } = run(`org 100h
  pxor mm0, mm0
  int3
  emms
  fld1
  ret`, { budget: 1000 });
    assert.equal(res, 'breakpoint');
    assert.equal(m.fpu.empty.filter(Boolean).length, 0, 'after MMX: all registers valid');
    m.run(1000);
    assert.equal(m.fpu.st[0], 1);
    assert.equal(m.fpu.empty.filter(Boolean).length, 7, 'after EMMS and fld1: one register in use');
  });
});
