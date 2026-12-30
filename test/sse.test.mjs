// SSE/SSE2 (core/src/sse.cpp): what the differential test against Unicorn can't check: MXCSR's exception flags, FTZ,
// NaN propagation with two NaNs, unmasked exceptions, alignment, CR0/CR4, fxsave/fxrstor, and the assembler's side.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run, ok } from './helpers.mjs';
import { disasm } from '../js/disasm.js';

const hex = (v) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
const at = (m, r, name) => (m.loadSeg << 4) + r.symbols.get(name).v;
const dword = (m, a) => (m.mem[a] | (m.mem[a + 1] << 8) | (m.mem[a + 2] << 16) | (m.mem[a + 3] << 24)) >>> 0;

/** Runs `body` with xmm0 = a, xmm1 = b (4 dwords each) and MXCSR = mx; returns { x0, mxcsr, m, res }. */
function sse(body, a, b, mx = 0x1f80) {
  const { m, res } = run(`org 100h
  ldmxcsr [vm]
  movups xmm0, [va]
  movups xmm1, [vb]
${body}
  ret
vm dd ${mx}
va dd ${a.join(', ')}
vb dd ${b.join(', ')}`);
  return { m, res, x0: m.sse.xmm[0], x1: m.sse.xmm[1], mxcsr: m.sse.mxcsr };
}
const ONE = 0x3f800000, THREE = 0x40400000, ZERO = 0, MAX = 0x7f7fffff, MIN = 0x00800000, DEN = 0x00000001, INF = 0x7f800000, QNAN = 0x7fc00000;
const flags = (r) => r.mxcsr & 0x3f;

describe('SSE: MXCSR exception flags', () => {
  it('sets precision (1/3), divide by zero, invalid (0/0, inf-inf, sqrt(-1)), overflow and underflow', () => {
    assert.equal(flags(sse('divss xmm0, xmm1', [ONE, 0, 0, 0], [THREE, 0, 0, 0])), 0x20, '1/3: PE');
    const z = sse('divss xmm0, xmm1', [ONE, 0, 0, 0], [ZERO, 0, 0, 0]);
    assert.equal(flags(z), 0x04, '1/0: ZE'); assert.equal(hex(z.x0[0]), hex(INF));
    const nan = sse('divss xmm0, xmm1', [ZERO, 0, 0, 0], [ZERO, 0, 0, 0]);
    assert.equal(flags(nan), 0x01, '0/0: IE'); assert.equal(hex(nan.x0[0]), '0xffc00000', 'the indefinite QNaN');
    assert.equal(flags(sse('subss xmm0, xmm1', [INF, 0, 0, 0], [INF, 0, 0, 0])), 0x01, 'inf - inf: IE');
    assert.equal(flags(sse('sqrtss xmm0, xmm1', [0, 0, 0, 0], [0xbf800000, 0, 0, 0])), 0x01, 'sqrt(-1): IE');
    const o = sse('mulss xmm0, xmm1', [MAX, 0, 0, 0], [0x40000000, 0, 0, 0]);
    assert.equal(flags(o), 0x28, 'max * 2: OE and PE'); assert.equal(hex(o.x0[0]), hex(INF));
    assert.equal(flags(sse('mulss xmm0, xmm1', [MIN, 0, 0, 0], [0x3f000001, 0, 0, 0])), 0x30, 'a tiny inexact result: UE and PE');
    assert.equal(flags(sse('mulss xmm0, xmm1', [MIN, 0, 0, 0], [0x3f000000, 0, 0, 0])), 0x00, 'a tiny exact result (masked): no UE');
    assert.equal(flags(sse('addss xmm0, xmm1', [DEN, 0, 0, 0], [ONE, 0, 0, 0])), 0x22, 'a denormal operand: DE (and PE: 1 + tiny is inexact)');
    assert.equal(flags(sse('addss xmm0, xmm1', [ONE, 0, 0, 0], [ONE, 0, 0, 0])), 0, 'exact: no flags');
    assert.equal(flags(sse('cvtss2si eax, xmm1', [0, 0, 0, 0], [QNAN, 0, 0, 0])), 0x01, 'a NaN to an integer: IE');
    assert.equal(flags(sse('cvtss2si eax, xmm1', [0, 0, 0, 0], [0x3fc00000, 0, 0, 0])), 0x20, '1.5 to an integer: PE');
    assert.equal(flags(sse('comiss xmm0, xmm1', [ONE, 0, 0, 0], [QNAN, 0, 0, 0])), 0x01, 'comiss signals on a QNaN');
    assert.equal(flags(sse('ucomiss xmm0, xmm1', [ONE, 0, 0, 0], [QNAN, 0, 0, 0])), 0x00, 'ucomiss does not');
    assert.equal(flags(sse('cmpltps xmm0, xmm1', [ONE, 0, 0, 0], [QNAN, 0, 0, 0])), 0x01, 'cmpltps signals on a QNaN');
    assert.equal(flags(sse('cmpeqps xmm0, xmm1', [ONE, 0, 0, 0], [QNAN, 0, 0, 0])), 0x00, 'cmpeqps does not');
  });

  it('keeps flags until ldmxcsr clears them (they are sticky)', () => {
    const r = sse('divss xmm0, xmm1\n  movss xmm0, xmm1\n  addss xmm0, xmm0', [ONE, 0, 0, 0], [ZERO, 0, 0, 0]);
    assert.equal(flags(r), 0x04);
  });
});

