// The JIT's back end: a region (x86.js) -> the bytes of a wasm module whose function run(budget, pc) executes it (from block pc) on the
// core's CPU state, in the core's memory, and returns how many instructions it ran.
//
// - Registers live in locals (read at entry, written back at the exit); segment bases too (a segment load writes the
//   selector to the core at once and updates the base; a CS load ends the region).
// - Flags are lazy: the last operation's kind and size, result and operands; materialized (mat) when read and at the
//   exit. A liveness pass (x86.js) drops flag work that is overwritten before anything reads it.
// - The blocks are a br_table dispatch loop; before each block the budget is checked (leave if the block doesn't fit),
//   so timer and sound events stay exact to the instruction. A rep string instruction ends its block and takes its
//   iterations from the budget (the interpreter counts each iteration as an instruction).
// - Memory: byte addresses wrap at 1 MB (A20 off); words and dwords at the end of a segment wrap inside it (helpers do
//   those byte by byte, like the interpreter's rw/rd). Every store checks the core's code map: a write into compiled
//   code ends the region right after that instruction and tells the core where (it throws the code away).
// - A planar VGA mode (16 colours, mode X): accesses that touch the VGA's window go to the core's VGA byte by byte, low
//   byte first (the latches see the interpreter's order). The window is read at the entry; an out that changes it
//   ends the region.
// - in/out call the core (with the instruction count so far, so retrace and timer reads see the right time); if the
//   machine needs the run loop afterwards (interrupts may be deliverable, the VGA went planar, the mode changed), the
//   region ends after the instruction.
// - The FPU: the registers stay in the core's memory (every write goes there at once), a block keeps the ones it used in
//   locals too. TOP is a local, inside a block an offset to it known here; the tag word is kept rotated so that the
//   block's first ST(0) is at bit 0. What's rare ends the region before the instruction, so the interpreter does it
//   exactly: an empty or full register stack, a NaN, a zero divisor, a result that doesn't fit where it's stored.
// - Divide errors and anything not compiled end the region before the instruction: the interpreter runs it.
import { T, OP, module } from './wasm.js';
import { CF, PF, AF, ZF, SF, IF, DF, OF, ARITH, ES, CS, SS, key } from './x86.js';
const TF = 256;

// lazy flag kinds: fk = kind << 2 | size code (1: 8-bit, 2: 16-bit, 3: 32-bit); 0: $fl holds the flags
const K = { ADD: 1, SUB: 2, LOG: 3, INC: 4, DEC: 5, ADC1: 6, SBB1: 7 };
const SC = { 1: 1, 2: 2, 4: 3 };
const INLINE = new Set([K.ADD, K.SUB, K.LOG, K.INC, K.DEC]); // (adc and sbb are rare: the helper)
const MASK = { 1: 0xff, 2: 0xffff, 4: -1 };
// functions: the imports first
const F_IN = 0, F_OUT = 1, F_VGA_RD = 2, F_VGA_WR = 3, F_ATAN2 = 4, F_COS = 5, F_RUN = 6, F_MAT = 7, F_LD16 = 8, F_ST16 = 9,
  F_LD32 = 10, F_ST32 = 11, F_SHIFT = 12, F_SHD = 13, F_VLD8 = 14, F_VST8 = 15;
// with read tracking, five more: a read of 1, 2, 4 and 8 bytes, and the stores
const F_TRACK_READ = { 1: 16, 2: 17, 4: 18, 8: 19 };
const LOADS = new Map([[OP.i32_load8_u, 1], [OP.i32_load8_s, 1], [OP.i32_load16_u, 2], [OP.i32_load16_s, 2], [OP.i32_load, 4], [OP.i64_load, 8], [OP.f64_load, 8]]);
/** op -> [bytes, function] */
const STORE_OPS = [[OP.i32_store8, 1], [OP.i32_store16, 2], [OP.i32_store, 4], [OP.f64_store, 8], [OP.i64_store, 8]];
const STORES = new Map(STORE_OPS.map(([op], i) => [op, 20 + i]));

// globals: the flags a helper computed; the VGA window while the VGA is planar (else a start beyond memory, length 0)
const G_FL = 0, G_VLO = 1, G_VL = 2;
const NO_VGA = 0x40000000;

/** A function body under construction (straight into a byte buffer), with block nesting depth for branches. */
class Fn {
  constructor() { this.buf = new Uint8Array(8192); this.n = 0; this.depth = 0; this.used = new Uint8Array(64); } // used[local]: 1 read, 2 written
  get c() { return this.buf.subarray(0, this.n); }
  byte(x) {
    if (this.n === this.buf.length) { const nb = new Uint8Array(this.buf.length * 2); nb.set(this.buf); this.buf = nb; }
    this.buf[this.n++] = x;
  }
  u(v) { do { let x = v & 0x7f; v >>>= 7; if (v) x |= 0x80; this.byte(x); } while (v); return this; }
  s(v) { for (;;) { const x = v & 0x7f; v >>= 7; if ((v === 0 && !(x & 0x40)) || (v === -1 && (x & 0x40))) { this.byte(x); return this; } this.byte(x | 0x80); } }
  e(...xs) { for (let i = 0; i < xs.length; i++) this.byte(xs[i]); return this; }
  get(l) { this.used[l] |= 1; this.byte(OP.local_get); return this.u(l); }
  set(l) { this.used[l] |= 2; this.byte(OP.local_set); return this.u(l); }
  tee(l) { this.used[l] |= 2; this.byte(OP.local_tee); return this.u(l); }
  k(v) { this.byte(OP.i32_const); return this.s(v | 0); }
  f64(v) { this.byte(OP.f64_const); return this.e(...new Uint8Array(new Float64Array([v]).buffer)); }
  k64(v) {
    let n = BigInt(v);
    this.byte(OP.i64_const);
    for (;;) { const b = Number(n & 0x7fn); n >>= 7n; if ((n === 0n && !(b & 0x40)) || (n === -1n && (b & 0x40))) { this.byte(b); break; } this.byte(b | 0x80); }
    return this;
  }
  /** memory access with an absolute offset */
  mem(op, align, off) {
    const t = this.track, past = t ? off - t.mem : -1;
    // read tracking: every access to the program's memory goes through a function that records it
    if (past >= 0 && past < 16) {
      if (LOADS.has(op)) {
        if (past) this.k(past).e(OP.i32_add);
        this.call(F_TRACK_READ[LOADS.get(op)]);
        off = t.mem;
      } else {
        if (past) throw new Error('a tracked store with an offset');
        return this.call(STORES.get(op));
      }
    }
    this.byte(op); this.u(align); return this.u(off >>> 0);
  }
  call(fn) { this.byte(OP.call); return this.u(fn); }
  br(d) { this.byte(OP.br); return this.u(d); }
  If(body, elseBody, type = T.void) {
    this.e(OP.if, type); this.depth++; body();
    if (elseBody) { this.e(OP.else); elseBody(); }
    this.depth--; return this.e(OP.end);
  }
  /** loop with a break: body(brk, cont) gets functions that emit a branch out of / back to the start */
  Loop(body) {
    this.e(OP.block, T.void, OP.loop, T.void); this.depth += 2;
    const d0 = this.depth;
    body(() => this.br(this.depth - d0 + 1), () => this.br(this.depth - d0));
    this.depth -= 2; return this.e(OP.end, OP.end);
  }
}

/**
 * lay: the core's addresses { R, S, IP, FL, M (memory base), CM (code map), SMC (smc address + 1), SMCLEN, CSLIN,
 * STOP (set by in/out when the run loop must take over) }. Returns the module's bytes.
 */
export function generate(reg, lay, { track = null, ...options } = {}) {
  // (the tracked memory's offset: Fn.mem() looks at it)
  Fn.prototype.track = track && { mem: lay.M, ...track };
  try { return generateModule(reg, lay, options); } finally { Fn.prototype.track = null; }
}

