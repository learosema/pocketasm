// The JIT's front end: decodes real-mode x86 code (a 16-bit code segment, 16- and 32-bit operands and addresses) into
// instruction records and groups the code reachable from an entry point into a region of basic blocks (codegen.js
// turns a region into one wasm function). Every record mirrors what the interpreter (core/src/cpu.cpp) does.
//
// Not compiled ('exit': the region ends there, the interpreter runs it): the FPU's rarer instructions (see decodeFpu), MMX/SSE, into/int3, hlt, ins/outs, BCD adjustments, enter with a nesting level, protected-mode and system instructions, rdtsc,
// cpuid, cmpxchg8b, and invalid encodings (the interpreter raises #UD).

export const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, IF = 512, DF = 1024, OF = 2048;
export const ARITH = CF | PF | AF | ZF | SF | OF;
export const ES = 0, CS = 1, SS = 2, DS = 3, FS = 4, GS = 5;

/** fld1, fldl2t, fldl2e, fldpi, fldlg2, fldln2, fldz (as in fpu.cpp) */
const FPU_CONST = [1, 3.321928094887362347870, 1.442695040888963407360, 3.141592653589793238463, 0.301029995663981195214, 0.693147180559945309417, 0];

const unsupported = (addr, why) => ({ addr, op: 'exit', why, len: 0 });
/** Ops that end a basic block (control flow). 'str' with a rep prefix ends one too (it falls through). */
export const BRANCH = new Set(['jcc', 'jmp', 'call', 'ret', 'loop', 'jmpi', 'calli', 'far', 'fari', 'retf', 'int', 'iret', 'popf', 'sti']);
// (int, iret, popf and sti end the region: a new CS, or interrupts may become deliverable)
const NO_FALL = new Set(['jmp', 'ret', 'jmpi', 'far', 'fari', 'retf', 'int', 'iret', 'popf', 'sti']);

