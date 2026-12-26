// The JIT's back end: a region (x86.js) -> the bytes of a wasm module whose function run(budget) executes it on the
// core's CPU state, in the core's memory, and returns how many instructions it ran.
//
// - Registers live in locals (read at entry, written back at the exit); segment bases too (J1 doesn't load segments).
// - Flags are lazy: the last operation's kind, result and operands; materialized (mat) when read and at the exit.
// - The blocks are a br_table dispatch loop; before each block the budget is checked (leave if the block doesn't fit),
//   so timer and sound events stay exact to the instruction.
// - Memory: byte addresses wrap at 1 MB (A20 off), word accesses at offset FFFFh wrap inside the segment (a helper
//   does those byte by byte). Every store checks the core's code map: a write into compiled code ends the region
//   right after that instruction and tells the core where (it throws the code away).
import { T, OP, uleb, sleb, module } from './wasm.js';
import { CF, PF, AF, ZF, SF, DF, OF, ARITH } from './x86.js';

// lazy flag kinds (odd: 8-bit, even: 16-bit); 0: $fl holds the flags
const K = { ADD: 1, SUB: 3, LOG: 5, INC: 7, DEC: 9 };
// function indices in the module
const F_MAT = 1, F_LD16 = 2, F_ST16 = 3;

/**
 * lay: the core's addresses { R, S, IP, FL, M (memory base), CM (code map), SMC (smc address + 1), SMCLEN }.
 * Returns the module's bytes.
 */
