// A hot loop's x86 and x87 code as a WebGPU compute shader (#227, experiment). One invocation is one iteration.
//
// The shader is a state machine: a state runs straight-line integer code and then either goes to another state or asks
// for one expensive operation (binary64 arithmetic from f64.wgsl, a memory read or write). Those are done in one place
// each, so the shader compiler copies every large function once, not into each instruction that uses it.
//
// Nothing is assumed about independence: every iteration starts from the state at the loop's head (with the counters
// advanced) and is checked as it runs. It gives up (status != 0) on anything the shader can't do exactly, and records
// which bytes it read from memory; engine.js checks the rest.
//
// The atan2 and cos below are musl's (https://musl.libc.org, MIT, Copyright (c) 2005-2020 Rich Felker, et al.;
// LICENSE-musl in this folder), as in f64.wgsl, from FreeBSD's msun: Copyright (C) 1993 by Sun Microsystems, Inc.
// "Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is
// preserved."

import { region, CF, PF, AF, ZF, SF, OF, ARITH, ES, CS, SS, DS, key } from '../jit/x86.js';

export const MEM = 0x110000, LOG = 64, OUT = 8, PROBE_STRIDE = 4 + LOG, MAIN_STRIDE = 3 + OUT;
/** Why an iteration gave up (status). */
export const WHY = ['', 'an instruction the shader has not', 'too long', 'ends in another state', 'an FPU special case', 'writes too much', 'flags from before', 'a divide error'];
/** A status word in words: the reason, and the instruction's offset if it's that. */
export const why = (s) => WHY[s & 255] + (s >>> 8 ? ` (at ${(s >>> 8).toString(16).toUpperCase()}h)` : '');

const OPS = { FADD: 1, FMUL: 2, FDIV: 3, FSQRT: 4, FROMI32: 5, FROMF32: 6, FIST32: 7, READ: 8, WRITE: 9, FSUB: 10 };
const F64 = (v) => { const [lo, hi] = new Uint32Array(new Float64Array([v]).buffer); return `vec2u(${lo}u, ${hi}u)`; };
const u = (v) => `${v >>> 0}u`;

/** The states. `cur` takes statements; every way out of a state sets `pc` (or ends the iteration). */
class States {
  constructor() { this.list = []; this.cur = null; }
  make() { this.list.push({ code: [], closed: false }); return this.list.length - 1; }
  at(i) { this.cur = this.list[i]; return i; }
  emit(line) { this.cur.code.push(line); }
  goto(i) { if (!this.cur.closed) { this.emit(`pc = ${u(i)};`); this.cur.closed = true; } }
  /** Asks the dispatcher for an operation on the operands A and B (vec2u); the code goes on in a new state (R). */
  op(name, a, b = 'vec2u()') {
    const next = this.make();
    this.emit(`A = ${a}; B = ${b}; op = ${u(OPS[name])};`);
    this.goto(next);
    this.at(next);
  }
  /** if (cond) { then() } else { other() }, going on afterwards */
  when(cond, then, other) {
    const t = this.make(), e = other ? this.make() : 0, join = this.make();
    this.emit(`if (${cond}) { pc = ${u(t)}; } else { pc = ${u(other ? e : join)}; }`);
    this.cur.closed = true;
    this.at(t); then(); this.goto(join);
    if (other) { this.at(e); other(); this.goto(join); }
    this.at(join);
  }
}

/**
 * The loop from `head` (cs:ip, its back edge ends before `exit`) as WGSL: { code, instructions (decoded), addresses:
 * [[lin, len]] of the loop's own code, fpu }. `f64` is f64.wgsl. `read(lin)` reads a code byte.
 */