/** One instruction at offset `ip` (bytes through rd(offset)). Returns { addr, len, op, ... } or op 'exit'. */
export function decode(rd, ip) {
  let i = ip, seg = -1, osz = 2, a32 = false, rep = 0;
  const b = () => rd(i++ & 0xffff);
  const w = () => { const lo = b(); return lo | (b() << 8); };
  const d = () => { const lo = w(); return (lo | (w() << 16)) >>> 0; };
  const s8 = () => (b() << 24) >> 24;
  const imm = (sz) => (sz === 1 ? b() : sz === 2 ? w() : d());
  let op, n = 0;
  for (;; n++) {
    op = b();
    if (op === 0x66) osz = 4;
    else if (op === 0x67) a32 = true;
    else if (op === 0xf3) rep = 1;
    else if (op === 0xf2) rep = 2;
    else if (op === 0xf0) { /* lock: ignored */ }
    else if (op === 0x26 || op === 0x2e || op === 0x36 || op === 0x3e) seg = (op >> 3) & 3;
    else if (op === 0x64 || op === 0x65) seg = op - 0x60;
    else break;
    if (n > 14) return unsupported(ip, 'too long');
  }
  const modrm = () => {
    const m = b(), mod = m >> 6, reg = (m >> 3) & 7, rm = m & 7;
    if (mod === 3) return { mod, reg, rm };
    let base = [], def = DS, disp = 0, idx = -1, scale = 0;
    if (!a32) {
      if (mod === 0 && rm === 6) disp = w();
      else {
        base = [[3, 6], [3, 7], [5, 6], [5, 7], [6], [7], [5], [3]][rm];
        if (rm === 2 || rm === 3 || rm === 6) def = SS;
      }
      if (mod === 1) disp = s8(); else if (mod === 2) disp = w();
    } else {
      let bs = rm;
      if (bs === 4) { const sib = b(); scale = sib >> 6; idx = (sib >> 3) & 7; bs = sib & 7; if (idx === 4) idx = -1; }
      if (mod === 0 && bs === 5) disp = d() | 0;
      else { base = [bs]; if (bs === 4 || bs === 5) def = SS; }
      if (mod === 1) disp = s8(); else if (mod === 2) disp = d() | 0;
    }
    return { mod, reg, rm, a32, base, idx, scale, disp, seg: seg >= 0 ? seg : def };
  };
  const mem = (m) => m.mod !== 3;
  const done = (o) => ({ addr: ip, len: (i - ip) & 0xffff, osz, a32, ...o });
  const bad = (why) => unsupported(ip, why);
  const acc = { mod: 3, reg: 0, rm: 0 };

  // ALU block 00..3F
  if (op < 0x40 && (op & 7) < 6) {
    const aop = op >> 3, k = op & 7, sz = k & 1 ? osz : 1;
    if (k < 4) { const m = modrm(); return done({ op: 'alu', aop, sz, m, dir: k & 2, st: !(k & 2) && aop !== 7 && mem(m) }); }
    return done({ op: 'alui', aop, sz, m: acc, imm: imm(sz) });
  }
  if (op >= 0x40 && op <= 0x4f) return done({ op: 'incdec', dec: op >= 0x48, sz: osz, m: { mod: 3, reg: 0, rm: op & 7 } });
  if (op >= 0x50 && op <= 0x57) return done({ op: 'push', sz: osz, src: 'reg', n: op & 7, st: true });
  if (op >= 0x58 && op <= 0x5f) return done({ op: 'pop', sz: osz, dst: 'reg', n: op & 7 });
  if (op >= 0x70 && op <= 0x7f) { const x = s8(); return done({ op: 'jcc', cc: op & 15, target: (i + x) & 0xffff }); }
  if (op >= 0x91 && op <= 0x97) return done({ op: 'xchg', sz: osz, m: { mod: 3, reg: 0, rm: op & 7 } });
  if (op >= 0xb0 && op <= 0xb7) return done({ op: 'movi', sz: 1, m: { mod: 3, reg: 0, rm: op & 7 }, imm: b() });
  if (op >= 0xb8 && op <= 0xbf) return done({ op: 'movi', sz: osz, m: { mod: 3, reg: 0, rm: op & 7 }, imm: imm(osz) });
  switch (op) {
    case 0x06: case 0x0e: case 0x16: case 0x1e: return done({ op: 'push', sz: osz, src: 'sreg', n: op >> 3, st: true });
    case 0x07: case 0x17: case 0x1f: return done({ op: 'pop', sz: osz, dst: 'sreg', n: op >> 3 });
    case 0x0f: return decode0f();
    case 0x60: return done({ op: 'pusha', st: true });
    case 0x61: return done({ op: 'popa' });
    case 0x68: return done({ op: 'push', sz: osz, src: 'imm', imm: imm(osz), st: true });
    case 0x6a: return done({ op: 'push', sz: osz, src: 'imm', imm: (s8() >>> 0) & (osz === 2 ? 0xffff : 0xffffffff), st: true });
    case 0x69: case 0x6b: { const m = modrm(); const v = op === 0x69 ? imm(osz) : s8(); return done({ op: 'imul2', sz: osz, m, imm: v | 0, hasImm: true }); }
    case 0x80: case 0x81: case 0x82: case 0x83: {
      const sz = op & 1 ? osz : 1, m = modrm();
      const v = op === 0x81 ? imm(sz) : op === 0x83 ? (s8() >>> 0) & (sz === 2 ? 0xffff : 0xffffffff) : b();
      return done({ op: 'alui', aop: m.reg, sz, m, imm: v, st: m.reg !== 7 && mem(m) });
    }
    case 0x84: case 0x85: { const m = modrm(); return done({ op: 'test', sz: op & 1 ? osz : 1, m, src: 'reg' }); }
    case 0x86: case 0x87: { const m = modrm(); return done({ op: 'xchg', sz: op & 1 ? osz : 1, m, st: mem(m) }); }
    case 0x88: case 0x89: case 0x8a: case 0x8b: { const m = modrm(); return done({ op: 'mov', sz: op & 1 ? osz : 1, m, dir: op & 2, st: !(op & 2) && mem(m) }); }
    case 0x8c: { const m = modrm(); if (m.reg > 5) return bad('8c'); return done({ op: 'movsr', to: false, m, st: mem(m) }); }
    case 0x8d: { const m = modrm(); if (m.mod === 3) return bad('lea reg'); return done({ op: 'lea', m }); }
    case 0x8e: { const m = modrm(); if (m.reg > 5 || m.reg === 1) return bad('8e'); return done({ op: 'movsr', to: true, m }); }
    case 0x8f: { const m = modrm(); return done({ op: 'pop', sz: osz, dst: 'rm', m, st: mem(m) }); }
    case 0x90: return done({ op: 'nop' });
    case 0x98: return done({ op: 'cbw' });
    case 0x99: return done({ op: 'cwd' });
    case 0x9a: { const off = imm(osz), s = w(); return done({ op: 'far', call: true, off, s, st: true }); }
    case 0x9b: return done({ op: 'fpu', f: 'nop', ctl: true }); // fwait
    case 0x9c: return done({ op: 'pushf', st: true });
    case 0x9d: return done({ op: 'popf' });
    case 0x9e: return done({ op: 'sahf' });
    case 0x9f: return done({ op: 'lahf' });
    case 0xa0: case 0xa1: case 0xa2: case 0xa3: {
      const off = a32 ? d() : w(), m = { mod: 0, reg: 0, rm: 6, a32, base: [], idx: -1, scale: 0, disp: off | 0, seg: seg >= 0 ? seg : DS };
      return done({ op: 'mov', sz: op & 1 ? osz : 1, m, dir: op < 0xa2, st: op >= 0xa2 });
    }
    case 0xa4: case 0xa5: case 0xa6: case 0xa7: case 0xaa: case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf: {
      const kind = { 0xa4: 'movs', 0xa6: 'cmps', 0xaa: 'stos', 0xac: 'lods', 0xae: 'scas' }[op & 0xfe];
      return done({ op: 'str', kind, sz: op & 1 ? osz : 1, rep, seg: seg >= 0 ? seg : DS, st: kind === 'movs' || kind === 'stos' });
    }
    case 0xa8: return done({ op: 'test', sz: 1, m: acc, src: 'imm', imm: b() });
    case 0xa9: return done({ op: 'test', sz: osz, m: acc, src: 'imm', imm: imm(osz) });
    case 0xc0: case 0xc1: case 0xd0: case 0xd1: case 0xd2: case 0xd3: {
      const sz = op & 1 ? osz : 1, m = modrm();
      const cnt = op < 0xd0 ? b() : op < 0xd2 ? 1 : 'cl';
      return done({ op: 'shift', kind: m.reg, sz, m, cnt, st: mem(m) });
    }
    case 0xc2: return done({ op: 'ret', n: w() });
    case 0xc3: return done({ op: 'ret', n: 0 });
    case 0xc4: case 0xc5: { const m = modrm(); if (m.mod === 3) return bad('les/lds reg'); return done({ op: 'lxs', sreg: op === 0xc4 ? ES : DS, m }); }
    case 0xc6: case 0xc7: { const sz = op & 1 ? osz : 1, m = modrm(); return done({ op: 'movi', sz, m, imm: imm(sz), st: mem(m) }); }
    case 0xc8: { const size = w(), level = b() & 31; if (level) return bad('enter level'); return done({ op: 'enter', size, st: true }); }
    case 0xc9: return done({ op: 'leave' });
    case 0xca: return done({ op: 'retf', n: w() });
    case 0xcb: return done({ op: 'retf', n: 0 });
    case 0xcd: { const n = b(); return done({ op: 'int', n, st: true }); }
    case 0xcf: return done({ op: 'iret' });
    case 0xd6: return done({ op: 'salc' });
    case 0xd7: return done({ op: 'xlat', seg: seg >= 0 ? seg : DS });
    case 0xd8: case 0xd9: case 0xda: case 0xdb: case 0xdc: case 0xdd: case 0xde: case 0xdf: return decodeFpu();
    case 0xe0: case 0xe1: case 0xe2: case 0xe3: { const x = s8(); return done({ op: 'loop', kind: op & 3, target: (i + x) & 0xffff }); }
    case 0xe4: case 0xe5: return done({ op: 'in', sz: op & 1 ? osz : 1, port: b() });
    case 0xe6: case 0xe7: return done({ op: 'out', sz: op & 1 ? osz : 1, port: b() });
    case 0xec: case 0xed: return done({ op: 'in', sz: op & 1 ? osz : 1, port: 'dx' });
    case 0xee: case 0xef: return done({ op: 'out', sz: op & 1 ? osz : 1, port: 'dx' });
    case 0xe8: { const x = osz === 4 ? d() : (w() << 16) >> 16; return done({ op: 'call', target: (i + x) & 0xffff, st: true }); }
    case 0xe9: { const x = osz === 4 ? d() : (w() << 16) >> 16; return done({ op: 'jmp', target: (i + x) & 0xffff }); }
    case 0xea: { const off = imm(osz), s = w(); return done({ op: 'far', call: false, off, s }); }
    case 0xeb: { const x = s8(); return done({ op: 'jmp', target: (i + x) & 0xffff }); }
    case 0xf5: return done({ op: 'cmc' });
    case 0xf6: case 0xf7: {
      const sz = op & 1 ? osz : 1, m = modrm();
      switch (m.reg) {
        case 0: case 1: return done({ op: 'test', sz, m, src: 'imm', imm: imm(sz) });
        case 2: return done({ op: 'not', sz, m, st: mem(m) });
        case 3: return done({ op: 'neg', sz, m, st: mem(m) });
        case 4: case 5: return done({ op: 'mul', signed: m.reg === 5, sz, m });
        default: return done({ op: 'div', signed: m.reg === 7, sz, m });
      }
    }
    case 0xf8: return done({ op: 'clc' });
    case 0xf9: return done({ op: 'stc' });
    case 0xfa: return done({ op: 'cli' });
    case 0xfb: return done({ op: 'sti' });
    case 0xfc: return done({ op: 'cld' });
    case 0xfd: return done({ op: 'std' });
    case 0xfe: { const m = modrm(); if (m.reg > 1) return bad('fe'); return done({ op: 'incdec', dec: m.reg === 1, sz: 1, m, st: mem(m) }); }
    case 0xff: {
      const m = modrm();
      switch (m.reg) {
        case 0: case 1: return done({ op: 'incdec', dec: m.reg === 1, sz: osz, m, st: mem(m) });
        case 2: return done({ op: 'calli', m, st: true });
        case 3: case 5: if (m.mod === 3) return bad('far indirect reg'); return done({ op: 'fari', call: m.reg === 3, m, st: m.reg === 3 });
        case 4: return done({ op: 'jmpi', m });
        case 6: return done({ op: 'push', sz: osz, src: 'rm', m, st: true });
        default: return bad('ff /7');
      }
    }
  }
  return bad('opcode ' + op.toString(16));

  /**
   * The FPU: f is the kind of operation, src/dst where a memory operand's type is given ('f32', 'f64', 'i16', 'i32',
   * 'i64'), i a stack register, pop how many registers are popped. ctl: a control instruction (it doesn't change the
   * address and opcode that fstenv stores). Not compiled: transcendental functions, 80-bit and BCD operands, fxam, fprem,
   * fscale, fxtract, fninit and the environment.
   */
  function decodeFpu() {
    const m = modrm(), n = m.reg, i = m.rm, memory = m.mod !== 3;
    const fpu = (f, o) => done({ op: 'fpu', f, fop: ((op & 7) << 8) | (m.mod << 6) | (n << 3) | i, ...(memory ? { m } : {}), ...o });
    if (memory) {
      const type = { 0xd8: 'f32', 0xdc: 'f64', 0xda: 'i32', 0xde: 'i16' }[op];
      if (type) return n === 2 || n === 3 ? fpu('com', { src: type, pop: n - 2 }) : fpu('arith', { k: n, src: type, i: 0, pop: 0 });
      const sel = `${op.toString(16)}/${n}`;
      switch (sel) {
        case 'd9/0': return fpu('ld', { src: 'f32', c1: true });
        case 'dd/0': return fpu('ld', { src: 'f64' });
        case 'df/0': return fpu('ld', { src: 'i16' });
        case 'db/0': return fpu('ld', { src: 'i32' });
        case 'df/5': return fpu('ld', { src: 'i64' });
        case 'd9/2': case 'd9/3': return fpu('st', { dst: 'f32', pop: n - 2, st: true });
        case 'dd/2': case 'dd/3': return fpu('st', { dst: 'f64', pop: n - 2, st: true });
        case 'df/1': case 'df/2': case 'df/3': return fpu('ist', { dst: 'i16', trunc: n === 1, pop: n === 2 ? 0 : 1, st: true });
        case 'db/1': case 'db/2': case 'db/3': return fpu('ist', { dst: 'i32', trunc: n === 1, pop: n === 2 ? 0 : 1, st: true });
        case 'dd/1': case 'df/7': return fpu('ist', { dst: 'i64', trunc: n === 1, pop: 1, st: true });
        case 'd9/5': return fpu('ldcw', { ctl: true });
        case 'd9/7': return fpu('stcw', { ctl: true, st: true });
        case 'dd/7': return fpu('stsw', { ctl: true, st: true });
      }
      return bad('fpu ' + sel);
    }
    switch (op) {
      case 0xd8: return n === 2 || n === 3 ? fpu('com', { i, pop: n - 2 }) : fpu('arith', { k: n, i: 0, j: i, pop: 0 });
      case 0xdc: case 0xde: { // (the sub and div forms are reversed)
        if (op === 0xde && n === 3) return i === 1 ? fpu('com', { i, pop: 2 }) : bad('fpu de/3');
        if (n === 2 || n === 3) return fpu('com', { i, pop: n === 3 || op === 0xde ? 1 : 0 });
        return fpu('arith', { k: n >= 4 ? n ^ 1 : n, i, j: 0, pop: op === 0xde ? 1 : 0 });
      }
      case 0xd9:
        if (n === 0) return fpu('ld', { i });
        if (n === 1) return fpu('xch', { i });
        if (n === 2 && i === 0) return fpu('nop', {});
        if (n === 3) return fpu('st', { i, pop: 1 });
        if (n === 4 && (i === 0 || i === 1)) return fpu(i ? 'abs' : 'chs', {});
        if (n === 4 && i === 4) return fpu('com', { zero: true, pop: 0 }); // ftst
        if (n === 5 && i < 7) return fpu('ld', { c: FPU_CONST[i], c1: true });
        if (n === 6 && i === 3) return fpu('patan', {});
        if (n === 6 && i >= 6) return fpu('rot', { by: i === 6 ? -1 : 1 });
        if (n === 7 && i === 2) return fpu('sqrt', {});
        if (n === 7 && i === 4) return fpu('rnd', {});
        if (n === 7 && i === 7) return fpu('cos', {});
        break;
      case 0xda: case 0xdb:
        if (n < 4) return fpu('cmov', { cc: [2, 4, 6, 10][n] | (op & 1), i }); // b, e, be, u
        if (op === 0xda && n === 5 && i === 1) return fpu('com', { i, pop: 2 }); // fucompp
        if (op === 0xdb && n === 4 && i === 2) return fpu('clex', { ctl: true });
        if (op === 0xdb && (n === 5 || n === 6)) return fpu('comi', { i, pop: 0 });
        break;
      case 0xdd:
        if (n === 0) return fpu('free', { i });
        if (n === 2 || n === 3) return fpu('st', { i, pop: n - 2 });
        if (n === 4 || n === 5) return fpu('com', { i, pop: n - 4 });
        break;
      case 0xdf:
        if (n === 4 && i === 0) return fpu('stsw', { ctl: true });
        if (n === 5 || n === 6) return fpu('comi', { i, pop: 1 });
        break;
    }
    return bad(`fpu ${op.toString(16)} ${n} ${i}`);
  }

  function decode0f() {
    const o = b();
    if (o >= 0x80 && o <= 0x8f) { const x = osz === 4 ? d() : (w() << 16) >> 16; return done({ op: 'jcc', cc: o & 15, target: (i + x) & 0xffff }); }
    if (o >= 0x90 && o <= 0x9f) { const m = modrm(); return done({ op: 'setcc', cc: o & 15, m, st: mem(m) }); }
    if (o >= 0x40 && o <= 0x4f) { const m = modrm(); return done({ op: 'cmov', cc: o & 15, m }); }
    if (o >= 0xc8 && o <= 0xcf) return done({ op: 'bswap', n: o & 7 });
    switch (o) {
      case 0xa0: case 0xa8: return done({ op: 'push', sz: osz, src: 'sreg', n: o === 0xa0 ? FS : GS, st: true });
      case 0xa1: case 0xa9: return done({ op: 'pop', sz: osz, dst: 'sreg', n: o === 0xa1 ? FS : GS });
      case 0xaf: { const m = modrm(); return done({ op: 'imul2', sz: osz, m, hasImm: false }); }
      case 0xb6: case 0xb7: case 0xbe: case 0xbf: { const m = modrm(); return done({ op: 'movx', signed: o >= 0xbe, ssz: o & 1 ? 2 : 1, m }); }
      case 0xb2: case 0xb4: case 0xb5: { const m = modrm(); if (m.mod === 3) return bad('lss reg'); return done({ op: 'lxs', sreg: o === 0xb2 ? SS : o === 0xb4 ? FS : GS, m }); }
      case 0xa3: case 0xab: case 0xb3: case 0xbb: { const m = modrm(); const kind = { 0xa3: 0, 0xab: 1, 0xb3: 2, 0xbb: 3 }[o]; return done({ op: 'bt', kind, m, bit: 'reg', st: kind > 0 && mem(m) }); }
      case 0xba: { const m = modrm(); if (m.reg < 4) return bad('0f ba'); const kind = m.reg - 4; return done({ op: 'bt', kind, m, bit: b(), st: kind > 0 && mem(m) }); }
      case 0xbc: case 0xbd: { const m = modrm(); return done({ op: o === 0xbc ? 'bsf' : 'bsr', m }); }
      case 0xa4: case 0xa5: case 0xac: case 0xad: {
        const m = modrm(), cnt = o & 1 ? 'cl' : b();
        return done({ op: 'shd', left: o < 0xa8, m, cnt, st: mem(m) });
      }
      case 0xb0: case 0xb1: { const m = modrm(); return done({ op: 'cmpxchg', sz: o === 0xb0 ? 1 : osz, m, st: mem(m) }); }
      case 0xc0: case 0xc1: { const m = modrm(); return done({ op: 'xadd', sz: o === 0xc0 ? 1 : osz, m, st: mem(m) }); }
    }
    return bad('0f ' + o.toString(16));
  }
}