function generateModule(reg, lay, { chain = false, loop = null } = {}) {
  const { R, S, M, CM } = lay;
  const N = reg.blocks.length;
  // params: 0 budget, 1 pc (the block to start at), 2 acc (instructions the regions before it in a chain ran);
  // locals (i32): 3..10 r0-r7; 11 fk 12 fr 13 fa 14 fb 15 fl; 16..21 segment bases; 22 t 23 ta 24 tb 25 addr 26 ipx 27 b0
  // 28 t2 29 off 30 hit 31 ex 32 eo 33 dl 34 tv; (i64) 35 q 36 q2; (i32) 37 lo 38 hi; the FPU: 39 ft (TOP) 40 tw (tags, twice,
  // ST(0) lowest) 41 sw 42 fip 43 fop 44 fdp 45 fno (not here: #NM, or the first FPU instruction); (f64) 46..53 registers
  // by number from TOP at the block's start, 54 xa 55 xb 56 xr
  const L = { budget: 0, pc: 1, acc: 2, r: (n) => 3 + n, fk: 11, fr: 12, fa: 13, fb: 14, fl: 15, sb: (s) => 16 + s, t: 22, ta: 23, tb: 24,
    addr: 25, ipx: 26, b0: 27, t2: 28, off: 29, hit: 30, ex: 31, eo: 32, dl: 33, tv: 34, q: 35, q2: 36, lo: 37, hi: 38,
    ft: 39, tw: 40, sw: 41, fip: 42, fop: 43, fdp: 44, fno: 45, st: (k) => 46 + k, xa: 54, xb: 55, xr: 56 };
  const f = new Fn();
  let blockNo = 0;
  const toL = () => N - 1 - blockNo + f.depth, toExit = () => N - blockNo + f.depth;
  const brL = () => { fpSync(); f.br(toL()); }, brExit = () => { fpSync(); f.br(toExit()); };
  const exitTo = (ip) => { f.k(ip).set(L.ipx); brExit(); };
  /** on to an offset in the code segment `cs` (the block's own, or after a far transfer: CS is set by then) */
  const goTo = (target, cs = reg.blocks[blockNo].cs) => {
    const k = reg.index.get(key(cs, target));
    if (k !== undefined) { f.k(k).set(L.pc); brL(); } else exitTo(target);
  };
  const giveBack = (n) => { if (n) f.get(L.budget).k(n).e(OP.i32_add).set(L.budget); };
  /** end the region before x (the interpreter runs it) */
  /** is block b the head of the loop whose iterations are counted? */
  const isHead = (b) => !!loop && key(b.cs, b.addr) === loop.head;
  /** adds d to the iterations that may still start */
  const countLoop = (d) => { f.k(loop.left).k(loop.left).mem(OP.i32_load, 2, 0).k(d).e(OP.i32_add).mem(OP.i32_store, 2, 0); };
  const exitBefore = (x) => {
    // (the interpreter runs the head's first instruction then, and counts the iteration)
    const b = reg.blocks[blockNo];
    if (isHead(b) && x === b.list[0]) countLoop(1);
    giveBack(x.rem + 1); exitTo(x.addr);
  };
  // the pending lazy operation as far as the code generator knows it (straight-line code in one block): { kind, sz }
  let known = null;
  /** the pending operation's flags into fl: inline where the code generator knows the operation, else by the helper */
  const mat = () => {
    const call = () => f.get(L.fk).get(L.fr).get(L.fa).get(L.fb).get(L.fl).call(F_MAT).set(L.fl);
    if (known && INLINE.has(known.kind)) {
      // (checked at run time too: a shift by 0 or a branch may have left something else pending)
      f.get(L.fk).k((known.kind << 2) | SC[known.sz]).e(OP.i32_eq);
      f.If(() => matInline(known.kind, known.sz), call);
    } else call();
    f.k(0).set(L.fk); known = null;
  };
  /** matBody() for one kind and size */
  const matInline = (kind, sz) => {
    const mask = MASK[sz], sign = sz === 1 ? 0x80 : sz === 2 ? 0x8000 : 0x80000000;
    const v = (l) => { f.get(l); and(mask); };
    /** ORs the 0 or 1 on the stack into the flags below it, at bit n */
    const orBit = (n) => { if (n) f.k(n).e(OP.i32_shl); f.e(OP.i32_or); };
    const signSet = () => { f.k(sign).e(OP.i32_and).k(0).e(OP.i32_ne); };
    f.get(L.fl).k(~ARITH).e(OP.i32_and);
    v(L.fr); f.e(OP.i32_eqz); orBit(6); // ZF
    f.get(L.fr); signSet(); orBit(7); // SF
    f.get(L.fr).k(0xff).e(OP.i32_and, OP.i32_popcnt).k(1).e(OP.i32_and, OP.i32_eqz); orBit(2); // PF
    if (kind !== K.LOG) { // AF: bit 4 of a ^ b ^ r
      f.get(L.fa);
      if (kind === K.INC || kind === K.DEC) f.k(1); else f.get(L.fb);
      f.e(OP.i32_xor).get(L.fr).e(OP.i32_xor).k(AF).e(OP.i32_and, OP.i32_or);
    }
    if (kind === K.ADD) {
      v(L.fr); v(L.fa); f.e(OP.i32_lt_u); orBit(0);
      f.get(L.fa).get(L.fr).e(OP.i32_xor).get(L.fb).get(L.fr).e(OP.i32_xor, OP.i32_and); signSet(); orBit(11);
    } else if (kind === K.SUB) {
      f.get(L.fa).get(L.fb).e(OP.i32_lt_u); orBit(0);
      f.get(L.fa).get(L.fb).e(OP.i32_xor).get(L.fa).get(L.fr).e(OP.i32_xor, OP.i32_and); signSet(); orBit(11);
    } else if (kind === K.INC || kind === K.DEC) { // (CF stays)
      f.get(L.fl).k(CF).e(OP.i32_and, OP.i32_or);
      v(kind === K.INC ? L.fr : L.fa); f.k(sign).e(OP.i32_eq); orBit(11);
    }
    f.set(L.fl);
  };
  const and = (v) => { if (v !== -1) f.k(v).e(OP.i32_and); };
  const sx = (sz) => { if (sz === 1) f.k(24).e(OP.i32_shl).k(24).e(OP.i32_shr_s); else if (sz === 2) f.k(16).e(OP.i32_shl).k(16).e(OP.i32_shr_s); };
  // registers
  const getR = (n, sz) => {
    if (sz === 4) f.get(L.r(n));
    else if (sz === 2) { f.get(L.r(n)); and(0xffff); }
    else if (n < 4) { f.get(L.r(n)); and(0xff); }
    else { f.get(L.r(n - 4)).k(8).e(OP.i32_shr_u); and(0xff); }
  };
  const setR = (n, sz) => { // the value is on the stack
    if (sz === 4) { f.set(L.r(n)); return; }
    f.set(L.t2);
    if (sz === 2) { f.get(L.r(n)).k(0xffff0000).e(OP.i32_and).get(L.t2).k(0xffff).e(OP.i32_and, OP.i32_or).set(L.r(n)); }
    else if (n < 4) { f.get(L.r(n)).k(0xffffff00).e(OP.i32_and).get(L.t2).k(0xff).e(OP.i32_and, OP.i32_or).set(L.r(n)); }
    else { f.get(L.r(n - 4)).k(0xffff00ff).e(OP.i32_and).get(L.t2).k(0xff).e(OP.i32_and).k(8).e(OP.i32_shl, OP.i32_or).set(L.r(n - 4)); }
  };
  /** SP = (SP + d) & FFFFh (the high half of ESP stays: a 16-bit stack) */
  const addSp = (d) => { f.get(L.r(4)).k(0xffff0000).e(OP.i32_and).get(L.r(4)).k(d).e(OP.i32_add).k(0xffff).e(OP.i32_and, OP.i32_or).set(L.r(4)); };
  const setSeg = (n, local) => {
    f.k(S + 2 * n).get(local).mem(OP.i32_store16, 1, 0);
    f.get(local).k(0xffff).e(OP.i32_and).k(4).e(OP.i32_shl).set(L.sb(n));
    if (n === CS) f.k(lay.CSLIN).get(L.sb(CS)).mem(OP.i32_store, 2, 0);
  };
  const getSeg = (n) => { f.get(L.sb(n)).k(4).e(OP.i32_shr_u); };
  // effective addresses: the offset (16 bits for memory) into L.off, the linear address into L.addr
  const offset = (m) => { // the full offset on the stack (a32: 32 bits, else 16)
    f.k(m.a32 ? m.disp : m.disp & 0xffff);
    for (const r of m.base) f.get(L.r(r)).e(OP.i32_add);
    if (m.idx >= 0) { f.get(L.r(m.idx)); if (m.scale) f.k(m.scale).e(OP.i32_shl); f.e(OP.i32_add); }
    if (!m.a32) and(0xffff);
  };
  const at = (seg, emitOff) => { emitOff(); f.k(0xffff).e(OP.i32_and).tee(L.off).get(L.sb(seg)).e(OP.i32_add).k(0xfffff).e(OP.i32_and).set(L.addr); };
  const ea = (m) => at(m.seg, () => offset(m));
  const fast = (sz) => { // can the access be one load/store?
    f.get(L.off).k(0x10000 - sz).e(OP.i32_le_u).get(L.addr).k(0x100000 - sz).e(OP.i32_le_u).e(OP.i32_and);
  };
  /** does the access touch the VGA's window (planar modes only)? */
  const ovl = (sz) => {
    f.get(L.addr).e(OP.global_get, G_VLO); if (sz > 1) f.k(sz - 1).e(OP.i32_sub);
    f.e(OP.i32_sub, OP.global_get, G_VL); if (sz > 1) f.k(sz - 1).e(OP.i32_add);
    f.e(OP.i32_lt_u);
  };
  /** one plain access: inside the segment and memory, outside the VGA window */
  const plain = (sz) => { fast(sz); ovl(sz); f.e(OP.i32_eqz, OP.i32_and); };
  const load = (sz, seg) => { // the value on the stack
    if (sz === 1) { ovl(1); f.If(() => f.get(L.addr).call(F_VGA_RD), () => f.get(L.addr).mem(OP.i32_load8_u, 0, M), T.i32); return; }
    plain(sz);
    f.If(() => f.get(L.addr).mem(sz === 2 ? OP.i32_load16_u : OP.i32_load, 0, M),
      () => f.get(L.sb(seg)).get(L.off).call(sz === 2 ? F_LD16 : F_LD32), T.i32);
  };
  /** store `local` (the address in L.addr/L.off); a write into compiled code sets L.hit (address + 1) */
  const store = (sz, seg, local) => {
    const bits = (n) => { f.get(L.addr).k(3).e(OP.i32_shr_u).mem(OP.i32_load16_u, 0, CM).get(L.addr).k(7).e(OP.i32_and, OP.i32_shr_u).k((1 << n) - 1).e(OP.i32_and);
      f.If(() => f.get(L.addr).k(1).e(OP.i32_add).set(L.hit)); };
    if (sz === 1) { ovl(1); f.If(() => f.get(L.addr).get(local).call(F_VGA_WR), () => { f.get(L.addr).get(local).mem(OP.i32_store8, 0, M); bits(1); }); return; }
    plain(sz);
    f.If(() => { f.get(L.addr).get(local).mem(sz === 2 ? OP.i32_store16 : OP.i32_store, 0, M); bits(sz); },
      () => { f.get(L.sb(seg)).get(L.off).get(local).call(sz === 2 ? F_ST16 : F_ST32).tee(L.t2); f.If(() => f.get(L.t2).set(L.hit)); });
  };
  /**
   * tell the core which bytes were written: `len` (emits the number) from L.hit on, the last store that hit. An
   * instruction that pushes several values writes downwards, at most 32 bytes (pusha), so 36 covers the others too.
   */
  const reportHit = (len = () => f.k(36)) => { f.k(lay.SMC).get(L.hit).mem(OP.i32_store, 2, 0); f.k(lay.SMCLEN); len(); f.mem(OP.i32_store, 2, 0); };
  /** after an instruction that stored: if it wrote into compiled code, end the region (at `after`: emits the IP) */
  const smcExit = (x, after) => {
    f.get(L.hit);
    f.If(() => {
      reportHit(() => f.k(x.op === 'pusha' ? 36 : x.dst === 'f64' || x.dst === 'i64' ? 8 : 4));
      giveBack(x.rem);
      if (after) after(); else f.k((x.addr + x.len) & 0xffff);
      f.set(L.ipx); brExit();
    });
  };
  const readE = (m, sz) => { if (m.mod === 3) getR(m.rm, sz); else { ea(m); load(sz, m.seg); } };
  /** write `local` to r/m (memory: at the address the last readE/ea computed) */
  const writeE = (m, sz, local) => { if (m.mod === 3) { f.get(local); setR(m.rm, sz); } else store(sz, m.seg, local); };
  const lazy = (kind, sz) => { f.k((kind << 2) | SC[sz]).set(L.fk); known = { kind, sz }; };
  /** ta op tb -> t (masked); flags lazy unless dead */
  const aluOp = (aop, sz, dead) => {
    const mk = MASK[sz];
    if (aop === 2 || aop === 3) { // adc, sbb: the carry in
      mat();
      f.get(L.ta).get(L.tb).e(aop === 2 ? OP.i32_add : OP.i32_sub).get(L.fl).k(CF).e(OP.i32_and).e(aop === 2 ? OP.i32_add : OP.i32_sub); and(mk); f.set(L.t);
      if (dead) return;
      f.get(L.t).set(L.fr).get(L.ta).set(L.fa).get(L.tb).set(L.fb);
      f.k(((aop === 2 ? K.ADC1 : K.SBB1) << 2) | SC[sz]).k(((aop === 2 ? K.ADD : K.SUB) << 2) | SC[sz]).get(L.fl).k(CF).e(OP.i32_and, OP.select).set(L.fk);
      known = null;
      return;
    }
    f.get(L.ta).get(L.tb);
    if (aop === 0) { f.e(OP.i32_add); and(mk); }
    else if (aop === 5 || aop === 7) { f.e(OP.i32_sub); and(mk); }
    else f.e(aop === 1 ? OP.i32_or : aop === 6 ? OP.i32_xor : OP.i32_and);
    f.set(L.t);
    if (dead) return;
    f.get(L.t).set(L.fr).get(L.ta).set(L.fa).get(L.tb).set(L.fb);
    lazy(aop === 0 ? K.ADD : aop === 5 || aop === 7 ? K.SUB : K.LOG, sz);
  };
  /** the condition straight from the lazy operation's operands, if the code generator knows it (else false) */
  const condFast = (cc) => {
    if (!known) return false;
    const { kind, sz } = known, base = cc >> 1, sign = sz === 4 ? 0x80000000 : sz === 2 ? 0x8000 : 0x80;
    const zf = () => f.get(L.fr).e(OP.i32_eqz);
    const sf = () => f.get(L.fr).k(sign).e(OP.i32_and).k(0).e(OP.i32_ne);
    const sxd = (l) => { f.get(l); sx(sz); };
    if (kind === K.SUB) {
      if (base === 0) f.get(L.fa).get(L.fb).e(OP.i32_xor).get(L.fa).get(L.fr).e(OP.i32_xor, OP.i32_and).k(sign).e(OP.i32_and).k(0).e(OP.i32_ne);
      else if (base === 1) f.get(L.fa).get(L.fb).e(OP.i32_lt_u);
      else if (base === 2) zf();
      else if (base === 3) f.get(L.fa).get(L.fb).e(OP.i32_le_u);
      else if (base === 4) sf();
      else if (base === 6) { sxd(L.fa); sxd(L.fb); f.e(OP.i32_lt_s); }
      else if (base === 7) { sxd(L.fa); sxd(L.fb); f.e(OP.i32_le_s); }
      else return false;
    } else if (kind === K.LOG) {
      if (base === 0 || base === 1) f.k(0);
      else if (base === 2 || base === 3) zf();
      else if (base === 4 || base === 6) sf();
      else if (base === 7) { zf(); sf(); f.e(OP.i32_or); }
      else return false;
    } else if (kind === K.INC || kind === K.DEC || kind === K.ADD) {
      if (base === 2) zf(); else if (base === 4) sf();
      else if (kind === K.ADD && base === 1) { f.get(L.fr).get(L.fa).e(OP.i32_lt_u); }
      else return false;
    } else return false;
    if (cc & 1) f.e(OP.i32_eqz);
    return true;
  };
  const cond = (cc) => { // 0/1 on the stack
    if (condFast(cc)) return;
    mat();
    const bit = (fl) => f.get(L.fl).k(fl).e(OP.i32_and);
    const base = cc >> 1;
    const sfof = () => f.get(L.fl).k(7).e(OP.i32_shr_u).get(L.fl).k(11).e(OP.i32_shr_u, OP.i32_xor).k(1).e(OP.i32_and);
    if (base === 0) bit(OF); else if (base === 1) bit(CF); else if (base === 2) bit(ZF); else if (base === 3) bit(CF | ZF);
    else if (base === 4) bit(SF); else if (base === 5) bit(PF);
    else if (base === 6) sfof();
    else { bit(ZF); sfof(); f.e(OP.i32_or); }
    if (cc & 1) f.e(OP.i32_eqz); else f.k(0).e(OP.i32_ne);
  };
  const push = (sz, local) => { // the value in `local`
    addSp(-sz);
    at(SS, () => getR(4, 2));
    store(sz, SS, local);
  };
  const pop = (sz) => { // the value into L.tv
    at(SS, () => getR(4, 2)); load(sz, SS); f.set(L.tv);
    addSp(sz);
  };
  /** the target IP in t: a known block of this code segment, else exit there; sites: [[cs, ip]] */
  const indirect = (sites) => {
    const { cs } = reg.blocks[blockNo];
    for (const [s, a] of sites) { if (s !== cs) continue; f.get(L.t).k(a).e(OP.i32_eq); f.If(() => goTo(a)); }
    f.get(L.t).set(L.ipx); brExit();
  };
  /** a far transfer done (CS set, the new IP in ta): report a write into compiled code, leave */
  const farExit = () => {
    f.get(L.hit); f.If(() => reportHit());
    f.get(L.ta).set(L.ipx); brExit();
  };
  /** instructions executed so far, this one included (for in/out) */
  const done = (x) => { f.get(L.b0).get(L.budget).e(OP.i32_sub).k(x.rem).e(OP.i32_sub); };
  /** after in/out: leave if the machine needs the run loop */
  const stopCheck = (x) => {
    f.k(lay.STOP).mem(OP.i32_load8_u, 0, 0);
    f.If(() => { giveBack(x.rem); exitTo((x.addr + x.len) & 0xffff); });
  };
  /** the selected index register (SI 6 / DI 7) as an offset; advancing it by L.dl */
  const idx = (n, a32) => { if (a32) f.get(L.r(n)); else getR(n, 2); };
  const adv = (n, a32) => { if (a32) f.get(L.r(n)).get(L.dl).e(OP.i32_add).set(L.r(n)); else { f.get(L.r(n)).get(L.dl).e(OP.i32_add); setR(n, 2); } };

  /*
   * The FPU inside a block (registers by number k from TOP at the block's start): d: ST(0) now; val: which are in their
   * locals; known/full: whether a register is empty, as far as it's known; chg: tags to write; raw: mmRaw is cleared;
   * c1: C1 is 0; last: [address, opcode] of the last instruction; ok: fno was checked. A branch out writes what's
   * pending (fpSync) and leaves this as it is: the code after it goes on from the same state.
   */
  let fp, fpuUsed = false;
  const fpReset = () => { fp = { d: 0, val: 0, known: 0, full: 0, chg: 0, raw: 0, c1: false, last: null, ok: false }; };
  const fpSync = () => {
    const tags = (mask) => { let v = 0; for (let k = 0; k < 8; k++) if ((mask >> k) & 1) v |= 0x30003 << (2 * k); return v; };
    const { d, chg, full, last } = fp;
    if (chg) f.get(L.tw).k(tags(chg & ~full)).e(OP.i32_or).k(~tags(chg & full)).e(OP.i32_and).set(L.tw);
    if (d) { f.get(L.tw).k(2 * d).e(OP.i32_rotr).set(L.tw); f.get(L.ft).k(d).e(OP.i32_add).k(7).e(OP.i32_and).set(L.ft); }
    if (last) f.k(last[0]).set(L.fip).k(last[1]).set(L.fop);
  };
  const fpu = (x) => {
    const { m, src, dst } = x, nr = (i) => (fp.d + i) & 7, bit = (mask, k) => (mask >> k) & 1;
    const rare = () => f.If(() => exitBefore(x)); // (the condition on the stack; before anything changed)
    const phys = (k) => { f.get(L.ft); if (k) f.k(k).e(OP.i32_add).k(7).e(OP.i32_and); };
    const slot = (k) => { phys(k); f.k(3).e(OP.i32_shl); };
    /** register k has to be full (or empty): what isn't known is checked */
    const need = (k, full) => {
      if (bit(fp.known, k)) { if (bit(fp.full, k) !== full) { f.k(1); rare(); } return; }
      f.get(L.tw).k(3 << (2 * k)).e(OP.i32_and).k(3 << (2 * k)).e(full ? OP.i32_eq : OP.i32_ne); rare();
      fp.known |= 1 << k; if (full) fp.full |= 1 << k;
    };
    /** ST(i)'s local, its value loaded */
    const st = (i) => {
      const k = nr(i);
      need(k, 1);
      if (!bit(fp.val, k)) { slot(k); f.mem(OP.f64_load, 3, lay.FST).set(L.st(k)); fp.val |= 1 << k; }
      return L.st(k);
    };
    const tag = (k, full) => { // (known from here on)
      if (bit(fp.known, k) && bit(fp.full, k) === full) return;
      fp.known |= 1 << k; fp.chg |= 1 << k;
      if (full) fp.full |= 1 << k; else fp.full &= ~(1 << k);
    };
    const write = (k, local) => { slot(k); f.get(local).mem(OP.f64_store, 3, lay.FST); };
    const clearRaw = (k) => { phys(k); f.k(0).mem(OP.i32_store8, 0, lay.MMRAW); };
    const put = (i, local) => {
      const k = nr(i);
      if (local !== L.st(k)) f.get(local).set(L.st(k));
      write(k, L.st(k));
      if (!bit(fp.raw, k)) { clearRaw(k); fp.raw |= 1 << k; }
      fp.val |= 1 << k; tag(k, 1);
    };
    const pop = (n) => { for (; n > 0; n--) { tag(nr(0), 0); fp.d = (fp.d + 1) & 7; } };
    const clearC1 = () => { if (!fp.c1) f.get(L.sw).k(~0x200).e(OP.i32_and).set(L.sw); fp.c1 = true; };
    /** nothing ends the region before this instruction any more (a memory operand's address is in L.addr) */
    const commit = () => {
      if (x.ctl) return;
      fp.last = [((reg.blocks[blockNo].cs << 4) + x.addr) & 0xfffff, x.fop];
      if (m) f.get(L.addr).set(L.fdp);
    };
    const nan = (local) => f.get(local).get(local).e(OP.f64_ne);
    const wide = () => { plain(8); f.e(OP.i32_eqz); rare(); }; // 8 bytes in one access, or the interpreter
    /** the memory operand as a double into `local` */
    const operand = (local) => {
      ea(m);
      if (src === 'f64' || src === 'i64') {
        wide();
        f.get(L.addr);
        if (src === 'f64') f.mem(OP.f64_load, 0, M); else f.mem(OP.i64_load, 0, M).e(OP.f64_convert_i64_s);
      } else {
        load(src === 'i16' ? 2 : 4, m.seg);
        if (src === 'f32') f.e(OP.f32_reinterpret_i32, OP.f64_promote_f32);
        else { if (src === 'i16') sx(2); f.e(OP.f64_convert_i32_s); }
      }
      f.set(local);
    };
    /** `emit` pushes the bytes of a wide store's value */
    const storeWide = (op, emit) => {
      f.get(L.addr); emit(); f.mem(op, 0, M);
      f.get(L.addr).k(3).e(OP.i32_shr_u).mem(OP.i32_load16_u, 0, CM).get(L.addr).k(7).e(OP.i32_and, OP.i32_shr_u).k(0xff).e(OP.i32_and);
      f.If(() => f.get(L.addr).k(1).e(OP.i32_add).set(L.hit));
    };
    /** the double on the stack, rounded by the control word */
    const round = () => {
      f.set(L.xr);
      f.k(lay.FCW).mem(OP.i32_load16_u, 1, 0).k(0xc00).e(OP.i32_and).tee(L.t).e(OP.i32_eqz);
      const by = (op) => () => f.get(L.xr).e(op), is = (v) => f.get(L.t).k(v).e(OP.i32_eq);
      f.If(by(OP.f64_nearest), () => {
        is(0xc00); f.If(by(OP.f64_trunc), () => { is(0x400); f.If(by(OP.f64_floor), by(OP.f64_ceil), T.f64); }, T.f64);
      }, T.f64);
    };

    fpuUsed = true;
    if (!fp.ok) { f.get(L.fno); rare(); fp.ok = true; }
    switch (x.f) {
      case 'nop': commit(); return;
      case 'arith': {
        const a = st(x.i);
        let b = L.xb;
        if (m) operand(b); else b = st(x.j);
        if (x.k >= 6) { f.get(x.k === 6 ? b : a).f64(0).e(OP.f64_eq); rare(); }
        const rev = x.k === 5 || x.k === 7;
        f.get(rev ? b : a).get(rev ? a : b).e(x.k === 0 ? OP.f64_add : x.k === 1 ? OP.f64_mul : x.k < 6 ? OP.f64_sub : OP.f64_div).set(L.xr);
        nan(L.xr); rare(); // (a NaN operand gives a NaN too)
        commit(); clearC1(); put(x.i, L.xr); pop(x.pop);
        return;
      }
      case 'com': case 'comi': {
        if (x.f === 'comi') mat();
        const a = st(0);
        let b = L.xb;
        if (m) operand(b); else if (x.zero) f.f64(0).set(b); else b = st(x.i);
        nan(a); nan(b); f.e(OP.i32_or); rare();
        commit();
        const less = () => f.get(a).get(b).e(OP.f64_lt), equal = () => f.get(a).get(b).e(OP.f64_eq);
        if (x.f === 'comi') {
          clearC1();
          f.get(L.fl).k(~(ZF | PF | CF)).e(OP.i32_and); less(); f.e(OP.i32_or); equal(); f.k(6).e(OP.i32_shl, OP.i32_or).set(L.fl);
        } else {
          f.get(L.sw).k(~0x4700).e(OP.i32_and); less(); f.k(8).e(OP.i32_shl, OP.i32_or); equal(); f.k(14).e(OP.i32_shl, OP.i32_or).set(L.sw);
          fp.c1 = true;
        }
        pop(x.pop);
        return;
      }
      case 'ld': {
        if (m) { operand(L.xr); if (src === 'f32') { nan(L.xr); rare(); } }
        else if (x.c !== undefined) f.f64(x.c).set(L.xr);
        else f.get(st(x.i)).set(L.xr);
        need(nr(-1), 0);
        commit(); if (x.c1) clearC1();
        fp.d = nr(-1); put(0, L.xr);
        return;
      }
      case 'st': {
        const a = st(0);
        if (!m) { commit(); put(x.i, a); pop(x.pop); return; }
        if (dst === 'f32') {
          f.get(a).e(OP.f32_demote_f64, OP.i32_reinterpret_f32).tee(L.t).k(0x7f800000).e(OP.i32_and).k(0x7f800000).e(OP.i32_eq); rare(); // (infinity, NaN)
          ea(m); store(4, m.seg, L.t);
        } else { ea(m); wide(); storeWide(OP.f64_store, () => f.get(a)); }
        commit(); pop(x.pop); smcExit(x);
        return;
      }
      case 'ist': {
        const lim = dst === 'i16' ? 32768 : dst === 'i32' ? 2147483648 : 9223372036854775808;
        f.get(st(0)); if (x.trunc) f.e(OP.f64_trunc); else round();
        f.set(L.xr);
        f.get(L.xr).f64(lim).e(OP.f64_lt).get(L.xr).f64(-lim).e(OP.f64_ge, OP.i32_and, OP.i32_eqz); rare(); // (a NaN too)
        ea(m);
        if (dst === 'i64') { wide(); storeWide(OP.i64_store, () => f.get(L.xr).e(OP.i64_trunc_f64_s)); }
        else { f.get(L.xr).e(OP.i32_trunc_f64_s).set(L.t); store(dst === 'i16' ? 2 : 4, m.seg, L.t); }
        commit(); pop(x.pop); smcExit(x);
        return;
      }
      case 'xch': {
        const a = st(0), b = st(x.i);
        commit(); f.get(a).set(L.xa); put(0, b); put(x.i, L.xa); clearC1();
        return;
      }
      case 'chs': case 'abs':
        f.get(st(0)).e(x.f === 'chs' ? OP.f64_neg : OP.f64_abs).set(L.xr);
        commit(); clearC1(); put(0, L.xr);
        return;
      case 'sqrt': case 'rnd':
        f.get(st(0)); if (x.f === 'sqrt') f.e(OP.f64_sqrt); else round();
        f.set(L.xr); nan(L.xr); rare();
        commit(); put(0, L.xr);
        return;
      case 'patan': { // ST(1) = atan2(ST(1), ST(0)), then pop (only NaN operands give a NaN)
        const a = st(0), b = st(1);
        f.get(b).get(a).call(F_ATAN2).set(L.xr);
        nan(L.xr); rare();
        commit(); pop(1); put(0, L.xr);
        return;
      }
      case 'cos':
        f.get(st(0)).e(OP.f64_abs).f64(2 ** 63).e(OP.f64_lt, OP.i32_eqz); rare(); // (C2 set then; infinity, NaN)
        f.get(st(0)).call(F_COS).set(L.xr);
        commit(); f.get(L.sw).k(~0x400).e(OP.i32_and).set(L.sw); put(0, L.xr);
        return;
      case 'cmov': {
        cond(x.cc); f.set(L.t);
        const a = st(0), b = st(x.i), k = nr(0);
        commit();
        f.get(L.t); f.If(() => { write(k, b); clearRaw(k); });
        f.get(b).get(a).get(L.t).e(OP.select).set(a);
        return;
      }
      case 'free': commit(); tag(nr(x.i), 0); return;
      case 'rot': commit(); fp.d = nr(x.by); clearC1(); return;
      case 'clex': f.get(L.sw).k(~0x80ff).e(OP.i32_and).set(L.sw); return;
      case 'ldcw': readE(m, 2); f.set(L.t).k(lay.FCW).get(L.t).mem(OP.i32_store16, 1, 0); return;
      case 'stcw': f.k(lay.FCW).mem(OP.i32_load16_u, 1, 0).set(L.t); ea(m); store(2, m.seg, L.t); smcExit(x); return;
      case 'stsw':
        f.get(L.sw).k(~0x3800).e(OP.i32_and); phys(fp.d); f.k(11).e(OP.i32_shl, OP.i32_or).set(L.t);
        if (!m) { f.get(L.t); setR(0, 2); return; }
        ea(m); store(2, m.seg, L.t); smcExit(x);
        return;
    }
    throw new Error('no codegen for fpu ' + x.f);
  };

  const gen = (x) => {
    const next = (x.addr + x.len) & 0xffff;
    const sz = x.sz, m = x.m;
    switch (x.op) {
      case 'nop': return;
      case 'fall': goTo(x.addr); return;
      case 'exit': exitTo(x.addr); return;
      case 'mov':
        if (x.dir) { readE(m, sz); setR(m.reg, sz); return; }
        getR(m.reg, sz); f.set(L.t);
        if (m.mod !== 3) ea(m);
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      case 'movi':
        f.k(x.imm).set(L.t);
        if (m.mod !== 3) ea(m);
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      case 'movsr':
        if (x.to) { readE(m, 2); f.set(L.t); setSeg(m.reg, L.t); return; }
        getSeg(m.reg); f.set(L.t);
        if (m.mod === 3) { f.get(L.t); setR(m.rm, x.osz); return; }
        ea(m); store(2, m.seg, L.t); smcExit(x);
        return;
      case 'movx':
        readE(m, x.ssz);
        if (x.signed) { sx(x.ssz); and(MASK[x.osz]); }
        setR(m.reg, x.osz);
        return;
      case 'lea': offset(m); setR(m.reg, x.osz); return;
      case 'alu': case 'alui': case 'test': {
        if (x.op === 'alu' && x.dir) { getR(m.reg, sz); f.set(L.ta); readE(m, sz); f.set(L.tb); }
        else {
          readE(m, sz); f.set(L.ta);
          if (x.op === 'alu' || x.src === 'reg') getR(m.reg, sz); else f.k(x.imm & MASK[sz]);
          f.set(L.tb);
        }
        const aop = x.op === 'test' ? 4 : x.aop;
        aluOp(aop, sz, x.dead);
        if (x.op === 'test' || aop === 7) return;
        if (x.op === 'alu' && x.dir) { f.get(L.t); setR(m.reg, sz); return; }
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      }
      case 'incdec': {
        readE(m, sz); f.set(L.ta);
        if (!x.dead) mat(); // (inc/dec keep CF: the flags so far first)
        f.get(L.ta).k(1).e(x.dec ? OP.i32_sub : OP.i32_add); and(MASK[sz]); f.set(L.t);
        if (!x.dead) { f.get(L.t).set(L.fr).get(L.ta).set(L.fa); lazy(x.dec ? K.DEC : K.INC, sz); }
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      }
      case 'not':
        readE(m, sz); f.k(-1).e(OP.i32_xor); and(MASK[sz]); f.set(L.t);
        writeE(m, sz, L.t); if (x.st) smcExit(x);
        return;
      case 'neg':
        readE(m, sz); f.set(L.tb).k(0).set(L.ta);
        aluOp(5, sz, x.dead);
        writeE(m, sz, L.t); if (x.st) smcExit(x);
        return;
      case 'mul': {
        readE(m, sz); f.set(L.tb);
        // the overflow test (1 or 0) into ta
        if (sz === 1) {
          getR(0, 1); if (x.signed) sx(1); f.get(L.tb); if (x.signed) sx(1); f.e(OP.i32_mul).set(L.t);
          f.get(L.t); setR(0, 2);
          if (x.signed) { f.get(L.t).get(L.t); sx(1); f.e(OP.i32_ne); } else f.get(L.t).k(0xff00).e(OP.i32_and).k(0).e(OP.i32_ne);
        } else if (sz === 2) {
          getR(0, 2); if (x.signed) sx(2); f.get(L.tb); if (x.signed) sx(2); f.e(OP.i32_mul).set(L.t);
          f.get(L.t); setR(0, 2); f.get(L.t).k(16).e(OP.i32_shr_u); setR(2, 2);
          if (x.signed) { f.get(L.t).get(L.t); sx(2); f.e(OP.i32_ne); } else f.get(L.t).k(16).e(OP.i32_shr_u).k(0).e(OP.i32_ne);
        } else {
          const ext = x.signed ? OP.i64_extend_i32_s : OP.i64_extend_i32_u;
          f.get(L.r(0)).e(ext).get(L.tb).e(ext).e(OP.i64_mul).set(L.q);
          f.get(L.q).e(OP.i32_wrap_i64).set(L.r(0));
          f.get(L.q).k64(32).e(OP.i64_shr_u, OP.i32_wrap_i64).set(L.r(2));
          if (x.signed) f.get(L.q).get(L.r(0)).e(OP.i64_extend_i32_s, OP.i64_ne); else f.get(L.r(2)).k(0).e(OP.i32_ne);
        }
        f.set(L.ta);
        if (x.dead) return;
        mat();
        f.get(L.fl).k(~(CF | OF)).e(OP.i32_and).k(CF | OF).k(0).get(L.ta).e(OP.select, OP.i32_or).set(L.fl);
        return;
      }
      case 'imul2': {
        const s = x.sz;
        if (x.hasImm) { readE(m, s); f.set(L.ta); f.k(s === 2 ? (x.imm << 16) >> 16 : x.imm).set(L.tb); }
        else { getR(m.reg, s); f.set(L.ta); readE(m, s); f.set(L.tb); }
        if (s === 2) {
          f.get(L.ta); sx(2); f.get(L.tb); sx(2); f.e(OP.i32_mul).set(L.t);
          f.get(L.t); setR(m.reg, 2);
          f.get(L.t).get(L.t); sx(2); f.e(OP.i32_ne).set(L.ta);
        } else {
          f.get(L.ta).e(OP.i64_extend_i32_s).get(L.tb).e(OP.i64_extend_i32_s).e(OP.i64_mul).set(L.q);
          f.get(L.q).e(OP.i32_wrap_i64).set(L.r(m.reg));
          f.get(L.q).get(L.r(m.reg)).e(OP.i64_extend_i32_s, OP.i64_ne).set(L.ta);
        }
        if (x.dead) return;
        mat();
        f.get(L.fl).k(~(CF | OF)).e(OP.i32_and).k(CF | OF).k(0).get(L.ta).e(OP.select, OP.i32_or).set(L.fl);
        return;
      }
      case 'div': {
        readE(m, sz); f.set(L.tb);
        f.get(L.tb).e(OP.i32_eqz); f.If(() => exitBefore(x));
        if (sz === 1) {
          if (x.signed) { getR(0, 2); sx(2); f.set(L.ta); f.get(L.tb); sx(1); f.set(L.tb); } else { getR(0, 2); f.set(L.ta); }
          f.get(L.ta).get(L.tb).e(x.signed ? OP.i32_div_s : OP.i32_div_u).set(L.t);
          if (x.signed) { f.get(L.t).k(127).e(OP.i32_gt_s).get(L.t).k(-128).e(OP.i32_lt_s).e(OP.i32_or); } else f.get(L.t).k(255).e(OP.i32_gt_u);
          f.If(() => exitBefore(x));
          f.get(L.ta).get(L.tb).e(x.signed ? OP.i32_rem_s : OP.i32_rem_u).k(0xff).e(OP.i32_and).k(8).e(OP.i32_shl).get(L.t).k(0xff).e(OP.i32_and, OP.i32_or); setR(0, 2);
          return;
        }
        // 16 and 32 bits: in i64 (no traps: INT_MIN / -1 is checked)
        if (sz === 2) { getR(2, 2); f.k(16).e(OP.i32_shl); getR(0, 2); f.e(OP.i32_or, x.signed ? OP.i64_extend_i32_s : OP.i64_extend_i32_u).set(L.q); }
        else { f.get(L.r(2)).e(OP.i64_extend_i32_u).k64(32).e(OP.i64_shl).get(L.r(0)).e(OP.i64_extend_i32_u, OP.i64_or).set(L.q); }
        f.get(L.tb); if (x.signed) sx(sz); f.e(x.signed ? OP.i64_extend_i32_s : OP.i64_extend_i32_u).set(L.q2);
        if (x.signed && sz === 4) { // INT64_MIN / -1
          f.get(L.q).k64(-(2n ** 63n)).e(OP.i64_eq).get(L.q2).k64(-1).e(OP.i64_eq, OP.i32_and); f.If(() => exitBefore(x));
        }
        // the quotient's range
        f.get(L.q).get(L.q2).e(x.signed ? OP.i64_div_s : OP.i64_div_u).set(L.q);
        if (x.signed) { const lim = sz === 2 ? 32767n : 2147483647n; f.get(L.q).k64(lim).e(OP.i64_gt_s).get(L.q).k64(-lim - 1n).e(OP.i64_lt_s, OP.i32_or); }
        else f.get(L.q).k64(sz === 2 ? 0xffffn : 0xffffffffn).e(OP.i64_gt_u);
        f.If(() => exitBefore(x));
        // the remainder (from the dividend again)
        if (sz === 2) { getR(2, 2); f.k(16).e(OP.i32_shl); getR(0, 2); f.e(OP.i32_or, x.signed ? OP.i64_extend_i32_s : OP.i64_extend_i32_u); }
        else { f.get(L.r(2)).e(OP.i64_extend_i32_u).k64(32).e(OP.i64_shl).get(L.r(0)).e(OP.i64_extend_i32_u, OP.i64_or); }
        f.get(L.q2).e(x.signed ? OP.i64_rem_s : OP.i64_rem_u, OP.i32_wrap_i64).set(L.t);
        f.get(L.q).e(OP.i32_wrap_i64); setR(0, sz); f.get(L.t); setR(2, sz);
        return;
      }
      case 'shift': {
        const bits = sz * 8, c = x.cnt === 'cl' ? -1 : x.cnt & 31;
        if (c === 0) { if (m.mod !== 3) ea(m); return; } // (nothing changes)
        readE(m, sz); f.set(L.ta);
        if (c > 0 && x.kind >= 4) { // shl/shr/sar by a constant: inline
          const k = x.kind === 6 ? 4 : x.kind;
          if (k === 4) { if (c >= bits) f.k(0); else { f.get(L.ta).k(c).e(OP.i32_shl); and(MASK[sz]); } }
          else if (k === 5) { if (c >= bits) f.k(0); else f.get(L.ta).k(c).e(OP.i32_shr_u); }
          else { f.get(L.ta); sx(sz); f.k(Math.min(c, bits - 1)).e(OP.i32_shr_s); and(MASK[sz]); }
          f.set(L.t);
          if (!x.dead) {
            // CF into tb, OF into fa (bits), then SZP of the result (the LOG kind clears CF, OF, AF)
            if (k === 4) { if (c <= bits) f.get(L.ta).k(bits - c).e(OP.i32_shr_u).k(1).e(OP.i32_and); else f.k(0); }
            else if (k === 5) { if (c <= bits) f.get(L.ta).k(c - 1).e(OP.i32_shr_u).k(1).e(OP.i32_and); else f.k(0); }
            else { f.get(L.ta); sx(sz); f.k(Math.min(c - 1, bits - 1)).e(OP.i32_shr_s).k(1).e(OP.i32_and); }
            f.set(L.tb);
            if (k === 4) f.get(L.t).k(bits - 1).e(OP.i32_shr_u).get(L.tb).e(OP.i32_xor).k(1).e(OP.i32_and);
            else if (k === 5) f.get(L.ta).k(bits - 1).e(OP.i32_shr_u).k(1).e(OP.i32_and);
            else f.k(0);
            f.set(L.fa);
            f.k((K.LOG << 2) | SC[sz]).get(L.t).k(0).k(0).get(L.fl).call(F_MAT);
            f.get(L.tb).e(OP.i32_or).get(L.fa).k(11).e(OP.i32_shl, OP.i32_or).set(L.fl).k(0).set(L.fk); known = null;
          }
        } else {
          mat();
          f.k(x.kind).get(L.ta);
          if (c < 0) getR(1, 1); else f.k(c);
          f.k(SC[sz]).get(L.fl).call(F_SHIFT).set(L.t);
          f.e(OP.global_get, G_FL).set(L.fl);
        }
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      }
      case 'shd': {
        const s = x.osz;
        if (x.cnt !== 'cl' && !(x.cnt & 31)) { if (m.mod !== 3) ea(m); return; }
        readE(m, s); f.set(L.ta);
        mat();
        f.k(x.left ? 1 : 0).get(L.ta); getR(m.reg, s);
        if (x.cnt === 'cl') getR(1, 1); else f.k(x.cnt);
        f.k(SC[s]).get(L.fl).call(F_SHD).set(L.t);
        f.e(OP.global_get, G_FL).set(L.fl);
        writeE(m, s, L.t);
        if (x.st) smcExit(x);
        return;
      }
      case 'xchg':
        readE(m, sz); f.set(L.ta);
        getR(m.reg, sz); f.set(L.tb);
        writeE(m, sz, L.tb);
        f.get(L.ta); setR(m.reg, sz);
        if (x.st) smcExit(x);
        return;
      case 'xadd':
        readE(m, sz); f.set(L.ta);
        getR(m.reg, sz); f.set(L.tb);
        aluOp(0, sz, x.dead);
        f.get(L.ta); setR(m.reg, sz);
        writeE(m, sz, L.t);
        if (x.st) smcExit(x);
        return;
      case 'cmpxchg':
        readE(m, sz); f.set(L.tb);
        getR(0, sz); f.set(L.ta);
        aluOp(7, sz, x.dead);
        f.get(L.ta).get(L.tb).e(OP.i32_eq);
        f.If(() => { getR(m.reg, sz); f.set(L.t); writeE(m, sz, L.t); }, () => { writeE(m, sz, L.tb); f.get(L.tb); setR(0, sz); });
        if (x.st) smcExit(x);
        return;
      case 'push':
        if (x.src === 'reg') getR(x.n, sz); else if (x.src === 'sreg') getSeg(x.n); else if (x.src === 'imm') f.k(x.imm); else readE(m, sz);
        f.set(L.t);
        push(sz, L.t);
        smcExit(x);
        return;
      case 'pop':
        pop(sz);
        if (x.dst === 'reg') { f.get(L.tv); setR(x.n, sz); return; }
        if (x.dst === 'sreg') { setSeg(x.n, L.tv); return; }
        if (m.mod === 3) { f.get(L.tv); setR(m.rm, sz); return; }
        ea(m); store(sz, m.seg, L.tv); smcExit(x);
        return;
      case 'pusha': {
        const s = x.osz;
        f.get(L.r(4)).set(L.ta);
        for (let i = 0; i < 8; i++) { if (i === 4) f.get(L.ta); else getR(i, 4); f.set(L.t); push(s, L.t); }
        smcExit(x);
        return;
      }
      case 'popa':
        for (let i = 7; i >= 0; i--) { pop(x.osz); if (i !== 4) { f.get(L.tv); setR(i, x.osz); } }
        return;
      case 'pushf':
        mat(); f.get(L.fl); and(x.osz === 2 ? 0xffff : 0x00fcffff); f.set(L.t);
        push(x.osz, L.t);
        smcExit(x);
        return;
      case 'sahf': mat(); f.get(L.fl).k(~0xd5).e(OP.i32_and); getR(4, 1); f.k(0xd5).e(OP.i32_and, OP.i32_or).k(2).e(OP.i32_or).set(L.fl); return;
      case 'lahf': mat(); f.get(L.fl).k(0xd5).e(OP.i32_and).k(2).e(OP.i32_or); setR(4, 1); return;
      case 'clc': mat(); f.get(L.fl).k(~CF).e(OP.i32_and).set(L.fl); return;
      case 'stc': mat(); f.get(L.fl).k(CF).e(OP.i32_or).set(L.fl); return;
      case 'cmc': mat(); f.get(L.fl).k(CF).e(OP.i32_xor).set(L.fl); return;
      case 'cld': f.get(L.fl).k(~DF).e(OP.i32_and).set(L.fl); return;
      case 'std': f.get(L.fl).k(DF).e(OP.i32_or).set(L.fl); return;
      case 'cli': f.get(L.fl).k(~IF).e(OP.i32_and).set(L.fl); return;
      case 'salc': mat(); f.k(0xff).k(0).get(L.fl).k(CF).e(OP.i32_and, OP.select); setR(0, 1); return;
      case 'cbw': if (x.osz === 2) { getR(0, 1); sx(1); setR(0, 2); } else { getR(0, 2); sx(2); f.set(L.r(0)); } return;
      case 'cwd':
        if (x.osz === 2) { f.k(0xffff).k(0); getR(0, 2); f.k(0x8000).e(OP.i32_and, OP.select); setR(2, 2); }
        else f.get(L.r(0)).k(31).e(OP.i32_shr_s).set(L.r(2));
        return;
      case 'xlat':
        at(x.seg, () => { idx(3, x.a32); getR(0, 1); f.e(OP.i32_add); }); load(1, x.seg); setR(0, 1);
        return;
      case 'setcc':
        cond(x.cc); f.set(L.t);
        if (m.mod === 3) { f.get(L.t); setR(m.rm, 1); return; }
        ea(m); store(1, m.seg, L.t); smcExit(x);
        return;
      case 'cmov':
        readE(m, x.osz); f.set(L.t);
        cond(x.cc); f.If(() => { f.get(L.t); setR(m.reg, x.osz); });
        return;
      case 'bswap':
        if (x.osz === 2) { f.k(0); setR(x.n, 2); return; }
        f.get(L.r(x.n)).k(24).e(OP.i32_shl).get(L.r(x.n)).k(0xff00).e(OP.i32_and).k(8).e(OP.i32_shl, OP.i32_or);
        f.get(L.r(x.n)).k(8).e(OP.i32_shr_u).k(0xff00).e(OP.i32_and, OP.i32_or).get(L.r(x.n)).k(24).e(OP.i32_shr_u, OP.i32_or).set(L.r(x.n));
        return;
      case 'bt': {
        const s = x.osz, nb = s * 8, lg = s === 2 ? 4 : 5;
        if (m.mod === 3) {
          if (x.bit === 'reg') getR(m.reg, s); else f.k(x.bit);
          f.k(nb - 1).e(OP.i32_and).set(L.tb);
          getR(m.rm, s); f.set(L.ta);
        } else {
          if (x.bit === 'reg') {
            getR(m.reg, s); if (s === 2) sx(2); f.set(L.tb);
            at(m.seg, () => { offset(m); f.get(L.tb).k(lg).e(OP.i32_shr_s).k(s === 2 ? 1 : 2).e(OP.i32_shl, OP.i32_add); });
            f.get(L.tb).k(nb - 1).e(OP.i32_and).set(L.tb);
          } else { f.k(x.bit & (nb - 1)).set(L.tb); ea(m); }
          load(s, m.seg); f.set(L.ta);
        }
        if (!x.dead) { mat(); f.get(L.fl).k(~CF).e(OP.i32_and).get(L.ta).get(L.tb).e(OP.i32_shr_u).k(1).e(OP.i32_and, OP.i32_or).set(L.fl); }
        if (x.kind === 0) return;
        f.get(L.ta).k(1).get(L.tb).e(OP.i32_shl);
        if (x.kind === 1) f.e(OP.i32_or); else if (x.kind === 2) f.k(-1).e(OP.i32_xor, OP.i32_and); else f.e(OP.i32_xor);
        f.set(L.t);
        writeE(m, s, L.t);
        if (x.st) smcExit(x);
        return;
      }
      case 'bsf': case 'bsr': {
        readE(m, x.osz); f.set(L.t);
        f.get(L.t).e(OP.i32_eqz);
        f.If(() => { if (!x.dead) { mat(); f.get(L.fl).k(ZF).e(OP.i32_or).set(L.fl); } }, () => {
          if (!x.dead) { mat(); f.get(L.fl).k(~ZF).e(OP.i32_and).set(L.fl); }
          if (x.op === 'bsf') f.get(L.t).e(OP.i32_ctz); else f.k(31).get(L.t).e(OP.i32_clz, OP.i32_sub);
          setR(m.reg, x.osz);
        });
        return;
      }
      case 'lxs':
        ea(m); f.get(L.off).set(L.eo);
        load(x.osz, m.seg); f.set(L.t);
        at(m.seg, () => f.get(L.eo).k(x.osz).e(OP.i32_add)); load(2, m.seg); f.set(L.tv);
        f.get(L.t); setR(m.reg, x.osz);
        setSeg(x.sreg, L.tv);
        return;
      case 'str': return strOp(x);
      case 'fpu': fpu(x); return;
      case 'in':
        if (x.port === 'dx') getR(2, 2); else f.k(x.port);
        f.k(sz); done(x); f.call(F_IN); setR(0, sz);
        stopCheck(x);
        return;
      case 'out':
        if (x.port === 'dx') getR(2, 2); else f.k(x.port);
        f.k(sz); getR(0, sz); done(x); f.call(F_OUT);
        stopCheck(x);
        return;
      case 'jcc': cond(x.cc); f.If(() => goTo(x.target)); goTo(next); return;
      case 'jmp': goTo(x.target); return;
      case 'loop':
        if (x.kind === 3) { idx(1, x.a32); f.e(OP.i32_eqz); }
        else {
          if (x.a32) f.get(L.r(1)).k(1).e(OP.i32_sub).set(L.r(1)); else { f.get(L.r(1)).k(1).e(OP.i32_sub); setR(1, 2); }
          idx(1, x.a32); f.k(0).e(OP.i32_ne);
          if (x.kind < 2) { mat(); f.get(L.fl).k(ZF).e(OP.i32_and); if (x.kind === 0) f.e(OP.i32_eqz); else f.k(0).e(OP.i32_ne); f.e(OP.i32_and); }
        }
        f.If(() => goTo(x.target)); goTo(next);
        return;
      case 'call':
        f.k(next).set(L.t); push(x.osz, L.t);
        smcExit(x, () => f.k(x.target));
        goTo(x.target);
        return;
      case 'calli':
        readE(m, x.osz); and(0xffff); f.set(L.ta);
        f.k(next).set(L.t); push(x.osz, L.t);
        smcExit(x, () => f.get(L.ta));
        f.get(L.ta).set(L.t);
        indirect(reg.blocks.map((bb) => [bb.cs, bb.addr]));
        return;
      case 'jmpi': readE(m, x.osz); and(0xffff); f.set(L.t); indirect(reg.blocks.map((bb) => [bb.cs, bb.addr])); return;
      case 'ret':
        pop(x.osz); f.get(L.tv); and(0xffff); f.set(L.t);
        if (x.n) addSp(x.n);
        indirect(reg.returnSites);
        return;
      case 'far': case 'fari': case 'retf': {
        const s = x.osz;
        if (x.op === 'far') { f.k(x.s).set(L.tb); f.k(x.off & 0xffff).set(L.ta); }
        else if (x.op === 'fari') {
          ea(m); f.get(L.off).set(L.eo);
          load(s, m.seg); f.k(0xffff).e(OP.i32_and).set(L.ta);
          at(m.seg, () => f.get(L.eo).k(s).e(OP.i32_add)); load(2, m.seg); f.set(L.tb);
        } else {
          pop(s); f.get(L.tv).k(0xffff).e(OP.i32_and).set(L.ta);
          pop(s); f.get(L.tv).k(0xffff).e(OP.i32_and).set(L.tb);
          if (x.n) addSp(x.n);
        }
        if (x.call) { getSeg(CS); f.set(L.t); push(s, L.t); f.k(next).set(L.t); push(s, L.t); }
        setSeg(CS, L.tb);
        if (x.op === 'far' && reg.index.has(key(x.s, x.off & 0xffff))) { // (a hit: the pushes wrote into compiled code)
          if (x.call) { f.get(L.hit); f.If(farExit); }
          goTo(x.off & 0xffff, x.s);
          return;
        }
        if (x.op === 'retf' && reg.farSites.length) { // back to a far call of this region?
          f.get(L.tb).k(16).e(OP.i32_shl).get(L.ta).e(OP.i32_or).set(L.t);
          for (const [cs, ip] of reg.farSites) { f.get(L.t).k((cs << 16) | ip).e(OP.i32_eq); f.If(() => goTo(ip, cs)); }
        }
        farExit();
        return;
      }
      case 'int': { // real mode: FLAGS, CS, IP onto the stack, IF and TF off, through the vector table (IDTR's base)
        mat(); f.get(L.fl).k(0xffff).e(OP.i32_and).set(L.t); push(2, L.t);
        getSeg(CS); f.set(L.t); push(2, L.t);
        f.k(next).set(L.t); push(2, L.t);
        f.get(L.fl).k(~(IF | TF)).e(OP.i32_and).set(L.fl);
        f.k(lay.IDTBASE).mem(OP.i32_load, 2, 0).k(x.n * 4).e(OP.i32_add).k(0xfffff).e(OP.i32_and).set(L.addr);
        f.get(L.addr).mem(OP.i32_load16_u, 0, M).set(L.ta);
        f.get(L.addr).mem(OP.i32_load16_u, 0, M + 2).set(L.tb);
        setSeg(CS, L.tb);
        f.k(lay.TOOKINT).k(1).mem(OP.i32_store8, 0, 0);
        farExit();
        return;
      }
      case 'iret': case 'popf': {
        const s = x.osz;
        if (x.op === 'iret') { pop(s); f.get(L.tv).k(0xffff).e(OP.i32_and).set(L.ta); pop(s); f.get(L.tv).k(0xffff).e(OP.i32_and).set(L.tb); }
        pop(s);
        if (s === 2) f.get(L.fl).k(0xffff0000).e(OP.i32_and).get(L.tv).k(0xffff).e(OP.i32_and, OP.i32_or); else f.get(L.tv);
        f.k(2).e(OP.i32_or).set(L.fl).k(0).set(L.fk); known = null;
        f.k(lay.IRQW).k(1).mem(OP.i32_store8, 0, 0);
        if (x.op === 'iret') { setSeg(CS, L.tb); farExit(); } else exitTo(next);
        return;
      }
      case 'sti':
        f.get(L.fl).k(IF).e(OP.i32_and, OP.i32_eqz);
        f.If(() => { f.get(L.fl).k(IF).e(OP.i32_or).set(L.fl); f.k(lay.SHADOW).k(1).mem(OP.i32_store8, 0, 0); });
        f.k(lay.IRQW).k(1).mem(OP.i32_store8, 0, 0);
        exitTo(next);
        return;
      case 'enter':
        f.get(L.r(5)).set(L.t); push(x.osz, L.t);
        getR(4, 2); setR(5, x.osz);
        addSp(-x.size);
        smcExit(x);
        return;
      case 'leave':
        f.get(L.r(4)).k(0xffff0000).e(OP.i32_and).get(L.r(5)).k(0xffff).e(OP.i32_and, OP.i32_or).set(L.r(4));
        pop(x.osz); f.get(L.tv); setR(5, x.osz);
        return;
    }
    throw new Error('no codegen for ' + x.op);
  };

  /** string instructions (rep: a loop; its iterations come off the budget) */
  function strOp(x) {
    const sz = x.sz, a32 = x.a32, k = x.kind;
    f.k(-sz).k(sz).get(L.fl).k(DF).e(OP.i32_and, OP.select).set(L.dl);
    const body = () => {
      if (k === 'movs') { at(x.seg, () => idx(6, a32)); load(sz, x.seg); f.set(L.t); at(ES, () => idx(7, a32)); store(sz, ES, L.t); adv(6, a32); adv(7, a32); }
      else if (k === 'stos') { getR(0, sz); f.set(L.t); at(ES, () => idx(7, a32)); store(sz, ES, L.t); adv(7, a32); }
      else if (k === 'lods') { at(x.seg, () => idx(6, a32)); load(sz, x.seg); setR(0, sz); adv(6, a32); }
      else {
        if (k === 'cmps') { at(x.seg, () => idx(6, a32)); load(sz, x.seg); f.set(L.ta); at(ES, () => idx(7, a32)); load(sz, ES); f.set(L.tb); adv(6, a32); }
        else { at(ES, () => idx(7, a32)); load(sz, ES); f.set(L.tb); getR(0, sz); f.set(L.ta); }
        adv(7, a32);
        if (x.dead && !x.rep) return;
        f.get(L.ta).get(L.tb).e(OP.i32_sub); and(MASK[sz]); f.set(L.fr);
        f.get(L.ta).set(L.fa).get(L.tb).set(L.fb); lazy(K.SUB, sz);
      }
    };
    if (!x.rep) { body(); if (x.st) smcExit(x); return; }
    f.k(0).set(L.ex);
    if (x.st) f.k(-1).set(L.lo).k(0).set(L.hi);
    f.Loop((brk, cont) => {
      idx(1, a32); f.e(OP.i32_eqz); f.If(brk);
      body();
      if (x.st) { // every store can hit other compiled code: from the lowest to the highest one
        f.get(L.hit);
        f.If(() => {
          f.get(L.hit).get(L.lo).get(L.hit).get(L.lo).e(OP.i32_lt_u, OP.select).set(L.lo);
          f.get(L.hit).get(L.hi).get(L.hi).get(L.hit).e(OP.i32_lt_u, OP.select).set(L.hi);
          f.k(0).set(L.hit);
        });
      }
      if (a32) f.get(L.r(1)).k(1).e(OP.i32_sub).set(L.r(1)); else { f.get(L.r(1)).k(1).e(OP.i32_sub); setR(1, 2); }
      f.get(L.ex).k(1).e(OP.i32_add).set(L.ex);
      if (k === 'cmps' || k === 'scas') { f.get(L.fr); if (x.rep === 1) f.e(OP.i32_eqz); f.e(OP.i32_eqz); f.If(brk); } // repe: stop if not equal; repne: if equal
      cont();
    });
    f.get(L.budget).get(L.ex).e(OP.i32_sub).set(L.budget);
    if (x.st) {
      f.get(L.hi);
      f.If(() => {
        f.get(L.lo).set(L.hit);
        reportHit(() => f.get(L.hi).get(L.lo).e(OP.i32_sub).k(4).e(OP.i32_add));
        giveBack(x.rem); exitTo((x.addr + x.len) & 0xffff);
      });
    }
  }

  /**
   * Chaining (with wasm tail calls): instead of returning to Machine::jitLoop, go straight on to the compiled entry at
   * CS:IP when nothing needs the run loop: progress made, budget left (the next event is further away), no stop from in/out, no write
   * into compiled code, no interrupt shadow, no trap flag, and sti/iret/popf with no interrupt to deliver (IRQREADY:
   * the run loop's view of the PIC, mouse and keyboard, set before it called the first region).
   */
  function chainExit() {
    f.get(L.budget).k(0).e(OP.i32_gt_s);
    f.get(L.b0).get(L.acc).e(OP.i32_sub).get(L.budget).e(OP.i32_gt_s, OP.i32_and); // (this region ran something: one that stops before its first instruction would chain to itself)
    f.k(lay.STOP).mem(OP.i32_load8_u, 0, 0).k(lay.SMC).mem(OP.i32_load, 2, 0).e(OP.i32_or).k(lay.SHADOW).mem(OP.i32_load8_u, 0, 0).e(OP.i32_or).e(OP.i32_eqz, OP.i32_and);
    f.get(L.fl).k(TF).e(OP.i32_and, OP.i32_eqz, OP.i32_and);
    f.If(() => {
      // irqWindow: 0 goes on; 1 (sti/iret/popf) goes on (cleared) if no interrupt can be delivered; 2 (a device) stops
      f.k(lay.IRQW).mem(OP.i32_load8_u, 0, 0).set(L.t);
      f.get(L.t).e(OP.i32_eqz);
      f.get(L.t).k(1).e(OP.i32_eq).get(L.fl).k(9).e(OP.i32_shr_u).k(lay.IRQREADY).mem(OP.i32_load8_u, 0, 0).e(OP.i32_and).k(1).e(OP.i32_and, OP.i32_eqz, OP.i32_and); // (IF is bit 9)
      f.e(OP.i32_or);
      f.If(() => {
        f.k(lay.IRQW).k(0).mem(OP.i32_store8, 0, 0);
        f.k(S + 2 * CS).mem(OP.i32_load16_u, 1, 0).set(L.ta);
        f.get(L.ta).k(0xf000).e(OP.i32_ne); // (not into the BIOS: its services run in the core)
        f.If(() => {
          // key = CS << 16 | IP; its entry: jitE[(key ^ key >> 14 ^ key >> 20) & (JIT_SLOTS - 1)] ({ key, fn, count, pc })
          f.get(L.ta).k(16).e(OP.i32_shl).get(L.ipx).k(0xffff).e(OP.i32_and, OP.i32_or).set(L.tb);
          f.get(L.tb).get(L.tb).k(14).e(OP.i32_shr_u, OP.i32_xor).get(L.tb).k(20).e(OP.i32_shr_u, OP.i32_xor);
          f.k(lay.JEMASK).e(OP.i32_and).k(4).e(OP.i32_shl).k(lay.JE).e(OP.i32_add).set(L.addr);
          f.get(L.addr).mem(OP.i32_load, 2, 0).get(L.tb).e(OP.i32_eq);
          f.get(L.addr).mem(OP.i32_load, 2, 4).k(0).e(OP.i32_gt_s).e(OP.i32_and);
          f.If(() => {
            f.get(L.budget).get(L.addr).mem(OP.i32_load, 2, 12).get(L.b0).get(L.budget).e(OP.i32_sub);
            f.get(L.addr).mem(OP.i32_load, 2, 4);
            f.e(OP.return_call_indirect).u(0).u(0); // type 0 (run), table 0 (the core's)
          });
        });
      });
    });
  }

  f.get(L.budget).get(L.acc).e(OP.i32_add).set(L.b0); // (counts include the regions before this one in a chain)
  f.e(OP.block, T.void, OP.loop, T.void);
  for (let i = 0; i < N; i++) f.e(OP.block, T.void);
  f.get(L.pc).e(OP.br_table).u(N); for (let i = 0; i < N; i++) f.u(i); f.u(0);
  for (blockNo = 0; blockNo < N; blockNo++) {
    f.e(OP.end); // the block whose end leads here
    const bb = reg.blocks[blockNo];
    known = null; fpReset(); // (a block can be reached from anywhere)
    // budget: leave before the block if it doesn't fit
    if (bb.count) { f.get(L.budget).k(bb.count).e(OP.i32_lt_s); f.If(() => exitTo(bb.addr)); f.get(L.budget).k(bb.count).e(OP.i32_sub).set(L.budget); }
    if (isHead(bb)) { // one more iteration, if one is left
      f.k(loop.left).mem(OP.i32_load, 2, 0).e(OP.i32_eqz);
      f.If(() => { giveBack(bb.count); exitTo(bb.addr); });
      countLoop(-1);
    }
    for (const x of bb.list) gen(x);
  }
  f.e(OP.end, OP.end); // loop, exit block
  // write back (the registers the region wrote: region boundaries are frequent, chained or not)
  const wrote = (n) => f.used[L.r(n)] & 2;
  for (let n = 0; n < 8; n++) if (wrote(n)) f.k(R + 4 * n).get(L.r(n)).mem(OP.i32_store, 2, 0);
  f.k(lay.IP).get(L.ipx).mem(OP.i32_store, 2, 0);
  known = null; mat(); f.k(lay.FL).get(L.fl).mem(OP.i32_store, 2, 0);
  if (fpuUsed) {
    f.k(lay.FSW).get(L.sw).k(~0x3800).e(OP.i32_and).get(L.ft).k(11).e(OP.i32_shl, OP.i32_or).mem(OP.i32_store16, 1, 0);
    f.k(lay.FTW).get(L.tw).get(L.ft).k(1).e(OP.i32_shl, OP.i32_rotl).mem(OP.i32_store16, 1, 0);
    f.k(lay.FIP).get(L.fip).mem(OP.i32_store, 2, 0).k(lay.FOP).get(L.fop).mem(OP.i32_store16, 1, 0).k(lay.FDP).get(L.fdp).mem(OP.i32_store, 2, 0);
  }
  if (chain) chainExit();
  f.get(L.b0).get(L.budget).e(OP.i32_sub);

  // entry (emitted last, placed first): the registers and segment bases the region uses into locals
  const pro = new Fn();
  for (let n = 0; n < 8; n++) if (f.used[L.r(n)]) pro.k(R + 4 * n).mem(OP.i32_load, 2, 0).set(L.r(n));
  for (let s = 0; s < 6; s++) if (f.used[L.sb(s)]) pro.k(S + 2 * s).mem(OP.i32_load16_u, 1, 0).k(4).e(OP.i32_shl).set(L.sb(s));
  pro.k(lay.FL).mem(OP.i32_load, 2, 0).set(L.fl);
  pro.k(lay.VGAP).mem(OP.i32_load8_u, 0, 0);
  pro.If(() => { pro.k(lay.VGALO).mem(OP.i32_load, 2, 0).e(OP.global_set, G_VLO).k(lay.VGALEN).mem(OP.i32_load, 2, 0).e(OP.global_set, G_VL); },
    () => { pro.k(NO_VGA).e(OP.global_set, G_VLO).k(0).e(OP.global_set, G_VL); });
  if (fpuUsed) {
    pro.k(lay.FSW).mem(OP.i32_load16_u, 1, 0).tee(L.sw).k(11).e(OP.i32_shr_u).k(7).e(OP.i32_and).set(L.ft);
    pro.k(lay.FTW).mem(OP.i32_load16_u, 1, 0).k(0x10001).e(OP.i32_mul).get(L.ft).k(1).e(OP.i32_shl, OP.i32_rotr).set(L.tw);
    pro.k(lay.FIP).mem(OP.i32_load, 2, 0).set(L.fip).k(lay.FOP).mem(OP.i32_load16_u, 1, 0).set(L.fop).k(lay.FDP).mem(OP.i32_load, 2, 0).set(L.fdp);
    pro.k(lay.CR0).mem(OP.i32_load, 2, 0).k(0xc).e(OP.i32_and).k(lay.FPUUSED).mem(OP.i32_load8_u, 0, 0).e(OP.i32_eqz, OP.i32_or).set(L.fno);
  }
  const body = new Uint8Array(pro.n + f.n);
  body.set(pro.c); body.set(f.c, pro.n);

  const i32 = T.i32;
  return module({
    types: [[[i32, i32, i32], [i32]], [[i32, i32, i32, i32, i32], [i32]], [[i32, i32], [i32]], [[i32, i32, i32], [i32]], [[i32, i32, i32, i32], []],
      [[i32, i32, i32, i32, i32, i32], [i32]], [[i32], [i32]], [[i32, i32], []], [[T.f64, T.f64], [T.f64]], [[T.f64], [T.f64]],
      [[i32, T.f64], []], [[i32, T.i64], []]],
    funcImports: [['env', 'io_in', 3], ['env', 'io_out', 4], ['env', 'vga_rd', 6], ['env', 'vga_wr', 7], ['env', 'atan2', 8], ['env', 'cos', 9]],
    table: chain,
    globals: [[i32, 0], [i32, NO_VGA], [i32, 0]],
    funcs: [
      { type: 0, locals: [[32, i32], [2, T.i64], [9, i32], [11, T.f64]], body },
      { type: 1, locals: [[3, i32]], body: matBody() },
      { type: 2, locals: [], body: ld16Body() },
      { type: 3, locals: [[3, i32]], body: st16Body() },
      { type: 2, locals: [], body: ld32Body() },
      { type: 3, locals: [[1, i32]], body: st32Body() },
      { type: 1, locals: [[10, i32]], body: shiftBody() },
      { type: 5, locals: [[6, i32], [1, T.i64]], body: shdBody() },
      { type: 6, locals: [], body: vld8Body(M) },
      { type: 2, locals: [], body: vst8Body(M, CM) },
      ...(Fn.prototype.track ? trackers(Fn.prototype.track) : []),
    ],
    exports: [['run', F_RUN]],
  });
}