describe('SSE: rounding, FTZ, DAZ, NaNs', () => {
  it('rounds by MXCSR.RC: 1/3 down, up, toward zero; cvtss2si too', () => {
    const third = (rc) => sse('divss xmm0, xmm1', [ONE, 0, 0, 0], [THREE, 0, 0, 0], 0x1f80 | (rc << 13)).x0[0];
    assert.equal(hex(third(0)), '0x3eaaaaab'); assert.equal(hex(third(1)), '0x3eaaaaaa'); assert.equal(hex(third(2)), '0x3eaaaaab'); assert.equal(hex(third(3)), '0x3eaaaaaa');
    const cvt = (v, rc) => sse('cvtss2si eax, xmm1\n  movd xmm0, eax', [0, 0, 0, 0], [v, 0, 0, 0], 0x1f80 | (rc << 13)).x0[0] | 0;
    assert.deepEqual([0, 1, 2, 3].map((rc) => cvt(0x3fc00000, rc)), [2, 1, 2, 1], '1.5');
    assert.deepEqual([0, 1, 2, 3].map((rc) => cvt(0xbfc00000, rc)), [-2, -2, -1, -1], '-1.5');
    assert.equal(sse('cvttss2si eax, xmm1\n  movd xmm0, eax', [0, 0, 0, 0], [0x3ff00000, 0, 0, 0]).x0[0], 1, 'cvtt truncates (1.875)');
  });

  it('FTZ flushes tiny results to zero (with UE and PE), even exact ones; DAZ reads denormals as zero', () => {
    const t = sse('subss xmm0, xmm1', [0x00c00000, 0, 0, 0], [MIN, 0, 0, 0], 0x9f80);
    assert.equal(hex(t.x0[0]), '0x00000000', '1.5 * 2^-126 - 2^-126 = 2^-127 (a denormal): 0');
    assert.equal(flags(t), 0x30);
    assert.equal(hex(sse('subss xmm0, xmm1', [0x00c00000, 0, 0, 0], [MIN, 0, 0, 0]).x0[0]), '0x00400000', 'without FTZ: the denormal');
    const d = sse('addss xmm0, xmm1', [0x00400000, 0, 0, 0], [MIN, 0, 0, 0], 0x1fc0);
    assert.equal(hex(d.x0[0]), hex(MIN), 'DAZ: the denormal counts as 0'); assert.equal(flags(d), 0, 'and no DE');
  });

  it('returns the first operand when both are NaNs (quieted), the indefinite NaN for an invalid operation', () => {
    const snan1 = 0xff8411f7, snan2 = 0xff959335;
    assert.equal(hex(sse('divss xmm0, xmm1', [snan1, 0, 0, 0], [snan2, 0, 0, 0]).x0[0]), '0xffc411f7');
    assert.equal(hex(sse('addss xmm0, xmm1', [ONE, 0, 0, 0], [0x7f800001, 0, 0, 0]).x0[0]), '0x7fc00001', 'an SNaN source: quieted');
    assert.equal(hex(sse('minss xmm0, xmm1', [QNAN, 0, 0, 0], [ONE, 0, 0, 0]).x0[0]), hex(ONE), 'min with a NaN: the second operand');
    assert.equal(hex(sse('maxss xmm0, xmm1', [0x80000000, 0, 0, 0], [0, 0, 0, 0]).x0[0]), '0x00000000', 'max(-0, +0): the second operand');
  });
});

