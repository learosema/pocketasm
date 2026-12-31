// Differential test of SSE/SSE2 (core/src/sse.cpp) against Unicorn: each case sets MXCSR (random rounding mode, DAZ,
// FTZ; exceptions masked), loads xmm0/xmm1 (and mm0) with edge-case and random values, runs an instruction and stores
// xmm0, xmm1, MXCSR, eax, the arithmetic flags and mm0. The bytes must be equal. (MXCSR's exception flags are masked:
// Unicorn, QEMU 5, doesn't set them; test/sse.test.mjs checks them.)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { SIMD } from '../js/simd.js';

const PYTHON = process.env.PYTHON || 'python3';
const hasUnicorn = spawnSync(PYTHON, ['-c', 'import unicorn'], { stdio: 'ignore' }).status === 0;

let rs = 0x2545f491;
const rnd = () => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs; };
const pick = (a) => a[rnd() % a.length];
const hex32 = (v) => (v >>> 0).toString(16).padStart(8, '0');
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const f64 = new Float64Array(1), u64 = new Uint32Array(f64.buffer);

/** A float's bits: edge cases (zeros, denormals, infinities, NaNs, the limits) and ordinary numbers. */
function single() {
  const s = (rnd() & 1) << 31;
  switch (rnd() % 14) {
    case 0: return s;                                              // ±0
    case 1: return s | (rnd() & 0x7fffff) | 1;                     // denormal
    case 2: return s | 0x7f800000;                                 // ±inf
    case 3: return s | 0x7fc00000 | (rnd() & 0x3fffff);            // QNaN
    case 4: return s | 0x7f800000 | ((rnd() & 0x3fffff) | 1);      // SNaN
    case 5: return s | 0x7f7fffff - (rnd() & 3);                   // near the largest
    case 6: return s | 0x00800000 + (rnd() & 3);                   // the smallest normals
    case 7: return s | (((1 + rnd() % 3) << 23) | (rnd() & 0x7fffff)); // tiny normals (results underflow)
    case 8: return s | (((0xfc + rnd() % 3) << 23) | (rnd() & 0x7fffff)); // huge (results overflow)
    case 9: { f32[0] = (rnd() % 2000) - 1000; return u32[0]; }     // integers
    case 10: { f32[0] = ((rnd() % 2000) - 1000) / 4; return u32[0]; } // halves, quarters (ties when rounding)
    case 11: { f32[0] = (rnd() & 1 ? 1 : -1) * 2 ** 31 * (0.99 + (rnd() % 30) / 1000); return u32[0]; } // near the int32 limits
    default: return s | (((100 + rnd() % 56) << 23) | (rnd() & 0x7fffff)); // around 1
  }
}
/** A double's bits as [lo, hi]. */
function double() {
  const s = (rnd() & 1) << 31, m = rnd();
  switch (rnd() % 14) {
    case 0: return [0, s];
    case 1: return [m | 1, s | (rnd() & 0xfffff)];
    case 2: return [0, s | 0x7ff00000];
    case 3: return [m, s | 0x7ff80000 | (rnd() & 0x7ffff)];
    case 4: return [m | 1, s | 0x7ff00000 | (rnd() & 0x7ffff)];
    case 5: return [0xffffffff - (rnd() & 3), s | 0x7fefffff];
    case 6: return [rnd() & 3, s | 0x00100000];
    case 7: return [m, s | ((1 + rnd() % 3) << 20) | (rnd() & 0xfffff)];
    case 8: return [m, s | ((0x7fc + rnd() % 3) << 20) | (rnd() & 0xfffff)];
    case 9: { f64[0] = (rnd() % 2000) - 1000; return [u64[0], u64[1]]; }
    case 10: { f64[0] = ((rnd() % 2000) - 1000) / 4; return [u64[0], u64[1]]; }
    case 11: { f64[0] = (rnd() & 1 ? 1 : -1) * 2 ** 31 * (0.999 + (rnd() % 30) / 10000) + (rnd() % 4) / 2; return [u64[0], u64[1]]; }
    case 12: { f32[0] = 0; u32[0] = single(); f64[0] = f32[0]; return [u64[0], u64[1]]; } // a float's value (narrows exactly)
    default: return [m, s | ((900 + rnd() % 250) << 20) | (rnd() & 0xfffff)];
  }
}
const vec = (kind) => {
  if (kind === 'd') { const [a, b] = double(), [c, d] = double(); return [a, b, c, d]; }
  if (kind === 's') return [single(), single(), single(), single()];
  return [rnd(), rnd(), rnd(), rnd()]; // integers
};
const isNan32 = (v) => (v & 0x7f800000) === 0x7f800000 && (v & 0x7fffff) !== 0;
const isNan64 = (lo, hi) => (hi & 0x7ff00000) === 0x7ff00000 && ((hi & 0xfffff) !== 0 || lo !== 0);
const ints = () => pick([0, 1, -1, 0x7fffffff, 0x80000000, 12345, -54321, rnd()]) >>> 0;

