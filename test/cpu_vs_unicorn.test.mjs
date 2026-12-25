// Differential test of the emulator core's CPU (core/src/cpu.cpp) against Unicorn (real x86 semantics). Needs `pip install unicorn`;
// set PYTHON=/path/to/python if it is installed in a virtualenv.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assemble } from '../js/asm.js';
import { CF, PF, AF, ZF, SF, OF } from '../js/x86.js';
import { Machine } from '../js/core/machine.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ALL = CF | PF | AF | ZF | SF | OF;
const LOGIC = ALL & ~AF;
function xorshift(n, seed = 0x1234567) { let x = seed; const out = new Uint8Array(n); for (let i = 0; i < n; i++) { x ^= (x << 13); x >>>= 0; x ^= x >>> 17; x ^= (x << 5); x >>>= 0; out[i] = x >>> 24; } return out; }
const BASE = xorshift(0x10000); const BASE2 = new Uint8Array(0x20000); BASE2.set(BASE); BASE2.set(BASE, 0x10000);
const pattern = (seed, n) => BASE2.slice((seed * 131) & 0xffff, ((seed * 131) & 0xffff) + n);
let rs = 987657654;
const rnd = (n) => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs % n; };
const rnd32 = () => ((rnd(65536) << 16) | rnd(65536)) >>> 0;
const edge = [0, 1, 2, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff, 0x100, 0x12345678];
const rv = () => (rnd(3) === 0 ? edge[rnd(edge.length)] : rnd32());