/** Flags an instruction always writes (all of them), and the ones it reads. */
export function writes(x) {
  switch (x.op) {
    case 'alu': case 'alui': case 'test': case 'neg': case 'xadd': case 'cmpxchg': return ARITH;
    case 'incdec': return ARITH & ~CF;
    case 'mul': case 'imul2': return CF | OF;
    case 'shift': {
      if (x.cnt === 'cl' || !(x.cnt & 31)) return 0; // (a count of 0 changes nothing)
      return x.kind < 4 ? CF | OF : ARITH;
    }
    case 'shd': return x.cnt === 'cl' || !(x.cnt & 31) ? 0 : ARITH;
    case 'str': return !x.rep && (x.kind === 'cmps' || x.kind === 'scas') ? ARITH : 0;
    case 'sahf': return 0xd5;
    case 'clc': case 'stc': case 'cmc': case 'bt': return CF;
    case 'bsf': case 'bsr': return ZF;
  }
  return 0;
}
export function reads(x) {
  switch (x.op) {
    case 'jcc': case 'setcc': case 'cmov': case 'pushf': case 'int': return ARITH;
    case 'alu': case 'alui': return x.aop === 2 || x.aop === 3 ? CF : 0;
    case 'shift': return x.cnt === 'cl' ? ARITH : x.kind === 2 || x.kind === 3 ? CF : 0;
    case 'shd': return x.cnt === 'cl' ? ARITH : 0;
    case 'str': return x.rep && (x.kind === 'cmps' || x.kind === 'scas') ? ARITH : 0;
    case 'lahf': return 0xd5;
    case 'cmc': case 'salc': return CF;
    case 'loop': return x.kind === 0 || x.kind === 1 ? ZF : 0;
  }
  return 0;
}
/** Can the region end right after this instruction (a write into compiled code, I/O that needs the machine)? */
const exitsAfter = (x) => !!x.st || x.op === 'in' || x.op === 'out';
/** Can it end before (the interpreter then runs it: a divide error, the FPU's rare cases)? */
const exitsBefore = (x) => x.op === 'div' || x.op === 'fpu';