export function generate(reg, lay) {
  const { R, S, M, CM } = lay;
  const N = reg.blocks.length;
  // locals: 0 budget (param); 1..8 r0-r7; 9 fk 10 fr 11 fa 12 fb 13 fl; 14..19 segment bases;
  // 20 t 21 ta 22 tb 23 addr 24 pc 25 ipx 26 budget0 27 t2 28 off 29 hit
  const L = { budget: 0, r: (n) => 1 + n, fk: 9, fr: 10, fa: 11, fb: 12, fl: 13, sb: (s) => 14 + s, t: 20, ta: 21, tb: 22, addr: 23, pc: 24, ipx: 25, b0: 26, t2: 27, off: 28, hit: 29 };
  const NLOCALS = 29;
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
  const IfI32 = (body, elseBody) => { e(OP.if, T.i32); depth++; body(); e(OP.else); elseBody(); depth--; e(OP.end); };
  const exitTo = (ipStatic) => { k(ipStatic); set(L.ipx); brExit(); };
  const goTo = (target) => { if (reg.index.has(target)) { k(reg.index.get(target)); set(L.pc); brL(); } else exitTo(target); };
  const mat = () => { get(L.fk); get(L.fr); get(L.fa); get(L.fb); get(L.fl); e(OP.call, F_MAT); set(L.fl); k(0); set(L.fk); };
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
  // effective addresses: the 16-bit offset into L.off, the linear address into L.addr
  const offset = (m) => { // the 16-bit offset on the stack
    k(m.disp & 0xffff);
    for (const r of m.base) { get(L.r(r)); e(OP.i32_add); }
    k(0xffff); e(OP.i32_and);
  };
  const at = (seg, emitOff) => { emitOff(); tee(L.off); get(L.sb(seg)); e(OP.i32_add); k(0xfffff); e(OP.i32_and); set(L.addr); };
  const ea = (m) => at(m.seg, () => offset(m));
  // a word at offset FFFFh or at linear FFFFFh: byte by byte (the helpers); else one access
  const wordFast = () => { get(L.off); k(0xffff); e(OP.i32_ne); get(L.addr); k(0xfffff); e(OP.i32_ne); e(OP.i32_and); };
  const load = (sz, seg) => { // the value on the stack
    if (sz === 1) { get(L.addr); e(OP.i32_load8_u); memarg(0, M); return; }
    wordFast(); IfI32(() => { get(L.addr); e(OP.i32_load16_u); memarg(0, M); }, () => { get(L.sb(seg)); get(L.off); e(OP.call, F_LD16); });
  };
  // a store, then the code map check: a hit ends the region after this instruction (at `after`, `rem` unrun)
  const store = (sz, seg, local, x, after) => {
    k(0); set(L.hit);
    if (sz === 1) {
      get(L.addr); get(local); e(OP.i32_store8); memarg(0, M);
      get(L.addr); k(3); e(OP.i32_shr_u); e(OP.i32_load8_u); memarg(0, CM); get(L.addr); k(7); e(OP.i32_and); e(OP.i32_shr_u); k(1); e(OP.i32_and);
      If(() => { get(L.addr); k(1); e(OP.i32_add); set(L.hit); });
    } else {
      wordFast();
      If(() => {
        get(L.addr); get(local); e(OP.i32_store16); memarg(0, M);
        get(L.addr); k(3); e(OP.i32_shr_u); e(OP.i32_load16_u); memarg(0, CM); get(L.addr); k(7); e(OP.i32_and); e(OP.i32_shr_u); k(3); e(OP.i32_and);
        If(() => { get(L.addr); k(1); e(OP.i32_add); set(L.hit); });
      }, () => { get(L.sb(seg)); get(L.off); get(local); e(OP.call, F_ST16); set(L.hit); });
    }
    get(L.hit);
    If(() => {
      k(lay.SMC); get(L.hit); e(OP.i32_store); memarg(2, 0);
      k(lay.SMCLEN); k(2); e(OP.i32_store); memarg(2, 0);
      if (x.rem) { get(L.budget); k(x.rem); e(OP.i32_add); set(L.budget); }
      if (typeof after === 'function') { after(); set(L.ipx); brExit(); } else exitTo(after);
    });
  };
  const readE = (m, sz) => { if (m.mod === 3) getR(m.rm, sz); else { ea(m); load(sz, m.seg); } };
  const writeE = (m, sz, local, x) => { if (m.mod === 3) { get(local); setR(m.rm, sz); } else store(sz, m.seg, local, x, (x.addr + x.len) & 0xffff); };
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
  const push16 = (pushValue, x, after) => { // the value comes from pushValue()
    get(L.r(4)); k(2); e(OP.i32_sub); k(0xffff); e(OP.i32_and); set(L.t);
    get(L.r(4)); k(0xffff0000); e(OP.i32_and); get(L.t); e(OP.i32_or); set(L.r(4));
    at(2, () => get(L.t));
    pushValue(); set(L.t);
    store(2, 2, L.t, x, after);
  };
  const pop16 = () => { // the value on the stack
    at(2, () => getR(4, 2)); load(2, 2);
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
        else { getR(x.m.reg, x.sz); set(L.t); if (x.m.mod !== 3) ea(x.m); writeE(x.m, x.sz, L.t, x); }
        return;
      case 'movi': k(x.imm); set(L.t); if (x.m.mod !== 3) ea(x.m); writeE(x.m, x.sz, L.t, x); return;
      case 'lea': offset(x.m); setR(x.m.reg, 2); return;
      case 'alu': case 'alui': {
        const sz = x.sz;
        if (x.op === 'alu' && x.dir) { getR(x.m.reg, sz); set(L.ta); readE(x.m, sz); set(L.tb); }
        else if (x.op === 'alu') { readE(x.m, sz); set(L.ta); getR(x.m.reg, sz); set(L.tb); }
        else { readE(x.m, sz); set(L.ta); k(x.imm & mask(sz)); set(L.tb); }
        aluOp(x.aop === 8 ? 4 : x.aop, sz, x.dead);
        if (x.aop === 7 || x.aop === 8) return; // cmp, test
        if (x.op === 'alu' && x.dir) { get(L.t); setR(x.m.reg, sz); } else writeE(x.m, sz, L.t, x);
        return;
      }
      case 'inc': case 'dec': {
        if (x.dead) { readE(x.m, x.sz); k(1); e(x.op === 'inc' ? OP.i32_add : OP.i32_sub); k(mask(x.sz)); e(OP.i32_and); set(L.t); writeE(x.m, x.sz, L.t, x); return; }
        mat();
        readE(x.m, x.sz); set(L.fa);
        get(L.fa); k(1); e(x.op === 'inc' ? OP.i32_add : OP.i32_sub); k(mask(x.sz)); e(OP.i32_and); set(L.fr);
        lazy(x.op === 'inc' ? K.INC : K.DEC, x.sz);
        get(L.fr); set(L.t); // (store() uses hit/addr/off, not fr; but keep the value in t like the others)
        writeE(x.m, x.sz, L.t, x);
        return;
      }
      case 'shift': {
        const bits = x.sz * 8, cnt = x.cnt;
        if (!cnt) return;
        if (x.dead) {
          readE(x.m, x.sz);
          if (cnt >= bits) { e(OP.drop); k(0); } else { k(cnt); e(x.kind === 4 ? OP.i32_shl : OP.i32_shr_u); k(mask(x.sz)); e(OP.i32_and); }
          set(L.t); writeE(x.m, x.sz, L.t, x); return;
        }
        mat();
        readE(x.m, x.sz); set(L.ta);
        // the result into fr, CF (as a bit) into tb, OF (as a bit) into t
        if (x.kind === 4) {
          if (cnt >= bits) k(0); else { get(L.ta); k(cnt); e(OP.i32_shl); k(mask(x.sz)); e(OP.i32_and); }
          set(L.fr);
          if (cnt <= bits) { get(L.ta); k(bits - cnt); e(OP.i32_shr_u); k(1); e(OP.i32_and); } else k(0);
          set(L.tb);
          get(L.fr); k(bits - 1); e(OP.i32_shr_u); get(L.tb); e(OP.i32_xor); k(1); e(OP.i32_and); set(L.t);
        } else {
          if (cnt >= bits) k(0); else { get(L.ta); k(cnt); e(OP.i32_shr_u); }
          set(L.fr);
          if (cnt <= bits) { get(L.ta); k(cnt - 1); e(OP.i32_shr_u); k(1); e(OP.i32_and); } else k(0);
          set(L.tb);
          get(L.ta); k(bits - 1); e(OP.i32_shr_u); k(1); e(OP.i32_and); set(L.t);
        }
        // flags: SZP of the result (the LOG kind clears CF, OF, AF), then CF and OF
        k(K.LOG + (x.sz === 2 ? 1 : 0)); get(L.fr); k(0); k(0); get(L.fl); e(OP.call, F_MAT);
        get(L.tb); e(OP.i32_or); get(L.t); k(11); e(OP.i32_shl); e(OP.i32_or); set(L.fl); k(0); set(L.fk);
        get(L.fr); set(L.t);
        writeE(x.m, x.sz, L.t, x);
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
        // overflow: imul: the product isn't the sign extension of its low word; mul: the high word isn't 0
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
      case 'push': push16(() => getR(x.r, 2), x, next); return;
      case 'pop': pop16(); setR(x.r, 2); return;
      case 'lods': case 'stos': {
        const si = x.op === 'lods' ? 6 : 7;
        if (x.op === 'lods') { at(x.seg, () => getR(6, 2)); load(x.sz, x.seg); setR(0, x.sz); }
        else { at(0, () => getR(7, 2)); getR(0, x.sz); set(L.ta); store(x.sz, 0, L.ta, x, () => { // (DI moves before the exit)
          getR(7, 2); k(-x.sz); k(x.sz); get(L.fl); k(DF); e(OP.i32_and); e(OP.select); e(OP.i32_add); setR(7, 2); k(next); }); }
        // si/di += DF ? -sz : sz
        getR(si, 2); k(-x.sz); k(x.sz); get(L.fl); k(DF); e(OP.i32_and); e(OP.select); e(OP.i32_add); setR(si, 2);
        return;
      }
      case 'jcc': cond(x.cc); If(() => goTo(x.target)); goTo(next); return;
      case 'jmp': goTo(x.target); return;
      case 'loop':
        getR(1, 2); k(1); e(OP.i32_sub); setR(1, 2);
        getR(1, 2); If(() => goTo(x.target)); goTo(next); return;
      case 'call': push16(() => k(next), x, x.target); goTo(x.target); return;
      case 'ret': pop16(); set(L.t); indirect(reg.returnSites); return;
      case 'jmpi': readE(x.m, 2); set(L.t); indirect([...reg.index.keys()]); return;
    }
    throw new Error('no codegen for ' + x.op);
  };

  // entry: registers into locals
  for (let n = 0; n < 8; n++) { k(R + 4 * n); e(OP.i32_load); memarg(2, 0); set(L.r(n)); }
  for (let s = 0; s < 6; s++) { k(S + 2 * s); e(OP.i32_load16_u); memarg(1, 0); k(4); e(OP.i32_shl); set(L.sb(s)); }
  k(lay.FL); e(OP.i32_load); memarg(2, 0); set(L.fl);
  get(L.budget); set(L.b0);
  e(OP.block, T.void, OP.loop, T.void);
  for (let i = 0; i < N; i++) e(OP.block, T.void);
  get(L.pc); e(OP.br_table, ...uleb(N), ...Array.from({ length: N }, (_, i) => uleb(i)).flat(), ...uleb(0));
  for (blockNo = 0; blockNo < N; blockNo++) {
    e(OP.end); // the block whose end leads here
    const bb = reg.blocks[blockNo];
    // budget: leave before the block if it doesn't fit
    if (bb.count) { get(L.budget); k(bb.count); e(OP.i32_lt_s); If(() => exitTo(bb.addr)); get(L.budget); k(bb.count); e(OP.i32_sub); set(L.budget); }
    for (const x of bb.list) gen(x);
  }
  e(OP.end, OP.end); // loop, exit block
  // write back
  for (let n = 0; n < 8; n++) { k(R + 4 * n); get(L.r(n)); e(OP.i32_store); memarg(2, 0); }
  k(lay.IP); get(L.ipx); e(OP.i32_store); memarg(2, 0);
  mat(); k(lay.FL); get(L.fl); e(OP.i32_store); memarg(2, 0);
  get(L.b0); get(L.budget); e(OP.i32_sub);

  return module({
    types: [[[T.i32], [T.i32]], [[T.i32, T.i32, T.i32, T.i32, T.i32], [T.i32]], [[T.i32, T.i32], [T.i32]], [[T.i32, T.i32, T.i32], [T.i32]]],
    funcs: [
      { type: 0, locals: [[NLOCALS, T.i32]], body: c },
      { type: 1, locals: [[3, T.i32]], body: matBody() },
      { type: 2, locals: [], body: ld16Body(M) },
      { type: 3, locals: [[3, T.i32]], body: st16Body(M, CM) },
    ],
    exports: [['run', 0]],
  });
}

