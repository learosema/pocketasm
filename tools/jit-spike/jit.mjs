// JIT spike: x86 real-mode code regions -> WebAssembly functions that share the core's memory.
// Scope (a proof of concept): 16-bit operands and addresses, plain real mode, the instructions below; everything else
// ends the region (the interpreter takes over there). No invalidation when code is written (none of the benchmarks
// writes its own code), no VGA planes, no 64 KB wrap of word accesses at offset FFFFh.
import { T, OP, uleb, sleb, module } from './wasm.mjs';

const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, DF = 1024, OF = 2048;
const ARITH = CF | PF | AF | ZF | SF | OF;
// lazy flag kinds (odd: 8-bit, even: 16-bit); 0: $fl holds the flags
const K = { ADD: 1, SUB: 3, LOG: 5, INC: 7, DEC: 9 };

/* ---------------------------------------------------------------- decoder */

const unsupported = (addr, why) => ({ addr, op: 'exit', why, len: 0 });

/** One instruction at cs:ip (read through rd(ip) -> byte). Returns { addr, len, op, ... } or op 'exit'. */
function decode(rd, ip) {
  let i = ip, seg = -1;
  const b = () => rd(i++ & 0xffff);
  const w = () => { const lo = b(); return lo | (b() << 8); };
  const s8 = () => (b() << 24) >> 24;
  let op;
  for (;;) {
    op = b();
    const sp = { 0x26: 0, 0x2e: 1, 0x36: 2, 0x3e: 3 }[op];
    if (sp !== undefined) { seg = sp; continue; }
    break;
  }
  const modrm = () => {
    const m = b(), mod = m >> 6, reg = (m >> 3) & 7, rm = m & 7;
    if (mod === 3) return { mod, reg, rm };
    let base = [], def = 3, disp = 0;
    if (mod === 0 && rm === 6) disp = w();
    else {
      base = [[3, 6], [3, 7], [5, 6], [5, 7], [6], [7], [5], [3]][rm];
      if (rm === 2 || rm === 3 || rm === 6) def = 2;
      if (mod === 1) disp = s8(); else if (mod === 2) disp = w();
    }
    return { mod, reg, rm, base, disp, seg: seg >= 0 ? seg : def };
  };
  const done = (o) => ({ addr: ip, len: (i - ip) & 0xffff, ...o });
  if (op < 0x40 && (op & 7) < 6) {
    const aop = op >> 3, form = op & 7;
    if (aop === 2 || aop === 3) return unsupported(ip, 'adc/sbb');
    if (form < 4) { const m = modrm(); return done({ op: 'alu', aop, sz: form & 1 ? 2 : 1, m, dir: form & 2 }); }
    return done({ op: 'alui', aop, sz: form & 1 ? 2 : 1, m: { mod: 3, rm: 0 }, imm: form & 1 ? w() : b() });
  }
  if (op >= 0x40 && op <= 0x4f) return done({ op: op < 0x48 ? 'inc' : 'dec', sz: 2, m: { mod: 3, rm: op & 7 } });
  if (op >= 0x50 && op <= 0x57) return op === 0x54 ? unsupported(ip, 'push sp') : done({ op: 'push', r: op & 7 });
  if (op >= 0x58 && op <= 0x5f) return op === 0x5c ? unsupported(ip, 'pop sp') : done({ op: 'pop', r: op & 7 });
  if (op >= 0xb0 && op <= 0xbf) { const sz = op >= 0xb8 ? 2 : 1; return done({ op: 'movi', sz, m: { mod: 3, rm: op & 7 }, imm: sz === 2 ? w() : b() }); }
  if (op >= 0x70 && op <= 0x7f) { const d = s8(); return done({ op: 'jcc', cc: op & 15, target: (i + d) & 0xffff }); }
  switch (op) {
    case 0x80: case 0x81: case 0x83: {
      const m = modrm();
      if (m.reg === 2 || m.reg === 3) return unsupported(ip, 'adc/sbb');
      const sz = op === 0x80 ? 1 : 2;
      const imm = op === 0x81 ? w() : op === 0x83 ? s8() & 0xffff : b();
      return done({ op: 'alui', aop: m.reg, sz, m, imm });
    }
    case 0x84: case 0x85: { const m = modrm(); return done({ op: 'alu', aop: 8, sz: op & 1 ? 2 : 1, m, dir: 0 }); } // test
    case 0xa8: return done({ op: 'alui', aop: 8, sz: 1, m: { mod: 3, rm: 0 }, imm: b() });
    case 0xa9: return done({ op: 'alui', aop: 8, sz: 2, m: { mod: 3, rm: 0 }, imm: w() });
    case 0x88: case 0x89: case 0x8a: case 0x8b: { const m = modrm(); return done({ op: 'mov', sz: op & 1 ? 2 : 1, m, dir: op & 2 }); }
    case 0x8d: { const m = modrm(); if (m.mod === 3) return unsupported(ip, 'lea reg'); return done({ op: 'lea', m }); }
    case 0xc6: case 0xc7: { const m = modrm(); if (m.reg) return unsupported(ip, 'c6/c7'); const sz = op & 1 ? 2 : 1; return done({ op: 'movi', sz, m, imm: sz === 2 ? w() : b() }); }
    case 0xa0: case 0xa1: case 0xa2: case 0xa3: {
      const disp = w(), m = { mod: 0, reg: 0, rm: 6, base: [], disp, seg: seg >= 0 ? seg : 3 };
      return done({ op: 'mov', sz: op & 1 ? 2 : 1, m, dir: !(op & 2) });
    }
    case 0x90: return done({ op: 'nop' });
    case 0xac: case 0xad: return done({ op: 'lods', sz: op & 1 ? 2 : 1, seg: seg >= 0 ? seg : 3 });
    case 0xaa: case 0xab: return done({ op: 'stos', sz: op & 1 ? 2 : 1 });
    case 0xd0: case 0xd1: case 0xc1: case 0xc0: {
      const m = modrm();
      if (m.reg !== 4 && m.reg !== 5) return unsupported(ip, 'shift kind');
      const cnt = op >= 0xd0 ? 1 : b() & 31;
      return done({ op: 'shift', kind: m.reg, sz: op & 1 ? 2 : 1, m, cnt });
    }
    case 0xeb: { const d = s8(); return done({ op: 'jmp', target: (i + d) & 0xffff }); }
    case 0xe9: { const d = w(); return done({ op: 'jmp', target: (i + d) & 0xffff }); }
    case 0xe8: { const d = w(); return done({ op: 'call', target: (i + d) & 0xffff }); }
    case 0xc3: return done({ op: 'ret' });
    case 0xe2: { const d = s8(); return done({ op: 'loop', target: (i + d) & 0xffff }); }
    case 0xfe: { const m = modrm(); if (m.reg > 1) return unsupported(ip, 'fe'); return done({ op: m.reg ? 'dec' : 'inc', sz: 1, m }); }
    case 0xff: {
      const m = modrm();
      if (m.reg === 0 || m.reg === 1) return done({ op: m.reg ? 'dec' : 'inc', sz: 2, m });
      if (m.reg === 4) return done({ op: 'jmpi', m });
      return unsupported(ip, 'ff');
    }
    case 0xf7: { const m = modrm(); if (m.reg !== 4 && m.reg !== 5) return unsupported(ip, 'f7'); return done({ op: m.reg === 5 ? 'imul1' : 'mul1', m }); }
    case 0x69: case 0x6b: { const m = modrm(); const imm = op === 0x69 ? w() : s8() & 0xffff; return done({ op: 'imul3', m, imm }); }
  }
  return unsupported(ip, 'opcode ' + op.toString(16));
}