/** Where an instruction is, as one number: the segment and the offset (the same byte can be in several segments). */
export const key = (cs, ip) => cs * 0x10000 + ip;
const BIOS = 0xf000; // (its services run in the core)

/**
 * The instructions reachable from cs:entry through direct branches, as basic blocks: { blocks: [{ cs, addr, list, count }],
 * index: Map(key(cs, addr) -> block number), returnSites (after near calls) and farSites (after direct far calls): [[cs, ip]],
 * code: [[cs, offset, length]] }. mem(lin) reads a byte of the first megabyte.
 * First the code in the entry's own segment (at most `max` instructions), then what direct far calls and jumps lead to,
 * and what follows those calls (`maxFar` more). Small on purpose: the engine's optimising compiler takes much longer for
 * large functions than they gain (docs/dev/jit.md, J6); chaining connects what doesn't fit.
 * A block's list ends with a branch, an 'exit' (not compiled: the interpreter goes on there) or a 'fall' into the next
 * block; a rep string instruction ends its block too (it runs a variable number of iterations). Instructions whose
 * flags are all overwritten before anything reads them (or the region could end) get `dead` (no flag work).
 */
export function region(mem, cs0, entry, max = 50, maxFar = 50, loop = null) {
  const ins = new Map(), start = key(cs0, entry), work = [start], far = [];
  const endsBlock = (x) => BRANCH.has(x.op) || (x.op === 'str' && x.rep);
  const nextOf = (x) => key(x.cs, (x.addr + x.len) & 0xffff), targetOf = (x) => key(x.cs, x.target);
  let limit = max;
  for (;;) {
    if (!work.length) { // (near code is complete: on to the far calls)
      if (!far.length) break;
      work.push(far.shift());
      limit = max + maxFar;
    }
    if (ins.size >= limit) break;
    const a = work.pop();
    if (ins.has(a)) continue;
    const cs = Math.floor(a / 0x10000), base = cs << 4;
    // (loop: compiled code hands back to the run loop at its exit, and counts iterations where its head's block starts)
    let x = loop && a === loop.exit ? unsupported(a % 0x10000, "the loop's exit") : decode((o) => mem((base + o) & 0xfffff), a % 0x10000);
    if (loop?.contain && (x.op === 'int' || x.op === 'iret' || x.op === 'in' || x.op === 'out')) x = unsupported(x.addr, 'not in a helper');
    x.cs = cs;
    ins.set(a, x);
    if (x.op === 'exit') continue;
    // (a helper's loop is looked at whole: STI and POPF end a compiled region, the loop goes on behind them)
    if (!NO_FALL.has(x.op) || (loop?.contain && (x.op === 'sti' || x.op === 'popf'))) work.push(nextOf(x));
    if (x.target !== undefined) work.push(targetOf(x));
    if (x.op === 'far' && x.s !== BIOS) { far.push(key(x.s, x.off & 0xffff)); if (x.call) far.push(nextOf(x)); }
  }
  // leaders: the entry, branch targets, what follows a block end, exits
  const leaders = new Set([start]);
  for (const x of ins.values()) {
    if (x.target !== undefined && ins.has(targetOf(x))) leaders.add(targetOf(x));
    if (x.op === 'far' && ins.has(key(x.s, x.off & 0xffff))) leaders.add(key(x.s, x.off & 0xffff));
    if (endsBlock(x) && ins.has(nextOf(x))) leaders.add(nextOf(x));
    if (x.op === 'exit') leaders.add(key(x.cs, x.addr));
  }
  if (loop) leaders.add(loop.head);
  const order = [start, ...[...leaders].filter((l) => l !== start && ins.has(l)).sort((p, q) => p - q)];
  const blocks = order.map((l) => {
    const list = [];
    const cs = Math.floor(l / 0x10000);
    let a = l;
    for (;;) {
      const x = ins.get(a);
      if (!x) { list.push({ addr: a % 0x10000, op: 'exit', why: 'not decoded', len: 0 }); break; }
      list.push(x);
      if (x.op === 'exit' || BRANCH.has(x.op)) break;
      a = nextOf(x);
      if (leaders.has(a) || endsBlock(x)) { list.push({ addr: a % 0x10000, op: ins.has(a) ? 'fall' : 'exit', len: 0 }); break; }
    }
    // how many real instructions follow each one in its block (an exit in the middle gives the unrun ones back)
    let left = 0;
    for (let j = list.length - 1; j >= 0; j--) { list[j].rem = left; if (list[j].op !== 'fall' && list[j].op !== 'exit') left++; }
    return { cs, addr: l % 0x10000, list, count: left };
  });
  for (const bb of blocks) {
    let live = ARITH;
    for (let j = bb.list.length - 1; j >= 0; j--) {
      const x = bb.list[j], wr = writes(x);
      if (exitsAfter(x)) live = ARITH;
      if (wr) x.dead = (wr & live) === 0;
      live = (live & ~wr) | reads(x);
      if (exitsBefore(x)) live = ARITH;
    }
  }
  const decoded = [...ins.values()].filter((x) => x.op !== 'exit');
  const sites = (is) => decoded.filter((x) => is(x) && ins.has(nextOf(x))).map((x) => [x.cs, (x.addr + x.len) & 0xffff]);
  return {
    blocks, index: new Map(order.map((a, k) => [a, k])),
    returnSites: sites((x) => x.op === 'call' || x.op === 'calli'),
    farSites: sites((x) => x.op === 'far' && x.call),
    code: decoded.map((x) => [x.cs, x.addr, x.len]),
  };
}