const cases = [];
function add(name, body, kind = 's', { mx, a = vec(kind), b = vec(kind), m = [rnd(), rnd()], eax = ints() } = {}) {
  // (no FTZ: Unicorn ignores it, test/sse.test.mjs checks it)
  if (mx === undefined) mx = 0x1f80 | ((rnd() & 3) << 13) | (rnd() % 4 === 0 ? 0x40 : 0);
  // no lane with two NaNs: Unicorn returns the one with the larger mantissa (the x87 rule), the CPU the first operand
  // (Intel SDM vol. 1, table 4-7; test/sse.test.mjs checks it)
  if (kind === 's') for (let i = 0; i < 4; i++) while (isNan32(a[i]) && isNan32(b[i])) b[i] = single();
  if (kind === 'd') for (let i = 1; i < 4; i += 2) while (isNan64(a[i - 1], a[i]) && isNan64(b[i - 1], b[i])) [b[i - 1], b[i]] = double();
  const src = `org 100h
  mov eax, cr4
  or eax, 600h
  mov cr4, eax
  ldmxcsr [vm]
  movdqa xmm0, [va]
  movdqa xmm1, [vb]
  movq mm0, [vmm]
  mov eax, [vx]
  xor edx, edx
  add edx, 0
${body}
  pushfd
  pop edx
  and edx, 8d5h
  mov [rf], edx
  movdqa [r0], xmm0
  movdqa [r1], xmm1
  stmxcsr [rm]
  and dword [rm], 0ffc0h
  mov [rx], eax
  movq [rmm], mm0
done:
  ret
align 16
va dd ${a.map((x) => '0x' + hex32(x)).join(', ')}
vb dd ${b.map((x) => '0x' + hex32(x)).join(', ')}
r0 dd 0, 0, 0, 0
r1 dd 0, 0, 0, 0
vm dd 0x${hex32(mx)}
rm dd 0
rx dd 0
rf dd 0
vmm dd 0x${hex32(m[0])}, 0x${hex32(m[1])}
rmm dd 0, 0
vx dd 0x${hex32(eax)}
`;
  const r = assemble(src);
  if (r.errors.length) throw new Error(`${name}: ${r.errors[0].msg}`);
  const sym = (n) => r.symbols.get(n).v;
  cases.push({ name: `${name} mxcsr=${hex32(mx)} a=${a.map(hex32).join('_')} b=${b.map(hex32).join('_')}`, code: [...r.bytes], end: sym('done') - 0x100, out: [sym('va'), sym('vx') + 4 - sym('va')] });
}