describe('SSE: exceptions and faults', () => {
  it('stops at an unmasked exception (#XM, vector 19) and leaves the destination unchanged', () => {
    const r = sse('divss xmm0, xmm1', [ONE, 0, 0, 0], [ZERO, 0, 0, 0], 0x1f80 & ~0x200);
    assert.equal(r.res, 'error');
    assert.match(r.m.cpu.error, /SIMD floating-point exception/);
    assert.equal(hex(r.x0[0]), hex(ONE));
    assert.equal(flags(r), 0x04, 'the flag is set');
  });

  it('raises #UD for an unmasked exception with CR4.OSXMMEXCPT clear (a hooked INT 6 sees it)', () => {
    const { m, r, res } = run(`org 100h
  xor ax, ax
  mov es, ax
  mov word [es:6 * 4], handler
  mov [es:6 * 4 + 2], cs
  mov eax, cr4
  and eax, ~400h
  mov cr4, eax
  ldmxcsr [vm]
  movss xmm0, [one]
  xorps xmm1, xmm1
  divss xmm0, xmm1
  ret
handler:
  mov byte [hit], 1
  add sp, 6
  ret
hit db 0
vm dd 1f80h & ~200h
one dd 1.0`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(m.mem[at(m, r, 'hit')], 1);
  });

  it('faults on a 16-byte operand that is not aligned (movaps, addps), but not for movups', () => {
    const src = (ins) => `org 100h
  ${ins} xmm0, [buf + 1]
  ret
align 16
buf: times 32 db 0`;
    for (const ins of ['movaps', 'addps', 'movdqa', 'paddb']) {
      const { m, res } = run(src(ins));
      assert.equal(res, 'error', ins);
      assert.match(m.cpu.error, /aligned to 16 bytes/, ins);
    }
    assert.equal(run(src('movups')).res, 'exit');
    assert.equal(run(src('addss')).res, 'exit', 'scalar: 4 bytes, no alignment');
  });

  it('is enabled at boot (CR4.OSFXSR), and an invalid opcode once a program clears OSFXSR', () => {
    const { m, res } = run(`org 100h
  mov eax, cr4
  and eax, ~200h
  mov cr4, eax
  xorps xmm0, xmm0
  ret`);
    assert.equal(res, 'error');
    assert.match(m.cpu.error, /CR4\.OSFXSR/);
    assert.equal(run('org 100h\n  xorps xmm0, xmm0\n  ret').m.sse.cr4 & 0x600, 0x600);
  });

  it('raises #NM with CR0.TS set (a hooked INT 7 sees it), for MMX too', () => {
    for (const ins of ['addps xmm0, xmm1', 'paddb mm0, mm1', 'fxsave [buf]']) {
      const { m, r, res } = run(`org 100h
  xor ax, ax
  mov es, ax
  mov word [es:7 * 4], handler
  mov [es:7 * 4 + 2], cs
  mov eax, cr0
  or al, 8
  mov cr0, eax
  ${ins}
  ret
handler:
  clts
  inc byte [hit]
  iret
hit db 0
align 16
buf: times 512 db 0`);
      assert.equal(res, 'exit', `${ins}: ${m.cpu.error}`);
      assert.equal(m.mem[at(m, r, 'hit')], 1, ins);
    }
  });
});

describe('SSE: fxsave/fxrstor', () => {
  it('saves the FPU, MMX, MXCSR and the xmm registers in the 512-byte layout and restores them', () => {
    const { m, r, res } = run(`org 100h
  finit
  fld1
  fldpi
  ldmxcsr [vm]
  movups xmm3, [pattern]
  fxsave [area]
  fninit
  xorps xmm3, xmm3
  ldmxcsr [vm2]
  fxrstor [area]
  movups [back], xmm3
  stmxcsr [mx]
  fstp qword [pi]
  ret
vm dd 3f80h
vm2 dd 1f80h
mx dd 0
pi dq 0
pattern dd 11111111h, 22222222h, 33333333h, 44444444h
back dd 0, 0, 0, 0
align 16
area: times 512 db 0`);
    assert.equal(res, 'exit', m.cpu.error);
    const a = at(m, r, 'area');
    assert.equal(m.mem[a] | (m.mem[a + 1] << 8), 0x037f, 'FCW at 0');
    assert.equal((m.mem[a + 3] >> 3) & 7, 6, 'FSW (TOP = 6) at 2');
    assert.equal(m.mem[a + 4], 0xc0, 'the abridged tags at 4: registers 6 and 7 in use');
    assert.equal(dword(m, a + 24), 0x3f80, 'MXCSR at 24');
    assert.equal(dword(m, a + 28), 0xffff, 'MXCSR_MASK at 28');
    assert.equal(m.mem[a + 32 + 9] & 0x7f, 0x40, 'ST0 (pi) at 32: the exponent 4000h');
    assert.equal(dword(m, a + 160 + 3 * 16), 0x11111111, 'xmm3 at 208');
    assert.equal(dword(m, at(m, r, 'back') + 12), 0x44444444, 'xmm3 restored');
    assert.equal(dword(m, at(m, r, 'mx')), 0x3f80, 'MXCSR restored');
    assert.equal(new Float64Array(m.mem.slice(at(m, r, 'pi'), at(m, r, 'pi') + 8).buffer)[0], Math.PI, 'the FPU stack restored');
  });

  it('faults on an area that is not aligned to 16 bytes', () => {
    const { m, res } = run('org 100h\n  fxsave [buf + 8]\n  ret\nalign 16\nbuf: times 600 db 0');
    assert.equal(res, 'error');
    assert.match(m.cpu.error, /not aligned to 16 bytes/);
  });
});

describe('SSE: the assembler and the disassembler', () => {
  it('takes movsd/cmpsd with operands as SSE2, without as the string instructions', () => {
    assert.deepEqual([...ok('movsd').bytes], [0x66, 0xa5]);
    assert.deepEqual([...ok('movsd xmm0, [bx]').bytes], [0xf2, 0x0f, 0x10, 0x07]);
    assert.deepEqual([...ok('cmpsd').bytes], [0x66, 0xa7]);
    assert.deepEqual([...ok('cmpsd xmm1, xmm2, 5').bytes], [0xf2, 0x0f, 0xc2, 0xca, 0x05]);
  });

  it('ignores a data label\'s own size for a 16-byte operand (vec dd 1.0, 2.0, 3.0, 4.0)', () => {
    const r = ok('movaps xmm0, [vec]\nalign 16\nvec dd 1.0, 2.0, 3.0, 4.0');
    assert.deepEqual([...r.bytes.slice(0, 3)], [0x0f, 0x28, 0x06]);
  });

  it('names the compare predicate like nasm (cmpps xmm0, xmm1, 1 is cmpltps)', () => {
    const b = [0x0f, 0xc2, 0xc1, 0x01];
    assert.equal(disasm((i) => b[i]).text, 'cmpltps xmm0,xmm1');
    assert.equal(disasm((i) => [0x0f, 0xc2, 0xc1, 0x09][i]).text, 'cmpps xmm0,xmm1,0x9');
  });

  it('runs a small SSE program: a dot product of two float vectors', () => {
    const { m, r, res } = run(`org 100h
  movaps xmm0, [a]
  mulps xmm0, [b]
  movhlps xmm1, xmm0
  addps xmm0, xmm1
  movaps xmm1, xmm0
  shufps xmm1, xmm1, 1
  addss xmm0, xmm1
  cvtss2si eax, xmm0
  mov [dot], eax
  ret
dot dd 0
align 16
a dd 1.0, 2.0, 3.0, 4.0
b dd 5.0, 6.0, 7.0, 8.0`);
    assert.equal(res, 'exit', m.cpu.error);
    assert.equal(dword(m, at(m, r, 'dot')), 70);
  });
});

describe('MMX in 32-bit code', () => {
  it('runs MMX instructions in a 32-bit code segment (they were rejected there before)', () => {
    const { m, r, res } = run(`org 100h
        cli
        lgdt [gdtr]
        mov eax, cr0
        or al, 1
        mov cr0, eax
        jmp pword 08h:10000h + pm32
bits 32
pm32:   mov ax, 10h
        mov ds, ax
        movq mm0, [10000h + va]
        paddw mm0, mm0
        movq [10000h + vr], mm0
        movups xmm0, [10000h + va]
        addps xmm0, xmm0
        movups [10000h + vs], xmm0
        jmp 18h:back16
bits 16
back16: mov eax, cr0
        and al, 0FEh
        mov cr0, eax
        jmp 1000h:real
real:   mov ax, cs
        mov ds, ax
        mov ss, ax
        mov sp, 0FFFEh
        ret
va      dw 1, 2, 3, 4
        dd 0
vr      dq 0
vs      dd 0, 0, 0, 0
gdt:    dq 0
        dw 0FFFFh, 0, 9A00h, 0CFh
        dw 0FFFFh, 0, 9200h, 0CFh
        dw 0FFFFh, 0, 9A01h, 0
gdt_end:
gdtr:   dw gdt_end - gdt - 1
        dd 10000h + gdt`, { load: { segment: 0x1000 } });
    assert.equal(res, 'exit', m.cpu.error);
    const v = at(m, r, 'vr');
    assert.deepEqual([0, 2, 4, 6].map((k) => m.mem[v + k]), [2, 4, 6, 8]);
  });
});
