// asm.js - FASM-flavoured assembler for 16-bit real mode x86 (8086 .. 386 register set)
//
// Supported: org, use16, db/dw/dd/rb/rw/rd/dup, times, align, label, equ, "=", macro/local,
// local (.name) and anonymous (@@, @b, @f) labels, 16- and 32-bit addressing modes,
// the 8086/186 instruction set and the commonly used 386 additions, the x87 FPU (dq/dt, float constants).
// MMX, SSE, SSE2 (the table in simd.js), cpuid/xadd/cmpxchg/cmpxchg8b, the protected-mode system instructions.
// use32 / bits 32 (32-bit code).
// Structures: NASM's struc and istruc, FASM's virtual (its struc: macros.js).

import { expandMacros, splitTop } from './macros.js';
import { UNI_TO_CP437 } from './cp437.js';
import { SIMD_BY_MN, rmLetter } from './simd.js';

export class AsmError extends Error {}
const err = (m) => { throw new AsmError(m); };

/* ------------------------------------------------------------------ registers */

const REG8 = ['al', 'cl', 'dl', 'bl', 'ah', 'ch', 'dh', 'bh'];
const REG16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];
const REG32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const SEGS = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];
const SEG_PREFIX = [0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65];
const REGS = new Map();
REG8.forEach((name, n) => REGS.set(name, { k: 'r', size: 1, n, name }));
REG16.forEach((name, n) => REGS.set(name, { k: 'r', size: 2, n, name }));
REG32.forEach((name, n) => REGS.set(name, { k: 'r', size: 4, n, name }));
SEGS.forEach((name, n) => REGS.set(name, { k: 's', size: 2, n, name }));
for (let n = 0; n < 8; n++) REGS.set('st' + n, { k: 'st', size: 10, n, name: 'st' + n });
for (let n = 0; n < 8; n++) REGS.set('mm' + n, { k: 'mm', size: 8, n, name: 'mm' + n });
for (let n = 0; n < 8; n++) REGS.set('xmm' + n, { k: 'xmm', size: 16, n, name: 'xmm' + n });
for (const n of [0, 2, 3, 4]) REGS.set('cr' + n, { k: 'cr', size: 4, n, name: 'cr' + n });
for (let n = 0; n < 8; n++) REGS.set('dr' + n, { k: 'dr', size: 4, n, name: 'dr' + n });

const CC = {
  o: 0, no: 1, b: 2, c: 2, nae: 2, nb: 3, nc: 3, ae: 3, e: 4, z: 4, ne: 5, nz: 5,
  be: 6, na: 6, nbe: 7, a: 7, s: 8, ns: 9, p: 10, pe: 10, np: 11, po: 11,
  l: 12, nge: 12, nl: 13, ge: 13, le: 14, ng: 14, nle: 15, g: 15,
};

/* ------------------------------------------------------------------ small helpers */

const le = (v, size) => {
  const out = [];
  for (let i = 0; i < size; i++) out.push(Math.floor(v / 256 ** i) & 0xff);
  return out;
};
const IDENT = '[A-Za-z_.@][\\w.@$]*';

function parseNum(w) {
  let m;
  if ((m = /^0x([0-9a-f]+)$/i.exec(w))) return parseInt(m[1], 16);
  if ((m = /^([0-9][0-9a-f]*)h$/i.exec(w))) return parseInt(m[1], 16);
  if ((m = /^([01]+)b$/i.exec(w))) return parseInt(m[1], 2);
  if ((m = /^0[by]([01]+)$/i.exec(w))) return parseInt(m[1], 2);
  if ((m = /^0[do]([0-9]+)$/i.exec(w))) return parseInt(m[1], w[1].toLowerCase() === 'o' ? 8 : 10);
  if ((m = /^([0-7]+)[oq]$/i.exec(w))) return parseInt(m[1], 8);
  if ((m = /^([0-9]+)d?$/i.exec(w))) return parseInt(m[1], 10);
  return err(`invalid number '${w}'`);
}

/**
 * A plain integer literal (optionally negative) as a BigInt, exactly; null if `text` is anything else. For dq, whose
 * 64-bit values don't fit into a JS number (the evaluator's) above 2^53.
 */
function bigLiteral(text) {
  const t = text.replace(/_/g, '').trim();
  const neg = t.startsWith('-'), w = neg || t.startsWith('+') ? t.slice(1).trim() : t;
  let m, v = null;
  if ((m = /^0x([0-9a-f]+)$/i.exec(w)) || (m = /^\$([0-9a-f]+)$/i.exec(w)) || (m = /^([0-9][0-9a-f]*)h$/i.exec(w))) v = BigInt('0x' + m[1]);
  else if ((m = /^([01]+)b$/i.exec(w)) || (m = /^0[by]([01]+)$/i.exec(w))) v = BigInt('0b' + m[1]);
  else if ((m = /^([0-7]+)[oq]$/i.exec(w)) || (m = /^0o([0-7]+)$/i.exec(w))) v = BigInt('0o' + m[1]);
  else if ((m = /^0d([0-9]+)$/i.exec(w)) || (m = /^([0-9]+)d?$/i.exec(w))) v = BigInt(m[1]);
  if (v === null) return null;
  return neg ? -v : v;
}
const leBig = (v, size) => { const u = BigInt.asUintN(size * 8, v); return Array.from({ length: size }, (_, i) => Number((u >> BigInt(8 * i)) & 0xffn)); };

/* ------------------------------------------------------------------ expression evaluator */

// Values are JS numbers while they are exact (up to 2^53; bitwise operations on 32 bits), BigInts beyond: 64-bit
// expressions are exact. NASM wraps them at 64 bits like nasm (`>>` of a big value is then a logical shift); FASM keeps
// them exact (a value too big for its place is an error later) and its shr divides by 2^n rounding toward zero.
const SAFE = Number.MAX_SAFE_INTEGER;
/** A literal's value: the number, or a BigInt when the number isn't exact. */
const exactInt = (v, text) => (Number.isSafeInteger(v) ? v : bigLiteral(text) ?? v);
/** A BigInt result as a number when that's exact. */
const norm = (v) => (v >= -BigInt(SAFE) && v <= BigInt(SAFE) ? Number(v) : v);
const isBig = (v) => typeof v === 'bigint';
const in32 = (v) => v >= -0x80000000 && v <= 0xffffffff;

function bigApply(op, a, b, nasm) {
  const A = BigInt(a), B = BigInt(b);
  const wrap = (v) => (nasm ? BigInt.asIntN(64, v) : v);
  switch (op) {
    case '+': return wrap(A + B);
    case '-': return wrap(A - B);
    case '*': return wrap(A * B);
    case '/': case '//': return wrap(A / B);
    case 'mod': case '%': return wrap(A % B);
    case 'and': case '&': return wrap(A & B);
    case 'or': case '|': return wrap(A | B);
    case 'xor': case '^': return wrap(A ^ B);
    case 'shl': case '<<': return nasm ? BigInt.asIntN(64, A << (B & 63n)) : A << B;
    case 'shr': case '>>':
      if (nasm) return BigInt.asIntN(64, BigInt.asUintN(64, A) >> (B & 63n)); // (nasm: a logical shift of 64 bits)
      return A / (1n << B); // FASM: toward zero
  }
  return err('bad operator ' + op);
}

function lex(s) {
  const t = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1, str = '';
      for (;;) {
        if (j >= n) err('unterminated string');
        if (s[j] === c) { if (s[j + 1] === c) { str += c; j += 2; continue; } break; }
        str += s[j++];
      }
      t.push({ t: 's', v: str });
      i = j + 1;
      continue;
    }
    const rest = s.slice(i);
    let m;
    if ((m = /^\$\$/.exec(rest))) { t.push({ t: 'i', v: '$$' }); i += 2; continue; }
    if ((m = /^\$[0-9a-fA-F]+/.exec(rest))) { t.push({ t: 'n', v: exactInt(parseInt(m[0].slice(1), 16), m[0]) }); i += m[0].length; continue; }
    if (c === '$') { t.push({ t: 'i', v: '$' }); i++; continue; }
    if ((m = /^[0-9][0-9A-Za-z_]*/.exec(rest))) { const w = m[0].replace(/_/g, ''); t.push({ t: 'n', v: exactInt(parseNum(w), w) }); i += m[0].length; continue; }
    if ((m = /^[A-Za-z_.@][\w.@$]*/.exec(rest))) { t.push({ t: 'i', v: m[0] }); i += m[0].length; continue; }
    if ((m = /^(<<|>>|\/\/)/.exec(rest))) { t.push({ t: 'o', v: m[1] }); i += 2; continue; }
    if ('+-*/()&|^~%'.includes(c)) { t.push({ t: 'o', v: c }); i++; continue; }
    err(`unexpected character '${c}'`);
  }
  return t;
}

// NASM operator priorities (C-like), lowest first
const LEVELS_NASM = [['|'], ['^'], ['&'], ['<<', '>>'], ['+', '-'], ['*', '/', '//', '%']];
// FASM operator priorities, lowest first
const LEVELS_FASM = [['+', '-'], ['*', '/'], ['mod'], ['and', '&'], ['or', 'xor', '|', '^'], ['shl', 'shr', '<<', '>>']];
const WORD_OPS = new Set(['mod', 'and', 'or', 'xor', 'shl', 'shr', 'not']);

function evalExpr(text, ctx) {
  const LEVELS = ctx.nasm ? LEVELS_NASM : LEVELS_FASM;
  const toks = lex(text);
  if (!toks.length) err('missing expression');
  let pos = 0;
  const opName = (t) => (!t ? null : t.t === 'o' ? t.v : t.t === 'i' && !ctx.nasm && WORD_OPS.has(t.v.toLowerCase()) ? t.v.toLowerCase() : null);

  const apply = (op, l, r) => {
    const undef = l.undef || r.undef;
    const a = l.v, b = r.v;
    // segment values (MZ): `reloc` counts how often a load segment is added; only + and - can carry it
    const reloc = op === '+' ? (l.reloc || 0) + (r.reloc || 0) : op === '-' ? (l.reloc || 0) - (r.reloc || 0) : 0;
    if ((l.reloc || r.reloc) && op !== '+' && op !== '-') err('a segment value can only be added to or subtracted from');
    // registers (FASM: labels of `virtual at bx`): added, or the same ones subtracted
    let regs = null;
    if (l.regs || r.regs) {
      const [x, y] = [l, r].map((e) => e.regs ?? []);
      if (op === '+') regs = [...x, ...y];
      else if (op === '-' && (!y.length || x.join() === y.join())) regs = y.length ? null : x;
      else if (!undef) err('an address with a register can only be added to');
    }
    let v;
    if ((op === '/' || op === '//' || op === 'mod' || op === '%') && (b === 0 || b === 0n)) { if (!undef) err('division by zero'); v = 0; }
    else if (isBig(a) || isBig(b)) v = norm(bigApply(op, a, b, ctx.nasm));
    else {
      switch (op) {
        case '+': v = a + b; break;
        case '-': v = a - b; break;
        case '*': v = a * b; break;
        case '/': case '//': v = Math.trunc(a / b); break;
        case 'mod': case '%': v = a % b; break;
        case 'and': case '&': v = in32(a) && in32(b) ? (a < 0 || b < 0 ? a & b : (a & b) >>> 0) : null; break;
        case 'or': case '|': v = in32(a) && in32(b) ? (a < 0 || b < 0 ? a | b : (a | b) >>> 0) : null; break;
        case 'xor': case '^': v = in32(a) && in32(b) ? (a < 0 || b < 0 ? a ^ b : (a ^ b) >>> 0) : null; break;
        case 'shl': case '<<': v = b >= 0 && b < 64 ? a * 2 ** b : null; break;
        case 'shr': case '>>': v = b < 0 || b >= 64 ? null : ctx.nasm ? Math.floor(a / 2 ** b) : Math.trunc(a / 2 ** b); break;
        default: err('bad operator ' + op);
      }
      // not exact as a number (beyond 2^53, bitwise beyond 32 bits): the same with BigInts
      if (v === null || !Number.isSafeInteger(v)) v = norm(bigApply(op, a, b, ctx.nasm));
    }
    return { v, undef, ...(reloc ? { reloc } : {}), ...(regs ? { regs } : {}) };
  };

  const unary = () => {
    const t = toks[pos];
    if (!t) err('unexpected end of expression');
    const op = opName(t);
    const neg = (v) => (isBig(v) ? norm(ctx.nasm ? BigInt.asIntN(64, -v) : -v) : -v);
    if (op === '-') { pos++; const r = unary(); if (r.regs) err('an address with a register can only be added to'); return r.reloc ? { v: neg(r.v), undef: r.undef, reloc: -r.reloc } : { v: neg(r.v), undef: r.undef }; }
    if (op === '+') { pos++; return unary(); }
    if (op === 'not' || op === '~') { pos++; const r = unary(); if (r.reloc) err('a segment value can only be added to or subtracted from'); return { v: isBig(r.v) ? norm(-r.v - 1n) : -r.v - 1, undef: r.undef }; }
    // NASM: `seg label` is the (relocatable) segment of a label
    if (ctx.nasm && t.t === 'i' && t.v.toLowerCase() === 'seg' && toks[pos + 1]?.t === 'i') { pos += 2; return ctx.segOf(toks[pos - 1].v); }
    if (t.t === 'o' && t.v === '(') {
      pos++;
      const r = bin(0);
      if (!toks[pos] || toks[pos].v !== ')') err("missing ')'");
      pos++;
      return r;
    }
    pos++;
    if (t.v === '%' && t.t === 'o' && !ctx.nasm) return { v: ctx.round, undef: false }; // which repetition this is
    if (t.t === 'n') return { v: t.v, undef: false };
    if (t.t === 's') {
      if (!t.v.length) err('empty string in expression');
      if (t.v.length > 4) err('string too long for a number');
      let v = 0;
      [...t.v].forEach((ch, i) => { v += (UNI_TO_CP437.get(ch) ?? 63) * 256 ** i; });
      return { v, undef: false };
    }
    if (t.t === 'i') {
      const lower = t.v.toLowerCase();
      if (ctx.regsAllowed && REGS.get(lower)?.k === 'r' && REGS.get(lower).size > 1) return { v: 0, undef: false, regs: [lower] };
      if (REGS.has(lower)) err(`register '${t.v}' not allowed in this expression`);
      return ctx.sym(t.v);
    }
    return err(`unexpected '${t.v}'`);
  };

  const bin = (level) => {
    if (level >= LEVELS.length) return unary();
    let l = bin(level + 1);
    for (;;) {
      const op = opName(toks[pos]);
      if (!op || !LEVELS[level].includes(op)) break;
      pos++;
      l = apply(op, l, bin(level + 1));
    }
    return l;
  };

  const r = bin(0);
  if (pos < toks.length) err(`unexpected '${toks[pos].v}' in expression`);
  // callers get a number in v; a value that isn't exact as one comes in big too (dq and constants use it)
  if (isBig(r.v)) return { ...r, v: Number(r.v), big: r.v };
  return r;
}