// every floating-point instruction of the table, register and memory forms
const FP = SIMD.filter((e) => /(ps|pd|ss|sd)$/.test(e.mn) && e.imm === undefined && !/^(mov|cvt|rsqrt)/.test(e.mn) && e.f.startsWith('V,'));
const N = Number(process.env.SSE_N || 10); // (SSE_N=40 for a deeper run: ~9,000 cases)
for (const e of FP) {
  const kind = /(pd|sd)$/.test(e.mn) ? 'd' : 's';
  const imm = e.f.endsWith(',I') ? (e.op === 0xc2 ? () => `, ${rnd() % 8}` : () => `, ${rnd() & 255}`) : () => '';
  for (let n = 0; n < N; n++) { add(e.mn, `  ${e.mn} xmm0, xmm1${imm()}`, kind); add(e.mn + ' m', `  ${e.mn} xmm0, [vb]${imm()}`, kind); }
}
for (let n = 0; n < N; n++) {
  // compares into EFLAGS
  for (const mn of ['comiss', 'ucomiss']) add(mn, `  ${mn} xmm0, xmm1`, 's');
  for (const mn of ['comisd', 'ucomisd']) add(mn, `  ${mn} xmm0, xmm1`, 'd');
  // conversions
  add('cvtsi2ss', '  cvtsi2ss xmm0, eax', 's'); add('cvtsi2sd', '  cvtsi2sd xmm0, eax', 'd');
  add('cvtsi2ss m', '  cvtsi2ss xmm0, [vx]', 's');
  for (const mn of ['cvtss2si', 'cvttss2si']) add(mn, `  ${mn} eax, xmm1`, 's');
  for (const mn of ['cvtsd2si', 'cvttsd2si']) add(mn, `  ${mn} eax, xmm1`, 'd');
  add('cvtps2pd', '  cvtps2pd xmm0, xmm1', 's'); add('cvtss2sd', '  cvtss2sd xmm0, xmm1', 's');
  add('cvtpd2ps', '  cvtpd2ps xmm0, xmm1', 'd'); add('cvtsd2ss', '  cvtsd2ss xmm0, xmm1', 'd');
  add('cvtdq2ps', '  cvtdq2ps xmm0, xmm1', 'i'); add('cvtdq2pd', '  cvtdq2pd xmm0, xmm1', 'i');
  for (const mn of ['cvtps2dq', 'cvttps2dq']) add(mn, `  ${mn} xmm0, xmm1`, 's');
  for (const mn of ['cvtpd2dq', 'cvttpd2dq']) add(mn, `  ${mn} xmm0, xmm1`, 'd');
  add('cvtpi2ps', '  cvtpi2ps xmm0, mm0', 's'); add('cvtpi2pd', '  cvtpi2pd xmm0, mm0', 'd');
  for (const mn of ['cvtps2pi', 'cvttps2pi']) add(mn, `  ${mn} mm0, xmm1`, 's');
  for (const mn of ['cvtpd2pi', 'cvttpd2pi']) add(mn, `  ${mn} mm0, xmm1`, 'd');
  // moves, lanes, logic
  for (const mn of ['movss', 'movsd']) { add(mn, `  ${mn} xmm0, xmm1`); add(mn + ' m', `  ${mn} xmm0, [vb]`); add(mn + ' st', `  ${mn} [va], xmm1\n  movdqa xmm0, [va]`); }
  for (const mn of ['movaps', 'movups', 'movapd', 'movupd', 'movdqa', 'movdqu']) add(mn, `  ${mn} xmm0, [vb]`);
  for (const mn of ['movlps', 'movhps', 'movlpd', 'movhpd']) { add(mn, `  ${mn} xmm0, [vb]`); add(mn + ' st', `  ${mn} [va], xmm1\n  movdqa xmm0, [va]`); }
  add('movhlps', '  movhlps xmm0, xmm1'); add('movlhps', '  movlhps xmm0, xmm1');
  for (const mn of ['movmskps', 'movmskpd', 'pmovmskb']) add(mn, `  ${mn} eax, xmm1`);
  add('pmovmskb mm', '  pmovmskb eax, mm0');
  add('movd', '  movd xmm0, eax\n  movd edx, xmm1\n  mov eax, edx'); add('movq', '  movq xmm0, xmm1'); add('movq m', '  movq xmm0, [vb]'); add('movq st', '  movq [va], xmm1\n  movdqa xmm0, [va]');
  add('movq2dq', '  movq2dq xmm0, mm0'); add('movdq2q', '  movdq2q mm0, xmm1');
  add('pshufd', `  pshufd xmm0, xmm1, ${rnd() & 255}`); add('pshufhw', `  pshufhw xmm0, xmm1, ${rnd() & 255}`); add('pshuflw', `  pshuflw xmm0, xmm1, ${rnd() & 255}`);
  add('pshufw', `  pshufw mm0, [vb], ${rnd() & 255}`);
  add('psrldq', `  psrldq xmm0, ${rnd() % 20}`); add('pslldq', `  pslldq xmm0, ${rnd() % 20}`);
  add('pinsrw', `  pinsrw xmm0, eax, ${rnd() & 7}`); add('pextrw', `  pextrw eax, xmm1, ${rnd() & 7}`);
  add('pinsrw mm', `  pinsrw mm0, eax, ${rnd() & 3}`); add('pextrw mm', `  pextrw eax, mm0, ${rnd() & 3}`);
  add('punpcklqdq', '  punpcklqdq xmm0, xmm1'); add('punpckhqdq', '  punpckhqdq xmm0, xmm1');
  add('ldmxcsr', '  ldmxcsr [vx]', 's', { eax: (rnd() & 0xffbf) });
}
// the packed integer instructions on xmm (and the SSE ones on mm)
const INT = SIMD.filter((e) => e.p === 0x66 && e.f === 'V,W' && /^p/.test(e.mn) && !/qdq$/.test(e.mn));
for (const e of INT) for (let n = 0; n < Math.ceil(N / 2); n++) {
  if (/^ps[rl]/.test(e.mn)) add(e.mn, `  ${e.mn} xmm0, xmm1`, 'i', { b: [rnd() % 70, rnd() % 2 ? 0 : rnd(), rnd(), rnd()] });
  else { add(e.mn, `  ${e.mn} xmm0, xmm1`, 'i'); add(e.mn + ' m', `  ${e.mn} xmm0, [vb]`, 'i'); }
}
for (const e of SIMD.filter((x) => x.p === 0x66 && x.f === 'U,I')) for (let n = 0; n < 4; n++) add(e.mn, `  ${e.mn} xmm0, ${rnd() % 70}`, 'i');
for (const mn of ['pavgb', 'pavgw', 'pminub', 'pmaxub', 'pminsw', 'pmaxsw', 'pmulhuw', 'psadbw', 'paddq', 'psubq', 'pmuludq']) for (let n = 0; n < 6; n++) add(mn + ' mm', `  ${mn} mm0, [vb]`, 'i');

describe('SSE vs Unicorn', { skip: hasUnicorn ? false : 'unicorn is not installed (pip install unicorn)' }, () => {
  it(`computes ${cases.length} SSE/SSE2 cases like Unicorn`, () => {
    const ref = JSON.parse(execFileSync(PYTHON, [fileURLToPath(new URL('uc_fpu.py', import.meta.url))], { input: JSON.stringify(cases), maxBuffer: 1 << 28 }));
    const diffs = [];
    const m = new Machine(); // one for all cases: load() resets it (a new one per case takes 3 times as long)
    cases.forEach((c, k) => {
      m.load(Uint8Array.from(c.code), 0x100);
      m.run(100000);
      if (m.cpu.error) { diffs.push(`${c.name}: ${m.cpu.error}`); return; }
      const base = (m.loadSeg << 4) + c.out[0];
      const mine = Buffer.from(m.mem.slice(base, base + c.out[1])).toString('hex');
      if (mine !== ref[k]) diffs.push(`${c.name}:\n  mine    ${mine}\n  unicorn ${ref[k]}`);
    });
    assert.equal(diffs.length, 0, `${diffs.length} differences:\n${diffs.slice(0, Number(process.env.DIFFS || 20)).join('\n')}`);
  });
});