/* ---------------------------------------------------------------- regions */

/** The instructions reachable from `entry` (direct branches within the code segment, up to `max`). */
function region(rd, entry, seeds = [], max = 400) {
  const ins = new Map(), work = [entry, ...seeds];
  while (work.length && ins.size < max) {
    const a = work.pop();
    if (ins.has(a)) continue;
    const x = decode(rd, a);
    ins.set(a, x);
    if (x.op === 'exit') continue;
    const next = (a + x.len) & 0xffff;
    if (x.op !== 'jmp' && x.op !== 'ret' && x.op !== 'jmpi') work.push(next);
    if (x.target !== undefined) work.push(x.target);
  }
  // leaders: the entry, branch targets, what follows a branch, call return sites, exits
  const leaders = new Set([entry, ...seeds.filter((a) => ins.has(a))]);
  for (const x of ins.values()) {
    if (x.target !== undefined && ins.has(x.target)) leaders.add(x.target);
    if (['jcc', 'jmp', 'call', 'ret', 'loop', 'jmpi'].includes(x.op)) { const n = (x.addr + x.len) & 0xffff; if (ins.has(n)) leaders.add(n); }
    if (x.op === 'exit') leaders.add(x.addr);
  }
  // basic blocks
  const order = [entry, ...[...leaders].filter((l) => l !== entry && ins.has(l)).sort((p, q) => p - q)];
  const blocks = order.map((l) => {
    const list = [];
    let a = l;
    for (;;) {
      const x = ins.get(a);
      if (!x) { list.push({ addr: a, op: 'exit', why: 'not decoded', len: 0 }); break; }
      list.push(x);
      if (x.op === 'exit' || ['jcc', 'jmp', 'call', 'ret', 'loop', 'jmpi'].includes(x.op)) break;
      a = (a + x.len) & 0xffff;
      if (leaders.has(a)) { list.push({ addr: a, op: 'fall' }); break; }
    }
    return { addr: l, list };
  });
  // dead flags: walking each block backwards (everything is live at its end, and at a jcc)
  const writes = (x) => (x.op === 'alu' || x.op === 'alui' || x.op === 'shift' ? ARITH : x.op === 'inc' || x.op === 'dec' ? ARITH & ~CF : x.op === 'mul1' || x.op === 'imul1' || x.op === 'imul3' ? CF | OF : 0);
  const reads = (x) => (x.op === 'jcc' ? ARITH : 0);
  for (const bb of blocks) {
    let live = ARITH;
    for (let j = bb.list.length - 1; j >= 0; j--) {
      const x = bb.list[j], wr = writes(x);
      if (wr) { x.dead = (wr & live) === 0; live &= ~wr; }
      live |= reads(x);
    }
  }
  return { blocks, index: new Map(order.map((a, k) => [a, k])), returnSites: [...ins.values()].filter((x) => x.op === 'call').map((x) => (x.addr + x.len) & 0xffff) };
}

