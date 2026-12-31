// Which registers and flags still matter at a loop's head (#227): those some way on from there reads before it writes
// them. Leaving the loop counts as reading everything, so a value that isn't live is also written by every iteration
// that leads out of the loop. A helper machine may then start with any value there: nothing can tell.
//
// Sound by being careful: whatever isn't known here reads everything and writes nothing.

import { reads, writes, key, CF, PF, AF, ZF, SF, OF, ARITH } from '../jit/x86.js';

// a bit per part of a register (low byte, high byte, upper word), and one per arithmetic flag above them
const PARTS = 3, FLAG0 = 8 * PARTS;
const FLAG_BITS = [CF, PF, AF, ZF, SF, OF];
const flags = (mask) => FLAG_BITS.reduce((a, f, i) => (mask & f ? a | (1 << (FLAG0 + i)) : a), 0);
export const ALL = (1 << (FLAG0 + FLAG_BITS.length)) - 1;
const reg = (n, sz) => (sz === 4 ? 7 << (n * PARTS) : sz === 2 ? 3 << (n * PARTS) : n < 4 ? 1 << (n * PARTS) : 2 << ((n - 4) * PARTS));
const AX = 0, CX = 1, DX = 2, SP = 4, SI = 6, DI = 7;

/** The registers a memory operand's address is made from. */
const address = (m) => {
  let u = 0;
  for (const b of m.base) u |= reg(b, m.a32 ? 4 : 2);
  if (m.idx >= 0) u |= reg(m.idx, 4);
  return u;
};

/** { use, def } of one instruction: the register parts and flags it reads, and those it writes whatever happens. */
export function useDef(x) {
  const m = x.m, sz = x.sz, osz = x.osz;
  let use = 0, def = 0;
  const mem = () => m && m.mod !== 3;
  /** reads the r/m operand */
  const rm = (size) => { if (!m) return; use |= mem() ? address(m) : reg(m.rm, size); };
  /** writes it (a memory operand's address is read) */
  const toRm = (size) => { if (mem()) use |= address(m); else def |= reg(m.rm, size); };
  const stack = () => { use |= reg(SP, 2); };
  switch (x.op) {
    case 'nop': case 'fall': case 'jmp': case 'jcc': case 'clc': case 'stc': case 'cmc': case 'sti': case 'cli': break;
    case 'mov': if (x.dir) { rm(sz); def |= reg(m.reg, sz); } else { use |= reg(m.reg, sz); toRm(sz); } break;
    case 'movi': toRm(sz); break;
    case 'movx': rm(x.from); def |= reg(m.reg, sz); break;
    case 'alu': {
      // (XOR or SUB of a register with itself doesn't read it)
      if (!((x.aop === 6 || x.aop === 5) && m.mod === 3 && m.rm === m.reg)) { rm(sz); use |= reg(m.reg, sz); }
      if (x.aop !== 7) { if (x.dir) def |= reg(m.reg, sz); else toRm(sz); }
      break;
    }
    case 'alui': rm(sz); if (x.aop !== 7) toRm(sz); break;
    case 'test': rm(sz); if (x.src !== 'imm') use |= reg(m.reg, sz); break;
    case 'incdec': case 'not': case 'neg': rm(sz); toRm(sz); break;
    case 'mul': rm(sz); use |= reg(AX, sz); def |= sz === 1 ? reg(AX, 2) : reg(AX, sz) | reg(DX, sz); break;
    case 'div': {
      rm(sz);
      use |= sz === 1 ? reg(AX, 2) : reg(AX, sz) | reg(DX, sz);
      def |= sz === 1 ? reg(AX, 2) : reg(AX, sz) | reg(DX, sz);
      break;
    }
    case 'imul2': rm(sz); if (!x.hasImm) use |= reg(m.reg, sz); def |= reg(m.reg, sz); break;
    case 'xchg': rm(sz); use |= reg(m.reg, sz); toRm(sz); def |= reg(m.reg, sz); break;
    case 'lea': use |= address(m); def |= reg(m.reg, osz); break;
    case 'shift': rm(sz); if (x.cnt === 'cl') use |= reg(CX, 1); toRm(sz); break;
    case 'shd': rm(osz); use |= reg(m.reg, osz); if (x.cnt === 'cl') use |= reg(CX, 1); toRm(osz); break;
    case 'push': stack(); if (x.src === 'reg') use |= reg(x.n, x.sz); else if (x.src !== 'imm') use |= ALL; def |= reg(SP, 2); break;
    case 'pop': stack(); if (x.dst === 'reg') def |= reg(x.n, x.sz); else use |= ALL; def |= reg(SP, 2); break;
    case 'pusha': for (let n = 0; n < 8; n++) use |= reg(n, osz); def |= reg(SP, 2); break;
    case 'popa': stack(); for (let n = 0; n < 8; n++) if (n !== SP) def |= reg(n, osz); def |= reg(SP, 2); break;
    case 'call': case 'ret': stack(); def |= reg(SP, 2); break;
    case 'loop': use |= reg(CX, x.a32 ? 4 : 2); def |= x.kind === 3 ? 0 : reg(CX, x.a32 ? 4 : 2); break;
    case 'str': {
      const a = x.a32 ? 4 : 2;
      if (x.kind === 'movs' || x.kind === 'cmps' || x.kind === 'lods') use |= reg(SI, a);
      if (x.kind !== 'lods') use |= reg(DI, a);
      if (x.kind === 'stos' || x.kind === 'scas') use |= reg(AX, sz);
      if (x.rep) use |= reg(CX, a); // (with CX = 0 nothing changes: nothing is surely written)
      else {
        if (x.kind === 'movs' || x.kind === 'cmps' || x.kind === 'lods') def |= reg(SI, a);
        if (x.kind !== 'lods') def |= reg(DI, a);
        if (x.kind === 'lods') def |= reg(AX, sz);
      }
      break;
    }
    case 'cbw': if (osz === 4) { use |= reg(AX, 2); def |= reg(AX, 4); } else { use |= reg(AX, 1); def |= reg(AX, 2); } break;
    case 'cwd': use |= reg(AX, osz); def |= reg(DX, osz); break;
    case 'fpu':
      if (mem()) use |= address(m);
      if (x.f === 'stsw' && !mem()) def |= reg(AX, 2);
      break;
    default: use |= ALL;
  }
  // flags
  use |= flags(reads(x)) | (x.op === 'fpu' && x.f === 'cmov' ? flags(ARITH) : 0);
  def |= flags(writes(x));
  return { use, def };
}

