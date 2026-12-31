// Differential test of MMX (core/src/mmx.cpp) and cmpxchg8b against Unicorn: each case loads two 64-bit values into
// mm0/mm1, runs an instruction and stores mm0 (and what else it changes) into memory; the bytes must be equal.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';

const PYTHON = process.env.PYTHON || 'python3';
const hasUnicorn = spawnSync(PYTHON, ['-c', 'import unicorn'], { stdio: 'ignore' }).status === 0;

let rs = 0x9e3779b9;
const rnd32 = () => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs; };
const EDGE = ['0x0000000000000000', '0xffffffffffffffff', '0x7fff80007fff8000', '0x8000800080008000', '0x0001000200030004', '0x7f80ff017f80ff01', '0x00ff00ff00ff00ff'];
const rq = () => (rnd32() % 3 === 0 ? EDGE[rnd32() % EDGE.length] : '0x' + rnd32().toString(16).padStart(8, '0') + rnd32().toString(16).padStart(8, '0'));
const cases = [];
function add(name, body, a = rq(), b = rq()) {
  const src = `org 100h
  movq mm0, [va]
  movq mm1, [vb]
${body}
  movq [r0], mm0
  movq [r1], mm1
  mov dword [rx], eax
  mov dword [rx + 4], edx
done:
  ret
va dq ${a}
vb dq ${b}
r0 dq 0
r1 dq 0
rx dq 0
`;
  const r = assemble(src);
  if (r.errors.length) throw new Error(`${name}: ${r.errors[0].msg}`);
  const sym = (n) => r.symbols.get(n).v;
  cases.push({ name: `${name} (${a}, ${b})`, code: [...r.bytes], end: sym('done') - 0x100, out: [sym('va'), 40] });
}
const OPS = ['punpcklbw','punpcklwd','punpckldq','packsswb','pcmpgtb','pcmpgtw','pcmpgtd','packuswb','punpckhbw','punpckhwd','punpckhdq','packssdw',
  'pcmpeqb','pcmpeqw','pcmpeqd','psrlw','psrld','psrlq','pmullw','psubusb','psubusw','pand','paddusb','paddusw','pandn','psraw','psrad','pmulhw',
  'psubsb','psubsw','por','paddsb','paddsw','pxor','psllw','pslld','psllq','pmaddwd','psubb','psubw','psubd','paddb','paddw','paddd'];
for (let n = 0; n < 12; n++) for (const op of OPS) {
  if (/^ps[rl]/.test(op)) { add(`${op} mm0, mm1`, `  ${op} mm0, mm1`, rq(), String(rnd32() % 70)); add(`${op} mm0, imm`, `  ${op} mm0, ${rnd32() % 70}`.replace(/(\d+)$/, (x) => String(+x % 256))); }
  else { add(`${op} mm0, mm1`, `  ${op} mm0, mm1`); add(`${op} mm0, [vb]`, `  ${op} mm0, [vb]`); }
}
for (let n = 0; n < 8; n++) {
  add('movd', '  mov eax, 0x12345678\n  movd mm0, eax\n  movd edx, mm1');
  add('cmpxchg8b equal', '  mov eax, dword [va]\n  mov edx, dword [va + 4]\n  mov ebx, 0x11223344\n  mov ecx, 0x55667788\n  cmpxchg8b [va]\n  movq mm0, [va]');
  add('cmpxchg8b not equal', '  mov eax, 1\n  mov edx, 2\n  cmpxchg8b [va]\n  movq mm0, [va]');
}

// the registers are shared (round 7): FSAVE after MMX code (the mantissa; the exponent FFFFh that Intel's manual gives
// an MMX write isn't modelled by Unicorn/QEMU, which stores 0: test/mmx_alias.test.mjs checks it), an FPU value read through MMX
for (let n = 0; n < 6; n++) {
  add('fnsave after movq', '  jmp skipx\nsbuf: times 94 db 0\nskipx:\n  fnsave [sbuf]\n  frstor [sbuf]\n  xor eax, eax\n  mov edx, dword [sbuf + 14 + 10 + 4]\n  movq mm0, [sbuf + 14]');
  add('fld then movq mm, mm7', '  emms\n  finit\n  fld qword [vb]\n  movq mm0, mm7\n  movd eax, mm1');
  add('fild then movq', '  emms\n  finit\n  fild dword [vb]\n  fld1\n  movq mm0, mm7\n  movq mm1, mm6');
}

describe('MMX vs Unicorn', { skip: hasUnicorn ? false : 'unicorn is not installed (pip install unicorn)' }, () => {
  it(`computes ${cases.length} MMX cases like Unicorn`, () => {
    const ref = JSON.parse(execFileSync(PYTHON, [fileURLToPath(new URL('uc_fpu.py', import.meta.url))], { input: JSON.stringify(cases), maxBuffer: 1 << 28 }));
    const diffs = [];
    const m = new Machine(); // one for all cases: load() resets it (a new one per case takes 3 times as long)
    cases.forEach((c, k) => {
      m.load(Uint8Array.from(c.code), 0x100);
      for (let i = 0; i < 8; i++) if (i !== 4) m.cpu.r[i] = 0; // like Unicorn, not DOS's values (the cases store EAX and EDX)
      m.run(100000);
      if (m.cpu.error) { diffs.push(`${c.name}: ${m.cpu.error}`); return; }
      const base = (m.loadSeg << 4) + c.out[0];
      const mine = Buffer.from(m.mem.slice(base, base + c.out[1])).toString('hex');
      if (mine !== ref[k]) diffs.push(`${c.name}:\n  mine    ${mine}\n  unicorn ${ref[k]}`);
    });
    assert.equal(diffs.length, 0, `${diffs.length} differences:\n${diffs.slice(0, 20).join('\n')}`);
  });
});