/* ---------------------------------------------------------------- helpers (one copy in each module) */

/** The functions of read tracking: F_TRACK_READ (address -> the same) and STORES (address, value): see CPU::tracking. */
function trackers({ mem, read, written }) {
  // locals: the bitmaps' byte, the bits of the access (in the 16 bits from that byte)
  const fn = (params, n, mark, then) => {
    const g = new Fn(), i = params, m = params + 1;
    g.track = null; // (their own accesses aren't the program's)
    g.get(0).k(0xfffff).e(OP.i32_and).k(3).e(OP.i32_shr_u).set(i);
    g.k((1 << n) - 1).get(0).k(7).e(OP.i32_and, OP.i32_shl).set(m);
    mark(g, i, m);
    then(g);
    return g.c;
  };
  const reads = [1, 2, 4, 8].map((n) => ({ type: 6, locals: [[2, T.i32]], body: fn(1, n, (g, i, m) => {
    // read |= bits & ~written
    g.get(i).get(i).mem(OP.i32_load16_u, 0, read).get(m).get(i).mem(OP.i32_load16_u, 0, written).k(-1).e(OP.i32_xor, OP.i32_and, OP.i32_or).mem(OP.i32_store16, 0, read);
  }, (g) => g.get(0)) }));
  const stores = STORE_OPS.map(([op, n]) => ({ type: op === OP.f64_store ? 10 : op === OP.i64_store ? 11 : 7, locals: [[2, T.i32]], body: fn(2, n, (g, i, m) => {
    g.get(i).get(i).mem(OP.i32_load16_u, 0, written).get(m).e(OP.i32_or).mem(OP.i32_store16, 0, written);
  }, (g) => g.get(0).get(1).mem(op, 0, mem)) }));
  return [...reads, ...stores];
}