/** ld16(base, off): the word at base + off whose second byte wraps (offset FFFFh -> 0, linear FFFFFh -> 0). */
function ld16Body(M) {
  const c = [], e = (...xs) => { for (const x of xs) c.push(x); }, k = (v) => e(OP.i32_const, ...sleb(v | 0));
  const lin = (offExpr) => { e(OP.local_get, 0); offExpr(); e(OP.i32_add); k(0xfffff); e(OP.i32_and); };
  lin(() => e(OP.local_get, 1)); e(OP.i32_load8_u, 0, ...uleb(M));
  lin(() => { e(OP.local_get, 1); k(1); e(OP.i32_add); k(0xffff); e(OP.i32_and); }); e(OP.i32_load8_u, 0, ...uleb(M)); k(8); e(OP.i32_shl);
  e(OP.i32_or);
  return c;
}

/** st16(base, off, v): stores like ld16 reads; returns the address + 1 of a byte that holds compiled code, else 0. */
function st16Body(M, CM) {
  // params 0 base 1 off 2 v; locals 3 a0 4 a1 5 hit
  const c = [], e = (...xs) => { for (const x of xs) c.push(x); }, k = (v) => e(OP.i32_const, ...sleb(v | 0));
  e(OP.local_get, 0, OP.local_get, 1, OP.i32_add); k(0xfffff); e(OP.i32_and, OP.local_set, 3);
  e(OP.local_get, 0, OP.local_get, 1); k(1); e(OP.i32_add); k(0xffff); e(OP.i32_and, OP.i32_add); k(0xfffff); e(OP.i32_and, OP.local_set, 4);
  e(OP.local_get, 3, OP.local_get, 2, OP.i32_store8, 0, ...uleb(M));
  e(OP.local_get, 4, OP.local_get, 2); k(8); e(OP.i32_shr_u, OP.i32_store8, 0, ...uleb(M));
  const check = (l) => {
    e(OP.local_get, l); k(3); e(OP.i32_shr_u, OP.i32_load8_u, 0, ...uleb(CM), OP.local_get, l); k(7); e(OP.i32_and, OP.i32_shr_u); k(1); e(OP.i32_and);
    e(OP.if, T.void, OP.local_get, l); k(1); e(OP.i32_add, OP.local_set, 5, OP.end);
  };
  check(4); check(3);
  e(OP.local_get, 5);
  return c;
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
