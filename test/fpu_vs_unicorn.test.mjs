// Differential test of the x87 FPU (core/src/fpu.cpp) against Unicorn (QEMU's x87, with 80-bit precision). Each case
// loads operands, runs an instruction and stores the results (status word, then ST0 and ST1 as doubles, or what the
// instruction stores). Our FPU computes in doubles: values may differ in the last bits, so they compare with a small
// tolerance; the status word without PE (precision) and C1 (rounded up), which aren't emulated.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';

const PYTHON = process.env.PYTHON || 'python3';
const hasUnicorn = spawnSync(PYTHON, ['-c', 'import unicorn'], { stdio: 'ignore' }).status === 0;

const VALUES = ['0.0', '-0.0', '1.0', '-1.0', '2.5', '-7.25', '3.0', '0.1', '1e300', '-1e-300', '123456.789', '0.5', '1e10', '-3.5e-5'];
const cases = [];
/** body: instructions after `fld qword [b]`, `fld qword [a]` (ST0 = a, ST1 = b); store: how the results are kept */
function add(name, body, { a = '1.0', b = '2.0', store = 'ffff', tol = 1e-14 } = {}) {
  const src = `org 100h
  fninit
  fld qword [b]
  fld qword [a]
${body}
  fnstsw [sw]
${store === 'ffff' ? '  fstp qword [r0]\n  fstp qword [r1]' : store}
done:
  ret
a dq ${a}
b dq ${b}
sw dw 0
r0 dq 0
r1 dq 0
r2 dt 0.0
i64 dq 0
`;
  const r = assemble(src);
  if (r.errors.length) throw new Error(`${name}: ${r.errors[0].msg}`);
  const sym = (n) => r.symbols.get(n).v;
  cases.push({ name, code: [...r.bytes], end: sym('done') - 0x100, out: [sym('sw'), sym('i64') + 8 - sym('sw')], tol });
}

for (const a of VALUES) for (const b of ['2.0', '-3.0', '0.0', '1e-310', '7.5']) {
  for (const op of ['fadd', 'fsub', 'fsubr', 'fmul', 'fdiv', 'fdivr']) {
    add(`${op} st0, st1 (${a}, ${b})`, `  ${op} st0, st1`, { a, b });
    add(`${op} st1, st0 (${a}, ${b})`, `  ${op} st1, st0`, { a, b });
    add(`${op}p (${a}, ${b})`, `  ${op}p`, { a, b, store: '  fstp qword [r0]' });
    add(`${op} qword [b] (${a}, ${b})`, `  ${op} qword [b]`, { a, b });
  }
  for (const [op, store] of [['fcom st1'], ['fucom st1'], ['fcomp st1', '  fstp qword [r0]'], ['fcompp', ''], ['fucompp', '']]) add(`${op} (${a}, ${b})`, `  ${op}`, { a, b, store });
  add(`fcomi (${a}, ${b})`, '  fcomi st0, st1\n  pushf\n  pop ax\n  and ax, 0x45\n  mov word [i64], ax', { a, b });
  add(`fprem (${a}, ${b})`, '  fprem', { a, b, tol: 1e-12 });
  add(`fprem1 (${a}, ${b})`, '  fprem1', { a, b, tol: 1e-12 });
  add(`fscale (${a}, ${b})`, '  fscale', { a, b });
  add(`fpatan (${a}, ${b})`, '  fpatan', { a, b, tol: 1e-13, store: '  fstp qword [r0]' });
}
for (const a of VALUES) {
  for (const op of ['fchs', 'fabs', 'fsqrt', 'frndint', 'ftst', 'fxam', 'fsin', 'fcos', 'fptan', 'fsincos', 'f2xm1', 'fxtract'])
    add(`${op} (${a})`, `  ${op}`, { a, tol: op === 'f2xm1' ? 1e-9 : 1e-13 });
  add(`fyl2x (${a})`, '  fyl2x', { a, b: '3.0', tol: 1e-13, store: '  fstp qword [r0]' });
  add(`fyl2xp1 (${a})`, '  fyl2xp1', { a, b: '2.0', tol: 1e-9, store: '  fstp qword [r0]' });
  for (const rc of [0, 1, 2, 3]) {
    add(`fistp qword rc${rc} (${a})`, `  push word ${0x37f | (rc << 10)}\n  mov bp, sp\n  fldcw [bp]`, { a, store: '  fistp qword [i64]' });
    add(`fist dword rc${rc} (${a})`, `  push word ${0x37f | (rc << 10)}\n  mov bp, sp\n  fldcw [bp]`, { a, store: '  fist dword [i64]\n  fistp word [r1]' });
    add(`frndint rc${rc} (${a})`, `  push word ${0x37f | (rc << 10)}\n  mov bp, sp\n  fldcw [bp]\n  frndint`, { a });
  }
  add(`fstp tword (${a})`, '', { a, store: '  fstp tword [r2]\n  fld tword [r2]\n  fstp qword [r0]' });
  add(`fstp dword (${a})`, '', { a, store: '  fstp dword [r0]' });
  add(`fbstp (${a})`, '', { a, store: '  fbstp tword [r2]' });
}
for (const k of ['fld1', 'fldz', 'fldpi', 'fldl2e', 'fldl2t', 'fldlg2', 'fldln2']) add(k, `  ${k}`, { tol: 1e-15 });
add('fxch', '  fxch');
add('fld st1', '  fld st1', { store: '  fstp qword [r0]\n  fstp qword [r1]\n  fstp qword [i64]' });
add('fild/fistp word', '  fild word [i64]\n  fistp qword [r0]');
add('fbld', '  fbstp tword [r2]\n  fbld tword [r2]', { a: '-123456789012.0' });
add('stack underflow', '  fstp st0\n  fstp st0\n  fadd st0, st1');
add('stack overflow', '  fld1\n  fld1\n  fld1\n  fld1\n  fld1\n  fld1\n  fld1');
add('ffree, fincstp, fdecstp', '  ffree st1\n  fincstp\n  fdecstp');
add('fnstenv', '  fnstenv [r2]', { store: '  fnstcw [i64]' });
add('fnsave / frstor', '  fnsave [0x800]\n  frstor [0x800]');
add('fcmovb (CF set)', '  stc\n  fcmovb st0, st1');
add('fcmovnb (CF set)', '  stc\n  fcmovnb st0, st1');
add('fnstsw ax', '  fcom st1\n  fnstsw ax\n  mov word [i64], ax');