/** SZP of `r` (masked) into flags `f`: emits f | ZF | SF | PF (local indices given) */
function szp(g, r, sign, fl) {
  g.get(r).e(OP.i32_eqz); g.If(() => g.get(fl).k(ZF).e(OP.i32_or).set(fl));
  g.get(r).get(sign).e(OP.i32_and); g.If(() => g.get(fl).k(SF).e(OP.i32_or).set(fl));
  g.get(r).k(0xff).e(OP.i32_and, OP.i32_popcnt).k(1).e(OP.i32_and, OP.i32_eqz); g.If(() => g.get(fl).k(PF).e(OP.i32_or).set(fl));
}
/** mask and sign of size code `sc` (local) into locals mask, sign */
function sizes(g, sc, mask, sign) {
  g.get(sc).k(1).e(OP.i32_eq);
  g.If(() => { g.k(0xff).set(mask).k(0x80).set(sign); }, () => {
    g.get(sc).k(2).e(OP.i32_eq);
    g.If(() => { g.k(0xffff).set(mask).k(0x8000).set(sign); }, () => { g.k(-1).set(mask).k(0x80000000).set(sign); });
  });
}

/** ld16(base, off): the word at base + off whose second byte wraps (offset FFFFh -> 0, linear FFFFFh -> 0). */
function ld16Body() {
  const g = new Fn();
  const lin = (offExpr) => { g.get(0); offExpr(); g.e(OP.i32_add).k(0xfffff).e(OP.i32_and); };
  lin(() => g.get(1)); g.call(F_VLD8);
  lin(() => g.get(1).k(1).e(OP.i32_add).k(0xffff).e(OP.i32_and)); g.call(F_VLD8).k(8).e(OP.i32_shl);
  g.e(OP.i32_or);
  return g.c;
}

