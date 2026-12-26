// The JIT's front end: decodes 16-bit real-mode x86 code into instruction records and groups the code reachable from
// an entry point into a region of basic blocks (codegen.js turns a region into one wasm function).
//
// J1 covers what the spike did (tools/jit-spike on branch spike/jit): mov, add/sub/and/or/xor/cmp/test, inc/dec,
// push/pop, shl/shr, mul/imul, lea, lods/stos, jcc, jmp, call/ret, loop, jmp [mem]. Anything else is an 'exit': the
// region ends there and the interpreter runs that instruction.

export const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, DF = 1024, OF = 2048;
export const ARITH = CF | PF | AF | ZF | SF | OF;

const unsupported = (addr, why) => ({ addr, op: 'exit', why, len: 0 });
const BRANCH = new Set(['jcc', 'jmp', 'call', 'ret', 'loop', 'jmpi']);

/** One instruction at offset `ip` (bytes through rd(offset)). Returns { addr, len, op, ... } or op 'exit'. */
export function decode(rd, ip) {
  let i = ip, seg = -1;
  const b = () => rd(i++ & 0xffff);
  const w = () => { const lo = b(); return lo | (b() << 8); };
  const s8 = () => (b() << 24) >> 24;
  let op;
  for (let n = 0; ; n++) {
    op = b();
    const sp = op === 0x26 ? 0 : op === 0x2e ? 1 : op === 0x36 ? 2 : op === 0x3e ? 3 : -1;
    if (sp < 0) break;
    if (n > 4) return unsupported(ip, 'prefixes');
    seg = sp;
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

/** Flags an instruction writes (all of them), and the ones it reads. */
const writes = (x) => (x.op === 'alu' || x.op === 'alui' || (x.op === 'shift' && x.cnt) ? ARITH : x.op === 'inc' || x.op === 'dec' ? ARITH & ~CF : x.op === 'mul1' || x.op === 'imul1' || x.op === 'imul3' ? CF | OF : 0);
const reads = (x) => (x.op === 'jcc' ? ARITH : 0);

/**
 * The instructions reachable from `entry` through direct branches inside the code segment (at most `max`), as basic
 * blocks: { blocks: [{ addr, list }], index: Map(addr -> block number), returnSites, offsets: [instruction offsets] }.
 * A block's list ends with a branch, an 'exit' (not compiled: the interpreter goes on there) or a 'fall' into the next
 * block. Instructions whose flags are all overwritten before anything reads them get `dead` (no flag work).
 */
export function region(rd, entry, max = 400) {
  const ins = new Map(), work = [entry];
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
  // leaders: the entry, branch targets, what follows a branch, exits
  const leaders = new Set([entry]);
  for (const x of ins.values()) {
    if (x.target !== undefined && ins.has(x.target)) leaders.add(x.target);
    if (BRANCH.has(x.op)) { const n = (x.addr + x.len) & 0xffff; if (ins.has(n)) leaders.add(n); }
    if (x.op === 'exit') leaders.add(x.addr);
  }
  const order = [entry, ...[...leaders].filter((l) => l !== entry && ins.has(l)).sort((p, q) => p - q)];
  const blocks = order.map((l) => {
    const list = [];
    let a = l;
    for (;;) {
      const x = ins.get(a);
      if (!x) { list.push({ addr: a, op: 'exit', why: 'not decoded', len: 0 }); break; }
      list.push(x);
      if (x.op === 'exit' || BRANCH.has(x.op)) break;
      a = (a + x.len) & 0xffff;
      if (leaders.has(a)) { list.push({ addr: a, op: 'fall', len: 0 }); break; }
    }
    // how many real instructions follow each one in its block (an exit in the middle gives the unrun ones back)
    let left = 0;
    for (let j = list.length - 1; j >= 0; j--) { list[j].rem = left; if (list[j].op !== 'fall' && list[j].op !== 'exit') left++; }
    return { addr: l, list, count: left };
  });
  for (const bb of blocks) {
    let live = ARITH;
    for (let j = bb.list.length - 1; j >= 0; j--) {
      const x = bb.list[j], wr = writes(x);
      if (wr) { x.dead = (wr & live) === 0; live &= ~wr; }
      live |= reads(x);
    }
  }
  const decoded = [...ins.values()].filter((x) => x.op !== 'exit');
  return {
    blocks, index: new Map(order.map((a, k) => [a, k])),
    returnSites: decoded.filter((x) => x.op === 'call').map((x) => (x.addr + x.len) & 0xffff),
    code: decoded.map((x) => [x.addr, x.len]),
  };
}