/* ---------------------------------------------------------------- code generation */

export class Jit {
  constructor(m) {
    this.m = m; this.x = m.x;
    this.R = this.x.pa_regs(); this.S = this.x.pa_segs(); this.M = this.x.pa_mem();
    const u32 = () => new Uint32Array(this.x.memory.buffer);
    // the offsets of ip, fl and icount in the CPU (found by writing marker values)
    const find = (set, v, read) => { set(v); for (let o = 0; o < 128; o += 4) if (read(this.R + o) === v) return this.R + o; throw new Error('not found'); };
    const ip0 = this.x.pa_get_ip(), fl0 = this.x.pa_get_fl(), ic0 = this.x.pa_get_icount();
    this.IP = find((v) => this.x.pa_set_ip(v), 0xbeef, (a) => u32()[a >> 2]);
    this.FL = find((v) => this.x.pa_set_fl(v), 0x00a50c02, (a) => u32()[a >> 2]);
    this.IC = find((v) => this.x.pa_set_icount(v), 123456789.5, (a) => new Float64Array(this.x.memory.buffer)[a >> 3]);
    this.x.pa_set_ip(ip0); this.x.pa_set_fl(fl0); this.x.pa_set_icount(ic0);
    this.cache = new Map(); this.hits = new Map(); this.compiled = 0; this.compileMs = 0; this.failed = new Set();
  }