/** st16(base, off, v): stores like ld16 reads; returns the address + 1 of a byte that holds compiled code, else 0. */
function st16Body() {
  // params 0 base 1 off 2 v; locals 3 a1 4 hit0 5 hit1
  const g = new Fn();
  g.get(0).get(1).k(1).e(OP.i32_add).k(0xffff).e(OP.i32_and, OP.i32_add).k(0xfffff).e(OP.i32_and).set(3);
  g.get(0).get(1).e(OP.i32_add).k(0xfffff).e(OP.i32_and).get(2).call(F_VST8).set(4);
  g.get(3).get(2).k(8).e(OP.i32_shr_u).call(F_VST8).set(5);
  g.get(4).get(5).get(4).e(OP.select); // the first byte's hit if any, else the second's
  return g.c;
}

/** vld8(a): a byte of memory, or of the VGA while it is planar and `a` is in its window. */
function vld8Body(M) {
  const g = new Fn();
  g.get(0).e(OP.global_get, G_VLO).e(OP.i32_sub, OP.global_get, G_VL).e(OP.i32_lt_u);
  g.If(() => g.get(0).call(F_VGA_RD), () => g.get(0).mem(OP.i32_load8_u, 0, M), T.i32);
  return g.c;
}

/** vst8(a, v): stores like vld8 reads; returns a + 1 if the byte holds compiled code, else 0. */
function vst8Body(M, CM) {
  const g = new Fn();
  g.get(0).e(OP.global_get, G_VLO).e(OP.i32_sub, OP.global_get, G_VL).e(OP.i32_lt_u);
  g.If(() => { g.get(0).get(1).call(F_VGA_WR).k(0); }, () => {
    g.get(0).get(1).mem(OP.i32_store8, 0, M);
    g.get(0).k(1).e(OP.i32_add).k(0);
    g.get(0).k(3).e(OP.i32_shr_u).mem(OP.i32_load8_u, 0, CM).get(0).k(7).e(OP.i32_and, OP.i32_shr_u).k(1).e(OP.i32_and);
    g.e(OP.select);
  }, T.i32);
  return g.c;
}