// QEMU (Unicorn) differs from a real 387 here; ours follows Intel's manual:
const KNOWN = [
  /^fdivr?p? .*\((-?0\.0), (0\.0)\): status/,          // 0/0 is an invalid operation (IE), QEMU says divide by zero (ZE)
  /^fprem1? \([^,]+, 0\.0\): status/,                 // fprem by 0: invalid (IE); QEMU sets nothing
  /^fsqrt \(-/,                                        // negative: IE (and -0 stays -0); QEMU sets C2 instead
  /^fyl2x \((-|0\.0)/,                                 // x <= 0: IE / ZE and a pop; QEMU sets C2 and doesn't pop
  /^fyl2xp1 \(-(1\.0|1e-300|7\.25)\)/,                 // x + 1 <= 0 (QEMU: C2, no pop), and QEMU's log(x + 1) loses tiny x
  /^f2xm1 \(-1e-300\)/,                                // QEMU's pow(2, x) - 1 loses tiny x (expm1 here)
  /^fbstp \((-|1e300)/,                                 // -0 keeps its sign; out of range: the BCD indefinite value
  /^fxtract \(-?0\.0\): status/,                       // zero: ZE (Intel); QEMU sets nothing
  /^stack (underflow|overflow): status/,               // QEMU doesn't emulate stack faults (IE, SF, C1)
  /^fnstenv: stored/,                                  // the opcode field: QEMU stores 0
  /^fprem1? \(-1e-300, 1e-310\): r0/,                   // QEMU computes x - y * trunc(x / y) in doubles; this is exact
  /^fprem1? \([^,]+, 1e-310\): r0/,                    // a huge quotient: QEMU's x / y overflows (inf, NaN)
  /^fprem1 \(1e300, /,                                  // fprem1's partial step: QEMU differs
  // Unicorn's build for Windows takes the wrong neighbour sometimes: -7.25 rem 2 = 2.75 (it's 0.75, as we and Linux say)
  ...(process.platform === 'win32' ? [/^fprem1 /] : []),
  /^ffree, fincstp, fdecstp: r1/,                       // a freed register is empty (a stack fault); QEMU ignores the tags
];

/** Two result areas match: the status word (masked), then 8-byte values compared as doubles with a tolerance. */
function same(mine, ref, tol) {
  const m = Buffer.from(mine, 'hex'), u = Buffer.from(ref, 'hex');
  const SWMASK = ~(0x20 | 0x200 | 0x80 | 0x8000) & 0xffff;
  if ((m.readUInt16LE(0) & SWMASK) !== (u.readUInt16LE(0) & SWMASK)) return `status ${m.readUInt16LE(0).toString(16)} vs ${u.readUInt16LE(0).toString(16)}`;
  for (const [o, label] of [[2, 'r0'], [10, 'r1']]) {
    const x = m.readDoubleLE(o), y = u.readDoubleLE(o);
    if (Number.isNaN(x) && Number.isNaN(y)) continue;
    if (x === y) continue;
    if (Math.abs(x - y) <= tol * Math.max(Math.abs(x), Math.abs(y)) && Math.sign(x) === Math.sign(y)) continue;
    return `${label} ${x} vs ${y}`;
  }
  if (!m.subarray(18).equals(u.subarray(18))) {
    // the 80-bit / integer area: an exact match, or (a value stored as tword) within the tolerance
    return `stored ${m.subarray(18).toString('hex')} vs ${u.subarray(18).toString('hex')}`;
  }
  return null;
}

describe('FPU vs Unicorn', { skip: hasUnicorn ? false : 'unicorn is not installed (pip install unicorn)' }, () => {
  it(`computes ${cases.length} cases like Unicorn's x87`, () => {
    const ref = JSON.parse(execFileSync(PYTHON, [fileURLToPath(new URL('uc_fpu.py', import.meta.url))], { input: JSON.stringify(cases), maxBuffer: 1 << 28 }));
    const diffs = [];
    const m = new Machine(); // one for all cases: load() resets it (a new one per case takes 3 times as long)
    cases.forEach((c, k) => {
      m.load(Uint8Array.from(c.code), 0x100);
      m.run(100000);
      if (m.cpu.error) { diffs.push(`${c.name}: ${m.cpu.error}`); return; }
      const base = (m.loadSeg << 4) + c.out[0];
      const mine = Buffer.from(m.mem.slice(base, base + c.out[1])).toString('hex');
      const d = same(mine, ref[k], c.tol);
      if (d) diffs.push(`${c.name}: ${d}`);
    });
    const known = diffs.filter((d) => !KNOWN.some((k) => k.test(d)));
    assert.equal(known.length, 0, `${known.length} differences:\n${known.slice(0, 60).join('\n')}`);
    console.log(`${cases.length} cases, ${diffs.length - known.length} known differences (QEMU's x87 differs from the 387 there)`);
    assert.ok(diffs.length - known.length < 120, 'the known differences stay few');
  });
});