  /** Compiles the region at cs:ip (linear lin) into a function (budget) -> instructions executed. */
  compile(cs, ip, seeds = []) {
    const t0 = performance.now();
    const mem = this.m.mem, base = cs << 4;
    const rd = (o) => mem[(base + o) & 0xfffff];
    const reg = region(rd, ip, seeds);
    const { R, S, M } = this;
    const N = reg.blocks.length;
    // locals: 0 budget (param); 1..8 r0-r7; 9 fk 10 fr 11 fa 12 fb 13 fl; 14..19 segment bases; 20 t 21 ta 22 tb 23 addr 24 pc 25 ipx 26 budget0 27 t2
    const L = { budget: 0, r: (n) => 1 + n, fk: 9, fr: 10, fa: 11, fb: 12, fl: 13, sb: (s) => 14 + s, t: 20, ta: 21, tb: 22, addr: 23, pc: 24, ipx: 25, b0: 26, t2: 27 };
    const c = [];
    const e = (...xs) => { for (const x of xs) c.push(x); };
    const get = (l) => e(OP.local_get, ...uleb(l));
    const set = (l) => e(OP.local_set, ...uleb(l));
    const tee = (l) => e(OP.local_tee, ...uleb(l));
    const k = (v) => e(OP.i32_const, ...sleb(v | 0));
    const memarg = (align, off) => e(...uleb(align), ...uleb(off >>> 0));
    let depth = 0; // extra nesting inside a block's code (ifs)
    let blockNo = 0;
    const toL = () => N - 1 - blockNo + depth, toExit = () => N - blockNo + depth;
    const brL = () => e(OP.br, ...uleb(toL())), brExit = () => e(OP.br, ...uleb(toExit()));
    const If = (body, elseBody) => { e(OP.if, T.void); depth++; body(); if (elseBody) { e(OP.else); elseBody(); } depth--; e(OP.end); };
    const exitTo = (ipStatic) => { k(ipStatic); set(L.ipx); brExit(); };
    const goTo = (target) => { if (reg.index.has(target)) { k(reg.index.get(target)); set(L.pc); brL(); } else exitTo(target); };
    const mat = () => { get(L.fk); get(L.fr); get(L.fa); get(L.fb); get(L.fl); e(OP.call, 1); set(L.fl); k(0); set(L.fk); };
    // registers
    const getR = (n, sz) => {
      if (sz === 2) { get(L.r(n)); k(0xffff); e(OP.i32_and); }
      else if (n < 4) { get(L.r(n)); k(0xff); e(OP.i32_and); }
      else { get(L.r(n - 4)); k(8); e(OP.i32_shr_u); k(0xff); e(OP.i32_and); }
    };
    const setR = (n, sz) => { // the value is on the stack
      set(L.t2);
      if (sz === 2) { get(L.r(n)); k(0xffff0000); e(OP.i32_and); get(L.t2); k(0xffff); e(OP.i32_and); e(OP.i32_or); set(L.r(n)); }
      else if (n < 4) { get(L.r(n)); k(0xffffff00); e(OP.i32_and); get(L.t2); k(0xff); e(OP.i32_and); e(OP.i32_or); set(L.r(n)); }
      else { get(L.r(n - 4)); k(0xffff00ff); e(OP.i32_and); get(L.t2); k(0xff); e(OP.i32_and); k(8); e(OP.i32_shl); e(OP.i32_or); set(L.r(n - 4)); }
    };
    // effective addresses
    const offset = (m) => { // the 16-bit offset on the stack
      k(m.disp & 0xffff);
      for (const r of m.base) { get(L.r(r)); e(OP.i32_add); }
      k(0xffff); e(OP.i32_and);
    };
    const addr = (m) => { offset(m); get(L.sb(m.seg)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); };
    const load = (sz) => { e(sz === 2 ? OP.i32_load16_u : OP.i32_load8_u); memarg(0, M); };
    const store = (sz) => { e(sz === 2 ? OP.i32_store16 : OP.i32_store8); memarg(0, M); };
    const readE = (m, sz) => { if (m.mod === 3) getR(m.rm, sz); else { addr(m); tee(L.addr); load(sz); } };
    const writeE = (m, sz, local) => { if (m.mod === 3) { get(local); setR(m.rm, sz); } else { get(L.addr); get(local); store(sz); } };
    const mask = (sz) => (sz === 2 ? 0xffff : 0xff);
    const lazy = (kind, sz) => { k(kind + (sz === 2 ? 1 : 0)); set(L.fk); };
    const aluOp = (aop, sz, dead) => { // ta op tb -> t (masked); flags lazy (fr, fa, fb) unless dead
      if (aop === 0) { get(L.ta); get(L.tb); e(OP.i32_add); k(mask(sz)); e(OP.i32_and); }
      else if (aop === 5 || aop === 7) { get(L.ta); get(L.tb); e(OP.i32_sub); k(mask(sz)); e(OP.i32_and); }
      else { get(L.ta); get(L.tb); e(aop === 1 ? OP.i32_or : aop === 6 ? OP.i32_xor : OP.i32_and); }
      set(L.t);
      if (dead) return;
      get(L.t); set(L.fr); lazy(aop === 0 ? K.ADD : aop === 5 || aop === 7 ? K.SUB : K.LOG, sz);
      get(L.ta); set(L.fa); get(L.tb); set(L.fb);
    };
    const cond = (cc) => { // 0/1 on the stack
      mat();
      const bit = (f) => { get(L.fl); k(f); e(OP.i32_and); };
      const base = cc >> 1;
      if (base === 0) bit(OF); else if (base === 1) bit(CF); else if (base === 2) bit(ZF); else if (base === 3) bit(CF | ZF);
      else if (base === 4) bit(SF); else if (base === 5) bit(PF);
      else if (base === 6) { get(L.fl); k(7); e(OP.i32_shr_u); get(L.fl); k(11); e(OP.i32_shr_u); e(OP.i32_xor); k(1); e(OP.i32_and); }
      else { bit(ZF); get(L.fl); k(7); e(OP.i32_shr_u); get(L.fl); k(11); e(OP.i32_shr_u); e(OP.i32_xor); k(1); e(OP.i32_and); e(OP.i32_or); }
      if (cc & 1) e(OP.i32_eqz); else { k(0); e(OP.i32_ne); }
    };
    const push16 = (pushValue) => { // the value comes from pushValue()
      get(L.r(4)); k(2); e(OP.i32_sub); k(0xffff); e(OP.i32_and); set(L.t);
      get(L.r(4)); k(0xffff0000); e(OP.i32_and); get(L.t); e(OP.i32_or); set(L.r(4));
      get(L.t); get(L.sb(2)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); pushValue(); store(2);
    };
    const pop16 = () => { // the value on the stack
      get(L.r(4)); k(0xffff); e(OP.i32_and); get(L.sb(2)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); load(2);
      get(L.r(4)); k(0xffff0000); e(OP.i32_and); get(L.r(4)); k(2); e(OP.i32_add); k(0xffff); e(OP.i32_and); e(OP.i32_or); set(L.r(4));
    };
    const indirect = (sites) => { // the target ip in t: a known block, else exit there
      for (const a of sites) { if (!reg.index.has(a)) continue; get(L.t); k(a); e(OP.i32_eq); If(() => { k(reg.index.get(a)); set(L.pc); brL(); }); }
      get(L.t); set(L.ipx); brExit();
    };

    const gen = (x) => {
      const next = (x.addr + x.len) & 0xffff;
      switch (x.op) {
        case 'nop': return;
        case 'fall': goTo(x.addr); return;
        case 'exit': exitTo(x.addr); return;
        case 'mov':
          if (x.dir) { readE(x.m, x.sz); setR(x.m.reg, x.sz); }
          else { getR(x.m.reg, x.sz); set(L.t); if (x.m.mod !== 3) { addr(x.m); set(L.addr); } writeE(x.m, x.sz, L.t); }
          return;
        case 'movi': k(x.imm); set(L.t); if (x.m.mod !== 3) { addr(x.m); set(L.addr); } writeE(x.m, x.sz, L.t); return;
        case 'lea': offset(x.m); setR(x.m.reg, 2); return;
        case 'alu': case 'alui': {
          const sz = x.sz;
          if (x.op === 'alu' && x.dir) { getR(x.m.reg, sz); set(L.ta); readE(x.m, sz); set(L.tb); }
          else if (x.op === 'alu') { readE(x.m, sz); set(L.ta); getR(x.m.reg, sz); set(L.tb); }
          else { readE(x.m, sz); set(L.ta); k(x.imm & mask(sz)); set(L.tb); }
          aluOp(x.aop === 8 ? 4 : x.aop, sz, x.dead);
          if (x.aop === 7 || x.aop === 8) return; // cmp, test
          if (x.op === 'alu' && x.dir) { get(L.t); setR(x.m.reg, sz); } else writeE(x.m, sz, L.t);
          return;
        }
        case 'inc': case 'dec': {
          if (x.dead) { readE(x.m, x.sz); k(1); e(x.op === 'inc' ? OP.i32_add : OP.i32_sub); k(mask(x.sz)); e(OP.i32_and); set(L.t); writeE(x.m, x.sz, L.t); return; }
          mat();
          readE(x.m, x.sz); set(L.fa);
          get(L.fa); k(1); e(x.op === 'inc' ? OP.i32_add : OP.i32_sub); k(mask(x.sz)); e(OP.i32_and); set(L.fr);
          lazy(x.op === 'inc' ? K.INC : K.DEC, x.sz);
          writeE(x.m, x.sz, L.fr);
          return;
        }
        case 'shift': {
          const bits = x.sz * 8, cnt = x.cnt;
          if (!cnt) return;
          if (x.dead) {
            readE(x.m, x.sz);
            if (cnt >= bits) { e(OP.drop); k(0); } else { k(cnt); e(x.kind === 4 ? OP.i32_shl : OP.i32_shr_u); k(mask(x.sz)); e(OP.i32_and); }
            set(L.t); writeE(x.m, x.sz, L.t); return;
          }
          mat();
          readE(x.m, x.sz); set(L.ta);
          // res, then cf and of into tb (as flag bits)
          if (x.kind === 4) {
            if (cnt >= bits) k(0); else { get(L.ta); k(cnt); e(OP.i32_shl); k(mask(x.sz)); e(OP.i32_and); }
            set(L.fr);
            if (cnt <= bits) { get(L.ta); k(bits - cnt); e(OP.i32_shr_u); k(1); e(OP.i32_and); } else k(0);
            set(L.tb); // cf
            get(L.fr); k(bits - 1); e(OP.i32_shr_u); get(L.tb); e(OP.i32_xor); k(1); e(OP.i32_and); set(L.t); // of
          } else {
            if (cnt >= bits) k(0); else { get(L.ta); k(cnt); e(OP.i32_shr_u); }
            set(L.fr);
            if (cnt <= bits) { get(L.ta); k(cnt - 1); e(OP.i32_shr_u); k(1); e(OP.i32_and); } else k(0);
            set(L.tb);
            get(L.ta); k(bits - 1); e(OP.i32_shr_u); k(1); e(OP.i32_and); set(L.t);
          }
          // flags: SZP of res (the LOG kind clears CF, OF, AF), then CF and OF
          k(K.LOG + (x.sz === 2 ? 1 : 0)); get(L.fr); k(0); k(0); get(L.fl); e(OP.call, 1);
          get(L.tb); e(OP.i32_or); get(L.t); k(11); e(OP.i32_shl); e(OP.i32_or); set(L.fl); k(0); set(L.fk);
          writeE(x.m, x.sz, L.fr);
          return;
        }
        case 'mul1': case 'imul1': {
          readE(x.m, 2);
          if (x.op === 'imul1') { k(16); e(OP.i32_shl); k(16); e(OP.i32_shr_s); getR(0, 2); k(16); e(OP.i32_shl); k(16); e(OP.i32_shr_s); }
          else getR(0, 2);
          e(OP.i32_mul); set(L.t);
          get(L.t); setR(0, 2); get(L.t); k(16); e(OP.i32_shr_u); setR(2, 2);
          if (x.dead) return;
          mat();
          // over: imul: p != sx(lo); mul: hi != 0
          if (x.op === 'imul1') { get(L.t); get(L.t); k(16); e(OP.i32_shl); k(16); e(OP.i32_shr_s); e(OP.i32_ne); }
          else { get(L.t); k(16); e(OP.i32_shr_u); k(0); e(OP.i32_ne); }
          set(L.tb);
          get(L.fl); k(~(CF | OF)); e(OP.i32_and); k(CF | OF); k(0); get(L.tb); e(OP.select); e(OP.i32_or); set(L.fl);
          return;
        }
        case 'imul3': {
          readE(x.m, 2); k(16); e(OP.i32_shl); k(16); e(OP.i32_shr_s); k((x.imm << 16) >> 16); e(OP.i32_mul); set(L.t);
          get(L.t); setR(x.m.reg, 2);
          if (x.dead) return;
          mat();
          get(L.t); get(L.t); k(16); e(OP.i32_shl); k(16); e(OP.i32_shr_s); e(OP.i32_ne); set(L.tb);
          get(L.fl); k(~(CF | OF)); e(OP.i32_and); k(CF | OF); k(0); get(L.tb); e(OP.select); e(OP.i32_or); set(L.fl);
          return;
        }
        case 'push': push16(() => getR(x.r, 2)); return;
        case 'pop': pop16(); setR(x.r, 2); return;
        case 'lods': case 'stos': {
          const si = x.op === 'lods' ? 6 : 7;
          if (x.op === 'lods') { getR(6, 2); get(L.sb(x.seg)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); load(x.sz); setR(0, x.sz); }
          else { getR(7, 2); get(L.sb(0)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); getR(0, x.sz); store(x.sz); }
          // si/di += DF ? -sz : sz
          getR(si, 2); k(-x.sz); k(x.sz); get(L.fl); k(DF); e(OP.i32_and); e(OP.select); e(OP.i32_add); setR(si, 2);
          return;
        }
        case 'jcc': cond(x.cc); If(() => goTo(x.target)); goTo(next); return;
        case 'jmp': goTo(x.target); return;
        case 'loop':
          getR(1, 2); k(1); e(OP.i32_sub); setR(1, 2);
          getR(1, 2); If(() => goTo(x.target)); goTo(next); return;
        case 'call': push16(() => k(next)); goTo(x.target); return;
        case 'ret': pop16(); set(L.t); indirect(reg.returnSites); return;
        case 'jmpi': readE(x.m, 2); set(L.t); indirect([...reg.index.keys()]); return;
      }
      throw new Error('no codegen for ' + x.op);
    };

    // entry: registers into locals
    for (let n = 0; n < 8; n++) { k(R + 4 * n); e(OP.i32_load); memarg(2, 0); set(L.r(n)); }
    for (let s = 0; s < 6; s++) { k(S + 2 * s); e(OP.i32_load16_u); memarg(1, 0); k(4); e(OP.i32_shl); set(L.sb(s)); }
    k(this.FL); e(OP.i32_load); memarg(2, 0); set(L.fl);
    get(L.budget); set(L.b0);
    e(OP.block, T.void, OP.loop, T.void);
    for (let i = 0; i < N; i++) e(OP.block, T.void);
    get(L.pc); e(OP.br_table, ...uleb(N), ...Array.from({ length: N }, (_, i) => uleb(i)).flat(), ...uleb(0));
    for (blockNo = 0; blockNo < N; blockNo++) {
      e(OP.end); // the block whose end leads here
      const bb = reg.blocks[blockNo];
      const count = bb.list.filter((x) => x.op !== 'fall' && x.op !== 'exit').length;
      // budget: leave before the block if it doesn't fit
      get(L.budget); k(count); e(OP.i32_lt_s); If(() => exitTo(bb.addr));
      get(L.budget); k(count); e(OP.i32_sub); set(L.budget);
      for (const x of bb.list) gen(x);
    }
    e(OP.end, OP.end); // loop, exit block
    // write back
    for (let n = 0; n < 8; n++) { k(R + 4 * n); get(L.r(n)); e(OP.i32_store); memarg(2, 0); }
    k(this.IP); get(L.ipx); e(OP.i32_store); memarg(2, 0);
    mat(); k(this.FL); get(L.fl); e(OP.i32_store); memarg(2, 0);
    k(this.IC); k(this.IC); e(OP.f64_load); memarg(3, 0); get(L.b0); get(L.budget); e(OP.i32_sub); e(OP.f64_convert_i32_u); e(OP.f64_add); e(OP.f64_store); memarg(3, 0);
    get(L.b0); get(L.budget); e(OP.i32_sub);

    const bytes = module({
      types: [[[T.i32], [T.i32]], [[T.i32, T.i32, T.i32, T.i32, T.i32], [T.i32]]],
      funcs: [{ type: 0, locals: [[27, T.i32]], body: c }, { type: 1, locals: [[3, T.i32]], body: matBody() }],
      exports: [['run', 0]],
    });
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { mem: this.x.memory } });
    this.compiled++; this.compileMs += performance.now() - t0;
    return { fn: inst.exports.run, cs, ip, seeds, exits: new Map(), index: reg.index, entryOk: reg.blocks[0].list[0].op !== 'exit', blocks: N, instrs: reg.blocks.reduce((s, b) => s + b.list.length, 0), size: bytes.length };
  }

  /** Runs until icount reaches `limit`: compiled regions where there are, the interpreter elsewhere. */
  run(limit, threshold = 50, { events = false } = {}) {
    this.jitInstr = 0; this.interpInstr = 0;
    const x = this.x, u16 = () => new Uint16Array(x.memory.buffer);
    while (x.pa_get_icount() < limit) {
      const cs = u16()[this.S / 2 + 1], ip = x.pa_get_ip(), lin = ((cs << 4) + ip) & 0xfffff;
      let f = this.cache.get(lin);
      if (f === undefined) {
        const h = (this.hits.get(lin) || 0) + 1;
        this.hits.set(lin, h);
        if (h >= threshold && !this.failed.has(lin)) {
          const r = this.compile(cs, ip);
          f = r.entryOk ? r : null;
          this.cache.set(lin, f);
        }
      }
      const left = limit - x.pa_get_icount();
      const room = events ? Math.max(0, Math.min(left, x.pa_get_next_tick() - x.pa_get_icount())) : left;
      if (f && room > 0) {
        const n = f.fn(Math.min(room, 1e6));
        this.jitInstr += n;
        if (n > 0) {
          // a hot exit target in the same code segment (an indirect jump's, a return's): compile it into the region
          const to = x.pa_get_ip();
          if (u16()[this.S / 2 + 1] === cs && !f.index.has(to) && f.seeds.length < 16) {
            const c2 = (f.exits.get(to) || 0) + 1;
            f.exits.set(to, c2);
            if (c2 === threshold) { const g = this.compile(cs, ip, [...f.seeds, to]); if (g.entryOk) this.cache.set(lin, g); }
          }
          continue;
        }
      }
      const before = x.pa_get_icount();
      if (events) x.pa_run(1); else x.pa_cpu_step();
      this.interpInstr += x.pa_get_icount() - before;
    }
  }
}