/** ld32(base, off): two words (each wrapping like ld16; the second at off + 2 inside the segment). */
function ld32Body() {
  const g = new Fn();
  g.get(0).get(1).call(F_LD16);
  g.get(0).get(1).k(2).e(OP.i32_add).k(0xffff).e(OP.i32_and).call(F_LD16).k(16).e(OP.i32_shl, OP.i32_or);
  return g.c;
}

/** st32(base, off, v): two words like ld32; returns a hit like st16. */
function st32Body() {
  // params 0 base 1 off 2 v; local 3 hit
  const g = new Fn();
  g.get(0).get(1).get(2).call(F_ST16).set(3);
  g.get(3); // select(a, b, c) = c ? a : b: the first word's hit if there was one, else the second's
  g.get(0).get(1).k(2).e(OP.i32_add).k(0xffff).e(OP.i32_and).get(2).k(16).e(OP.i32_shr_u).call(F_ST16);
  g.get(3).e(OP.select);
  return g.c;
}

/** mat(fk, r, a, b, fl) -> the flags (see K). */
function matBody() {
  // params 0 fk 1 r 2 a 3 b 4 fl; locals 5 f 6 mask 7 sign. Without branches but for the kind: it runs at most region exits.
  const g = new Fn();
  g.get(0).e(OP.i32_eqz); g.If(() => g.get(4).e(OP.return));
  g.get(0).k(3).e(OP.i32_and).set(6); sizes(g, 6, 6, 7);
  g.get(1).get(6).e(OP.i32_and).set(1);
  g.get(0).k(2).e(OP.i32_shr_u).set(0); // the kind
  /** ORs the i32 on the stack (0 or 1) into f at bit n */
  const orBit = (n) => { if (n) g.k(n).e(OP.i32_shl); g.get(5).e(OP.i32_or).set(5); };
  g.get(4).k(~ARITH).e(OP.i32_and).set(5);
  g.get(1).e(OP.i32_eqz); orBit(6); // ZF
  g.get(1).get(7).e(OP.i32_and).k(0).e(OP.i32_ne); orBit(7); // SF
  g.get(1).k(0xff).e(OP.i32_and, OP.i32_popcnt).k(1).e(OP.i32_and, OP.i32_eqz); orBit(2); // PF
  // AF: bit 4 of a ^ b ^ r (b is 1 for inc and dec)
  g.get(0).k(K.LOG).e(OP.i32_ne);
  g.If(() => {
    g.get(2).k(1).get(3).get(0).k(K.INC).e(OP.i32_eq).get(0).k(K.DEC).e(OP.i32_eq, OP.i32_or, OP.select).e(OP.i32_xor).get(1).e(OP.i32_xor).k(0x10).e(OP.i32_and);
    g.get(5).e(OP.i32_or).set(5);
  });
  const is = (v) => g.get(0).k(v).e(OP.i32_eq);
  const addOf = () => { g.get(2).get(1).e(OP.i32_xor).get(3).get(1).e(OP.i32_xor, OP.i32_and).get(7).e(OP.i32_and).k(0).e(OP.i32_ne); orBit(11); };
  const subOf = () => { g.get(2).get(3).e(OP.i32_xor).get(2).get(1).e(OP.i32_xor, OP.i32_and).get(7).e(OP.i32_and).k(0).e(OP.i32_ne); orBit(11); };
  is(K.ADD); g.If(() => { g.get(1).get(2).get(6).e(OP.i32_and, OP.i32_lt_u); orBit(0); addOf(); });
  is(K.ADC1); g.If(() => { g.get(1).get(2).get(6).e(OP.i32_and, OP.i32_le_u); orBit(0); addOf(); });
  is(K.SUB); g.If(() => { g.get(2).get(3).e(OP.i32_lt_u); orBit(0); subOf(); });
  is(K.SBB1); g.If(() => { g.get(2).get(3).e(OP.i32_le_u); orBit(0); subOf(); });
  // INC/DEC keep CF
  is(K.INC); g.If(() => { g.get(4).k(CF).e(OP.i32_and); orBit(0); g.get(1).get(7).e(OP.i32_eq); orBit(11); });
  is(K.DEC); g.If(() => { g.get(4).k(CF).e(OP.i32_and); orBit(0); g.get(2).get(7).e(OP.i32_eq); orBit(11); });
  g.get(5);
  return g.c;
}