/**
 * A move between registers (MOV, XCHG) only passes values on: where one comes from is read just if where it goes is.
 * What's live before `x`, given what is after it; null for any other instruction.
 */
export function moved(x, live) {
  const { m, sz } = x;
  if ((x.op !== 'mov' && x.op !== 'xchg') || m.mod !== 3) return null;
  /** the parts of register n (as `size` names it) that are live, as bits from 0 */
  const get = (n) => (live & reg(n, sz)) >> ((sz === 1 ? n & 3 : n) * PARTS + (sz === 1 && n >= 4 ? 1 : 0));
  const put = (n, parts) => parts << ((sz === 1 ? n & 3 : n) * PARTS + (sz === 1 && n >= 4 ? 1 : 0));
  const [to, from] = x.op === 'xchg' || !x.dir ? [m.rm, m.reg] : [m.reg, m.rm];
  const a = get(to), b = get(from);
  const rest = live & ~(reg(to, sz) | (x.op === 'xchg' ? reg(from, sz) : 0));
  return rest | put(from, a) | (x.op === 'xchg' ? put(to, b) : 0);
}

/**
 * The live mask at the head of the loop in `region` (region(…, loop) from x86.js, so the loop's exit is an 'exit'
 * there). Also says whether the loop reads the FPU's status word.
 */
export function liveAtHead(region, loop) {
  const { blocks, index, returnSites } = region;
  const at = (cs, ip) => index.get(key(cs, ip));
  const liveIn = blocks.map(() => 0);
  let readsStatus = false;
  const info = blocks.map((bb) => bb.list.map((x) => {
    if (x.op === 'fpu' && (x.f === 'stsw' || x.f === 'env')) readsStatus = true;
    return x.op === 'exit' ? null : useDef(x);
  }));
  for (let changed = true; changed;) {
    changed = false;
    for (let b = blocks.length - 1; b >= 0; b--) {
      const { cs, list } = blocks[b];
      let live = 0;
      /** what's live where control goes on to cs:ip */
      const to = (ip, s = cs) => { const k = at(s, ip); return k === undefined ? ALL : liveIn[k]; };
      for (let j = list.length - 1; j >= 0; j--) {
        const x = list[j], next = (x.addr + x.len) & 0xffff;
        if (x.op === 'exit') { live = ALL; continue; }
        if (j === list.length - 1) {
          switch (x.op) {
            case 'fall': live = to(x.addr); break;
            case 'jmp': case 'call': live = to(x.target); break;
            case 'jcc': case 'loop': live = to(x.target) | to(next); break;
            case 'ret': live = returnSites.length ? returnSites.reduce((a, [s, ip]) => (s === cs ? a | to(ip, s) : a), 0) : ALL; break;
            case 'str': case 'sti': live = to(next); break; // (STI ends a block, it reads no register)
            default: live = ALL; // (indirect and far transfers, interrupts)
          }
        }
        const { use, def } = info[b][j];
        live = moved(x, live) ?? (live & ~def) | use;
      }
      if (live !== liveIn[b]) { liveIn[b] = live; changed = true; }
    }
  }
  const head = index.get(loop.head);
  return { mask: head === undefined ? ALL : liveIn[head], readsStatus };
}

/** Do two CPU states agree on everything in the live mask? (r: the registers; fl: the flags) */
export function sameLive(mask, a, b) {
  for (let n = 0; n < 8; n++) {
    const parts = (mask >> (n * PARTS)) & 7, bits = (parts & 1 ? 0xff : 0) | (parts & 2 ? 0xff00 : 0) | (parts & 4 ? 0xffff0000 : 0);
    if ((a.r[n] ^ b.r[n]) & bits) return false;
  }
  let fl = 0;
  FLAG_BITS.forEach((f, i) => { if (mask & (1 << (FLAG0 + i))) fl |= f; });
  return !((a.fl ^ b.fl) & (fl | ~ARITH)); // (the other flags, IF, DF and the like, always count)
}