/** mat(kind, res, a, b, fl) -> the flags (see K). */
function matBody() {
  const c = [];
  const e = (...xs) => { for (const x of xs) c.push(x); };
  const get = (l) => e(OP.local_get, l), set = (l) => e(OP.local_set, l), k = (v) => e(OP.i32_const, ...sleb(v | 0));
  // params 0 k 1 r 2 a 3 b 4 fl; locals 5 f 6 mask 7 sign
  get(0); e(OP.i32_eqz); e(OP.if, T.void); get(4); e(OP.return); e(OP.end);
  get(0); k(1); e(OP.i32_and); e(OP.if, T.void); k(0xff); set(6); k(0x80); set(7); e(OP.else); k(0xffff); set(6); k(0x8000); set(7); e(OP.end);
  get(1); get(6); e(OP.i32_and); set(1);
  get(4); k(~ARITH); e(OP.i32_and); set(5);
  // INC/DEC keep CF
  get(0); k(7); e(OP.i32_ge_u); e(OP.if, T.void); get(5); get(4); k(CF); e(OP.i32_and); e(OP.i32_or); set(5); e(OP.end);
  const orIf = (flag) => { e(OP.if, T.void); get(5); k(flag); e(OP.i32_or); set(5); e(OP.end); };
  get(1); e(OP.i32_eqz); orIf(ZF);
  get(1); get(7); e(OP.i32_and); orIf(SF);
  get(1); k(0xff); e(OP.i32_and); e(OP.i32_popcnt); k(1); e(OP.i32_and); e(OP.i32_eqz); orIf(PF);
  // kind base: 1 ADD 2 SUB 3 LOG 4 INC 5 DEC
  const kb = (v) => { get(0); k(1); e(OP.i32_add); k(1); e(OP.i32_shr_u); k(v); e(OP.i32_eq); };
  const af = () => { get(2); get(3); e(OP.i32_xor); get(1); e(OP.i32_xor); k(0x10); e(OP.i32_and); orIf(AF); };
  kb(1); e(OP.if, T.void);
  get(1); get(2); get(6); e(OP.i32_and); e(OP.i32_lt_u); orIf(CF);
  get(2); get(1); e(OP.i32_xor); get(3); get(1); e(OP.i32_xor); e(OP.i32_and); get(7); e(OP.i32_and); orIf(OF);
  af();
  e(OP.end);
  kb(2); e(OP.if, T.void);
  get(2); get(3); e(OP.i32_lt_u); orIf(CF);
  get(2); get(3); e(OP.i32_xor); get(2); get(1); e(OP.i32_xor); e(OP.i32_and); get(7); e(OP.i32_and); orIf(OF);
  af();
  e(OP.end);
  kb(4); e(OP.if, T.void); get(1); get(7); e(OP.i32_eq); orIf(OF); get(2); k(1); e(OP.i32_xor); get(1); e(OP.i32_xor); k(0x10); e(OP.i32_and); orIf(AF); e(OP.end);
  kb(5); e(OP.if, T.void); get(2); get(7); e(OP.i32_eq); orIf(OF); get(2); k(1); e(OP.i32_xor); get(1); e(OP.i32_xor); k(0x10); e(OP.i32_and); orIf(AF); e(OP.end);
  get(5);
  return c;
}