/**
 * shift(op, v, cnt, sc, fl) -> the result; the flags into G_FL. Exactly CPU::shift(): rol ror rcl rcr shl shr shl sar.
 */
function shiftBody() {
  // params 0 op 1 v 2 cnt 3 sc 4 fl; locals 5 bits 6 mask 7 sign 8 res 9 cf 10 of 11 f 12 c 13 i 14 n
  const g = new Fn();
  g.get(2).k(31).e(OP.i32_and).set(2);
  g.get(2).e(OP.i32_eqz); g.If(() => { g.get(4).e(OP.global_set, G_FL).get(1).e(OP.return); });
  sizes(g, 3, 6, 7);
  g.get(3).k(1).e(OP.i32_eq); g.If(() => g.k(8).set(5), () => { g.get(3).k(2).e(OP.i32_eq); g.If(() => g.k(16).set(5), () => g.k(32).set(5)); });
  g.get(4).set(11);
  const cfof = () => g.get(11).k(~(CF | OF)).e(OP.i32_and).get(9).e(OP.i32_or).get(10).k(11).e(OP.i32_shl, OP.i32_or).set(11);
  const top = (l) => g.get(l).get(5).k(1).e(OP.i32_sub, OP.i32_shr_u).k(1).e(OP.i32_and); // bit bits-1 of local l
  const is = (v) => g.get(0).k(v).e(OP.i32_eq);
  // rol
  is(0); g.If(() => {
    g.get(2).get(5).e(OP.i32_rem_u).set(12);
    g.get(12); g.If(() => { g.get(1).get(12).e(OP.i32_shl).get(1).get(5).get(12).e(OP.i32_sub, OP.i32_shr_u, OP.i32_or).get(6).e(OP.i32_and).set(8); }, () => g.get(1).set(8));
    g.get(8).k(1).e(OP.i32_and).set(9); top(8); g.get(9).e(OP.i32_xor).set(10); cfof();
  });
  // ror
  is(1); g.If(() => {
    g.get(2).get(5).e(OP.i32_rem_u).set(12);
    g.get(12); g.If(() => { g.get(1).get(12).e(OP.i32_shr_u).get(1).get(5).get(12).e(OP.i32_sub, OP.i32_shl, OP.i32_or).get(6).e(OP.i32_and).set(8); }, () => g.get(1).set(8));
    top(8).set(9);
    g.get(8).get(5).k(1).e(OP.i32_sub, OP.i32_shr_u).get(8).get(5).k(2).e(OP.i32_sub, OP.i32_shr_u, OP.i32_xor).k(1).e(OP.i32_and).set(10);
    cfof();
  });
  // rcl, rcr: bit by bit
  const rc = (left) => {
    g.get(1).set(8); g.get(11).k(CF).e(OP.i32_and).set(9);
    if (!left) { top(8); g.get(9).e(OP.i32_xor).set(10); }
    g.get(2).get(5).k(1).e(OP.i32_add, OP.i32_rem_u).set(13);
    g.Loop((brk, cont) => {
      g.get(13).e(OP.i32_eqz); g.If(brk);
      if (left) { top(8).set(14); g.get(8).k(1).e(OP.i32_shl).get(9).e(OP.i32_or).get(6).e(OP.i32_and).set(8); }
      else { g.get(8).k(1).e(OP.i32_and).set(14); g.get(8).k(1).e(OP.i32_shr_u).get(9).get(5).k(1).e(OP.i32_sub, OP.i32_shl, OP.i32_or).set(8); }
      g.get(14).set(9);
      g.get(13).k(1).e(OP.i32_sub).set(13);
      cont();
    });
    if (left) { top(8); g.get(9).e(OP.i32_xor).set(10); }
    cfof();
  };
  is(2); g.If(() => rc(true));
  is(3); g.If(() => rc(false));
  // shl (4, 6), shr, sar
  g.get(0).k(4).e(OP.i32_ge_u); g.If(() => {
    is(5); g.If(() => {
      g.get(2).get(5).e(OP.i32_le_u); g.If(() => g.get(1).get(2).k(1).e(OP.i32_sub, OP.i32_shr_u).k(1).e(OP.i32_and).set(9), () => g.k(0).set(9));
      g.get(2).get(5).e(OP.i32_ge_u); g.If(() => g.k(0).set(8), () => g.get(1).get(2).e(OP.i32_shr_u).set(8));
      g.get(1).get(7).e(OP.i32_and).k(0).e(OP.i32_ne).set(10);
    }, () => {
      is(7); g.If(() => {
        // sv = the value sign-extended to 32 bits
        g.get(1).k(32).get(5).e(OP.i32_sub, OP.i32_shl).k(32).get(5).e(OP.i32_sub, OP.i32_shr_s).set(14);
        g.get(2).get(5).e(OP.i32_ge_u);
        g.If(() => { g.get(14).k(31).e(OP.i32_shr_s).get(6).e(OP.i32_and).set(8); g.get(14).k(31).e(OP.i32_shr_u).set(9); },
          () => { g.get(14).get(2).e(OP.i32_shr_s).get(6).e(OP.i32_and).set(8); g.get(14).get(2).k(1).e(OP.i32_sub, OP.i32_shr_s).k(1).e(OP.i32_and).set(9); });
        g.k(0).set(10);
      }, () => { // shl
        g.get(2).get(5).e(OP.i32_le_u); g.If(() => g.get(1).get(5).get(2).e(OP.i32_sub, OP.i32_shr_u).k(1).e(OP.i32_and).set(9), () => g.k(0).set(9));
        g.get(2).get(5).e(OP.i32_ge_u); g.If(() => g.k(0).set(8), () => g.get(1).get(2).e(OP.i32_shl).get(6).e(OP.i32_and).set(8));
        g.get(8).get(7).e(OP.i32_and).k(0).e(OP.i32_ne).get(9).e(OP.i32_xor).set(10);
      });
    });
    g.get(11).k(~ARITH).e(OP.i32_and).set(11);
    szp(g, 8, 7, 11);
    g.get(11).get(9).e(OP.i32_or).get(10).k(11).e(OP.i32_shl, OP.i32_or).set(11);
  });
  g.get(11).e(OP.global_set, G_FL);
  g.get(8);
  return g.c;
}