export function translate(read, cs, head, exit, f64) {
  const reg = region(read, cs, head, 400, 100), blocks = reg.blocks;
  const S = new States();
  const entry = blocks.map(() => -1), todo = [];
  let usesFpu = false, instructions = 0;
  const code = [];
  /** the state of a block; the head again is the iteration's end, the loop's exit isn't ours */
  const blockState = (k) => { if (entry[k] < 0) { entry[k] = S.make(); todo.push(k); } return entry[k]; };
  const goBlock = (bcs, ip) => {
    const k = reg.index.get(key(bcs, ip));
    if (bcs === cs && ip === head) { S.emit('done = true;'); S.cur.closed = true; return; }
    if (k === undefined || (bcs === cs && ip === exit)) { S.emit('status = 1u;'); S.cur.closed = true; return; }
    S.goto(blockState(k));
  };
  let at = 0; // (the instruction's offset, for the reason why an iteration gave up)
  const bail = (why = 1) => { S.emit(`status = ${u((at << 8) | why)};`); };

  /* ------------------------------------------------------------ operands */
  const R = (n) => `r${n}`;
  const get = (n, sz) => (sz === 4 ? R(n) : sz === 2 ? `(${R(n)} & 0xffffu)` : n < 4 ? `(${R(n)} & 0xffu)` : `((${R(n - 4)} >> 8u) & 0xffu)`);
  const set = (n, sz, v) => {
    if (sz === 4) S.emit(`${R(n)} = ${v};`);
    else if (sz === 2) S.emit(`${R(n)} = (${R(n)} & 0xffff0000u) | ((${v}) & 0xffffu);`);
    else if (n < 4) S.emit(`${R(n)} = (${R(n)} & 0xffffff00u) | ((${v}) & 0xffu);`);
    else S.emit(`${R(n - 4)} = (${R(n - 4)} & 0xffff00ffu) | (((${v}) & 0xffu) << 8u);`);
  };
  /** the offset of a memory operand into `off` */
  const offset = (m) => {
    const parts = m.base.map((b) => (m.a32 ? R(b) : `(${R(b)} & 0xffffu)`));
    if (m.idx >= 0) parts.push(`(${R(m.idx)} << ${u(m.scale)})`);
    parts.push(u(m.disp));
    S.emit(`off = ${m.a32 ? '' : '('}${parts.join(' + ')}${m.a32 ? '' : ') & 0xffffu'};`);
    if (m.a32) S.emit('if (off > 0xffffu) { status = 1u; }'); // (beyond the segment: the interpreter's business)
  };
  /** reads `n` (1, 2, 4, 8) bytes at seg:off into R */
  const load = (seg, off, n) => S.op('READ', `vec2u(seg${seg}(), ${off})`, `vec2u(${u(n)}, 0u)`);
  const store = (seg, off, n, v) => S.op('WRITE', `vec2u(seg${seg}(), ${off})`, `vec2u(${u(n)}, 0u)`);
  /** the r/m operand into `dst` */
  const readRM = (m, sz, dst) => {
    if (m.mod === 3) { S.emit(`${dst} = ${get(m.rm, sz)};`); return; }
    offset(m); load(m.seg, 'off', sz); S.emit(`${dst} = R.x;`);
  };
  /** `v` (a WGSL variable) into the r/m operand (a memory operand's offset is in `off`, if `known`) */
  const writeRM = (m, sz, v, known) => {
    if (m.mod === 3) { set(m.rm, sz, v); return; }
    if (!known) offset(m);
    S.emit(`W = vec2u(${v}, 0u);`);
    store(m.seg, 'off', sz);
  };
  const push = (sz, v) => {
    S.emit(`r4 = (r4 & 0xffff0000u) | ((r4 - ${u(sz)}) & 0xffffu); W = vec2u(${v}, 0u);`);
    store(SS, '(r4 & 0xffffu)', sz);
  };
  const pop = (sz, dst) => {
    load(SS, '(r4 & 0xffffu)', sz);
    S.emit(`${dst} = R.x; r4 = (r4 & 0xffff0000u) | ((r4 + ${u(sz)}) & 0xffffu);`);
  };

  /* ------------------------------------------------------------ flags */
  const need = (mask) => S.emit(`if ((fdef & ${u(mask)}) != ${u(mask)}) { status = 6u; }`);
  const defines = (mask) => S.emit(`fdef |= ${u(mask)};`);
  const COND_FLAGS = [OF, CF, ZF, CF | ZF, SF, PF, SF | OF, ZF | SF | OF];
  const cond = (cc) => { need(COND_FLAGS[cc >> 1]); return `cond(${u(cc)})`; };
  const bits = (sz) => u(sz * 8);
  /** ALU operation aop on t0 and t1 into t2, with the flags */
  const alu = (aop, sz) => {
    if (aop === 2 || aop === 3) need(CF);
    if (aop === 0 || aop === 2) S.emit(`t2 = addf(t0, t1, ${aop === 2 ? 'fl & 1u' : '0u'}, ${bits(sz)});`);
    else if (aop === 3 || aop === 5 || aop === 7) S.emit(`t2 = subf(t0, t1, ${aop === 3 ? 'fl & 1u' : '0u'}, ${bits(sz)});`);
    else S.emit(`t2 = logicf(t0 ${aop === 1 ? '|' : aop === 4 ? '&' : '^'} t1, ${bits(sz)});`);
    defines(ARITH);
  };

  /* ------------------------------------------------------------ FPU */
  const ST = (i) => `st[(top + ${u(i)}) & 7u]`;
  const need_ = (i) => S.emit(`if ((full & (1u << ((top + ${u(i)}) & 7u))) == 0u) { status = 4u; }`);
  const fset = (i, v) => S.emit(`${ST(i)} = ${v}; full |= 1u << ((top + ${u(i)}) & 7u);`);
  const fpop = () => S.emit('full &= ~(1u << (top & 7u)); top = (top + 1u) & 7u;');
  const fpushR = () => {
    S.emit('top = (top + 7u) & 7u; if ((full & (1u << top)) != 0u) { status = 4u; }');
    fset(0, 'R');
  };
  const noNan = (v) => S.emit(`if (isNan(${v})) { status = 4u; }`);
  /** a memory operand as binary64 into R */
  const fload = (m, src) => {
    offset(m);
    if (src === 'f64') { load(m.seg, 'off', 8); return; }
    if (src === 'i64') { bail(); return; }
    load(m.seg, 'off', src === 'i16' ? 2 : 4);
    if (src === 'f32') { S.op('FROMF32', 'R'); noNan('R'); } else S.op('FROMI32', src === 'i16' ? 'vec2u(bitcast<u32>(bitcast<i32>(R.x << 16u) >> 16u), 0u)' : 'R');
  };
  const fpu = (x) => {
    usesFpu = true;
    const { m, src, dst } = x;
    switch (x.f) {
      case 'nop': return;
      case 'ld':
        if (m) fload(m, src); else if (x.c !== undefined) S.emit(`R = ${F64(x.c)};`); else { need_(x.i); S.emit(`R = ${ST(x.i)};`); }
        fpushR(); return;
      case 'arith': {
        if (m) { fload(m, src); S.emit('fb = R;'); } else { need_(x.j); S.emit(`fb = ${ST(x.j)};`); }
        need_(x.i); S.emit(`fa = ${ST(x.i)};`);
        const rev = x.k === 5 || x.k === 7;
        if (x.k >= 6) S.emit(`if (isZero(${x.k === 6 ? 'fb' : 'fa'})) { status = 4u; }`);
        S.op(x.k === 0 ? 'FADD' : x.k === 1 ? 'FMUL' : x.k < 6 ? 'FSUB' : 'FDIV', rev ? 'fb' : 'fa', rev ? 'fa' : 'fb');
        noNan('R');
        fset(x.i, 'R');
        if (x.pop) fpop();
        return;
      }
      case 'st':
        need_(0);
        if (!m) { S.emit(`fa = ${ST(0)};`); fset(x.i, 'fa'); if (x.pop) fpop(); return; }
        if (dst !== 'f64') { bail(); return; }
        offset(m); S.emit(`W = ${ST(0)};`); store(m.seg, 'off', 8);
        if (x.pop) fpop();
        return;
      case 'ist': {
        if (dst === 'i64' || x.trunc) { bail(); return; }
        need_(0);
        S.op('FIST32', ST(0));
        S.emit(`if (R.x == 0x80000000u${dst === 'i16' ? ' || bitcast<i32>(R.x) < -32768 || bitcast<i32>(R.x) > 32767' : ''}) { status = 4u; }`);
        offset(m); S.emit('W = R;'); store(m.seg, 'off', dst === 'i16' ? 2 : 4);
        if (x.pop) fpop();
        return;
      }
      case 'chs': case 'abs':
        need_(0);
        fset(0, x.f === 'chs' ? `fneg(${ST(0)})` : `fabsf(${ST(0)})`); return;
      case 'xch':
        need_(0); need_(x.i);
        S.emit(`fa = ${ST(0)}; ${ST(0)} = ${ST(x.i)}; ${ST(x.i)} = fa;`); return;
      case 'sqrt':
        need_(0);
        S.op('FSQRT', ST(0)); noNan('R'); fset(0, 'R'); return;
      case 'patan': // ST(1) = atan2(ST(1), ST(0)), then pop
        need_(0); need_(1);
        S.emit(`ay = ${ST(1)}; ax = ${ST(0)};`);
        atan2();
        noNan('R'); fpop(); fset(0, 'R'); return;
      case 'cos':
        need_(0);
        S.emit(`ax = ${ST(0)};`);
        cos();
        noNan('R'); fset(0, 'R'); return;
      case 'free': S.emit(`full &= ~(1u << ((top + ${u(x.i)}) & 7u));`); return;
      case 'rot': S.emit(`top = (top + ${u(x.by & 7)}) & 7u;`); return;
      default: bail();
    }
  };

  /* musl's atan2 and cos (see the header), as states. Rare ranges give up: the CPU does those. */
  const arith = (name, a, b, into) => { S.op(name, a, b); if (into) S.emit(`${into} = R;`); };
  /** p = c0 + w * (c1 + w * (c2 + ...)) into R */
  const poly = (w, cs_) => {
    S.emit(`R = ${F64(cs_[cs_.length - 1])};`);
    for (let i = cs_.length - 2; i >= 0; i--) { arith('FMUL', w, 'R'); arith('FADD', F64(cs_[i]), 'R'); }
  };
  function atan2() { // of ay, ax, both finite and not zero; the result in R
    S.emit('if (isNan(ax) || isNan(ay) || isInf(ax) || isInf(ay) || isZero(ax) || isZero(ay)) { status = 4u; }');
    S.emit('ae = i32(ay.y & 0x7fffffffu) - i32(ax.y & 0x7fffffffu); if (ae > 0x3f00000 || ae < -0x3f00000) { status = 4u; }');
    arith('FDIV', 'ay', 'ax', 'fx');
    S.emit('fx = fabsf(fx); hw = fx.y; aid = 4u;');
    S.when('hw >= 0x44100000u || hw < 0x3e400000u', () => { S.emit('status = 4u;'); });
    S.when('hw >= 0x3fdc0000u', () => {
      S.when('hw < 0x3fe60000u', () => { // (2x - 1) / (2 + x)
        S.emit('aid = 0u;');
        arith('FMUL', F64(2), 'fx'); arith('FSUB', 'R', F64(1), 'fz'); arith('FADD', F64(2), 'fx'); arith('FDIV', 'fz', 'R', 'fx');
      }, () => S.when('hw < 0x3ff30000u', () => { // (x - 1) / (x + 1)
        S.emit('aid = 1u;');
        arith('FSUB', 'fx', F64(1), 'fz'); arith('FADD', 'fx', F64(1)); arith('FDIV', 'fz', 'R', 'fx');
      }, () => S.when('hw < 0x40038000u', () => { // (x - 1.5) / (1 + 1.5x)
        S.emit('aid = 2u;');
        arith('FSUB', 'fx', F64(1.5), 'fz'); arith('FMUL', F64(1.5), 'fx'); arith('FADD', F64(1), 'R'); arith('FDIV', 'fz', 'R', 'fx');
      }, () => { // -1 / x
        S.emit('aid = 3u;');
        arith('FDIV', F64(-1), 'fx', 'fx');
      })));
    });
    arith('FMUL', 'fx', 'fx', 'fz');
    arith('FMUL', 'fz', 'fz', 'fw');
    poly('fw', [3.33333333333329318027e-01, 1.42857142725034663711e-01, 9.09088713343650656196e-02, 6.66107313738753120669e-02, 4.97687799461593236017e-02, 1.62858201153657823623e-02]);
    arith('FMUL', 'fz', 'R', 'fs');
    poly('fw', [-1.99999999998764832476e-01, -1.11111104054623557880e-01, -7.69187620504482999495e-02, -5.83357013379057348645e-02, -3.65315727442169155270e-02]);
    arith('FMUL', 'fw', 'R'); arith('FADD', 'fs', 'R'); arith('FMUL', 'fx', 'R', 'fs'); // x * (s1 + s2)
    S.when('aid == 4u', () => { arith('FSUB', 'fx', 'fs'); }, () => {
      arith('FSUB', 'fs', `atanLo(aid)`); arith('FSUB', 'R', 'fx'); arith('FSUB', 'atanHi(aid)', 'R');
    });
    // atan(|y / x|) in R: the quadrant (the quotient's sign is gone: fx was made positive)
    S.when('(ax.y >> 31u) != 0u', () => { arith('FSUB', 'R', F64(1.2246467991473531772e-16)); arith('FSUB', F64(3.1415926535897931160e+00), 'R'); });
    S.emit('if ((ay.y >> 31u) != 0u) { R = fneg(R); }');
  }
  function cos() { // of ax, |x| <= 5 pi / 4; the result in R
    S.emit('hw = ax.y & 0x7fffffffu; if (hw > 0x400f6a7au) { status = 4u; }');
    const kcos = () => { // __cos(cy0, cy1)
      arith('FMUL', 'cy0', 'cy0', 'fz'); arith('FMUL', 'fz', 'fz', 'fw');
      poly('fz', [4.16666666666666019037e-02, -1.38888888888741095749e-03, 2.48015872894767294178e-05]); arith('FMUL', 'fz', 'R', 'fs');
      poly('fz', [-2.75573143513906633035e-07, 2.08757232129817482790e-09, -1.13596475577881948265e-11]);
      arith('FMUL', 'fw', 'fw', 'fx'); arith('FMUL', 'fx', 'R'); arith('FADD', 'fs', 'R', 'fs'); // r
      arith('FMUL', F64(0.5), 'fz', 'fx'); arith('FSUB', F64(1), 'fx', 'fw'); // hz, w
      arith('FMUL', 'fz', 'fs', 'fs'); arith('FMUL', 'cy0', 'cy1'); arith('FSUB', 'fs', 'R', 'fs'); // z r - x y
      arith('FSUB', F64(1), 'fw'); arith('FSUB', 'R', 'fx'); arith('FADD', 'R', 'fs'); arith('FADD', 'fw', 'R');
    };
    const ksin = () => { // __sin(cy0, cy1, 1)
      arith('FMUL', 'cy0', 'cy0', 'fz'); arith('FMUL', 'fz', 'fz', 'fw');
      poly('fz', [8.33333333332248946124e-03, -1.98412698298579493134e-04, 2.75573137070700676789e-06]); arith('FADD', 'R', 'vec2u()', 'fs');
      poly('fz', [-2.50507602534068634195e-08, 1.58969099521155010221e-10]);
      arith('FMUL', 'fz', 'fw', 'fx'); arith('FMUL', 'fx', 'R'); arith('FADD', 'fs', 'R', 'fs'); // r
      arith('FMUL', 'fz', 'cy0', 'fw'); // v
      arith('FMUL', 'fw', 'fs', 'fs'); arith('FMUL', F64(0.5), 'cy1'); arith('FSUB', 'R', 'fs'); arith('FMUL', 'fz', 'R'); arith('FSUB', 'R', 'cy1', 'fs');
      arith('FMUL', 'fw', F64(-1.66666666666666324348e-01)); arith('FSUB', 'fs', 'R'); arith('FSUB', 'cy0', 'R');
    };
    S.when('hw <= 0x3fe921fbu', () => {
      S.when('hw < 0x3e46a09eu', () => { S.emit(`R = ${F64(1)};`); }, () => { S.emit('cy0 = ax; cy1 = vec2u();'); kcos(); });
    }, () => {
      S.when('(hw & 0xfffffu) != 0x921fbu', () => {
        // x -+ k * pio2 in two steps (k = 1 or 2)
        S.emit(`fz = select(${F64(1.57079632673412561417e+00)}, ${F64(2 * 1.57079632673412561417e+00)}, hw > 0x4002d97cu);`);
        S.emit(`fw = select(${F64(6.07710050650619224932e-11)}, ${F64(2 * 6.07710050650619224932e-11)}, hw > 0x4002d97cu);`);
        S.emit('qn = select(1, 2, hw > 0x4002d97cu); if ((ax.y >> 31u) != 0u) { fz = fneg(fz); fw = fneg(fw); qn = -qn; }');
        arith('FSUB', 'ax', 'fz', 'fz'); arith('FSUB', 'fz', 'fw', 'cy0'); arith('FSUB', 'fz', 'cy0'); arith('FSUB', 'R', 'fw', 'cy1');
      }, () => { // near a multiple of pi / 2: the medium case
        arith('FMUL', 'ax', F64(6.36619772367581382433e-01)); arith('FADD', 'R', F64(6755399441055744.0)); arith('FSUB', 'R', F64(6755399441055744.0), 'fnq');
        S.op('FIST32', 'fnq'); S.emit('qn = bitcast<i32>(R.x);');
        arith('FMUL', 'fnq', F64(1.57079632673412561417e+00)); arith('FSUB', 'ax', 'R', 'fr'); // r
        arith('FMUL', 'fnq', F64(6.07710050650619224932e-11), 'fw'); // w
        arith('FSUB', 'fr', 'fw', 'cy0');
        S.emit(`if (flt(fabsf(cy0), ${F64(0.7853981633974483)}) == false) { status = 4u; }`); // (needs another quadrant: rare)
        S.emit('ae = i32((hw >> 20u)) - i32((cy0.y >> 20u) & 0x7ffu);');
        S.when('ae > 16', () => {
          S.emit('fx = fr;');
          arith('FMUL', 'fnq', F64(6.07710050630396597660e-11), 'fw');
          arith('FSUB', 'fx', 'fw', 'fr');
          arith('FSUB', 'fx', 'fr'); arith('FSUB', 'R', 'fw', 'fz'); arith('FMUL', 'fnq', F64(2.02226624879595063154e-21)); arith('FSUB', 'R', 'fz', 'fw');
          arith('FSUB', 'fr', 'fw', 'cy0');
          S.emit('if (i32((hw >> 20u)) - i32((cy0.y >> 20u) & 0x7ffu) > 49) { status = 4u; }');
        });
        arith('FSUB', 'fr', 'cy0'); arith('FSUB', 'R', 'fw', 'cy1');
      });
      S.when('(qn & 1) == 0', kcos, ksin);
      S.emit('if (((qn + 1) & 2) != 0) { R = fneg(R); }'); // (n & 3: cos, -sin, -cos, sin)
    });
  }

  /* ------------------------------------------------------------ instructions */
  const gen = (x, bb) => {
    const next = (x.addr + x.len) & 0xffff, sz = x.sz, m = x.m;
    at = x.addr;
    if (x.op !== 'fall' && x.op !== 'exit') { instructions++; S.emit('count++;'); }
    switch (x.op) {
      case 'nop': return;
      case 'fall': goBlock(x.cs ?? bb.cs, x.addr); return;
      case 'mov': {
        if (x.dir) { readRM(m, sz, 't0'); set(m.reg, sz, 't0'); } else { S.emit(`t0 = ${get(m.reg, sz)};`); writeRM(m, sz, 't0'); }
        return;
      }
      case 'movi': S.emit(`t0 = ${u(x.imm)};`); writeRM(m, sz, 't0'); return;
      case 'movx': { readRM(m, x.from, 't0'); if (x.signed) S.emit(`t0 = bitcast<u32>(bitcast<i32>(t0 << ${u(32 - 8 * x.from)}) >> ${u(32 - 8 * x.from)});`); set(m.reg, sz, 't0'); return; }
      case 'alu': case 'alui': {
        const aop = x.aop, toReg = x.op === 'alu' && x.dir;
        if (x.op === 'alui') { readRM(m, sz, 't0'); S.emit(`t1 = ${u(x.imm)};`); }
        else if (toReg) { readRM(m, sz, 't1'); S.emit(`t0 = ${get(m.reg, sz)};`); }
        else { readRM(m, sz, 't0'); S.emit(`t1 = ${get(m.reg, sz)};`); }
        alu(aop, sz);
        if (aop !== 7) { if (toReg) set(m.reg, sz, 't2'); else writeRM(m, sz, 't2', m.mod !== 3); }
        return;
      }
      case 'test': {
        readRM(m, sz, 't0'); S.emit(x.src === 'imm' ? `t1 = ${u(x.imm)};` : `t1 = ${get(m.reg, sz)};`);
        S.emit(`t2 = logicf(t0 & t1, ${bits(sz)});`); defines(ARITH); return;
      }
      case 'incdec':
        readRM(m, sz, 't0'); S.emit(`t2 = incf(t0, ${x.dec}, ${bits(sz)});`); defines(ARITH & ~CF); writeRM(m, sz, 't2', m.mod !== 3); return;
      case 'not': readRM(m, sz, 't0'); S.emit('t2 = ~t0;'); writeRM(m, sz, 't2', m.mod !== 3); return;
      case 'neg': readRM(m, sz, 't1'); S.emit(`t2 = subf(0u, t1, 0u, ${bits(sz)});`); defines(ARITH); writeRM(m, sz, 't2', m.mod !== 3); return;
      case 'mul': {
        if (sz === 4) { bail(); return; }
        readRM(m, sz, 't1'); S.emit(`t0 = ${get(0, sz)};`);
        if (x.signed) S.emit(`t0 = bitcast<u32>(bitcast<i32>(t0 << ${u(32 - 8 * sz)}) >> ${u(32 - 8 * sz)}); t1 = bitcast<u32>(bitcast<i32>(t1 << ${u(32 - 8 * sz)}) >> ${u(32 - 8 * sz)});`);
        S.emit('t2 = t0 * t1;');
        const high = x.signed ? `bitcast<u32>(bitcast<i32>(t2 << ${u(32 - 8 * sz)}) >> ${u(32 - 8 * sz)}) != t2` : `(t2 >> ${u(8 * sz)}) != 0u`;
        S.emit(`fl = (fl & ~0x801u) | select(0u, 0x801u, ${high});`); defines(CF | OF);
        if (sz === 1) set(0, 2, 't2'); else { set(0, 2, 't2'); set(2, 2, 't2 >> 16u'); }
        return;
      }
      case 'div': {
        if (sz === 4) { bail(); return; }
        readRM(m, sz, 't1');
        S.emit(sz === 1 ? 't0 = r0 & 0xffffu;' : 't0 = (r2 << 16u) | (r0 & 0xffffu);');
        const top = sz === 1 ? 0xff : 0xffff;
        if (x.signed) {
          S.emit(`ae = ${sz === 1 ? 'bitcast<i32>(t0 << 16u) >> 16u' : 'bitcast<i32>(t0)'}; qn = bitcast<i32>(t1 << ${u(32 - 8 * sz)}) >> ${u(32 - 8 * sz)};`);
          S.emit(`if (qn == 0 || (qn == -1 && ae == bitcast<i32>(0x80000000u))) { status = 7u; qn = 1; }`);
          S.emit(`if (ae / qn > ${top >> 1} || ae / qn < -${(top >> 1) + 1}) { status = 7u; }`);
          S.emit('t2 = bitcast<u32>(ae / qn); t3 = bitcast<u32>(ae % qn);');
        } else {
          S.emit(`if (t1 == 0u || t0 / max(t1, 1u) > ${u(top)}) { status = 7u; }`);
          S.emit('t2 = t0 / max(t1, 1u); t3 = t0 % max(t1, 1u);');
        }
        if (sz === 1) set(0, 2, '(t2 & 0xffu) | ((t3 & 0xffu) << 8u)'); else { set(0, 2, 't2'); set(2, 2, 't3'); }
        return;
      }
      case 'imul2': {
        if (sz !== 2) { bail(); return; }
        if (x.hasImm) { readRM(m, sz, 't0'); S.emit(`t1 = ${u(x.imm)};`); } else { readRM(m, sz, 't1'); S.emit(`t0 = ${get(m.reg, sz)};`); }
        S.emit('t2 = bitcast<u32>((bitcast<i32>(t0 << 16u) >> 16u) * (bitcast<i32>(t1 << 16u) >> 16u));');
        set(m.reg, 2, 't2');
        S.emit('fl = (fl & ~0x801u) | select(0u, 0x801u, bitcast<u32>(bitcast<i32>(t2 << 16u) >> 16u) != t2);'); defines(CF | OF);
        return;
      }
      case 'xchg': {
        readRM(m, sz, 't0'); S.emit(`t1 = ${get(m.reg, sz)};`);
        writeRM(m, sz, 't1', m.mod !== 3); set(m.reg, sz, 't0'); return;
      }
      case 'lea': offset(m); set(m.reg, x.osz, 'off'); return;
      case 'pusha': {
        if (x.osz !== 2) { bail(); return; }
        S.emit('t3 = r4 & 0xffffu;');
        for (let n = 0; n < 8; n++) push(2, n === 4 ? 't3' : `r${n}`);
        return;
      }
      case 'popa': {
        if (x.osz !== 2) { bail(); return; }
        for (let n = 7; n >= 0; n--) { pop(2, 't0'); if (n !== 4) set(n, 2, 't0'); }
        return;
      }
      case 'push':
        if (x.src === 'reg') S.emit(`t0 = ${R(x.n)};`); else if (x.src === 'imm') S.emit(`t0 = ${u(x.imm)};`); else { bail(); return; }
        push(x.sz, 't0'); return;
      case 'pop':
        if (x.dst !== 'reg') { bail(); return; }
        pop(x.sz, 't0'); set(x.n, x.sz, 't0'); return;
      case 'call': push(2, u(next)); goBlock(bb.cs, x.target); return;
      case 'ret': {
        pop(2, 't0');
        if (x.n) S.emit(`r4 = (r4 & 0xffff0000u) | ((r4 + ${u(x.n)}) & 0xffffu);`);
        for (const [s, a] of reg.returnSites) if (s === bb.cs) S.when(`t0 == ${u(a)}`, () => goBlock(s, a));
        S.emit('if (!done) { status = 1u; }'); // (an address that isn't a return site)
        S.cur.closed = true;
        return;
      }
      case 'jmp': goBlock(bb.cs, x.target); return;
      case 'jcc': {
        const c = cond(x.cc);
        S.when(c, () => goBlock(bb.cs, x.target), () => goBlock(bb.cs, next));
        return;
      }
      case 'loop': {
        if (x.a32) { bail(); return; }
        if (x.kind === 3) { S.when('(r1 & 0xffffu) == 0u', () => goBlock(bb.cs, x.target), () => goBlock(bb.cs, next)); return; }
        set(1, 2, '(r1 - 1u)');
        let c = '(r1 & 0xffffu) != 0u';
        if (x.kind !== 2) { need(ZF); c += ` && ${x.kind === 1 ? '' : '!'}((fl & 64u) != 0u)`; }
        S.when(c, () => goBlock(bb.cs, x.target), () => goBlock(bb.cs, next));
        return;
      }
      case 'shift': {
        readRM(m, sz, 't0');
        const cnt = x.cnt === 'cl' ? '(r1 & 0xffu)' : u(x.cnt);
        if (x.kind === 2 || x.kind === 3) need(CF);
        S.emit(`t2 = shiftf(${u(x.kind)}, t0, ${cnt}, ${bits(sz)});`);
        if (x.cnt !== 'cl' && (x.cnt & 31)) defines(x.kind < 4 ? CF | OF : ARITH);
        writeRM(m, sz, 't2', m.mod !== 3); return;
      }
      case 'shd': {
        if (x.osz !== 2) { bail(); return; }
        readRM(m, 2, 't0'); S.emit(`t1 = ${get(m.reg, 2)};`);
        const cnt = x.cnt === 'cl' ? '(r1 & 0xffu)' : u(x.cnt);
        S.emit(`t2 = shdf(${x.left}, t0, t1, ${cnt});`);
        if (x.cnt !== 'cl' && (x.cnt & 31)) defines(ARITH); else S.emit(`if ((${cnt} & 31u) != 0u) { fdef |= ${u(ARITH)}; }`);
        writeRM(m, 2, 't2', m.mod !== 3); return;
      }
      case 'str': {
        if (x.rep || (x.kind !== 'stos' && x.kind !== 'lods') || x.a32) { bail(); return; }
        const n = x.sz, step = u(n);
        if (x.kind === 'stos') {
          S.emit(`W = vec2u(${get(0, n)}, 0u);`); store(ES, '(r7 & 0xffffu)', n);
          set(7, 2, `(r7 + ${step})`); // (DF is 0: checked before a batch)
        } else {
          load(x.seg, '(r6 & 0xffffu)', n); set(0, n, 'R.x'); set(6, 2, `(r6 + ${step})`);
        }
        return;
      }
      case 'cbw': if (x.osz !== 2) { bail(); return; } set(0, 2, 'bitcast<u32>(bitcast<i32>(r0 << 24u) >> 24u)'); return;
      case 'cwd': if (x.osz !== 2) { bail(); return; } set(2, 2, 'select(0u, 0xffffu, (r0 & 0x8000u) != 0u)'); return;
      case 'clc': S.emit('fl &= ~1u;'); defines(CF); return;
      case 'stc': S.emit('fl |= 1u;'); defines(CF); return;
      case 'cmc': need(CF); S.emit('fl ^= 1u;'); return;
      case 'fpu': fpu(x); return;
      default: bail(); // int, in, out, segment loads, ...: the CPU's iterations
    }
  };

  const start = blockState(0);
  while (todo.length) {
    const k = todo.shift(), bb = blocks[k];
    S.at(entry[k]);
    for (const x of bb.list) {
      if (S.cur.closed) break;
      if (x.op === 'exit') { bail(); break; }
      gen(x, bb);
    }
    if (!S.cur.closed) { if (!S.cur.code.some((l) => l.startsWith('status = '))) bail(); S.cur.closed = true; }
  }
  for (const [s, a, len] of reg.code) code.push([((s << 4) + a) & 0xfffff, len]);
  return { code: shader(S, start, f64), instructions, addresses: code, fpu: usesFpu };
}