/** A number for FASM's preprocessor (`rept 2*3`): there are no labels yet. */
const preprocessorNumber = (text, line, what) => {
  try { return evalExpr(text, { nasm: false, sym: (n) => err(`'${n}' has no value yet: ${what} repeats before the program is assembled (repeat does it while assembling)`) }).v; } catch (e) {
    throw e instanceof AsmError ? Object.assign(new Error(`${what}: ${e.message}`), { macroLine: line }) : e;
  }
};

/* FASM's conditions (`if`) */

const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"/g;
/** `text` with what's in quotes and < > lists hidden, so operators can be looked for (the positions stay). */
const hideText = (text) => text.replace(QUOTED, (q) => '_'.repeat(q.length));

/** What kind of operand a text is, for `eqtype`. */
function kindOf(text) {
  const t = text.trim(), low = t.toLowerCase();
  if (!t) return '';
  if (/^(['"]).*\1$/.test(t)) return 'text';
  if (REGS.has(low)) return 'register';
  if (/\[.*\]$/.test(t)) return 'memory';
  return /^[-+]?\d+\.\d*(e[-+]?\d+)?$/i.test(t) ? 'float' : 'number';
}
const sameText = (t) => t.trim().replace(/\s+/g, ' ').replace(/ ?([,[\]()+*/-]) ?/g, '$1').replace(/[A-Za-z_.@][\w.@$]*/g, (w) => (REGS.has(w.toLowerCase()) || MNEMONICS.has(w.toLowerCase()) ? w.toLowerCase() : w));

/** Whether a condition holds: comparisons, eq, eqtype, in <...>, defined, used, combined with ~ & | and ( ). */
function holds(text, ctx) {
  const all = hideText(text);
  const t = text.trim();
  let m, depth = 0, cut = -1; // the last & or | outside of brackets: FASM takes them from left to right
  for (let i = 0; i < all.length; i++) { if ('([{'.includes(all[i])) depth++; else if (')]}'.includes(all[i])) depth--; else if ('&|'.includes(all[i]) && !depth) cut = i; }
  if (cut >= 0) { const l = holds(text.slice(0, cut), ctx), r = holds(text.slice(cut + 1), ctx); return all[cut] === '&' ? l && r : l || r; }
  if (t[0] === '~') return !holds(t.slice(1), ctx);
  if (t[0] === '(') {
    let i = 0;
    for (const h = hideText(t); i < h.length; i++) if (h[i] === '(') depth++; else if (h[i] === ')' && --depth === 0) break;
    if (i === t.length - 1) return holds(t.slice(1, -1), ctx);
  }
  if ((m = /^(defined|used)\s+(.+)$/i.exec(t))) {
    const names = lex(m[2]).filter((k) => k.t === 'i' && k.v[0] !== '$' && !WORD_OPS.has(k.v.toLowerCase())).map((k) => (isLocal(k.v) ? ctx.lastGlobal + k.v : k.v));
    return names.every((n) => (/^u/i.test(m[1]) ? ctx.wasUsed.has(n) : ctx.syms.has(n) || ctx.prev.has(n)));
  }
  if ((m = /(?:^|[\s\])>'"])(eqtype|eq|in)(?=$|[\s[(<'"])/i.exec(hideText(text)))) {
    const at = m.index + m[0].length - m[1].length, a = text.slice(0, at), b = text.slice(at + m[1].length), op = m[1].toLowerCase();
    if (op === 'eq') return sameText(a) === sameText(b);
    if (op === 'eqtype') { const [x, y] = [a, b].map((s) => splitTop(s).map(kindOf).join()); return x === y; }
    const list = /^\s*<(.*)>\s*$/.exec(b);
    if (!list) err("'in' needs a list: x in <a, b>");
    return splitTop(list[1]).some((x) => sameText(x) === sameText(a));
  }
  if ((m = /<=|>=|<>|=|<|>/.exec(all))) {
    const a = ctx.value(text.slice(0, m.index)).v, b = ctx.value(text.slice(m.index + m[0].length)).v;
    return { '<=': a <= b, '>=': a >= b, '<>': a !== b, '=': a === b, '<': a < b, '>': a > b }[m[0]];
  }
  return ctx.value(text).v !== 0;
}

/**
 * A flat binary (org 0) that begins with an MZ header describing it: { headerSize, imageSize, entry, ss, sp, relocs,
 * minalloc, maxalloc, flat: true }, else null.
 */
function flatMz(b, org) {
  if (org !== 0 || b.length < 0x1c || !((b[0] === 0x4d && b[1] === 0x5a) || (b[0] === 0x5a && b[1] === 0x4d))) return null;
  const w = (o) => b[o] | (b[o + 1] << 8);
  const headerSize = w(8) * 16, pages = w(4), last = w(2), relocs = w(6), relAt = w(0x18);
  const end = pages * 512 - (last ? 512 - last : 0);
  if (!pages || headerSize < 0x1c || end > b.length || end <= headerSize || (relocs && relAt + 4 * relocs > headerSize)) return null;
  return { headerSize, imageSize: end - headerSize, entry: { cs: w(0x16), ip: w(0x14) }, ss: w(0x0e), sp: w(0x10), relocs, minalloc: w(0x0a), maxalloc: w(0x0c), flat: true };
}

/** `count dup value`: [, count, value] when `dup` stands outside quotes (db ' duplicate' is a string), else null. */
function dupSplit(it) {
  let q = null;
  for (let i = 0; i < it.length; i++) {
    const c = it[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if (/\s/.test(c) && /^\s+dup\b/i.test(it.slice(i))) {
      const rest = it.slice(i).replace(/^\s+dup\s*/i, '');
      return [it, it.slice(0, i), rest];
    }
  }
  return null;
}

/* ------------------------------------------------------------------ encoder helpers */

let fasmPrefixOrder = false;
let code32 = false; // use32 / bits 32: 32-bit operands and addresses by default (66h/67h select 16 bits)

class Enc {
  constructor() { this.seg = -1; this.a32 = false; this.o32 = false; this.o16 = false; this.mem = false; this.body = []; }
  /** The operand size: 2 or 4 (1: no prefix either way). */
  size(s) { if (s === 4) this.o32 = true; else if (s === 2) this.o16 = true; }
  bytes() {
    const out = [];
    if (this.seg >= 0) out.push(SEG_PREFIX[this.seg]);
    // 66h: an operand size other than the code's; 67h: the same for the address size (only with a memory operand)
    const p66 = code32 ? this.o16 : this.o32, p67 = code32 ? this.mem && !this.a32 : this.a32;
    if (fasmPrefixOrder) { if (p67) out.push(0x67); if (p66) out.push(0x66); } // FASM: 67 66
    else { if (p66) out.push(0x66); if (p67) out.push(0x67); } // NASM: 66 67
    return out.concat(this.body);
  }
}

const fits8 = (v, size) => {
  if (size === 2) return (v >= -128 && v <= 127) || (v >= 0xff80 && v <= 0xffff);
  if (size === 4) return (v >= -128 && v <= 127) || (v >= 0xffffff80 && v <= 0xffffffff);
  return v >= -128 && v <= 127;
};

const ALU = { add: 0, or: 1, adc: 2, sbb: 3, and: 4, sub: 5, xor: 6, cmp: 7 };
const SHIFT = { rol: 0, ror: 1, rcl: 2, rcr: 3, shl: 4, sal: 4, shr: 5, sar: 7 };
const UNARY = { not: 2, neg: 3, mul: 4, div: 6, idiv: 7 };

const SIMPLE = {
  nop: [0x90], pause: [0xf3, 0x90], hlt: [0xf4], cmc: [0xf5], clc: [0xf8], stc: [0xf9], cli: [0xfa], sti: [0xfb], cld: [0xfc], std: [0xfd],
  cbw: [0x98], cwde: [0x66, 0x98], cwd: [0x99], cdq: [0x66, 0x99], sahf: [0x9e], lahf: [0x9f],
  pushf: [0x9c], popf: [0x9d], pushfd: [0x66, 0x9c], popfd: [0x66, 0x9d], pushw: null,
  pusha: [0x60], popa: [0x61], pushad: [0x66, 0x60], popad: [0x66, 0x61], leave: [0xc9],
  xlat: [0xd7], xlatb: [0xd7], wait: [0x9b], aaa: [0x37], aas: [0x3f], daa: [0x27], das: [0x2f],
  int3: [0xcc], into: [0xce], iret: [0xcf], iretw: [0xcf], iretd: [0x66, 0xcf], salc: [0xd6],
  rdtsc: [0x0f, 0x31], ud2: [0x0f, 0x0b], cpuid: [0x0f, 0xa2], emms: [0x0f, 0x77],
  clts: [0x0f, 0x06], invd: [0x0f, 0x08], wbinvd: [0x0f, 0x09],
  // x87 without operands
  fnop: [0xd9, 0xd0], fchs: [0xd9, 0xe0], fabs: [0xd9, 0xe1], ftst: [0xd9, 0xe4], fxam: [0xd9, 0xe5], fld1: [0xd9, 0xe8],
  fldl2t: [0xd9, 0xe9], fldl2e: [0xd9, 0xea], fldpi: [0xd9, 0xeb], fldlg2: [0xd9, 0xec], fldln2: [0xd9, 0xed], fldz: [0xd9, 0xee],
  f2xm1: [0xd9, 0xf0], fyl2x: [0xd9, 0xf1], fptan: [0xd9, 0xf2], fpatan: [0xd9, 0xf3], fxtract: [0xd9, 0xf4], fprem1: [0xd9, 0xf5],
  fdecstp: [0xd9, 0xf6], fincstp: [0xd9, 0xf7], fprem: [0xd9, 0xf8], fyl2xp1: [0xd9, 0xf9], fsqrt: [0xd9, 0xfa], fsincos: [0xd9, 0xfb],
  frndint: [0xd9, 0xfc], fscale: [0xd9, 0xfd], fsin: [0xd9, 0xfe], fcos: [0xd9, 0xff], fcompp: [0xde, 0xd9], fucompp: [0xda, 0xe9],
  fninit: [0xdb, 0xe3], finit: [0x9b, 0xdb, 0xe3], fnclex: [0xdb, 0xe2], fclex: [0x9b, 0xdb, 0xe2], fneni: [0xdb, 0xe0],
  feni: [0x9b, 0xdb, 0xe0], fndisi: [0xdb, 0xe1], fdisi: [0x9b, 0xdb, 0xe1], fsetpm: [0xdb, 0xe4], fwait: [0x9b],
  movsb: [0xa4], movsw: [0xa5], movsd: [0x66, 0xa5], cmpsb: [0xa6], cmpsw: [0xa7], cmpsd: [0x66, 0xa7],
  stosb: [0xaa], stosw: [0xab], stosd: [0x66, 0xab], lodsb: [0xac], lodsw: [0xad], lodsd: [0x66, 0xad],
  scasb: [0xae], scasw: [0xaf], scasd: [0x66, 0xaf],
  insb: [0x6c], insw: [0x6d], insd: [0x66, 0x6d], outsb: [0x6e], outsw: [0x6f], outsd: [0x66, 0x6f],
};
delete SIMPLE.pushw;

// x87: arithmetic (D8 /n with a 32-bit real, DC /n with a 64-bit real, DA/DE with integers), the popping forms (DE)
const FPU_ARITH = { fadd: 0, fmul: 1, fcom: 2, fcomp: 3, fsub: 4, fsubr: 5, fdiv: 6, fdivr: 7 };
const FPU_ARITHP = { faddp: 0, fmulp: 1, fsubp: 4, fsubrp: 5, fdivp: 6, fdivrp: 7 };
const FPU_INT = { fiadd: 0, fimul: 1, ficom: 2, ficomp: 3, fisub: 4, fisubr: 5, fidiv: 6, fidivr: 7 };
// loads and stores: by memory size [opcode, /reg]; `r`: the register form (opcode, base)
const FPU_LDST = {
  fld: { 4: [0xd9, 0], 8: [0xdd, 0], 10: [0xdb, 5], r: [0xd9, 0xc0] },
  fst: { 4: [0xd9, 2], 8: [0xdd, 2], r: [0xdd, 0xd0] },
  fstp: { 4: [0xd9, 3], 8: [0xdd, 3], 10: [0xdb, 7], r: [0xdd, 0xd8] },
  fild: { 2: [0xdf, 0], 4: [0xdb, 0], 8: [0xdf, 5] },
  fist: { 2: [0xdf, 2], 4: [0xdb, 2] },
  fistp: { 2: [0xdf, 3], 4: [0xdb, 3], 8: [0xdf, 7] },
  fbld: { 10: [0xdf, 4] },
  fbstp: { 10: [0xdf, 6] },
};
// one register operand (st1 if none): [opcode, base]
const FPU_REG = {
  fxch: [0xd9, 0xc8], fucom: [0xdd, 0xe0], fucomp: [0xdd, 0xe8], ffree: [0xdd, 0xc0], ffreep: [0xdf, 0xc0],
  fcomi: [0xdb, 0xf0], fcomip: [0xdf, 0xf0], fucomi: [0xdb, 0xe8], fucomip: [0xdf, 0xe8],
  fcmovb: [0xda, 0xc0], fcmove: [0xda, 0xc8], fcmovbe: [0xda, 0xd0], fcmovu: [0xda, 0xd8],
  fcmovnb: [0xdb, 0xc0], fcmovne: [0xdb, 0xc8], fcmovnbe: [0xdb, 0xd0], fcmovnu: [0xdb, 0xd8],
};
// a memory operand of any size: [opcode, /reg, wait?]
const FPU_MEM = {
  fldcw: [0xd9, 5], fnstcw: [0xd9, 7], fstcw: [0xd9, 7, 1], fldenv: [0xd9, 4], fnstenv: [0xd9, 6], fstenv: [0xd9, 6, 1],
  frstor: [0xdd, 4], fnsave: [0xdd, 6], fsave: [0xdd, 6, 1], fnstsw: [0xdd, 7], fstsw: [0xdd, 7, 1],
};
const SIMD_MNEMONICS = [...SIMD_BY_MN.keys()];
const SIZED_STRING = { movsd: 1, cmpsd: 1 };
// system instructions (protected mode): 0F 01 /n with memory (lgdt …) or a word (lmsw, smsw); 0F 00 /n with a word
const SYS_01 = { sgdt: 0, sidt: 1, lgdt: 2, lidt: 3, smsw: 4, lmsw: 6, invlpg: 7 };
const SYS_00 = { sldt: 0, str: 1, lldt: 2, ltr: 3, verr: 4, verw: 5 };

const FPU_MNEMONICS = [...Object.keys(FPU_ARITH), ...Object.keys(FPU_ARITHP), ...Object.keys(FPU_INT), ...Object.keys(FPU_LDST),
  ...Object.keys(FPU_REG), ...Object.keys(FPU_MEM)];

/**
 * A decimal float constant ("1.5", "-2.5e-3", "3.") as `size` bytes: 4 = single, 8 = double, 10 = x87 extended.
 * Exact, so `dt 0.1` gets all 64 bits of its mantissa. Ties round to even like NASM, or away from zero like FASM
 * (tiesAway). Too big for the size: an error.
 */
export function floatBytes(text, size, tiesAway = false) {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text.replace(/_/g, ''));
  if (!m || !(m[2] || m[3])) err(`invalid float constant '${text}'`);
  const neg = m[1] === '-';
  const digits = BigInt((m[2] || '') + (m[3] || '') || '0');
  const exp10 = (m[4] ? parseInt(m[4], 10) : 0) - (m[3] || '').length;
  const [p, ebits] = size === 4 ? [24, 8] : size === 8 ? [53, 11] : [64, 15]; // mantissa bits (with the integer bit)
  const bias = (1 << (ebits - 1)) - 1, emax = (1 << ebits) - 1;
  let biased = 0, q = 0n;
  if (digits !== 0n) {
    let num = digits, den = 1n;
    if (exp10 >= 0) num *= 10n ** BigInt(exp10); else den = 10n ** BigInt(-exp10);
    const bl = (x) => x.toString(2).length;
    // q = round(num / den / 2^e2) with p bits
    const scaled = (e2) => {
      const n = e2 < 0 ? num << BigInt(-e2) : num, d = e2 > 0 ? den << BigInt(e2) : den;
      let r = n / d; const rem = n % d;
      if (2n * rem > d || (2n * rem === d && (tiesAway || (r & 1n)))) r += 1n;
      return r;
    };
    let e2 = bl(num) - bl(den) - p;
    q = scaled(e2);
    while (q >= 1n << BigInt(p)) { e2++; q = scaled(e2); }
    while (q < 1n << BigInt(p - 1)) { e2--; q = scaled(e2); }
    biased = e2 + p - 1 + bias;
    if (biased >= emax) err(`float constant '${text}' is too big for ${size === 4 ? 'dd' : size === 8 ? 'dq' : 'dt'}`);
    else if (biased <= 0) { // a denormal: fewer mantissa bits
      q = scaled(1 - bias - (p - 1));
      biased = q >= 1n << BigInt(p - 1) ? 1 : 0;
    }
  }
  let bits;
  if (size === 10) bits = (BigInt((neg ? 0x8000 : 0) | biased) << 64n) | q;
  else bits = (BigInt(neg ? 1 : 0) << BigInt(size * 8 - 1)) | (BigInt(biased) << BigInt(p - 1)) | (q & ((1n << BigInt(p - 1)) - 1n));
  const out = [];
  for (let i = 0; i < size; i++) { out.push(Number(bits & 0xffn)); bits >>= 8n; }
  return out;
}
const FLOAT_RE = /^[+-]?(?:\d[\d_]*\.[\d_]*|\.\d[\d_]*|\d[\d_]*)(?:e[+-]?\d+)?$/i;
const isFloat = (s) => FLOAT_RE.test(s) && /[.e]/i.test(s) && !/^[+-]?\d[\d_]*e\d+h$/i.test(s);

// instructions with a fixed operand size (the others use the code's default: pushf, pusha, iret …)
const SIZED16 = new Set(['cbw', 'cwd', 'iretw', 'movsw', 'cmpsw', 'stosw', 'lodsw', 'scasw', 'insw', 'outsw']);
const SIZED32 = new Set(['cwde', 'cdq', 'pushfd', 'popfd', 'pushad', 'popad', 'iretd', 'movsd', 'cmpsd', 'stosd', 'lodsd', 'scasd', 'insd', 'outsd']);

const STRING_OPS = { movs: [0xa4, 0xa5], cmps: [0xa6, 0xa7], stos: [0xaa, 0xab], lods: [0xac, 0xad], scas: [0xae, 0xaf], ins: [0x6c, 0x6d], outs: [0x6e, 0x6f] };

const OTHER_MNEMONICS = [
  'mov', 'push', 'pop', 'xchg', 'lea', 'les', 'lds', 'lss', 'lfs', 'lgs', 'inc', 'dec', 'test', 'imul', 'jmp', 'call',
  'ret', 'retn', 'retf', 'int', 'in', 'out', 'loop', 'loope', 'loopz', 'loopne', 'loopnz', 'jcxz', 'jecxz', 'enter',
  'movzx', 'movsx', 'shld', 'shrd', 'bt', 'bts', 'btr', 'btc', 'bsf', 'bsr', 'bswap', 'lar', 'lsl', 'arpl', 'aam', 'aad', 'rep', 'repe',
  'repz', 'repne', 'repnz', 'lock',
];
const CC_NAMES = Object.keys(CC);
export const MNEMONICS = new Set([
  ...Object.keys(SIMPLE), ...Object.keys(STRING_OPS), ...Object.keys(ALU), ...Object.keys(SHIFT), ...Object.keys(UNARY),
  ...OTHER_MNEMONICS, ...FPU_MNEMONICS, ...SIMD_MNEMONICS, 'pause', 'xadd', 'cmpxchg', 'cmpxchg8b', ...Object.keys(SYS_01), ...Object.keys(SYS_00), ...CC_NAMES.map((c) => 'j' + c), ...CC_NAMES.map((c) => 'set' + c), ...CC_NAMES.map((c) => 'cmov' + c),
]);
const TIMES_PREFIXES = new Set(['times', 'rep', 'repe', 'repz', 'repne', 'repnz', 'lock']);
export const DIRECTIVES = new Set(['org', 'use16', 'use32', 'format', 'db', 'dw', 'dd', 'dq', 'dt', 'rb', 'rw', 'rd', 'rq', 'rt', 'align', 'label', 'equ', 'macro', 'local', 'dup', 'if', 'else', 'end', 'restore', 'repeat', 'while', 'break', 'rept', 'irp', 'irps', 'struc', 'virtual', 'match', 'define']);
export const REGISTER_NAMES = new Set(REGS.keys());

/* ------------------------------------------------------------------ includes */

const INCLUDE_RE = /^\s*(?:%include|include)\s+(['"])(.+?)\1\s*(?:;.*)?$/i;

/**
 * Replaces `%include "file"` (NASM) and `include 'file'` (FASM) lines with the lines of that file, recursively.
 * `opts.include(name, fromFile)` returns { file, text } or null; `fromFile` is null for the main source.
 * Returns { lines, origin: [{ file, line }] (file null = main source), error: { line, msg } | null }.
 */
export function expandIncludes(src, opts = {}) {
  const lines = [], origin = [];
  let error = null;
  const walk = (text, file, stack) => {
    text.split(/\r?\n/).forEach((l, i) => {
      const m = INCLUDE_RE.exec(l);
      if (!m || error) { lines.push(l); origin.push({ file, line: i + 1 }); return; }
      // the include line itself stays (as an empty line) so that line numbers keep pointing at it
      lines.push(''); origin.push({ file, line: i + 1 });
      const fail = (msg) => { error ??= { line: lines.length, msg }; };
      if (!opts.include) return fail('include is not available here (open a project to use include files)');
      if (stack.length > 16) return fail('includes nested too deeply');
      const got = opts.include(m[2], file);
      if (!got) return fail(`include file '${m[2]}' not found`);
      if (stack.includes(got.file)) return fail(`'${got.file}' includes itself`);
      walk(got.text, got.file, [...stack, got.file]);
    });
  };
  walk(src, null, []);
  return { lines, origin, error };
}

/* ------------------------------------------------------------------ assembler */

const NASM_WORDS = new Set(['org', 'align', 'times', 'db', 'dw', 'dd', 'dq', 'dt', 'incbin']); // the only DIRECTIVES that NASM reserves

/** .name belongs to the label before it; ..@name (NASM: %$name) and FASM's ..name don't, and no .name belongs to them. */
const isLocal = (name) => name[0] === '.' && !name.startsWith('..');

const LABELLED_BLOCK = new RegExp(`^\\s*(${IDENT})\\s*:\\s*(?=(?:if|repeat|while)\\b(?!\\s*:))`, 'i');
const MOST_STEPS = 500000; // lines assembled in loops, per pass

class Assembler {
  run(src, opts = {}) {
    this.nasm = opts.syntax === 'nasm';
    this.format = opts.format === 'mz' ? 'mz' : null; // NASM: pasm.json "files"; FASM: `format MZ` (or the same setting)
    fasmPrefixOrder = !this.nasm;
    const inc = expandIncludes(src, opts);
    const files = new Map(); // (read once, whatever the number of passes)
    this.binary = opts.binary && ((name, from) => { const key = `${from}\0${name}`; if (!files.has(key)) files.set(key, opts.binary(name, from)); return files.get(key); });
    this.rawLines = inc.lines;
    this.origin = inc.origin;
    if (inc.error) return this.locate(this.fail(inc.error.line, inc.error.msg));
    try {
      this.lines = expandMacros(this.rawLines, { nasm: this.nasm, mz: this.format === 'mz', isInstruction: (w) => MNEMONICS.has(w), evaluate: preprocessorNumber });
    } catch (e) {
      if (e.macroLine) return this.locate(this.fail(e.macroLine, e.message));
      throw e;
    }
    this.sizeMemo = new Map();
    this.countOf = new Map(); // see count()
    let prev = new Map(), prevAnon = [], steps = 0;
    let pass;
    for (pass = 1; pass <= 40; pass++) {
      this.pass = pass;
      this.sticky = pass > 12;
      this.syms = new Map();
      this.prev = prev;
      this.anon = [];
      this.prevAnon = prevAnon;
      this.stmts = [];
      this.errors = [];
      this.pending = new Map();
      this.pc = 0;
      this.virtual = []; // open `virtual` (FASM), `struc` or `absolute` (NASM): { word, no, start, regs, pc: where it goes on after it, name }
      this.instance = null; // NASM: the open `istruc`: { name, start, no }
      this.org = null;
      code32 = false;
      this.regsLoad = false; // %pragma pocketasm regs r,rm: `mov ax, bx` as 8B C3 instead of 89 D8
      // MZ (.exe): segments (linear base in the image, paragraph aligned), relocations, entry, stack, heap
      this.mz = this.format === 'mz' ? { entry: null, stack: null, heap: null } : null;
      this.prevSegs = this.segs || []; // forward references (`seg label` further down) use the previous pass's layout
      this.segs = [{ name: null, base: 0, size: 0, stack: false }];
      this.segIdx = 0;
      this.relocs = [];
      this.lastGlobal = '';
      this.seq = 0;
      this.counts = 0;
      // the open `if`s: { on: this branch is assembled, done: a branch was taken, outer, no: its line }; the open loops
      // also have { loop: 'repeat' or 'while', at: their line's index, i: which repetition, n or test }
      this.ifs = [];
      this.round = 0; // `%`: the repetition of the innermost loop or `times`
      steps = 0;
      this.wasUsed = this.isUsed ?? new Set(); // `used name`: in the pass before this one
      this.isUsed = new Set();
      this.curLine = 0;
      for (this.at = 0; this.at < this.lines.length; this.at++) { // (`end repeat` and `end while` go back)
        if (++steps > this.lines.length + MOST_STEPS) break;
        this.doLine(this.lines[this.at]);
      }
      if (this.at < this.lines.length) { this.errors = [{ line: this.ifs.find((c) => c.loop)?.no ?? this.curLine, msg: `this loop doesn't end (after ${MOST_STEPS} lines)` }]; break; }
      for (const { no, loop } of this.ifs) this.errors.push({ line: no, msg: `'${loop ?? 'if'}' without 'end ${loop ?? 'if'}'` });
      for (const { no, word } of this.virtual) if (word !== 'absolute') this.errors.push({ line: no, msg: `'${word}' without '${word === 'struc' ? 'endstruc' : 'end virtual'}'` });
      if (this.instance) this.errors.push({ line: this.instance.no, msg: "'istruc' without 'iend'" });
      const same = pass > 1 && symsEqual(this.syms, prev) && this.anon.length === prevAnon.length && this.anon.every((v, i) => v === prevAnon[i]);
      prev = this.syms;
      prevAnon = this.anon;
      if (same) break;
      if (pass === 40 && this.lines.some((l) => /^\s*if\b/i.test(l.text)) && !this.nasm && !this.errors.length) this.errors.push({ line: 1, msg: "an 'if' depends on what it assembles: it never settles" });
    }
    for (const [name, line] of this.pending) this.errors.push({ line, msg: `undefined symbol '${name}'` });
    if (this.lines.length < steps) this.errors = [...new Map(this.errors.map((e) => [`${e.line} ${e.msg}`, e])).values()]; // (once, not for each repetition)
    this.errors.sort((a, b) => a.line - b.line);

    const org = this.org ?? 0;
    let bytes = [];
    let mz = null;
    if (this.mz) {
      try { ({ bytes, mz } = this.buildMz()); } catch (e) {
        if (!(e instanceof AsmError)) throw e;
        this.errors.push({ line: this.lines.length ? this.lines[this.lines.length - 1].no : 1, msg: e.message });
      }
    } else {
      for (const s of this.stmts) for (const b of s.bytes) bytes.push(b);
      mz = flatMz(bytes, org);
      // a flat file that starts with an MZ header is an .exe (DOS runs it as one): statements count from the image
      if (mz) for (const s of this.stmts) s.lin = s.addr - org - mz.headerSize;
    }
    const listing = this.makeListing();
    const res = this.locate({
      ok: this.errors.length === 0,
      errors: this.errors,
      org,
      bytes: Uint8Array.from(bytes),
      stmts: this.stmts,
      symbols: this.syms,
      addrLine: null,
      passes: pass,
      listing,
      ...(mz ? { format: 'mz', mz } : {}),
    });
    // address -> line (of the main file; statements from included files carry `file`)
    res.addrLine = new Map();
    for (const s of res.stmts) if (s.bytes.length && !res.addrLine.has(s.lin ?? s.addr) && !s.file) res.addrLine.set(s.lin ?? s.addr, s.line);
    return res;
  }

  /** Line numbers so far count the lines of the main file and its includes together: map them back to { file, line }. */
  locate(res) {
    const map = (o) => {
      const at = this.origin[o.line - 1];
      if (!at) return;
      o.line = at.line;
      if (at.file) o.file = at.file; else delete o.file;
    };
    for (const e of res.errors) map(e);
    for (const s of res.stmts) map(s);
    if (this.origin.some((o) => o.file)) res.errors.sort((a, b) => (a.file || '').localeCompare(b.file || '') || a.line - b.line);
    return res;
  }

  fail(line, msg) {
    return { ok: false, errors: [{ line, msg }], org: 0, bytes: new Uint8Array(0), stmts: [], symbols: new Map(), addrLine: new Map(), passes: 0, listing: '' };
  }

  makeListing() {
    const byLine = new Map();
    for (const s of this.stmts) {
      if (!byLine.has(s.line)) byLine.set(s.line, []);
      byLine.get(s.line).push(s);
    }
    const rows = [];
    const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
    this.rawLines.forEach((text, i) => {
      const list = byLine.get(i + 1) || [];
      const withBytes = list.filter((s) => s.bytes.length);
      if (!withBytes.length) { rows.push(`${' '.repeat(26)}${text}`); return; }
      withBytes.forEach((s, j) => {
        const shown = s.bytes.slice(0, 8).map((b) => hex(b, 2)).join('');
        const more = s.bytes.length > 8 ? '+' : ' ';
        rows.push(`${hex(s.addr, 4)}  ${shown.padEnd(16)}${more}   ${j === 0 ? text : ''}`.trimEnd());
      });
    });
    return rows.join('\n');
  }

  /* -------------------------------------------------------------- symbols and expressions */

  sym(name) {
    const virtual = this.virtual.at(-1), regs = virtual?.regs ? { regs: virtual.regs } : {};
    if (name === '$') return { v: this.pc, undef: false, ...regs };
    if (name === '$$') return { v: virtual ? (this.nasm ? 0 : virtual.start) : this.org ?? 0, undef: false, ...regs };
    const low = name.toLowerCase();
    if (low === '@b' || low === '@r') {
      if (!this.anon.length) err("no previous '@@' label");
      return { v: this.anon[this.anon.length - 1], undef: false };
    }
    if (low === '@f') {
      const v = this.prevAnon[this.anon.length];
      return v === undefined ? { v: 0, undef: true } : { v, undef: false };
    }
    if (isLocal(name)) name = this.lastGlobal + name;
    this.isUsed.add(name);
    let s = this.syms.get(name) || this.prev.get(name);
    if (s) return s.reloc ? { v: s.v, undef: false, size: s.size, reloc: s.reloc } : { v: s.big ?? s.v, undef: false, size: s.size, ...(s.regs ? { regs: s.regs } : {}) };
    if (!this.pending.has(name)) this.pending.set(name, this.curLine);
    return { v: 0, undef: true, size: 0 };
  }

  /** NASM `seg name`: the paragraph of the segment the label is in, relocated at load time. */
  segOf(name) {
    if (!this.mz) err("'seg' needs the MZ (.exe) output format (Settings: output format)");
    if (isLocal(name)) name = this.lastGlobal + name;
    const s = this.syms.get(name) || this.prev.get(name);
    if (!s) { this.sym(name); return { v: 0, undef: true, reloc: 1 }; }
    if (s.reloc) return { v: s.v, undef: false, reloc: 1 }; // a segment name: its own segment
    if (s.seg === undefined) err(`'${name}' has no segment`);
    const sg = this.segs[s.seg] ?? this.prevSegs[s.seg];
    return { v: (sg?.base ?? 0) >> 4, undef: !sg, reloc: 1 };
  }

  /** A word at `off` in the current segment holds a segment value: the loader adds the load segment (MZ). */
  addReloc(off) {
    if (!this.mz) err('segment values need the MZ (.exe) output format');
    if (!this.virtual.length) this.relocs.push({ seg: this.segIdx, off });
  }

  define(name, v, size = 0) {
    if (this.nasm) size = 0; // NASM labels carry no operand size
    if (name === '..start' && this.nasm) { // NASM (-f obj): the entry point; like all '..' labels it doesn't start a new local scope
      if (!this.mz) err("'..start' needs the MZ (.exe) output format (Settings: output format)");
      if (this.syms.has(name)) err("'..start' is already defined");
      this.syms.set(name, { v, size: 0, seg: this.segIdx });
      return;
    }
    if (isLocal(name)) name = this.lastGlobal + name;
    else if (name[0] !== '.') this.lastGlobal = name;
    if (this.syms.has(name) && !this.syms.get(name).isConst) err(`symbol '${name}' is already defined`);
    const virtual = this.virtual.at(-1);
    this.syms.set(name, virtual ? { v, size, ...(virtual.regs ? { regs: virtual.regs } : {}) } : this.mz ? { v, size, seg: this.segIdx } : { v, size });
  }

  value(text) {
    const r = evalExpr(text, this);
    if (r.regs) err(`'${text.trim()}' has a register in its address (from 'virtual at'): it only works in [ ]`);
    return r;
  }

  /** The value of an address: { v, undef, regs: the names of the registers in it (if any) }. */
  address(text, regsAllowed = false) {
    this.regsAllowed = regsAllowed;
    try { return evalExpr(text, this); } finally { this.regsAllowed = false; }
  }

  /** FASM: `if` / `else if` / `else` / `end if`, loops; true for such a line, and for one in a branch that isn't assembled. */
  conditional(ln) {
    const label = LABELLED_BLOCK.exec(ln.text);
    if (label) {
      if (this.ifs.at(-1)?.on ?? true) this.define(label[1], this.pc);
      ln = { ...ln, text: ln.text.slice(label[0].length) };
    }
    return this.loop(ln) || this.ifBranch(ln);
  }

  /** `repeat n` ... `end repeat`, `while condition` ... `end while`, `break`: true if the line is one of them. */
  loop(ln) {
    const m = /^\s*(?:(repeat|while)\b(?!\s*:)(.*)|(break)|end\s+(repeat|while))\s*$/i.exec(ln.text), top = this.ifs.at(-1);
    if (!m) return false;
    const on = !top || top.on, word = (m[1] ?? m[4])?.toLowerCase();
    if (m[1]) {
      const c = { loop: word, on: false, done: true, outer: on, no: ln.no, at: this.at, i: 1, round: this.round, test: m[2] };
      this.ifs.push(c);
      if (!on) return true;
      if (word === 'while') { this.round = 1; c.on = holds(m[2], this); } else {
        c.n = this.count(m[2]);
        if (!Number.isInteger(c.n) || c.n < 0) err('repeat needs a number of repetitions');
        c.on = c.n > 0;
        this.round = 1;
      }
      if (!c.on) this.round = c.round;
    } else if (m[3]) {
      if (!on) return true;
      const inner = this.ifs.findLastIndex((c) => c.loop);
      if (inner < 0) err("'break' outside of a loop");
      for (const c of this.ifs.slice(inner)) c.on = c.outer = false; // (nothing more up to the loop's end)
    } else {
      if (top?.loop !== word) err(`'end ${word}' without '${word}'`);
      if (top.on) {
        this.round = ++top.i;
        if (word === 'while' ? holds(top.test, this) : top.i <= top.n) { this.at = top.at; return true; }
      }
      this.round = top.round;
      this.ifs.pop();
    }
    return true;
  }

  ifBranch(ln) {
    const m = /^\s*(?:(else)\s+)?if\b(?!\s*:)(.*)$|^\s*(else|end\s+if)\s*$/i.exec(ln.text), top = this.ifs[this.ifs.length - 1];
    if (!m) return !!top && !top.on;
    if (!m[1] && !m[3]) {
      const outer = !top || top.on, c = { on: false, done: true, outer, no: ln.no };
      this.ifs.push(c); // (before the condition: if that's an error, its `end if` still belongs to it)
      if (outer) c.on = c.done = holds(m[2], this);
      return true;
    }
    if (!top || top.loop) err(`'${(m[1] ? 'else if' : m[3]).toLowerCase()}' without 'if'`);
    if (m[1]) { const open = top.outer && !top.done; top.on = false; if (open) top.on = top.done = holds(m[2], this); }
    else if (/^else/i.test(m[3])) { top.on = top.outer && !top.done; top.done = true; }
    else this.ifs.pop();
    return true;
  }

  /**
   * How often something is repeated or how much is reserved. It may depend on what comes after it (`times end - start
   * db 0`) as long as that settles; `times end nop` right before `end:` would grow with every pass.
   */
  count(text) {
    const n = this.value(text).v;
    if (this.repeating) return n; // (inside `times`, after the first round)
    const key = `${this.counts++} ${text}`;
    const c = this.countOf.get(key) ?? { n, grown: 0 };
    this.countOf.set(key, c);
    if (n > c.n) c.grown++;
    c.n = n;
    if (c.grown > 4) err(`the count '${text.trim()}' depends on what comes after it and never settles`);
    return n;
  }

  /* -------------------------------------------------------------- statements */

  doLine(ln) {
    this.curLine = ln.no;
    try { if (this.nasm || !this.conditional(ln)) this.statement(ln); } catch (e) {
      if (!(e instanceof AsmError)) throw e;
      this.errors.push({ line: ln.no, msg: e.message });
    }
  }

  emit(ln, bytes, res = false) {
    if (this.collect) { // inside `times`: the repetitions become one statement (see times())
      for (const b of bytes) this.collect.push(b);
      if (!res) this.collect.data = true;
      this.pc += bytes.length;
      return;
    }
    const key = this.seq++;
    if (this.sticky) {
      const old = this.sizeMemo.get(key) ?? 0;
      while (bytes.length < old) bytes.push(0x90);
    }
    this.sizeMemo.set(key, Math.max(bytes.length, this.sizeMemo.get(key) ?? 0));
    if (this.virtual.length) { // only the addresses count
      if (this.nasm && !res && bytes.length) err(`${this.virtual.at(-1).word === 'struc' ? "a 'struc' has no contents" : "nothing can be put at an 'absolute' address"}: only resb, resw, ... can be in it`);
      this.pc += bytes.length;
      return;
    }
    const st = { line: ln.no, addr: this.pc, bytes };
    if (this.mz) { st.lin = this.segs[this.segIdx].base + this.pc; st.seg = this.segIdx; if (res) st.res = true; }
    this.stmts.push(st);
    this.pc += bytes.length;
  }

  statement(ln) {
    let s = ln.text.trim();
    for (;;) {
      if (!s) return;
      let m;
      if ((m = /^@@\s*:/.exec(s))) { this.anon.push(this.pc); s = s.slice(m[0].length).trim(); continue; }
      if ((m = new RegExp(`^(${IDENT})\\s*:(?!:)`).exec(s)) && !REGS.has(m[1].toLowerCase())) {
        this.define(m[1], this.pc);
        s = s.slice(m[0].length).trim();
        continue;
      }
      break;
    }
    let m;
    if ((m = new RegExp(`^(${IDENT})\\s*=\\s*(.+)$`).exec(s))) {
      const r = this.value(m[2]);
      let name = m[1];
      if (isLocal(name)) name = this.lastGlobal + name;
      this.syms.set(name, r.big !== undefined ? { v: r.v, big: r.big, size: 0, isConst: true } : { v: r.v, size: 0, isConst: true });
      return;
    }
    if ((m = new RegExp(`^(${IDENT})\\s+(db|dw|dd|dq|dt|rb|rw|rd|rq|rt|incbin|file)\\b(.*)$`, 'i').exec(s)) && !MNEMONICS.has(m[1].toLowerCase()) && !(this.nasm ? NASM_WORDS : DIRECTIVES).has(m[1].toLowerCase())) {
      const size = { incbin: 1, file: 1, db: 1, rb: 1, dw: 2, rw: 2, dd: 4, rd: 4, dq: 8, rq: 8, dt: 10, rt: 10 }[m[2].toLowerCase()];
      this.define(m[1], this.pc, size);
      s = m[2] + m[3];
    }
    if (!s) return;
    if ((m = /^times\s+(.*)$/is.exec(s))) { this.times(ln, m[1]); return; }

    m = /^([A-Za-z_][\w]*)\b\s*(.*)$/.exec(s);
    if (!m) err('syntax error');
    let word = m[1].toLowerCase();
    let rest = m[2];
    const prefix = [];
    // prefixes: rep…, lock, and a segment register on its own (NASM: `cs xlat`, `es lodsb`)
    while (['rep', 'repe', 'repz', 'repne', 'repnz', 'lock'].includes(word) || (SEGS.includes(word) && /^[A-Za-z_]/.test(rest.trim()))) {
      prefix.push(SEGS.includes(word) ? SEG_PREFIX[SEGS.indexOf(word)] : word === 'lock' ? 0xf0 : word === 'repne' || word === 'repnz' ? 0xf2 : 0xf3);
      m = /^([A-Za-z_]\w*)\b\s*(.*)$/.exec(rest);
      if (!m) err(`'${word}' needs an instruction`);
      word = m[1].toLowerCase();
      rest = m[2];
    }

    if (this.directive(ln, word, rest)) return;
    this.wantReloc = false;
    const bytes = this.instruction(word, rest);
    // a segment value in an instruction is always its last word (mov ax, seg x / push data / jmp far seg:off)
    if (this.wantReloc) this.addReloc(this.pc + prefix.length + bytes.length - 2);
    this.emit(ln, prefix.concat(bytes));
  }

  /** MZ directives: `segment name` (NASM: `segment name stack`), FASM `entry seg:label`, `stack size` or
   * `stack seg:label`, `heap paragraphs`. */
  mzDirective(ln, word, rest) {
    const mz = this.mz;
    switch (word) {
      case 'segment': {
        const [name, ...attrs] = rest.trim().split(/\s+/);
        if (!name || !new RegExp(`^${IDENT}$`).test(name) || REGS.has(name.toLowerCase())) err('segment name expected');
        if (attrs.some((a) => a.toLowerCase() === 'use32')) err('32-bit code segments are not supported (use16 only)');
        const cur = this.segs[this.segIdx];
        cur.size = this.pc;
        const stack = this.nasm && attrs.some((a) => a.toLowerCase() === 'stack');
        if (this.segIdx === 0 && cur.name === null && this.pc === 0) { cur.name = name; cur.stack = stack; } // nothing before it
        else {
          const end = cur.base + this.pc, pad = (16 - (end % 16)) % 16; // every segment starts on a paragraph
          if (pad) this.emit(ln, new Array(pad).fill(0), true);
          this.segs.push({ name, base: end + pad, size: 0, stack });
          this.segIdx = this.segs.length - 1;
          this.pc = 0;
        }
        if (this.syms.has(name)) err(`symbol '${name}' is already defined`);
        this.syms.set(name, { v: this.segs[this.segIdx].base >> 4, size: 0, reloc: 1, seg: this.segIdx });
        return;
      }
      case 'entry': {
        const parts = splitTop(rest, ':');
        if (parts.length !== 2) err('entry needs segment:label');
        mz.entry = { cs: this.value(parts[0]).v, ip: this.value(parts[1]).v };
        return;
      }
      case 'stack': {
        const parts = splitTop(rest, ':');
        if (parts.length === 2) mz.stack = { ss: this.value(parts[0]).v, sp: this.value(parts[1]).v };
        else {
          const n = this.value(rest).v;
          if (n < 0 || n > 0x10000) err('invalid stack size');
          mz.stack = { size: n };
        }
        return;
      }
      case 'heap': {
        const n = this.value(rest).v;
        if (n < 0 || n > 0xffff) err('invalid heap size');
        mz.heap = n;
        return;
      }
    }
  }

  /** The .exe file: MZ header, relocation table, then the image (reserved data at its end isn't stored, like FASM). */
  buildMz() {
    this.segs[this.segIdx].size = this.pc;
    let imageEnd = 0, memEnd = 0;
    for (const st of this.stmts) {
      if (!st.bytes.length) continue;
      const end = st.lin + st.bytes.length;
      memEnd = Math.max(memEnd, end);
      if (!st.res) imageEnd = Math.max(imageEnd, end);
    }
    for (const sg of this.segs) memEnd = Math.max(memEnd, sg.base + sg.size);
    if (memEnd > 0xa0000) err('the program does not fit into 640 KB');
    const image = new Uint8Array(imageEnd);
    for (const st of this.stmts) if (st.lin < imageEnd) image.set(st.bytes.slice(0, imageEnd - st.lin), st.lin);

    let entry = this.mz.entry;
    if (this.nasm) {
      const s = this.syms.get('..start');
      if (!s) err("no entry point: put '..start:' where the program starts");
      entry = { cs: this.segs[s.seg].base >> 4, ip: s.v };
    }
    entry = entry || { cs: 0, ip: 0 };
    const paras = (n) => Math.ceil(n / 16);
    let stack = this.mz.stack, ss, sp, total;
    const stackSeg = this.nasm && this.segs.find((sg) => sg.stack);
    if (stackSeg) stack = { ss: stackSeg.base >> 4, sp: stackSeg.size };
    if (!stack || stack.size !== undefined) {
      const size = stack ? stack.size : 0x1000; // FASM's default stack: 4 KB after the program
      ss = paras(memEnd); sp = size & 0xffff; total = ss + paras(size);
    } else { ss = stack.ss; sp = stack.sp; total = paras(memEnd); }
    const minalloc = Math.max(0, total - paras(imageEnd));
    const maxalloc = this.mz.heap === null ? 0xffff : Math.min(0xffff, minalloc + this.mz.heap);
    // like FASM, entries are normalized to segment (linear >> 16) * 1000h, offset linear & FFFFh
    const relocs = this.relocs.map((r) => { const lin = this.segs[r.seg].base + r.off; return [(lin >> 16) << 12, lin & 0xffff]; });
    const hdrParas = paras(0x1c + 4 * relocs.length);
    const fileSize = hdrParas * 16 + imageEnd;
    const hdr = new Uint8Array(hdrParas * 16);
    const w = (o, v) => { hdr[o] = v & 0xff; hdr[o + 1] = (v >> 8) & 0xff; };
    hdr[0] = 0x4d; hdr[1] = 0x5a;
    w(2, fileSize % 512); w(4, Math.ceil(fileSize / 512)); w(6, relocs.length); w(8, hdrParas);
    w(0x0a, minalloc); w(0x0c, maxalloc); w(0x0e, ss); w(0x10, sp); w(0x14, entry.ip); w(0x16, entry.cs); w(0x18, 0x1c);
    relocs.forEach(([seg, off], i) => { w(0x1c + 4 * i, off); w(0x1e + 4 * i, seg); });
    const bytes = new Uint8Array(fileSize);
    bytes.set(hdr); bytes.set(image, hdr.length);
    return { bytes, mz: { headerSize: hdr.length, imageSize: imageEnd, entry, ss, sp, relocs: relocs.length, minalloc, maxalloc } };
  }

  /** `times count statement`: the statement is assembled count times (`$` advances), emitted as one block. */
  times(ln, text) {
    // the statement starts at the first word that is an instruction, prefix or directive
    const re = /\s+(?=([A-Za-z_]\w*))/g;
    let split = -1, mm;
    while ((mm = re.exec(text))) {
      const w = mm[1].toLowerCase();
      if (MNEMONICS.has(w) || DIRECTIVES.has(w) || TIMES_PREFIXES.has(w) || ((w === 'file' || w === 'incbin') && /^\s*['"]/.test(text.slice(re.lastIndex + w.length)))) { split = mm.index; break; }
    }
    if (split < 0) err('times: count and instruction expected');
    const n = this.count(text.slice(0, split));
    if (!Number.isInteger(n) || n < 0 || n > 0x100000) err('invalid times count');
    const inner = { ...ln, text: text.slice(split).trim() };
    const pc0 = this.pc, outer = this.collect, repeating = this.repeating, round = this.round, bytes = [];
    this.collect = bytes;
    try { for (let i = 0; i < n; i++) { this.round = i + 1; this.statement(inner); this.repeating = true; } } finally { this.collect = outer; this.repeating = repeating; this.round = round; }
    this.pc = pc0;
    this.emit(ln, bytes, this.virtual.length > 0 && !bytes.data);
  }

  /** NASM's structures: struc name[, offset] / endstruc, istruc name / at member, data / iend; true if it's one of them. */
  structure(ln, word, rest) {
    const inst = this.instance;
    // zeros up to `offset` from the start of the instance
    const fill = (offset) => {
      const n = offset.undef ? 0 : offset.v - (this.pc - inst.start);
      if (n < 0) err(word === 'at' ? `'at ${splitTop(rest)[0].trim()}': there's already something at that place` : `the data is ${-n} byte${n === -1 ? '' : 's'} longer than '${inst.name}'`);
      this.emit(ln, new Array(n).fill(0));
    };
    switch (word) {
      case 'struc': {
        const [name, offset] = splitTop(rest).map((x) => x.trim()), start = offset ? this.value(offset).v : 0;
        if (!new RegExp(`^${IDENT}$`).test(name)) err('struc needs a name');
        if (this.virtual.at(-1)?.word === 'struc') err("a 'struc' can't be inside another one");
        this.virtual.push({ word, no: ln.no, start, pc: this.pc, name });
        this.pc = start;
        this.define(name, start);
        return true;
      }
      case 'endstruc': {
        if (this.virtual.at(-1)?.word !== 'struc') err("'endstruc' without 'struc'");
        const s = this.virtual.pop();
        this.syms.set(`${s.name}_size`, { v: this.pc - s.start, size: 0 });
        this.pc = this.virtual.at(-1)?.start ?? s.pc; // (nasm goes back to where the `absolute` around it starts)
        return true;
      }
      case 'absolute': { // absolute address: up to the next section
        const start = this.value(rest).v;
        if (this.virtual.at(-1)?.word === 'struc') err("'absolute' can't be inside 'struc'");
        this.endAbsolute();
        this.virtual.push({ word, no: ln.no, start, pc: this.pc });
        this.pc = start;
        return true;
      }
      case 'pasm_section': this.endAbsolute(); return true;
      case 'istruc':
        if (inst) err("an 'istruc' can't be inside another one");
        if (!new RegExp(`^${IDENT}$`).test(rest.trim())) err('istruc needs the name of a struc');
        this.instance = { name: rest.trim(), start: this.pc, no: ln.no };
        return true;
      case 'at': {
        if (!inst) err("'at' outside of 'istruc'");
        const [member] = splitTop(rest), data = rest.slice(member.length + 1).trim();
        if (!member.trim()) err("'at' needs a member of the struc");
        fill(this.value(`${member.trim()[0] === '.' ? inst.name : ''}${member.trim()} - ${inst.name}`));
        if (data) this.statement({ ...ln, text: data });
        return true;
      }
      case 'iend':
        if (!inst) err("'iend' without 'istruc'");
        this.instance = null;
        fill(this.value(`${inst.name}_size`));
        return true;
      default: return false;
    }
  }

  /** The program goes on where it was before `absolute`. */
  endAbsolute() { if (this.virtual.at(-1)?.word === 'absolute') this.pc = this.virtual.pop().pc; }

  directive(ln, word, rest) {
    if (this.nasm && word === 'segment') this.endAbsolute();
    if (this.nasm && this.structure(ln, word, rest)) return true;
    if (this.virtual.length && ['org', 'format', 'segment'].includes(word)) err(`'${word}' can't be inside '${this.virtual.at(-1).word}'`);
    switch (word) {
      case 'virtual': { // virtual [at address] ... end virtual
        if (this.nasm) return false;
        const at = /^at\b\s*(.+)$/i.exec(rest.trim());
        if (rest.trim() && !at) err("'virtual at address' or 'virtual' expected");
        const { v, regs } = at ? this.address(at[1], true) : this.sym('$');
        this.virtual.push({ word, no: ln.no, start: v, regs, pc: this.pc });
        this.pc = v;
        return true;
      }
      case 'end': {
        if (this.nasm || rest.trim().toLowerCase() !== 'virtual') return false;
        if (!this.virtual.length) err("'end virtual' without 'virtual'");
        this.pc = this.virtual.pop().pc;
        return true;
      }
      case 'org': {
        const v = this.value(rest);
        if (this.org !== null && this.stmts.some((s) => s.bytes.length)) err('org must come before any code or data');
        this.org = v.v; this.pc = v.v;
        return true;
      }
      case 'format': {
        const f = rest.trim().toLowerCase();
        if (/^mz\b/.test(f)) {
          if (this.stmts.some((s) => s.bytes.length)) err('format must come before any code or data');
          if (!this.mz) this.mz = { entry: null, stack: null, heap: null };
        } else if (!/^binary\b/.test(f)) err("only 'format binary' and 'format MZ' are supported");
        return true;
      }
      case 'segment': case 'entry': case 'stack': case 'heap':
        if (!this.mz) return false;
        this.mzDirective(ln, word, rest);
        return true;
      case 'use16': code32 = false; return true;
      case 'use32': code32 = true; return true;
      case 'pasm_regs': if (!this.nasm) return false; this.regsLoad = rest.trim() === 'r,rm'; return true;
      case 'bits': { // (NASM's spelling; accepted in FASM mode too)
        const n = rest.trim();
        if (n === '32') code32 = true; else if (n === '16') code32 = false; else err('bits 16 or bits 32');
        return true;
      }
      case 'cpu': case 'public': case 'align_ignored': return true;
      case 'include': return err("include needs a file name in quotes: include 'file.inc'");
      case 'label': {
        const name = rest.trim().split(/\s+/)[0];
        if (!name) err('label name expected');
        this.define(name, this.pc);
        return true;
      }
      case 'align': {
        const parts = splitTop(rest);
        const n = this.value(parts[0]).v;
        if (n <= 0 || (n & (n - 1)) !== 0) err('alignment must be a power of two');
        const pad = (n - (this.pc % n)) % n;
        const fill = parts[1] ? this.value(parts[1]).v & 0xff : 0x90;
        this.emit(ln, new Array(pad).fill(fill), this.virtual.length > 0);
        return true;
      }
      case 'db': case 'dw': case 'dd': case 'dq': case 'dt': {
        const size = { db: 1, dw: 2, dd: 4, dq: 8, dt: 10 }[word];
        this.emit(ln, this.dataItems(size, rest));
        return true;
      }
      case 'incbin': case 'file': {
        if (this.nasm !== (word === 'incbin')) return false;
        this.emit(ln, this.fileBytes(word, rest, ln));
        return true;
      }
      case 'rb': case 'rw': case 'rd': case 'rq': case 'rt': {
        const size = { rb: 1, rw: 2, rd: 4, rq: 8, rt: 10 }[word];
        const n = this.count(rest);
        if (n < 0 || n > 0x100000) err('invalid reservation size');
        this.emit(ln, new Array(n * size).fill(0), true);
        return true;
      }
      default: return false;
    }
  }

  /** NASM `incbin "name"[, start[, length]]`, FASM `file 'name'[:start][, length]`: the bytes of a file. */
  fileBytes(word, rest, ln) {
    const parts = splitTop(rest).map((x) => x.trim());
    let from = null;
    if (word === 'file') { const colon = splitTop(parts[0], ':'); parts[0] = colon[0].trim(); from = colon[1] ?? null; }
    else from = parts.splice(1, 1)[0] ?? null;
    const name = parts[0], length = parts[1] ?? null;
    if (!name || !'\'"'.includes(name[0]) || !this.isWholeString(name) || parts.length > 2) err(word === 'file' ? "file: a name in quotes, then [:start] [, length]" : 'incbin: a name in quotes, then [, start [, length]]');
    if (!this.binary) err(`${word} is not available here (open a project to use it)`);
    const path = lex(name)[0].v, data = this.binary(path, this.origin[ln.no - 1]?.file ?? null);
    if (!data) err(`${word}: file '${path}' not found`);
    const start = from === null ? 0 : this.count(from), n = length === null ? Math.max(0, data.length - start) : this.count(length);
    if (start < 0 || n < 0 || (word === 'file' && start + n > data.length)) err(`${word}: outside of the file (${data.length} bytes)`);
    if (n > 0x1000000) err(`${word}: at most 16 MB`);
    return Array.from(data.subarray(start, start + n));
  }

  dataItems(size, text, base = this.pc) {
    const out = [];
    for (const raw of splitTop(text)) {
      const it = raw.trim();
      if (!it) { if (text.trim()) err('missing data value'); continue; }
      if (it === '?') { out.push(...new Array(size).fill(0)); continue; }
      let m;
      if ((m = dupSplit(it))) {
        const n = this.count(m[1]);
        let body = m[2].trim();
        if (body.startsWith('(') && body.endsWith(')')) body = body.slice(1, -1);
        const nrel = this.relocs.length;
        const sub = this.dataItems(size, body, base + out.length);
        if (this.relocs.length !== nrel) err('segment values inside dup are not supported');
        if (n < 0 || n * sub.length > 0x100000) err('invalid dup count');
        for (let i = 0; i < n; i++) out.push(...sub);
        continue;
      }
      const q = it[0];
      if ((q === "'" || q === '"') && it.length >= 2 && this.isWholeString(it)) {
        const str = lex(it)[0].v;
        if (size === 1) {
          for (const ch of str) out.push(UNI_TO_CP437.get(ch) ?? 63);
          continue;
        }
        if ([...str].length > size) err('string too long for this data size');
      }
      if (isFloat(it)) {
        if (size < 4) err('a float constant needs dd, dq or dt');
        out.push(...floatBytes(it, size, !this.nasm));
        continue;
      }
      if (size === 10) err('dt takes float constants (like 1.0)');
      if (size === 4) {
        const parts = splitTop(it, ':');
        if (parts.length === 2) {
          const offv = this.value(parts[1]), segv = this.value(parts[0]);
          if (offv.reloc) err('the offset of a far pointer cannot be a segment value');
          if (segv.reloc) { if (segv.reloc !== 1) err('invalid segment value'); this.addReloc(base + out.length + 2); }
          out.push(...le(offv.v, 2), ...le(segv.v, 2));
          continue;
        }
      }
      const r = this.value(it);
      if (size === 8 && !r.reloc) { // 64 bits exactly
        const big = r.big ?? BigInt(Math.trunc(r.v));
        if (!r.undef && (big >= 1n << 64n || big < -(1n << 63n))) err('value out of range for dq');
        out.push(...leBig(big, 8));
        continue;
      }
      if (r.reloc) {
        if (r.reloc !== 1 || size !== 2) err(size !== 2 ? 'a segment value needs a word (dw)' : 'invalid segment value');
        this.addReloc(base + out.length);
      }
      if (!r.undef) this.checkRange(r.v, size);
      out.push(...le(r.v, size));
    }
    return out;
  }

  isWholeString(it) {
    const q = it[0];
    let i = 1;
    for (;;) {
      if (i >= it.length) return false;
      if (it[i] === q) { if (it[i + 1] === q) { i += 2; continue; } return i === it.length - 1; }
      i++;
    }
  }

  checkRange(v, size) {
    const lo = -(2 ** (size * 8)) + 1, hi = 2 ** (size * 8) - 1; // FASM accepts -255..255 for a byte
    if (size > 4) return;
    if (v < lo || v > hi) err(`value ${v} is out of range for ${size === 1 ? 'byte' : size === 2 ? 'word' : 'dword'}`);
  }

  /* -------------------------------------------------------------- operands */

  parseOperands(text) {
    const t = text.trim();
    if (!t) return [];
    return splitTop(t).map((x) => this.parseOperand(x));
  }

  parseOperand(text) {
    let t = text.trim();
    if (!t) err('missing operand');
    const o = { size: 0, near: false, short: false, far: false };
    for (;;) {
      const m = /^(byte|word|dword|pword|fword|qword|tword|tbyte|oword|dqword|xmmword|ptr|near|short|far|strict)\b\s*/i.exec(t);
      const w = m?.[1].toLowerCase();
      if (!m || (w === 'strict' && !this.nasm) || (/^[pf]word$/.test(w) && this.nasm)) break;
      t = t.slice(m[0].length);
      if (w === 'strict') o.strict = true; // NASM: the size as written, no shorter immediate
      else if (w === 'byte') o.size = 1; else if (w === 'word') o.size = 2; else if (w === 'dword') o.size = 4;
      else if (w === 'pword' || w === 'fword') o.size = 6; // FASM: a far pointer with a 32-bit offset (or a GDTR/IDTR)
      else if (w === 'qword') o.size = 8; else if (w === 'tword' || w === 'tbyte') o.size = 10;
      else if (w === 'oword' || w === 'dqword' || w === 'xmmword') o.size = 16;
      else if (w === 'near') o.near = true; else if (w === 'short') o.short = true; else if (w === 'far') { o.far = true; o.farLast = o.size > 0; }
    }
    let segPre = -1;
    let m;
    if ((m = /^([a-z]s)\s*:\s*(?=\[)/i.exec(t)) && SEGS.includes(m[1].toLowerCase())) {
      segPre = SEGS.indexOf(m[1].toLowerCase());
      t = t.slice(m[0].length);
    }
    if (t[0] === '[') {
      if (t[t.length - 1] !== ']') err('syntax error in memory operand');
      return this.parseMem(t.slice(1, -1), segPre, o);
    }
    const reg = REGS.get(t.toLowerCase().replace(/^st\s*\(\s*([0-7])\s*\)$/, 'st$1'));
    if (reg) return { ...o, ...reg };
    const far = splitTop(t, ':');
    if (far.length === 2 && far[0].trim() && far[1].trim()) {
      return { ...o, k: 'f', seg: this.value(far[0]), off: this.value(far[1]) };
    }
    const r = this.value(t);
    return { ...o, k: 'i', val: r.v, undef: r.undef, text: t, ...(r.reloc ? { reloc: r.reloc } : {}) };
  }

  parseMem(inner, segPre, base) {
    let seg = segPre;
    let m = /^\s*([a-z]s)\s*:/i.exec(inner);
    if (m && SEGS.includes(m[1].toLowerCase())) { seg = SEGS.indexOf(m[1].toLowerCase()); inner = inner.slice(m[0].length); }
    // split into signed terms
    const terms = [];
    let depth = 0, cur = '', sign = 1, q = null;
    const flush = () => { if (cur.trim()) terms.push({ sign, text: cur.trim() }); else if (cur.length) err('syntax error in memory operand'); cur = ''; };
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (q) { cur += c; if (c === q) q = null; continue; }
      if (c === "'" || c === '"') { q = c; cur += c; continue; }
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (depth === 0 && (c === '+' || c === '-') && cur.trim()) { flush(); sign = c === '-' ? -1 : 1; continue; }
      if (depth === 0 && (c === '+' || c === '-') && !cur.trim()) { if (c === '-') sign = -sign; continue; }
      cur += c;
    }
    flush();
    const regs = [];
    const dispParts = [];
    for (const t of terms) {
      let mm;
      if ((mm = /^([A-Za-z]\w*)\s*\*\s*(\d+)$/.exec(t.text)) && REGS.has(mm[1].toLowerCase())) regs.push({ reg: REGS.get(mm[1].toLowerCase()), scale: +mm[2], sign: t.sign });
      else if ((mm = /^(\d+)\s*\*\s*([A-Za-z]\w*)$/.exec(t.text)) && REGS.has(mm[2].toLowerCase())) regs.push({ reg: REGS.get(mm[2].toLowerCase()), scale: +mm[1], sign: t.sign });
      else if (REGS.has(t.text.toLowerCase())) regs.push({ reg: REGS.get(t.text.toLowerCase()), scale: 1, sign: t.sign });
      else dispParts.push(`${t.sign < 0 ? '-' : '+'}(${t.text})`);
    }
    for (const r of regs) {
      if (r.reg.k !== 'r' || r.reg.size === 1) err(`invalid address register '${r.reg.name}'`);
      if (r.sign < 0) err('a register cannot be subtracted in an address');
    }
    const { regs: labelRegs = [], ...disp } = dispParts.length ? this.address('0' + dispParts.join('')) : { v: 0, undef: false };
    for (const name of labelRegs) regs.push({ reg: REGS.get(name), scale: 1, sign: 1 });
    if (disp.reloc) err('a segment value cannot be a memory address');
    let size = base.size, fromLabel = false;
    if (!size && dispParts.length) {
      for (const tok of lex(dispParts.join(' '))) {
        if (tok.t !== 'i' || REGS.has(tok.v.toLowerCase()) || WORD_OPS.has(tok.v.toLowerCase())) continue;
        const s = this.sym(tok.v);
        if (s.size) { size = s.size; fromLabel = true; break; }
      }
    }
    const mem = { ...base, k: 'm', size, seg, disp, a32: false, base: null, index: null, scale: 1, ...(fromLabel ? { labelSize: true } : {}) };
    if (!regs.length) {
      // FASM: an absolute address that does not fit into 16 bits selects 32-bit addressing
      if (code32 || (!this.nasm && !disp.undef && (disp.v > 0xffff || disp.v < -0x8000))) mem.a32 = true;
      return mem;
    }
    const is32 = regs.some((r) => r.reg.size === 4);
    if (is32) {
      if (regs.some((r) => r.reg.size === 2)) err('cannot mix 16-bit and 32-bit address registers');
      mem.a32 = true;
      const scaled = regs.filter((r) => r.scale !== 1);
      if (scaled.length > 1) err('invalid address: more than one scaled register');
      let idx = scaled[0], bs;
      const plain = regs.filter((r) => r.scale === 1);
      if (idx) {
        if (plain.length > 1) err('invalid address: too many registers');
        bs = plain[0];
      } else {
        if (plain.length > 2) err('invalid address: too many registers');
        bs = plain[0];
        idx = plain[1];
        if (bs && idx && bs.reg.n === 4) [bs, idx] = [idx, bs];
      }
      if (idx && ![1, 2, 4, 8].includes(idx.scale)) err('invalid scale factor');
      if (idx && idx.reg.n === 4) err('esp cannot be used as an index register');
      if (idx && !bs && idx.scale === 2) { bs = idx; idx = { reg: idx.reg, scale: 1 }; } // [eax*2] -> [eax+eax]
      mem.base = bs ? bs.reg.n : null;
      mem.index = idx ? idx.reg.n : null;
      mem.scale = idx ? idx.scale : 1;
    } else {
      if (regs.some((r) => r.scale !== 1)) err('scaled registers need 32-bit addressing');
      const names = regs.map((r) => r.reg.name).sort();
      const key = names.join('+');
      const table = { 'bx+si': 0, 'bx+di': 1, 'bp+si': 2, 'bp+di': 3, si: 4, di: 5, bp: 6, bx: 7 };
      const rm = table[key];
      if (rm === undefined) err(`invalid 16-bit address '${names.join('+')}'`);
      mem.rm16 = rm;
    }
    return mem;
  }

  /* -------------------------------------------------------------- ModRM */

  modrmMem(regf, o) {
    const d = o.disp;
    const bytes = [];
    let defSeg = 3;
    if (!o.a32) {
      if (o.rm16 === undefined) {
        bytes.push((regf << 3) | 6, ...le(d.v, 2));
        return { bytes, a32: false, defSeg };
      }
      const rm = o.rm16;
      if (rm === 2 || rm === 3 || rm === 6) defSeg = 2;
      const v16 = d.v & 0xffff;
      const s8 = fits8(v16, 2);
      if (d.v === 0 && !d.undef && rm !== 6) bytes.push((regf << 3) | rm);
      else if (!d.undef && s8) bytes.push(0x40 | (regf << 3) | rm, v16 & 0xff);
      else bytes.push(0x80 | (regf << 3) | rm, ...le(d.v, 2));
      return { bytes, a32: false, defSeg };
    }
    // 32-bit addressing
    const { base, index, scale } = o;
    if (base === 4 || base === 5) defSeg = 2;
    const ss = { 1: 0, 2: 1, 4: 2, 8: 3 }[scale];
    if (base === null && index === null) { bytes.push((regf << 3) | 5, ...le(d.v, 4)); return { bytes, a32: true, defSeg }; }
    if (base === null) { bytes.push((regf << 3) | 4, (ss << 6) | (index << 3) | 5, ...le(d.v, 4)); return { bytes, a32: true, defSeg }; }
    const needSib = index !== null || base === 4;
    const mod = d.v === 0 && !d.undef && base !== 5 ? 0 : !d.undef && fits8(d.v & 0xffffffff, 4) ? 1 : 2;
    bytes.push((mod << 6) | (regf << 3) | (needSib ? 4 : base));
    if (needSib) bytes.push((ss << 6) | ((index ?? 4) << 3) | base);
    if (mod === 1) bytes.push(d.v & 0xff);
    else if (mod === 2) bytes.push(...le(d.v, 4));
    return { bytes, a32: true, defSeg };
  }

  rm(e, regf, o) {
    if (o.k === 'r') { e.body.push(0xc0 | (regf << 3) | o.n); return; }
    if (o.k !== 'm') err('invalid operand');
    const r = this.modrmMem(regf, o);
    e.body.push(...r.bytes);
    e.mem = true;
    if (r.a32) e.a32 = true;
    if (o.seg >= 0 && o.seg !== r.defSeg) e.seg = o.seg;
  }

  imm(o, size) {
    if (o.k !== 'i') err('immediate value expected');
    if (o.reloc) {
      if (o.reloc !== 1) err('invalid segment value');
      if (size !== 2) err('a segment value needs a 16-bit operand');
      this.wantReloc = true;
    }
    if (!o.undef) this.checkRange(o.val, size);
    return le(o.val, size);
  }

  /** x87 instructions (see FPU_* above). */
  encFpu(mn, rest) {
    let to = false;
    if (/^to\s+/i.test(rest.trim())) { to = true; rest = rest.trim().replace(/^to\s+/i, ''); } // NASM: fadd to st1
    const ops = this.parseOperands(rest);
    const st = (o) => o && o.k === 'st';
    const memOp = (o, sizes) => {
      if (!o || o.k !== 'm') err(`invalid operand for ${mn}`);
      if (!o.size) err('operand size not specified');
      if (!sizes.includes(o.size)) err(`invalid operand size for ${mn}`);
      return o;
    };
    const withMem = (opc, regf, o) => { const e = new Enc(); e.body.push(opc); this.rm(e, regf, o); return e.bytes(); };
    // (sti) or (st0, sti): i
    const oneReg = (dflt) => {
      if (!ops.length && dflt !== undefined) return dflt;
      if (ops.length === 1 && st(ops[0])) return ops[0].n;
      if (ops.length === 2 && st(ops[0]) && st(ops[1]) && ops[0].n === 0) return ops[1].n;
      return err(`invalid operands for ${mn}`);
    };
    if (mn in FPU_ARITH) {
      const n = FPU_ARITH[mn];
      if (ops.length === 1 && ops[0].k === 'm') { const o = memOp(ops[0], [4, 8]); return withMem(o.size === 4 ? 0xd8 : 0xdc, n, o); }
      if (n === 2 || n === 3) return [0xd8, 0xc0 + n * 8 + oneReg(1)];
      if (to && ops.length === 1 && st(ops[0])) return [0xdc, 0xc0 + (n >= 4 ? n ^ 1 : n) * 8 + ops[0].n];
      // (sti, st0) is the DC form (NASM takes it for st0, st0 too)
      if (ops.length === 2 && st(ops[0]) && st(ops[1]) && ops[1].n === 0) return [0xdc, 0xc0 + (n >= 4 ? n ^ 1 : n) * 8 + ops[0].n];
      return [0xd8, 0xc0 + n * 8 + oneReg()];
    }
    if (mn in FPU_ARITHP) {
      const n = FPU_ARITHP[mn];
      let i = 1;
      if (ops.length === 1 && st(ops[0])) i = ops[0].n;
      else if (ops.length === 2 && st(ops[0]) && st(ops[1]) && ops[1].n === 0) i = ops[0].n;
      else if (ops.length) err(`invalid operands for ${mn}`);
      return [0xde, 0xc0 + (n >= 4 ? n ^ 1 : n) * 8 + i];
    }
    if (mn in FPU_INT) {
      this.want(ops, 1, mn);
      const o = memOp(ops[0], [2, 4]);
      return withMem(o.size === 2 ? 0xde : 0xda, FPU_INT[mn], o);
    }
    if (mn in FPU_LDST) {
      this.want(ops, 1, mn);
      const t = FPU_LDST[mn], o = ops[0];
      if (st(o)) { if (!t.r) err(`invalid operand for ${mn}`); return [t.r[0], t.r[1] + o.n]; }
      const sizes = Object.keys(t).filter((k) => k !== 'r').map(Number);
      memOp(o, sizes);
      return withMem(t[o.size][0], t[o.size][1], o);
    }
    if (mn in FPU_REG) {
      const [opc, base] = FPU_REG[mn];
      if (mn === 'fxch' && ops.length === 2 && st(ops[0]) && st(ops[1]) && ops[1].n === 0) return [opc, base + ops[0].n];
      const noDefault = mn === 'ffree' || mn === 'ffreep' || mn.startsWith('fcmov');
      return [opc, base + oneReg(noDefault ? undefined : 1)];
    }
    if (mn in FPU_MEM) {
      const [opc, regf, wait] = FPU_MEM[mn];
      this.want(ops, 1, mn);
      const o = ops[0];
      if ((mn === 'fstsw' || mn === 'fnstsw') && o.k === 'r') {
        if (o.size !== 2 || o.n !== 0) err(`invalid operand for ${mn}`);
        return wait ? [0x9b, 0xdf, 0xe0] : [0xdf, 0xe0];
      }
      if (o.k !== 'm') err(`invalid operand for ${mn}`);
      const bytes = withMem(opc, regf, o);
      return wait ? [0x9b, ...bytes] : bytes;
    }
    return err(`unknown instruction '${mn}'`);
  }

  /**
   * MMX, SSE and SSE2 (simd.js): the first entry of the mnemonic whose operands fit. V/P/G go into ModRM's reg field,
   * W/Q/E/M/U/N into r/m; the mandatory prefix comes right before 0F.
   */
  encSimd(mn, rest) {
    const ops = this.parseOperands(rest);
    // (a label's own size doesn't count: `movaps xmm0, [vec]` with `vec dd 1.0, 2.0, 3.0, 4.0`)
    const mem = (o, msz) => o.k === 'm' && (!o.size || !msz || o.size === msz || o.labelSize);
    const fits = (o, l, msz) => {
      switch (l) {
        case 'V': case 'U': return o.k === 'xmm';
        case 'P': case 'N': return o.k === 'mm';
        case 'W': return o.k === 'xmm' || mem(o, msz);
        case 'Q': return o.k === 'mm' || mem(o, msz);
        case 'G': return o.k === 'r' && o.size === 4;
        case 'E': return (o.k === 'r' && (o.size === 4 || (msz === 2 && o.size === 2))) || mem(o, msz);
        case 'M': return mem(o, msz);
        case 'I': return o.k === 'i';
      }
      return false;
    };
    for (const en of SIMD_BY_MN.get(mn)) {
      const ls = en.f === 'Z' ? [] : en.f.split(',');
      if (ls.length !== ops.length || !ls.every((l, k) => fits(ops[k], l, en.msz))) continue;
      const e = new Enc();
      if (en.p) e.body.push(en.p);
      e.body.push(0x0f, en.op);
      if (en.f === 'Z') { if (en.ext !== undefined) e.body.push(en.ext); return e.bytes(); }
      const rl = rmLetter(en.f);
      const regOp = ops[ls.findIndex((l) => l === 'V' || l === 'P' || l === 'G')], rmOp = ops[ls.indexOf(rl)];
      this.rm(e, en.ext ?? regOp.n, rmOp.k === 'm' ? rmOp : { k: 'r', n: rmOp.n });
      const io = ops[ls.indexOf('I')];
      if (io) e.body.push(...this.imm(io, 1));
      else if (en.imm !== undefined) e.body.push(en.imm);
      return e.bytes();
    }
    const want = SIMD_BY_MN.get(mn).map((en) => en.f === 'Z' ? 'no operands' : en.f.split(',').map((l) => ({ V: 'xmm', U: 'xmm', W: 'xmm/m', P: 'mm', N: 'mm', Q: 'mm/m', G: 'r32', E: 'r32/m', M: 'm', I: 'imm8' })[l]).join(', '));
    return err(`invalid operands for ${mn} (${[...new Set(want)].join(' or ')})`);
  }

  /** operand size of a two-operand instruction (1, 2 or 4) */
  size2(a, b) {
    let s = 0;
    if (a.k === 'r') s = a.size; else if (b && b.k === 'r') s = b.size; else s = a.size || (b && b.size) || 0;
    if (a.k === 'r' && b && b.k === 'r' && a.size !== b.size) err('operand sizes do not match');
    if (a.k === 'r' && b && b.k === 'm' && b.size && b.size !== a.size) err('operand sizes do not match');
    if (b && b.k === 'r' && a.k === 'm' && a.size && a.size !== b.size) err('operand sizes do not match');
    if (!s) err('operand size not specified');
    return s;
  }

  want(ops, n, mn) { if (ops.length !== n) err(`'${mn}' needs ${n} operand${n === 1 ? '' : 's'}`); }
  isMR(o) { return o.k === 'r' || o.k === 'm'; }

  /* -------------------------------------------------------------- instructions */

  instruction(mn, rest) {
    if (SIZED_STRING[mn] && rest.trim()) return this.encSimd(mn, rest); // movsd/cmpsd with operands: SSE2 (without: the string instructions)
    if (SIMPLE[mn]) {
      if (rest.trim()) err(`'${mn}' takes no operands`);
      // in 32-bit code the 32-bit forms lose their 66h and the 16-bit ones get it
      if (code32 && SIZED32.has(mn)) return SIMPLE[mn].slice(1);
      if (code32 && SIZED16.has(mn)) return [0x66, ...SIMPLE[mn]];
      return SIMPLE[mn].slice();
    }
    if (FPU_MNEMONICS.includes(mn)) return this.encFpu(mn, rest);
    if (SIMD_BY_MN.has(mn)) return this.encSimd(mn, rest);
    if (mn === 'cmpxchg8b') {
      const ops = this.parseOperands(rest);
      this.want(ops, 1, mn);
      if (ops[0].k !== 'm' || (ops[0].size && ops[0].size !== 8)) err('cmpxchg8b needs a qword memory operand');
      const e = new Enc(); e.body.push(0x0f, 0xc7); this.rm(e, 1, ops[0]); return e.bytes();
    }
    const ops = this.parseOperands(rest);
    const pc = this.pc;
    if (mn in SYS_01 || mn in SYS_00) {
      this.want(ops, 1, mn);
      const o = ops[0], n = SYS_01[mn] ?? SYS_00[mn];
      const memOnly = mn in SYS_01 && mn !== 'smsw' && mn !== 'lmsw';
      if (memOnly ? o.k !== 'm' : !this.isMR(o)) err(`invalid operand for ${mn}`);
      if (!memOnly && o.k === 'r' && o.size === 1) err('invalid operand size');
      const e = new Enc();
      if (['smsw', 'sldt', 'str'].includes(mn) && o.k === 'r') e.size(o.size); // (the others always take a word)
      if (o.size === 6 && /^l[gi]dt$/.test(mn)) e.size(4); // FASM's pword: a 32-bit base, also in 16-bit code
      e.body.push(0x0f, mn in SYS_01 ? 0x01 : 0x00);
      this.rm(e, n, o);
      return e.bytes();
    }
    for (const o of ops) {
      if (o.k === 'cr' || o.k === 'dr') {
        // mov r32, crN / drN and back: always 32 bits, no prefix
        if (mn !== 'mov' || ops.length !== 2) err(`'${o.name}' only works with mov`);
        const [a, b] = ops;
        const sys = a.k === 'cr' || a.k === 'dr' ? a : b, reg = sys === a ? b : a;
        if (reg.k !== 'r' || reg.size !== 4) err(`mov with ${sys.name} needs a 32-bit register`);
        return [0x0f, (sys.k === 'cr' ? 0x20 : 0x21) | (sys === a ? 2 : 0), 0xc0 | (sys.n << 3) | reg.n];
      }
      if (o.k === 'st') err(`'${o.name}' is an FPU register`);
      if (o.k === 'mm') err(`'${o.name}' is an MMX register`);
      if (o.k === 'xmm') err(`'${o.name}' is an SSE register`);
      if (o.size === 6 && o.k === 'm') { if (!/^(jmp|call|l[defgs]s)$/.test(mn)) err('pword and fword are for far pointers (jmp, call, les, lds, lss, lfs, lgs) and lgdt, lidt, sgdt, sidt'); }
      else if (o.size > 4 && o.k === 'm') err('qword and tword operands are for FPU instructions');
    }

    if (mn in ALU) return this.encAlu(ALU[mn], ops, mn);
    if (mn in SHIFT) return this.encShift(SHIFT[mn], ops, mn);
    if (mn in UNARY) return this.encUnary(UNARY[mn], ops, mn);
    if (mn in STRING_OPS) return this.encString(mn, ops);

    if (mn[0] === 'j' && mn !== 'jmp' && mn !== 'jcxz' && mn !== 'jecxz' && CC[mn.slice(1)] !== undefined) {
      this.want(ops, 1, mn);
      return this.branch(ops[0], 0x70 + CC[mn.slice(1)], [0x0f, 0x80 + CC[mn.slice(1)]], true);
    }
    if (mn.startsWith('set') && CC[mn.slice(3)] !== undefined) {
      this.want(ops, 1, mn);
      const e = new Enc(); e.body.push(0x0f, 0x90 + CC[mn.slice(3)]); this.rm(e, 0, ops[0]); return e.bytes();
    }
    if (mn.startsWith('cmov') && CC[mn.slice(4)] !== undefined) {
      this.want(ops, 2, mn);
      const e = new Enc(); const s = this.size2(ops[0], ops[1]); if (s === 1) err('invalid operand size');
      e.size(s);
      e.body.push(0x0f, 0x40 + CC[mn.slice(4)]); this.rm(e, ops[0].n, ops[1]); return e.bytes();
    }

    switch (mn) {
      case 'mov': return this.encMov(ops);
      case 'push': return this.encPushPop(ops, true);
      case 'pop': return this.encPushPop(ops, false);
      case 'xchg': {
        this.want(ops, 2, mn);
        let [a, b] = ops;
        const s = this.size2(a, b);
        if (s !== 1 && b.k === 'r' && b.n === 0 && a.k === 'r') [a, b] = [b, a];
        const e = new Enc(); e.size(s);
        if (s !== 1 && a.k === 'r' && a.n === 0 && b.k === 'r') { e.body.push(0x90 + b.n); return e.bytes(); }
        if (a.k === 'm' && b.k === 'r') e.body.push(s === 1 ? 0x86 : 0x87), this.rm(e, b.n, a);
        else if (b.k === 'm' && a.k === 'r') e.body.push(s === 1 ? 0x86 : 0x87), this.rm(e, a.n, b);
        else if (a.k === 'r' && b.k === 'r') e.body.push(s === 1 ? 0x86 : 0x87), this.rm(e, a.n, b);
        else err('invalid operands for xchg');
        return e.bytes();
      }
      case 'lea': {
        this.want(ops, 2, mn);
        if (ops[0].k !== 'r' || ops[0].size === 1 || ops[1].k !== 'm') err('invalid operands for lea');
        const e = new Enc(); e.size(ops[0].size);
        e.body.push(0x8d); this.rm(e, ops[0].n, ops[1]); return e.bytes();
      }
      case 'les': case 'lds': case 'lss': case 'lfs': case 'lgs': {
        this.want(ops, 2, mn);
        if (ops[0].k !== 'r' || ops[0].size === 1 || ops[1].k !== 'm') err(`invalid operands for ${mn}`);
        const e = new Enc(); e.size(ops[0].size);
        if (ops[1].size === 6 && ops[0].size !== 4) err('a pword pointer needs a 32-bit register');
        e.body.push(...{ les: [0xc4], lds: [0xc5], lss: [0x0f, 0xb2], lfs: [0x0f, 0xb4], lgs: [0x0f, 0xb5] }[mn]);
        this.rm(e, ops[0].n, ops[1]); return e.bytes();
      }
      case 'inc': case 'dec': {
        this.want(ops, 1, mn);
        const o = ops[0];
        if (!this.isMR(o)) err(`invalid operand for ${mn}`);
        const s = o.size; if (!s) err('operand size not specified');
        const e = new Enc(); e.size(s);
        const ext = mn === 'inc' ? 0 : 1;
        if (o.k === 'r' && s !== 1) e.body.push((mn === 'inc' ? 0x40 : 0x48) + o.n);
        else { e.body.push(s === 1 ? 0xfe : 0xff); this.rm(e, ext, o); }
        return e.bytes();
      }
      case 'test': return this.encTest(ops);
      case 'imul': return this.encImul(ops);
      case 'jmp': return this.encJmpCall(ops, true);
      case 'call': return this.encJmpCall(ops, false);
      case 'ret': case 'retn': case 'retf': {
        const far = mn === 'retf';
        if (!ops.length) return [far ? 0xcb : 0xc3];
        this.want(ops, 1, mn);
        return [far ? 0xca : 0xc2, ...this.imm(ops[0], 2)];
      }
      case 'int': {
        this.want(ops, 1, mn);
        return [0xcd, ...this.imm(ops[0], 1)];
      }
      case 'in': {
        this.want(ops, 2, mn);
        const [a, p] = ops;
        if (a.k !== 'r' || a.n !== 0) err('in needs al, ax or eax as destination');
        const e = new Enc(); e.size(a.size);
        if (p.k === 'r') { if (p.name !== 'dx') err('port must be dx or an immediate'); e.body.push(a.size === 1 ? 0xec : 0xed); }
        else e.body.push(a.size === 1 ? 0xe4 : 0xe5, ...this.imm(p, 1));
        return e.bytes();
      }
      case 'out': {
        this.want(ops, 2, mn);
        const [p, a] = ops;
        if (a.k !== 'r' || a.n !== 0) err('out needs al, ax or eax as source');
        const e = new Enc(); e.size(a.size);
        if (p.k === 'r') { if (p.name !== 'dx') err('port must be dx or an immediate'); e.body.push(a.size === 1 ? 0xee : 0xef); }
        else e.body.push(a.size === 1 ? 0xe6 : 0xe7, ...this.imm(p, 1));
        return e.bytes();
      }
      case 'loop': case 'loope': case 'loopz': case 'loopne': case 'loopnz': case 'jcxz': case 'jecxz': {
        this.want(ops, 1, mn);
        const opc = { loop: 0xe2, loope: 0xe1, loopz: 0xe1, loopne: 0xe0, loopnz: 0xe0, jcxz: 0xe3, jecxz: 0xe3 }[mn];
        const t = ops[0];
        if (t.k !== 'i') err('branch target expected');
        const rel = t.val - (pc + 2);
        if (!t.undef && (rel < -128 || rel > 127)) err('relative jump out of range');
        // jcxz/jecxz: the counter's size is the address size (67h selects the other one)
        const prefixed = mn === (code32 ? 'jcxz' : 'jecxz');
        return (prefixed ? [0x67] : []).concat([opc, (prefixed ? t.val - (pc + 3) : rel) & 0xff]);
      }
      case 'enter': {
        this.want(ops, 2, mn);
        return [0xc8, ...this.imm(ops[0], 2), ...this.imm(ops[1], 1)];
      }
      case 'aam': case 'aad': {
        const base = ops.length ? this.imm(this.parseOperand(rest), 1) : [10];
        return [mn === 'aam' ? 0xd4 : 0xd5, ...base];
      }
      case 'movzx': case 'movsx': {
        this.want(ops, 2, mn);
        const [a, b] = ops;
        if (a.k !== 'r' || a.size === 1 || !this.isMR(b)) err(`invalid operands for ${mn}`);
        const s = b.size;
        if (!s) err('source operand size not specified');
        if (s >= a.size) err('source must be smaller than destination');
        const e = new Enc(); e.size(a.size);
        e.body.push(0x0f, (mn === 'movzx' ? 0xb6 : 0xbe) + (s === 2 ? 1 : 0));
        this.rm(e, a.n, b); return e.bytes();
      }
      case 'shld': case 'shrd': {
        this.want(ops, 3, mn);
        const [a, b, c] = ops;
        if (!this.isMR(a) || b.k !== 'r' || b.size === 1) err(`invalid operands for ${mn}`);
        const e = new Enc(); e.size(b.size);
        const base = mn === 'shld' ? 0xa4 : 0xac;
        if (c.k === 'r') { if (c.name !== 'cl') err('shift count must be cl or an immediate'); e.body.push(0x0f, base + 1); this.rm(e, b.n, a); }
        else { e.body.push(0x0f, base); this.rm(e, b.n, a); e.body.push(...this.imm(c, 1)); }
        return e.bytes();
      }
      case 'bt': case 'bts': case 'btr': case 'btc': {
        this.want(ops, 2, mn);
        const [a, b] = ops;
        const idx = { bt: 0, bts: 1, btr: 2, btc: 3 }[mn];
        const e = new Enc();
        if (b.k === 'r') {
          if (b.size === 1) err('invalid operand size');
          e.size(b.size);
          e.body.push(0x0f, [0xa3, 0xab, 0xb3, 0xbb][idx]); this.rm(e, b.n, a);
        } else {
          const s = a.size; if (!s || s === 1) err('operand size not specified');
          e.size(s);
          e.body.push(0x0f, 0xba); this.rm(e, 4 + idx, a); e.body.push(...this.imm(b, 1));
        }
        return e.bytes();
      }
      case 'bsf': case 'bsr': {
        this.want(ops, 2, mn);
        const [a, b] = ops;
        if (a.k !== 'r' || a.size === 1 || !this.isMR(b)) err(`invalid operands for ${mn}`);
        const e = new Enc(); e.size(a.size);
        e.body.push(0x0f, mn === 'bsf' ? 0xbc : 0xbd); this.rm(e, a.n, b); return e.bytes();
      }
      case 'lar': case 'lsl': { // protected mode: a descriptor's access rights / limit; the selector is a word
        this.want(ops, 2, mn);
        const [a, b] = ops;
        if (a.k !== 'r' || a.size === 1 || !this.isMR(b) || (b.k === 'r' && b.size === 1) || (b.k === 'm' && b.size && b.size !== 2)) err(`invalid operands for ${mn}`);
        const e = new Enc(); e.size(a.size);
        e.body.push(0x0f, mn === 'lar' ? 0x02 : 0x03); this.rm(e, a.n, b); return e.bytes();
      }
      case 'arpl': { // arpl r/m16, r16
        this.want(ops, 2, mn);
        const [a, b] = ops;
        if (b.k !== 'r' || b.size !== 2 || !this.isMR(a) || (a.k === 'r' && a.size !== 2) || (a.k === 'm' && a.size && a.size !== 2)) err('invalid operands for arpl');
        const e = new Enc();
        e.body.push(0x63); this.rm(e, b.n, a); return e.bytes();
      }
      case 'xadd': case 'cmpxchg': {
        this.want(ops, 2, mn);
        const [a, b] = ops;
        if (!this.isMR(a) || b.k !== 'r') err(`invalid operands for ${mn}`);
        const s = this.size2(a, b);
        const e = new Enc(); e.size(s);
        e.body.push(0x0f, (mn === 'xadd' ? 0xc0 : 0xb0) + (s === 1 ? 0 : 1));
        this.rm(e, b.n, a);
        return e.bytes();
      }
      case 'bswap': {
        this.want(ops, 1, mn);
        if (ops[0].k !== 'r' || ops[0].size !== 4) err('bswap needs a 32-bit register');
        return code32 ? [0x0f, 0xc8 + ops[0].n] : [0x66, 0x0f, 0xc8 + ops[0].n];
      }
      default:
        return err(`unknown instruction '${mn}'`);
    }
  }

  encAlu(idx, ops, mn) {
    this.want(ops, 2, mn);
    const [a, b] = ops;
    if (!this.isMR(a)) err(`invalid destination for ${mn}`);
    const s = this.size2(a, b);
    const base = idx * 8;
    const e = new Enc(); e.size(s);
    if (b.k === 'i') {
      this.imm(b, s); // range check
      if (s === 1) {
        if (a.k === 'r' && a.n === 0) e.body.push(base + 4, ...le(b.val, 1));
        else { e.body.push(0x80); this.rm(e, idx, a); e.body.push(...le(b.val, 1)); }
      } else {
        const short = !b.undef && !b.reloc && fits8(b.val, s) && !(b.strict && b.size > 1);
        if (a.k === 'r' && a.n === 0 && !short) e.body.push(base + 5, ...le(b.val, s));
        else if (short) { e.body.push(0x83); this.rm(e, idx, a); e.body.push(b.val & 0xff); }
        else { e.body.push(0x81); this.rm(e, idx, a); e.body.push(...le(b.val, s)); }
      }
    } else if (b.k === 'r' && !(this.regsLoad && a.k === 'r')) {
      e.body.push(base + (s === 1 ? 0 : 1)); this.rm(e, b.n, a);
    } else if (a.k === 'r') {
      e.body.push(base + (s === 1 ? 2 : 3)); this.rm(e, a.n, b);
    } else err(`invalid operands for ${mn}`);
    return e.bytes();
  }

  encShift(idx, ops, mn) {
    this.want(ops, 2, mn);
    const [a, c] = ops;
    if (!this.isMR(a)) err(`invalid operand for ${mn}`);
    const s = a.size;
    if (!s) err('operand size not specified');
    const e = new Enc(); e.size(s);
    if (c.k === 'r') {
      if (c.name !== 'cl') err('shift count must be cl or an immediate');
      e.body.push(s === 1 ? 0xd2 : 0xd3); this.rm(e, idx, a);
    } else if (c.k === 'i' && !c.undef && c.val === 1) {
      e.body.push(s === 1 ? 0xd0 : 0xd1); this.rm(e, idx, a);
    } else {
      e.body.push(s === 1 ? 0xc0 : 0xc1); this.rm(e, idx, a); e.body.push(...this.imm(c, 1));
    }
    return e.bytes();
  }

  encUnary(idx, ops, mn) {
    this.want(ops, 1, mn);
    const o = ops[0];
    if (!this.isMR(o)) err(`invalid operand for ${mn}`);
    if (!o.size) err('operand size not specified');
    const e = new Enc(); e.size(o.size);
    e.body.push(o.size === 1 ? 0xf6 : 0xf7); this.rm(e, idx, o);
    return e.bytes();
  }

  encImul(ops) {
    const e = new Enc();
    if (ops.length === 1) return this.encUnary(5, ops, 'imul');
    let dst, src, imm;
    if (ops.length === 2) { dst = ops[0]; if (ops[1].k === 'i') { src = dst; imm = ops[1]; } else src = ops[1]; }
    else if (ops.length === 3) { [dst, src, imm] = ops; }
    else err("'imul' needs 1 to 3 operands");
    if (dst.k !== 'r' || dst.size === 1 || !this.isMR(src)) err('invalid operands for imul');
    if (src.size && src.size !== dst.size) err('operand sizes do not match');
    e.size(dst.size);
    if (!imm) { e.body.push(0x0f, 0xaf); this.rm(e, dst.n, src); return e.bytes(); }
    this.imm(imm, dst.size);
    if (!imm.undef && !imm.reloc && fits8(imm.val, dst.size) && !(imm.strict && imm.size > 1)) { e.body.push(0x6b); this.rm(e, dst.n, src); e.body.push(imm.val & 0xff); }
    else { e.body.push(0x69); this.rm(e, dst.n, src); e.body.push(...le(imm.val, dst.size)); }
    return e.bytes();
  }

  encTest(ops) {
    this.want(ops, 2, 'test');
    let [a, b] = ops;
    if (a.k === 'r' && b.k === 'm') [a, b] = [b, a];
    if (!this.isMR(a)) err('invalid operands for test');
    const s = this.size2(a, b);
    const e = new Enc(); e.size(s);
    if (b.k === 'i') {
      this.imm(b, s);
      if (a.k === 'r' && a.n === 0) e.body.push(s === 1 ? 0xa8 : 0xa9, ...le(b.val, s));
      else { e.body.push(s === 1 ? 0xf6 : 0xf7); this.rm(e, 0, a); e.body.push(...le(b.val, s)); }
    } else if (b.k === 'r') { e.body.push(s === 1 ? 0x84 : 0x85); this.rm(e, b.n, a); }
    else err('invalid operands for test');
    return e.bytes();
  }

  encMov(ops) {
    this.want(ops, 2, 'mov');
    const [a, b] = ops;
    const e = new Enc();
    if (a.k === 's') {
      if (a.n === 1) err('cannot load cs with mov');
      if (b.k === 'r' && b.size === 1) err('invalid operand size');
      if (b.k === 's' || b.k === 'i') err('invalid operands for mov');
      e.body.push(0x8e); this.rm(e, a.n, b); return e.bytes();
    }
    if (b.k === 's') {
      if (!this.isMR(a)) err('invalid operands for mov');
      if (a.k === 'r' && a.size === 1) err('invalid operand size');
      if (a.k === 'r') e.size(a.size);
      e.body.push(0x8c); this.rm(e, b.n, a); return e.bytes();
    }
    if (!this.isMR(a)) err('invalid destination for mov');
    if (b.k === 'i') {
      const s = a.size;
      if (!s) err('operand size not specified');
      this.imm(b, s);
      e.size(s);
      if (a.k === 'r') e.body.push((s === 1 ? 0xb0 : 0xb8) + a.n, ...le(b.val, s));
      else { e.body.push(s === 1 ? 0xc6 : 0xc7); this.rm(e, 0, a); e.body.push(...le(b.val, s)); }
      return e.bytes();
    }
    const s = this.size2(a, b);
    e.size(s);
    const direct = (m) => m.k === 'm' && !m.a32 && m.rm16 === undefined;
    const direct32 = (m) => m.k === 'm' && m.a32 && m.base === null && m.index === null;
    if (a.k === 'r' && a.n === 0 && (direct(b) || direct32(b))) {
      if (b.seg >= 0 && b.seg !== 3) e.seg = b.seg;
      e.mem = true; if (b.a32) e.a32 = true;
      e.body.push(s === 1 ? 0xa0 : 0xa1, ...le(b.disp.v, b.a32 ? 4 : 2)); return e.bytes();
    }
    if (b.k === 'r' && b.n === 0 && (direct(a) || direct32(a))) {
      if (a.seg >= 0 && a.seg !== 3) e.seg = a.seg;
      e.mem = true; if (a.a32) e.a32 = true;
      e.body.push(s === 1 ? 0xa2 : 0xa3, ...le(a.disp.v, a.a32 ? 4 : 2)); return e.bytes();
    }
    if (b.k === 'r' && !(this.regsLoad && a.k === 'r')) { e.body.push(s === 1 ? 0x88 : 0x89); this.rm(e, b.n, a); }
    else if (a.k === 'r') { e.body.push(s === 1 ? 0x8a : 0x8b); this.rm(e, a.n, b); }
    else err('invalid operands for mov');
    return e.bytes();
  }

  encPushPop(ops, push) {
    const mn = push ? 'push' : 'pop';
    this.want(ops, 1, mn);
    const o = ops[0];
    const e = new Enc();
    if (o.k === 'r') {
      if (o.size === 1) err('invalid operand size');
      e.size(o.size);
      e.body.push((push ? 0x50 : 0x58) + o.n); return e.bytes();
    }
    if (o.k === 's') {
      const codes = push ? [[0x06], [0x0e], [0x16], [0x1e], [0x0f, 0xa0], [0x0f, 0xa8]] : [[0x07], null, [0x17], [0x1f], [0x0f, 0xa1], [0x0f, 0xa9]];
      if (!codes[o.n]) err('cannot pop cs');
      e.body.push(...codes[o.n]); return e.bytes();
    }
    if (o.k === 'i') {
      if (!push) err('cannot pop an immediate');
      const s = o.size === 4 || (code32 && o.size !== 2) ? 4 : 2;
      e.size(s);
      this.imm(o, s);
      if (!o.undef && !o.reloc && fits8(o.val, s) && (this.nasm ? !(o.strict && o.size > 1) : !o.size)) { e.body.push(0x6a, o.val & 0xff); return e.bytes(); } // FASM: an explicit size forces the full immediate
      e.body.push(0x68, ...le(o.val, s)); return e.bytes();
    }
    if (o.k === 'm') {
      if (!o.size) err('operand size not specified');
      if (o.size === 1) err('invalid operand size');
      e.size(o.size);
      e.body.push(push ? 0xff : 0x8f); this.rm(e, push ? 6 : 0, o); return e.bytes();
    }
    return err(`invalid operand for ${mn}`);
  }

  branch(t, shortOp, nearOp, canShort) {
    if (t.k !== 'i') err('branch target expected');
    const pc = this.pc;
    if (canShort && !t.near) {
      const rel = t.val - (pc + 2);
      const fits = !t.undef && rel >= -128 && rel <= 127;
      if (t.short && !t.undef && !fits) err('relative jump out of range');
      if (fits || t.short) return [shortOp, rel & 0xff];
    }
    if (code32) return [...nearOp, ...le(t.val - (pc + nearOp.length + 4), 4)];
    const rel = (t.val - (pc + nearOp.length + 2)) & 0xffff;
    return [...nearOp, rel & 0xff, rel >> 8];
  }

  encJmpCall(ops, isJmp) {
    const mn = isJmp ? 'jmp' : 'call';
    this.want(ops, 1, mn);
    const o = ops[0];
    if (o.k === 'f') {
      if (o.off.reloc) err('the offset of a far jump cannot be a segment value');
      if (o.seg.reloc) { if (o.seg.reloc !== 1) err('invalid segment value'); this.wantReloc = true; }
      // `jmp dword sel:off` from 16-bit code (into 32-bit code) has a 32-bit offset and 66h; `word` from 32-bit code the reverse
      // (NASM's sizes. FASM's are the whole pointer's, as in memory: `dword sel:off` is 16:16, `pword sel:off` 16:32)
      let offSize = this.nasm && (o.size === 4 || o.size === 2) ? o.size : code32 ? 4 : 2;
      if (!this.nasm) {
        if (o.farLast || o.near || ![0, 4, 6].includes(o.size)) err(`FASM: '${mn} dword seg:offset' (16-bit offset) or '${mn} pword seg:offset' (32-bit offset)`);
        if (o.size) offSize = o.size - 2;
        if (offSize === 2 && !o.off.undef && (o.off.v > 0xffff || o.off.v < -0x8000)) err(`the offset doesn't fit into 16 bits: '${mn} pword seg:offset' has a 32-bit one`);
      }
      const p66 = offSize !== (code32 ? 4 : 2) ? [0x66] : [];
      return [...p66, isJmp ? 0xea : 0x9a, ...le(o.off.v, offSize), ...le(o.seg.v, 2)];
    }
    if (o.k === 'i') return this.branch(o, 0xeb, [isJmp ? 0xe9 : 0xe8], isJmp);
    if (o.k === 's') err('invalid operand');
    const e = new Enc();
    // The size of a far pointer in memory: NASM names its offset (word: 16:16, dword: 16:32), FASM all of it (dword: 16:16,
    // pword or fword: 16:32; also without `far`, dword only in 16-bit code). Without a size: an offset of the code's size.
    const fasmFar = !this.nasm && o.k === 'm' && !o.near && (o.size === 6 || (o.size === 4 && !code32));
    const far = o.far || fasmFar;
    if (far) {
      if (o.k !== 'm') err('a far jump or call needs a memory operand');
      if (this.nasm) e.size(o.size);
      else {
        if (o.farLast || (o.size === 2 && !o.labelSize)) err(`FASM: '${mn} far dword' (16-bit offset) or '${mn} far pword' (32-bit offset)`);
        e.size(o.size === 6 ? 4 : o.size === 4 ? 2 : 0);
      }
      e.body.push(0xff); this.rm(e, isJmp ? 5 : 3, o);
    } else {
      if ((o.k === 'r' && o.size === 1) || o.size === 6) err('invalid operand size');
      e.size(o.size);
      e.body.push(0xff); this.rm(e, isJmp ? 4 : 2, o);
    }
    return e.bytes();
  }

  encString(mn, ops) {
    const [byteOp, wordOp] = STRING_OPS[mn];
    let size = 0;
    let srcSeg = -1;
    for (const o of ops) {
      if (o.k === 'r' && o.n === 0 && (mn === 'stos' || mn === 'lods' || mn === 'scas')) size = size || o.size;
      if (o.size) size = o.size;
      if (o.k === 'm' && o.seg >= 0 && o.seg !== 0) srcSeg = o.seg;
    }
    if (mn === 'ins' || mn === 'outs') size = size || 0;
    if (!size) err(`operand size not specified for '${mn}' (use ${mn}b / ${mn}w)`);
    const e = new Enc();
    e.size(size);
    if (srcSeg >= 0 && srcSeg !== 3 && mn !== 'stos' && mn !== 'scas' && mn !== 'ins') e.seg = srcSeg;
    e.body.push(size === 1 ? byteOp : wordOp);
    return e.bytes();
  }
}

function symsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) { const w = b.get(k); if (!w || w.v !== v.v || w.big !== v.big) return false; }
  return true;
}

export function assemble(src, opts = {}) {
  return new Assembler().run(src, opts);
}