/** shd(left, dst, src, cnt, sc, fl) -> the result of shld/shrd; the flags into G_FL (CPU::exec0f A4/A5/AC/AD). */
function shdBody() {
  // params 0 left 1 dst 2 src 3 cnt 4 sc 5 fl; locals 6 bits 7 mask 8 sign 9 res 10 cf 11 f; (i64) 12 wide
  const g = new Fn();
  g.get(3).k(31).e(OP.i32_and).set(3);
  g.get(3).e(OP.i32_eqz); g.If(() => { g.get(5).e(OP.global_set, G_FL).get(1).e(OP.return); });
  sizes(g, 4, 7, 8);
  g.get(4).k(2).e(OP.i32_eq); g.If(() => g.k(16).set(6), () => g.k(32).set(6));
  const ext = (l) => g.get(l).e(OP.i64_extend_i32_u);
  g.get(0);
  g.If(() => {
    ext(1); ext(6); g.e(OP.i64_shl); ext(2); g.e(OP.i64_or).set(12);
    g.get(12); ext(3); g.e(OP.i64_shl); ext(6); g.e(OP.i64_shr_u, OP.i32_wrap_i64).get(7).e(OP.i32_and).set(9);
    g.get(3).get(6).e(OP.i32_gt_u);
    g.If(() => g.k(0).set(10), () => { g.get(12); g.get(6).k(1).e(OP.i32_shl).get(3).e(OP.i32_sub, OP.i64_extend_i32_u, OP.i64_shr_u, OP.i32_wrap_i64).k(1).e(OP.i32_and).set(10); });
  }, () => {
    ext(2); ext(6); g.e(OP.i64_shl); ext(1); g.e(OP.i64_or).set(12);
    g.get(12); ext(3); g.e(OP.i64_shr_u, OP.i32_wrap_i64).get(7).e(OP.i32_and).set(9);
    g.get(12); g.get(3).k(1).e(OP.i32_sub, OP.i64_extend_i32_u, OP.i64_shr_u, OP.i32_wrap_i64).k(1).e(OP.i32_and).set(10);
  });
  g.get(5).k(~ARITH).e(OP.i32_and).set(11);
  szp(g, 9, 8, 11);
  g.get(11).get(10).e(OP.i32_or).set(11);
  g.get(9).get(1).e(OP.i32_xor).get(8).e(OP.i32_and); g.If(() => g.get(11).k(OF).e(OP.i32_or).set(11));
  g.get(11).e(OP.global_set, G_FL);
  g.get(9);
  return g.c;
}