const cases = [];
function add(text, opts = {}) {
  const r = assemble(`org 0x100\n${text}`);
  if (r.errors.length) { throw new Error(`assembler error for ${text}: ${r.errors[0].msg}`); }
  const regs = Array.from({ length: 8 }, rv);
  const mem = opts.mem || '';
  // address registers must stay small
  const small = (n) => rnd(0x200);
  const names = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
  const a32 = /\be(ax|cx|dx|bx|bp|si|di)\b/.test(mem) || (mem && /\[e/.test(mem));
  for (const m of mem.matchAll(/\b(e?)(ax|cx|dx|bx|bp|si|di)\b/g)) {
    const n = names.indexOf('e' + m[2]);
    regs[n] = m[2] === 'bp' ? 0x7f00 + rnd(0x100) : small(n);
  }
  if (a32) for (let i = 0; i < 8; i++) if (i !== 4 && !new RegExp(`\\b${names[i]}\\b`).test(mem) && opts.fullData !== true) { /* data regs stay random */ }
  if (!/\bsp\b|esp/.test(mem)) regs[4] = 0x8000 + 2 * rnd(8);
  if (opts.regs) for (const [k, v] of Object.entries(opts.regs)) regs[names.indexOf(k)] = v;
  if (opts.si !== false && /(movs|cmps|lods|scas|stos|ins|outs)/.test(text)) { regs[6] = 0x20 + rnd(0x400); regs[7] = 0x20 + rnd(0x400); regs[1] = rnd(6); if (rnd(2)) regs[1] = 0; }
  const fl = (rnd(64) & 1 ? CF : 0) | (rnd(2) ? PF : 0) | (rnd(2) ? AF : 0) | (rnd(2) ? ZF : 0) | (rnd(2) ? SF : 0) | (rnd(2) ? OF : 0) | (opts.df ? 0x400 : 0) | 2;
  cases.push({ text, code: [...r.bytes], regs, segs: [0x3000, 0x1000, 0x4000, 0x2000, 0x2000, 0x3000], fl, seed: rnd(60000), mask: opts.mask ?? ALL, count: /^(j|loop|call|jmp)/.test(text) ? 1 : 1000000 });
}

const R8 = ['al', 'cl', 'dl', 'bl', 'ah', 'ch', 'dh', 'bh'], R16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'], R32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const M16 = ['[bx]', '[bx+si+4]', '[bp+8]', '[bp+si-3]', '[si]', '[di+0x120]', '[0x100]', '[es:di]', '[ss:bx+1]'];
const M32 = ['[eax]', '[ebx+ecx*2+10]', '[edx*4+0x40]', '[esi+edi]', '[ebp+8]'];
const pick = (a) => a[rnd(a.length)];
const pr = (sz, avoidSp = true) => pick((sz === 1 ? R8 : sz === 2 ? R16 : R32).filter((r) => !avoidSp || !/sp/.test(r)));
const szName = { 1: 'byte', 2: 'word', 4: 'dword' };
const IMMS = ['0', '1', '5', '0x7f', '0x80', '0xff', '-1', '-128', '0x1234', '0x7fff', '0x8000', '0xffff', '0x12345678', '0x80000000'];
const immFor = (sz) => pick(IMMS.filter((i) => { const v = Number(i); return sz === 1 ? v >= -128 && v <= 255 : sz === 2 ? v >= -32768 && v <= 65535 : true; }));

for (let n = 0; n < 6; n++) {
  for (const op of ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp']) {
    const mask = ['or', 'and', 'xor'].includes(op) ? LOGIC : ALL;
    for (const sz of [1, 2, 4]) {
      add(`${op} ${pr(sz)}, ${pr(sz)}`, { mask });
      add(`${op} ${pr(sz)}, ${immFor(sz)}`, { mask });
      const m = sz === 4 && rnd(2) ? pick(M32) : pick(M16);
      add(`${op} ${szName[sz]} ${m}, ${pr(sz, false).replace(/sp$/, 'bx')}`, { mask, mem: m });
      add(`${op} ${pr(sz)}, ${szName[sz]} ${m}`, { mask, mem: m });
      add(`${op} ${szName[sz]} ${m}, ${immFor(sz)}`, { mask, mem: m });
    }
  }
  for (const sz of [1, 2, 4]) {
    const r = pr(sz);
    add(`test ${r}, ${pr(sz)}`, { mask: LOGIC }); add(`test ${r}, ${immFor(sz)}`, { mask: LOGIC });
    add(`inc ${r}`); add(`dec ${r}`); add(`neg ${r}`); add(`not ${r}`, { mask: 0 });
    add(`mov ${r}, ${pr(sz)}`); add(`xchg ${r}, ${pr(sz)}`);
    const m = pick(M16);
    // xadd and cmpxchg (486): registers and memory; cmpxchg with equal values too (the accumulator copied first)
    add(`xadd ${pr(sz)}, ${pr(sz)}`); add(`xadd ${szName[sz]} ${m}, ${pr(sz)}`, { mem: m });
    add(`cmpxchg ${pr(sz)}, ${pr(sz)}`); add(`cmpxchg ${szName[sz]} ${m}, ${pr(sz)}`, { mem: m });
    { const v = rnd32(); add(`cmpxchg ${sz === 1 ? 'cl' : sz === 2 ? 'cx' : 'ecx'}, ${sz === 1 ? 'dl' : sz === 2 ? 'dx' : 'edx'}`, { regs: { eax: v, ecx: v } }); }
    add(`inc ${szName[sz]} ${m}`, { mem: m }); add(`neg ${szName[sz]} ${m}`, { mem: m }); add(`not ${szName[sz]} ${m}`, { mem: m });
    add(`mov ${szName[sz]} ${m}, ${immFor(sz)}`, { mem: m }); add(`mov ${pr(sz)}, ${szName[sz]} ${m}`, { mem: m });
    add(`xchg ${pr(sz)}, ${szName[sz]} ${m}`, { mem: m });
    // shifts and rotates
    for (const sh of ['shl', 'shr', 'sar', 'rol', 'ror', 'rcl', 'rcr']) {
      for (const c of [0, 1, 1, 2, 3, 7, 8, 9, 15, 16, 17, 31, 32, 33]) {
        const rot = ['rol', 'ror', 'rcl', 'rcr'].includes(sh);
        const eff = c & 31;
        let mask;
        if (eff === 0) mask = ALL;
        else if (rot) mask = CF | (eff === 1 ? OF : 0) | (ZF | SF | PF | AF);
        else mask = CF | SF | ZF | PF | (eff === 1 ? OF : 0);
        // rotates by a count >= operand size only define CF for rol/ror when the count is a multiple... keep simple
        if (rot && eff > 1 && (sh === 'rol' || sh === 'ror')) mask = CF | ZF | SF | PF | AF;
        if (c < 32 && rnd(2)) add(`${sh} ${pr(sz)}, ${c}`, { mask });
        else add(`${sh} ${pr(sz)}, cl`, { mask, regs: { ecx: (rnd32() & ~0xff) | c } });
      }
    }
  }
  for (const sz of [2, 4]) {
    add(`imul ${pr(sz)}, ${pr(sz)}`, { mask: CF | OF }); add(`imul ${pr(sz)}, ${pr(sz)}, ${immFor(sz)}`, { mask: CF | OF });
    add(`movzx ${pr(sz)}, ${pr(1)}`); add(`movsx ${pr(sz)}, ${pr(1)}`);
    const m = pick(M16);
    add(`movzx ${pr(sz)}, byte ${m}`, { mem: m }); add(`movsx ${pr(sz)}, byte ${m}`, { mem: m });
    add(`bt ${pr(sz)}, ${pr(sz)}`, { mask: CF }); add(`bt ${pr(sz)}, ${rnd(40)}`, { mask: CF });
    add(`bts ${pr(sz)}, ${pr(sz)}`, { mask: CF }); add(`btr ${pr(sz)}, ${rnd(31)}`, { mask: CF }); add(`btc ${pr(sz)}, ${pr(sz)}`, { mask: CF });
    add(`bsf ${pr(sz)}, ${pr(sz)}`, { mask: ZF }); add(`bsr ${pr(sz)}, ${pr(sz)}`, { mask: ZF });
    for (const c of [1, 2, 5, 15, 16, 17, 31]) {
      const eff = c; const mask = CF | SF | ZF | PF | (eff === 1 ? OF : 0);
      if (c > sz * 8) continue; // count > operand size is undefined
      add(`shld ${pr(sz)}, ${pr(sz)}, ${c}`, { mask }); add(`shrd ${pr(sz)}, ${pr(sz)}, ${c}`, { mask });
    }
    add(`cmovz ${pr(sz)}, ${pr(sz)}`); add(`cmovl ${pr(sz)}, ${pr(sz)}`); add(`cmova ${pr(sz)}, ${pr(sz)}`);
    add(`push ${pr(sz)}`); add(`pop ${pr(sz)}`);
  }
  for (const sz of [1, 2, 4]) {
    const r = sz === 1 ? 'bl' : sz === 2 ? 'bx' : 'ebx';
    for (const op of ['mul', 'imul']) add(`${op} ${r}`, { mask: CF | OF }), add(`${op} ${sz === 1 ? 'cl' : sz === 2 ? 'cx' : 'ecx'}`, { mask: CF | OF });
    for (const op of ['div', 'idiv']) {
      const d = sz === 1 ? 'bl' : sz === 2 ? 'bx' : 'ebx';
      add(`${op} ${d}`, { mask: 0, regs: { ebx: [3, 7, 0x40, 0x100, 0x3fff, 0xffff, 0x8000, 1][rnd(8)], eax: sz === 4 ? rnd32() >>> 12 : rnd(65536) } });
      add(`${op} ${d}`, { mask: 0, regs: { ebx: rv(), edx: rnd(3) === 0 ? rnd32() : 0 } });
    }
  }
  add('cbw'); add('cwd'); add('cwde'); add('cdq'); add('lahf', { mask: ALL }); add('sahf'); add('xlatb', { mem: '[bx]' });
  add('cmc'); add('clc'); add('stc'); add('cld'); add('std');
  add('daa', { mask: ALL & ~OF }); add('das', { mask: ALL & ~OF }); add('aaa', { mask: CF | AF }); add('aas', { mask: CF | AF });
  add('aam', { mask: SF | ZF | PF }); add('aam 7', { mask: SF | ZF | PF }); add('aad', { mask: SF | ZF | PF }); add('aad 3', { mask: SF | ZF | PF });
  add('pusha'); add('popa'); add('pushad'); add('popad'); add('pushf'); add('popf', { mask: ALL }); add('leave'); add('enter 8, 0'); add('enter 16, 2', { mem: '[bp]' });
  add('bswap eax'); add('bswap ecx'); add('lea ax, [bx+si+7]'); add('lea eax, [ebx+ecx*4+9]', { mem: '[ebx+ecx*4]' });
  add('les bx, [di]', { mem: '[di]' }); add('lds si, [bx+4]', { mem: '[bx+4]' }); add('lfs di, [bx]', { mem: '[bx]' });
  add('mov ax, [bx]', { mem: '[bx]' }); add('mov [0x44], cl'); add('mov al, [0x20]'); add('mov [0x21], eax');
  for (const sfx of ['movsb', 'movsw', 'movsd', 'stosb', 'stosw', 'stosd', 'lodsb', 'lodsw', 'lodsd', 'cmpsb', 'cmpsw', 'cmpsd', 'scasb', 'scasw', 'scasd']) {
    add(sfx, { df: rnd(2) === 0 }); add(`rep ${sfx}`, { df: rnd(2) === 0 }); add(`repne ${sfx}`, { df: rnd(2) === 0 });
    if (/^(cmps|scas)/.test(sfx)) add(`repe ${sfx}`);
  }
  for (const cc of ['o', 'no', 'b', 'ae', 'e', 'ne', 'be', 'a', 's', 'ns', 'p', 'np', 'l', 'ge', 'le', 'g']) { add(`j${cc} $+8`, {}); add(`set${cc} bl`); add(`cmov${cc} ax, cx`); }
  add('loop $-2'); add('loope $-2'); add('loopne $-2'); add('jcxz $+5');
  add('push 0x1234'); add('push -2'); add('push word [bx]', { mem: '[bx]' }); add('pop word [bx]', { mem: '[bx]' }); add('push es'); add('pop es'); add('push ds'); add('push ss'); add('push fs'); add('pop gs');
  // pop to memory addressed with ESP: the address is computed after ESP went up (FASMLITE's interrupt thunks rely on it)
  for (const m of ['[esp]', '[esp+2]', '[esp+4]', '[esp-2]']) { add(`pop word ${m}`, { mem: m, regs: { esp: 0x8000 } }); add(`pop dword ${m}`, { mem: m, regs: { esp: 0x8000 } }); add(`push word ${m}`, { mem: m, regs: { esp: 0x8000 } }); }
  add('call $+10'); add('jmp $+20');
  add('mov ax, ds'); add('mov es, ax'); add('mov ds, bx'); add('mov fs, cx');
}

const PYTHON = process.env.PYTHON || 'python3';
const hasUnicorn = spawnSync(PYTHON, ['-c', 'import unicorn'], { stdio: 'ignore' }).status === 0;

describe('CPU vs Unicorn', { skip: hasUnicorn ? false : 'python3 with the unicorn module is not available' }, () => {
  it(`matches Unicorn on ${cases.length} generated cases`, () => {
    const out = execFileSync(PYTHON, [fileURLToPath(new URL('uc_run.py', import.meta.url))], { input: JSON.stringify(cases), maxBuffer: 1 << 28 });
    const uc = JSON.parse(out.toString());
    const { mem, cpu } = new Machine();
    const md5 = (u8) => createHash('md5').update(u8).digest('hex');
    const problems = [];
    const names = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
    cases.forEach((c, i) => {
      mem.fill(0);
      mem.set(pattern(c.seed, 0x1000), 0x20000); mem.set(pattern(c.seed + 1, 0x1000), 0x30000); mem.set(pattern(c.seed + 2, 0x2000), 0x47000);
      mem.set(c.code, 0x10100); mem.set([0xf4, 0xf4, 0xf4, 0xf4], 0x10100 + c.code.length);
      // interrupt vector 0 -> BIOS stub so that faults are recognisable
      mem[0] = 0x00; mem[1] = 0xff; mem[2] = 0x00; mem[3] = 0xf0;
      cpu.reset();
      c.regs.forEach((v, k) => { cpu.r[k] = v; });
      c.segs.forEach((v, k) => { cpu.s[k] = v; });
      cpu.fl = c.fl; cpu.ip = 0x100;
      cpu.exec();
      const u = uc[i];
      const myFault = !!cpu.error || cpu.s[1] === 0xf000 || cpu.halted;
      const label = `${c.text}   [${c.regs.map((v, k) => names[k] + '=' + v.toString(16)).join(' ')} fl=${c.fl.toString(16)}]`;
      if (/^i?div/.test(c.text) && myFault) return; // #DE: unicorn vectors through the (empty) IVT, we stop
      if (u.fault || myFault) {
        if (u.fault !== myFault && !/^i?div/.test(c.text)) { problems.push(`FAULT MISMATCH ${label} unicorn: ${u.fault} mine: ${myFault} ${cpu.error || ''}`); }
        return;
      }
      const diffs = [];
      c.regs.forEach((_, k) => { if (cpu.r[k] !== u.regs[k]) diffs.push(`${names[k]} mine=${cpu.r[k].toString(16)} uc=${u.regs[k].toString(16)}`); });
      c.segs.forEach((_, k) => { if (cpu.s[k] !== u.segs[k]) diffs.push(`seg${k} mine=${cpu.s[k].toString(16)} uc=${u.segs[k].toString(16)}`); });
      if (((cpu.fl ^ u.fl) & c.mask) !== 0) diffs.push(`flags mine=${(cpu.fl & c.mask).toString(16)} uc=${(u.fl & c.mask).toString(16)} (mask ${c.mask.toString(16)})`);
      if (cpu.ip !== u.ip) diffs.push(`ip mine=${cpu.ip.toString(16)} uc=${u.ip.toString(16)}`);
      [[0x20000, 0x1000], [0x30000, 0x1000], [0x47000, 0x2000]].forEach(([a, n], k) => { if (md5(mem.subarray(a, a + n)) !== u.m[k]) diffs.push(`memory window ${k} differs`); });
      if (diffs.length) problems.push(`DIFF ${label}\n    ${diffs.join('; ')}`);
    });
    assert.equal(problems.length, 0, problems.slice(0, 40).join('\n'));
  });
});