/** The whole module around the states. */
function shader(S, start, f64) {
  const cases = S.list.map((s, i) => `case ${i}u: {\n${s.code.join('\n')}\n}`).join('\n');
  const text = `${f64}
/* ------------------------------------------------------------ the loop */
@group(0) @binding(0) var<storage, read> head: array<u32, 48>; // 0 regs, 8 steps, 16 step masks, 24 segment bases, 30 TOP, 31 its step, 32 flags, 33 probe
@group(0) @binding(1) var<storage, read> mem: array<u32>;
@group(0) @binding(2) var<storage, read> scratch: array<u32>; // bit per byte: written by every iteration
@group(0) @binding(3) var<storage, read_write> reads: array<atomic<u32>>; // bit per byte: read before it was written
@group(0) @binding(4) var<storage, read_write> out: array<u32>;

var<private> r0: u32; var<private> r1: u32; var<private> r2: u32; var<private> r3: u32;
var<private> r4: u32; var<private> r5: u32; var<private> r6: u32; var<private> r7: u32;
var<private> fl: u32; var<private> fdef: u32; var<private> status: u32; var<private> done: bool;
var<private> st: array<vec2u, 8>; var<private> top: u32; var<private> full: u32;
var<private> logA: array<u32, ${LOG}>; var<private> logV: array<u32, ${LOG}>; var<private> nlog: u32; var<private> bloom: u32;

fn seg0() -> u32 { return head[24]; } fn seg1() -> u32 { return head[25]; } fn seg2() -> u32 { return head[26]; }
fn seg3() -> u32 { return head[27]; } fn seg4() -> u32 { return head[28]; } fn seg5() -> u32 { return head[29]; }
fn atanHi(i: u32) -> F { switch i { case 0u: { return ${F64(4.63647609000806093515e-01)}; } case 1u: { return ${F64(7.85398163397448278999e-01)}; } case 2u: { return ${F64(9.82793723247329054082e-01)}; } default: { return ${F64(1.57079632679489655800e+00)}; } } }
fn atanLo(i: u32) -> F { switch i { case 0u: { return ${F64(2.26987774529616870924e-17)}; } case 1u: { return ${F64(3.06161699786838301793e-17)}; } case 2u: { return ${F64(1.39033110312309984516e-17)}; } default: { return ${F64(6.12323399573676603587e-17)}; } } }

fn find(a: u32) -> i32 {
  if ((bloom & (1u << (a & 31u))) == 0u) { return -1; }
  for (var i = i32(nlog) - 1; i >= 0; i--) { if (logA[i] == a) { return i; } }
  return -1;
}
/** n bytes at seg:off (the offset wraps at 64 KB), the iteration's own writes first */
fn readBytes(at: vec2u, n: u32) -> vec2u {
  var v = vec2u();
  for (var i = 0u; i < n; i++) {
    let a = (at.x + ((at.y + i) & 0xffffu)) & 0xfffffu;
    var b: u32;
    let k = find(a);
    if (k >= 0) { b = logV[k]; }
    else {
      atomicOr(&reads[a >> 5u], 1u << (a & 31u));
      b = (mem[a >> 2u] >> ((a & 3u) * 8u)) & 0xffu;
    }
    if (i < 4u) { v.x |= b << (8u * i); } else { v.y |= b << (8u * (i - 4u)); }
  }
  return v;
}
fn writeBytes(at: vec2u, n: u32, v: vec2u) {
  for (var i = 0u; i < n; i++) {
    let a = (at.x + ((at.y + i) & 0xffffu)) & 0xfffffu;
    let b = (select(v.y, v.x, i < 4u) >> (8u * (i & 3u))) & 0xffu;
    var k = find(a);
    if (k < 0) {
      if (nlog >= ${LOG}u) { status = 5u; return; }
      k = i32(nlog); nlog++; logA[k] = a; bloom |= 1u << (a & 31u);
    }
    logV[k] = b;
  }
}

/* flags: CF 1, PF 4, AF 16, ZF 64, SF 128, OF 2048 */
fn maskOf(bits: u32) -> u32 { if (bits == 32u) { return 0xffffffffu; } return (1u << bits) - 1u; }
fn szp(r: u32, bits: u32) -> u32 {
  return select(0u, 64u, r == 0u) | select(0u, 128u, (r & (1u << (bits - 1u))) != 0u) | select(0u, 4u, (countOneBits(r & 0xffu) & 1u) == 0u);
}
fn addf(a0: u32, b0: u32, c: u32, bits: u32) -> u32 {
  let m = maskOf(bits); let a = a0 & m; let b = b0 & m;
  let r = (a + b + c) & m;
  let carry = select(r < a, r <= a, c == 1u);
  let ovf = ((a ^ r) & (b ^ r) & (1u << (bits - 1u))) != 0u;
  fl = (fl & ~0x8d5u) | szp(r, bits) | ((a ^ b ^ r) & 16u) | select(0u, 1u, carry) | select(0u, 2048u, ovf);
  return r;
}
fn subf(a0: u32, b0: u32, c: u32, bits: u32) -> u32 {
  let m = maskOf(bits); let a = a0 & m; let b = b0 & m;
  let r = (a - b - c) & m;
  let borrow = select(a < b, a <= b, c == 1u);
  let ovf = ((a ^ b) & (a ^ r) & (1u << (bits - 1u))) != 0u;
  fl = (fl & ~0x8d5u) | szp(r, bits) | ((a ^ b ^ r) & 16u) | select(0u, 1u, borrow) | select(0u, 2048u, ovf);
  return r;
}
fn logicf(v: u32, bits: u32) -> u32 { let r = v & maskOf(bits); fl = (fl & ~0x8d5u) | szp(r, bits); return r; }
fn incf(a0: u32, dec: bool, bits: u32) -> u32 {
  let m = maskOf(bits); let a = a0 & m; let sign = 1u << (bits - 1u);
  let r = select(a + 1u, a - 1u, dec) & m;
  let ovf = select(r == sign, a == sign, dec);
  fl = (fl & ~0x8d4u) | szp(r, bits) | ((a ^ 1u ^ r) & 16u) | select(0u, 2048u, ovf);
  return r;
}
fn cond(cc: u32) -> bool {
  let cf = (fl & 1u) != 0u; let pf = (fl & 4u) != 0u; let zf = (fl & 64u) != 0u; let sf = (fl & 128u) != 0u; let ovf = (fl & 2048u) != 0u;
  var v: bool;
  switch cc >> 1u { case 0u: { v = ovf; } case 1u: { v = cf; } case 2u: { v = zf; } case 3u: { v = cf || zf; }
    case 4u: { v = sf; } case 5u: { v = pf; } case 6u: { v = sf != ovf; } default: { v = zf || (sf != ovf); } }
  return v != ((cc & 1u) != 0u);
}
/** CPU::shift(): rol ror rcl rcr shl shr shl sar */
fn shiftf(kind: u32, v0: u32, cnt0: u32, bits: u32) -> u32 {
  let cnt = cnt0 & 31u;
  if (cnt == 0u) { return v0; }
  let m = maskOf(bits); let v = v0 & m; let msb = bits - 1u;
  var r = v; var cf = fl & 1u; var ovf = 0u;
  if (kind == 0u) { let c = cnt % bits; if (c != 0u) { r = ((v << c) | (v >> (bits - c))) & m; } cf = r & 1u; ovf = ((r >> msb) & 1u) ^ cf; }
  else if (kind == 1u) { let c = cnt % bits; if (c != 0u) { r = ((v >> c) | (v << (bits - c))) & m; } cf = (r >> msb) & 1u; ovf = ((r >> msb) ^ (r >> (msb - 1u))) & 1u; }
  else if (kind == 2u || kind == 3u) {
    if (kind == 3u) { ovf = ((v >> msb) & 1u) ^ cf; }
    var n = cnt % (bits + 1u);
    for (; n != 0u; n--) {
      var out_: u32;
      if (kind == 2u) { out_ = (r >> msb) & 1u; r = ((r << 1u) | cf) & m; } else { out_ = r & 1u; r = (r >> 1u) | (cf << msb); }
      cf = out_;
    }
    if (kind == 2u) { ovf = ((r >> msb) & 1u) ^ cf; }
  } else {
    if (kind == 5u) {
      cf = 0u; r = 0u;
      if (cnt <= bits) { cf = (v >> (cnt - 1u)) & 1u; }
      if (cnt < bits) { r = v >> cnt; }
      ovf = (v >> msb) & 1u;
    } else if (kind == 7u) {
      let sv = bitcast<i32>(v << (32u - bits)) >> (32u - bits);
      if (cnt >= bits) { r = bitcast<u32>(sv >> 31u) & m; cf = bitcast<u32>(sv >> 31u) & 1u; }
      else { r = bitcast<u32>(sv >> cnt) & m; cf = bitcast<u32>(sv >> (cnt - 1u)) & 1u; }
    } else {
      cf = 0u; r = 0u;
      if (cnt <= bits) { cf = (v >> (bits - cnt)) & 1u; }
      if (cnt < bits) { r = (v << cnt) & m; }
      ovf = ((r >> msb) & 1u) ^ cf;
    }
    fl = (fl & ~0x8d5u) | szp(r, bits) | cf | (ovf << 11u);
    return r;
  }
  fl = (fl & ~0x801u) | cf | (ovf << 11u);
  return r;
}
/** shld / shrd with 16-bit operands */
fn shdf(left: bool, dst: u32, src: u32, cnt0: u32) -> u32 {
  let cnt = cnt0 & 31u;
  if (cnt == 0u) { return dst; }
  var r: u32; var cf: u32;
  if (left) {
    let wide = (dst << 16u) | src;
    r = (wide << cnt) >> 16u;
    if (cnt > 16u) { cf = 0u; } else { cf = (wide >> (32u - cnt)) & 1u; }
  } else {
    let wide = (src << 16u) | dst;
    r = (wide >> cnt) & 0xffffu;
    cf = (wide >> (cnt - 1u)) & 1u;
  }
  fl = (fl & ~0x8d5u) | szp(r, 16u) | cf | select(0u, 2048u, ((r ^ dst) & 0x8000u) != 0u);
  return r;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let probe = head[33] != 0u;
  var regs: array<u32, 8>;
  var want: array<u32, 8>;
  for (var n = 0u; n < 8u; n++) {
    let v = head[n]; let step = head[8u + n]; let m = head[16u + n];
    regs[n] = (v & ~m) | ((v + step * i) & m);
    want[n] = (v & ~m) | ((v + step * (i + 1u)) & m);
  }
  r0 = regs[0]; r1 = regs[1]; r2 = regs[2]; r3 = regs[3]; r4 = regs[4]; r5 = regs[5]; r6 = regs[6]; r7 = regs[7];
  fl = head[32]; top = (head[30] + head[31] * i) & 7u;

  var pc = ${u(start)};
  var count = 0u;
  var turns = 0u;
  var op = 0u;
  var A = vec2u(); var B = vec2u(); var R = vec2u(); var W = vec2u();
  var t0 = 0u; var t1 = 0u; var t2 = 0u; var t3 = 0u; var off = 0u; var hw = 0u; var aid = 0u; var ae = 0; var qn = 0;
  var fa = vec2u(); var fb = vec2u(); var ax = vec2u(); var ay = vec2u(); var fx = vec2u(); var fz = vec2u(); var fw = vec2u();
  var fs = vec2u(); var cy0 = vec2u(); var cy1 = vec2u(); var fnq = vec2u(); var fr = vec2u();
  loop {
    if (status != 0u || done) { break; }
    turns++;
    if (turns > 4000u) { status = 2u; break; }
    switch pc {
${cases}
default: { status = 1u; }
    }
    if (status != 0u) { break; }
    switch op {
      case 1u: { R = fadd(A, B); }
      case 2u: { R = fmul(A, B); }
      case 3u: { R = fdiv(A, B); }
      case 4u: { R = fsqrt(A); }
      case 5u: { R = fromI32(bitcast<i32>(A.x)); }
      case 6u: { R = fromF32(A.x); }
      case 7u: { R = vec2u(bitcast<u32>(fist32(A)), 0u); }
      case 8u: { R = readBytes(A, B.x); }
      case 9u: { writeBytes(A, B.x, W); }
      case 10u: { R = fadd(A, fneg(B)); }
      default: {}
    }
    op = 0u;
  }
  if (status == 0u) {
    if (r0 != want[0] || r1 != want[1] || r2 != want[2] || r3 != want[3] || r4 != want[4] || r5 != want[5] || r6 != want[6] || r7 != want[7]
      || full != 0u || top != ((head[30] + head[31] * (i + 1u)) & 7u)) { status = 3u; }
  }

  if (probe) {
    let base = i * ${PROBE_STRIDE}u;
    out[base] = status; out[base + 1u] = count; out[base + 2u] = nlog; out[base + 3u] = 0u;
    for (var k = 0u; k < nlog; k++) { out[base + 4u + k] = (logA[k] << 8u) | logV[k]; }
    return;
  }
  // the writes that aren't scratch; the scratch bytes are counted
  let base = i * ${MAIN_STRIDE}u;
  var n = 0u;
  var s = 0u;
  for (var k = 0u; k < nlog; k++) {
    let a = logA[k];
    if ((scratch[a >> 5u] & (1u << (a & 31u))) != 0u) { s++; continue; }
    if (n >= ${OUT}u) { status = 5u; break; }
    out[base + 3u + n] = 0x80000000u | (a << 8u) | logV[k];
    n++;
  }
  for (; n < ${OUT}u; n++) { out[base + 3u + n] = 0u; }
  out[base] = status; out[base + 1u] = count; out[base + 2u] = s;
}
`;
  return text.replace(/\bF64\((-?[0-9][0-9.]*(?:e[+-]?\d+)?)\)/g, (_, v) => F64(+v));
}
