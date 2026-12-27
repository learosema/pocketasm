// nasm.js - translates NASM lines into the assembler's internal (FASM-flavoured) dialect (NasmLines; macros are expanded
// before that, in macros.js), and whole NASM sources into FASM ones for the user (nasmToFasm).
//
// Supported NASM subset: bits 16, org, db/dw/dd/dq/dt, resb/resw/resd/resq/rest, times N db/dw/dd/nop, equ, %define,
// %assign, %macro/%endmacro (positional %1.., %%local labels), align/alignb, section/global/extern/cpu (ignored),
// %pragma pocketasm regs r,rm | rm,r (other pragmas are ignored, like nasm does), local .labels, C-like operator precedence (the expression evaluator switches precedence in NASM mode).

const IDENT = '[A-Za-z_.@?$][\\w.@$?#~]*';

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; } else if (c === "'" || c === '"') q = c; else if (c === ';') return s.slice(0, i);
  }
  return s;
}

/** Changes a line with `change`, but not what's in quotes. */
export const outsideText = (s, change) => s.split(/('(?:[^']|'')*'|"(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part : change(part))).join('');

const IGNORED = /^\s*(?:section|segment|global|extern|common|cpu|default|absolute|warning)\b/i;

export const PARAMETER = /%([1-9])\b/g, LOCAL = /%%([A-Za-z_.@?$][\w.@$?#~]*)/g; // in a macro: %1, %%label
const failAt = (line, msg) => { throw Object.assign(new Error(msg), { macroLine: line }); };

/**
 * `%macro name 1-3+ 5, 'x'` -> { name, min, max, rest (the last parameter takes the rest of the line), defaults (of the
 * optional ones), any (1-*: any number) }; null if the line is none.
 */
export function macroHeader(line) {
  const m = /^\s*%macro\s+(\S+)\s*(.*)$/i.exec(line);
  if (!m) return null;
  const n = /^(\d+)(?:-(\d+|\*))?(\+)?/.exec(m[2].trim()), any = n?.[2] === '*', min = n ? +n[1] : 0;
  const after = n ? m[2].trim().slice(n[0].length).replace(/^\.nolist\b/i, '').trim() : '';
  const defaults = after.split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/).map((x) => x.trim());
  return { name: m[1], min, max: any ? 9 : n?.[2] ? +n[2] : min, rest: any || !!n?.[3], defaults, any };
}

/** Translates lines one by one, in their order (it remembers constants and which %if branch it's in). */
export class NasmLines {
  constructor({ mz = false, fasm = false } = {}) {
    this.mz = mz;
    this.fasm = fasm; // for the user: only what FASM knows
    this.defines = new Map(); // %define / %assign name -> value text ('' for a flag)
    this.conds = []; // { on: this branch is assembled, done: a branch was taken, outer: the enclosing state }
  }

  get active() { return !this.conds.length || this.conds[this.conds.length - 1].on; }

  /** %ifdef / %ifndef / %if, %elif..., %else, %endif: true if `t` is one of them. */
  condition(t, no) {
    const c = /^%(ifdef|ifndef|if|elifdef|elifndef|elif|else|endif)\b\s*(.*)$/i.exec(t);
    if (!c) return false;
    const kind = c[1].toLowerCase(), arg = c[2].trim(), { conds } = this;
    const fail = (msg) => failAt(no, msg);
    const test = (k) => {
      if (k.endsWith('def')) { if (!new RegExp(`^${IDENT}$`).test(arg)) fail(`%${kind} needs a name`); return this.defines.has(arg) === !k.endsWith('ndef'); }
      return condValue(arg, this.defines, fail) !== 0;
    };
    if (kind.startsWith('if')) { const outer = this.active, on = outer && test(kind.slice(2)); conds.push({ on, done: on, outer }); return true; }
    const top = conds[conds.length - 1];
    if (!top) fail(`'%${kind}' without '%if'`);
    if (kind === 'endif') conds.pop();
    else if (kind === 'else') { top.on = top.outer && !top.done; top.done = true; }
    else { const on = top.outer && !top.done && test(kind.slice(4)); top.on = on; top.done ||= on; }
    return true;
  }

  /** After the last line. */
  end(no) { if (this.conds.length) failAt(no, "'%if' without '%endif'"); }

  /** A line for the assembler ('' if there's nothing to do); null: a macro's definition starts here. */
  line(raw, no) {
    const s = stripComment(raw), t = s.trim();
    if (this.condition(t, no) || !this.active) return '';
    return /^%macro\s+\S/i.test(t) ? null : this.translate(s, no);
  }

  /** A line that isn't %if... or %macro. */
  translate(s, no) {
    let t = s.trim(), m;
    if ((m = new RegExp(`^%(?:define|assign|xdefine)\\s+(${IDENT})(?:\\s+(.*))?$`, 'i').exec(t))) this.defines.set(m[1], (m[2] ?? '').trim());
    if ((m = new RegExp(`^%undef\\s+(${IDENT})\\s*$`, 'i').exec(t))) { this.defines.delete(m[1]); return ''; }
    if (new RegExp(`^%define\\s+${IDENT}\\s*$`, 'i').test(t)) return ''; // a flag for %ifdef

    // [bits 16] / [org 100h] style directives
    m = /^\[\s*(.*?)\s*\]$/.exec(t);
    if (m && /^(bits|org|section|segment|global|extern|cpu|default)\b/i.test(m[1])) { s = m[1]; t = s; }

    if ((m = /^%pragma\b\s*(.*)$/i.exec(t))) {
      const own = /^pocketasm\b\s*(.*)$/i.exec(m[1]);
      if (!own) return '';
      const r = /^regs\s+(r\s*,\s*rm|rm\s*,\s*r)$/i.exec(own[1]);
      if (!r) failAt(no, "%pragma pocketasm: 'regs r,rm' or 'regs rm,r' expected");
      return `pasm_regs ${r[1].replace(/\s/g, '').toLowerCase()}`;
    }

    // MZ (.exe, like NASM -f obj): `segment name [attributes]`; the combine type `stack` makes it the stack segment
    if (this.mz && (m = /^(?:segment|section)\s+([A-Za-z_.@?$][\w.@$?#~]*)(.*)$/i.exec(t))) return `segment ${m[1]}${/\bstack\b/i.test(m[2]) ? ' stack' : ''}`;
    if (IGNORED.test(s)) return '';
    if (/^bits\s+16\b/i.test(t)) return 'use16';
    if (/^bits\s+32\b/i.test(t)) return 'use32';

    if ((m = new RegExp(`^%define\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) return `${m[1]} equ ${m[2]}`;
    if ((m = new RegExp(`^%assign\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) return `${m[1]} = ${m[2]}`;
    if (/^%/.test(t)) return t; // unsupported preprocessor directive: reported by the assembler

    // name equ expr  ->  name = expr  (NASM's equ is a numeric constant)
    if ((m = new RegExp(`^(${IDENT})\\s*:?\\s+equ\\s+(.*)$`, 'i').exec(t))) return `${m[1]} = ${m[2]}`;

    // [label[:]] times N db/dw/dd ... (nested times and other instructions: the assembler repeats the statement itself)
    const nested = /\btimes\b.*\btimes\b/i.test(t), label = `^((?:${IDENT}\\s*:\\s*|${IDENT}\\s+(?=times\\b))?)times\\s+(.+?)\\s+`;
    if (!nested && (m = new RegExp(`${label}(db|dw|dd|dq|dt)\\b\\s*(.*)$`, 'i').exec(t))) return `${m[1]}${m[3]} ${m[2]} dup (${m[4]})`;
    if (!nested && (m = new RegExp(`${label}nop\\s*$`, 'i').exec(t))) return `${m[1]}db ${m[2]} dup (0x90)`;

    // align / alignb N[, db X | nop]: filled with nop / with zeros (the assembler's `align N, X`; FASM's has no fill byte)
    if ((m = new RegExp(`^(\\s*(?:${IDENT}\\s*:\\s*|${IDENT}\\s+)?)align(b?)\\s+([^,]+?)\\s*(?:,\\s*(?:(nop)|(?:db\\s+)?(.+?))\\s*)?$`, 'i').exec(s))) {
      const fill = m[4] ? '0x90' : m[5] ?? (m[2] ? '0' : '');
      if (!fill || m[4]) return `${m[1]}align ${m[3]}`;
      return this.fasm ? `${m[1]}db (-$) and (${m[3]}-1) dup (${fill})` : `${m[1]}align ${m[3]}, ${fill}`;
    }

    // resb/resw/resd/resq/rest -> rb/rw/rd/rq/rt
    return s.replace(new RegExp(`^(\\s*(?:${IDENT}\\s*:?\\s+)?)res([bwdqt])\\b`, 'i'), (_, pre, k) => `${pre}r${k.toLowerCase()}`);
  }
}

/**
 * NASM lines -> FASM lines for the user, one for each line: macros stay macros, their parameters get the names from the
 * %macro line's comment ("%macro setdac 4 ; index, r, g, b") or _p1, _p2, ...; %if lines, what they skip and %pragma
 * lines become comments.
 */
function toFasmLines(lines) {
  const out = [], nasm = new NasmLines({ fasm: true });
  let params = null; // inside a macro: its parameters' names
  lines.forEach((raw, idx) => {
    const s = stripComment(raw), t = s.trim();
    const asComment = () => out.push(t ? '; ' + t : ''); // (nasmToFasm adds the line's own comment)
    if (!params && (nasm.condition(t, idx + 1) || !nasm.active)) { asComment(); return; }
    if (/^%pragma\b/i.test(t)) { nasm.translate(s, idx + 1); asComment(); return; }
    if (params) {
      if (/^%endmacro\b/i.test(t)) { out.push('}'); params = null; return; }
      const brackets = /^\[\s*((?:bits|org|section|segment|global|extern|cpu|default)\b.*?)\s*\]$/i.exec(t);
      out.push(outsideText(brackets ? brackets[1] : s, (code) => code.replace(LOCAL, (_, n) => 'L_' + n).replace(PARAMETER, (_, n) => params[n - 1] || '_p' + n)));
      return;
    }
    const head = macroHeader(t);
    if (!head) { out.push(nasm.translate(s, idx + 1)); return; }
    // what's in the body: %%locals, the highest %1 ... %9, other words
    const locals = new Set(), words = new Set();
    let used = 0, j = idx + 1;
    for (; j < lines.length; j++) {
      const l = stripComment(lines[j]);
      if (/^\s*%endmacro\b/i.test(l)) break;
      for (const [, d] of l.matchAll(/%([1-9])\b/g)) used = Math.max(used, +d);
      for (const [, n] of l.matchAll(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g)) locals.add('L_' + n);
      for (const [w] of l.replace(/%%?[\w.@$?#~]+/g, ' ').matchAll(/[A-Za-z_.@?$][\w.@$?#~]*/g)) words.add(w.toLowerCase());
    }
    if (j >= lines.length) failAt(idx + 1, "'%macro' without '%endmacro'");
    const n = head.any ? Math.max(head.min, used) : head.max;
    params = Array.from({ length: n }, (_, i) => '_p' + (i + 1));
    // names from the comment, if it lists exactly n plain names that don't occur in the body otherwise
    const names = raw.slice(s.length).replace(/^;\s*/, '').split(',').map((x) => x.trim());
    if (names.length === n && names.every((x) => /^[A-Za-z_][\w]*$/.test(x) && !words.has(x.toLowerCase())) && new Set(names.map((x) => x.toLowerCase())).size === n) params = names;
    const declared = params.map((p, i) => p + (i >= head.min && head.defaults[i - head.min] ? '=' + head.defaults[i - head.min] : '') + (head.rest && !head.any && i === n - 1 ? '&' : ''));
    if (head.any || (head.rest && !n)) declared.push('_more&'); // (accepted, whatever it is)
    out.push(`macro ${head.name} ${declared.join(', ')} {` + (locals.size ? ` local ${[...locals].join(', ')}` : ''));
  });
  nasm.end(lines.length);
  return out;
}

/**
 * Value of a %if / %elif condition: numbers, %define'd names, ( ), unary - ! ~, * / % + - << >> < <= > >= == != & ^ |
 * && ||. Comparisons and logic give 1 or 0, like NASM.
 */
function condValue(text, defines, fail, depth = 0) {
  if (depth > 20) fail('%if: definitions nest too deep');
  const toks = text.match(/0x[0-9a-f]+|\$[0-9a-f]+|[0-9][0-9a-f]*[hbqod]?|[A-Za-z_.@?$][\w.@$?#~]*|<<|>>|<=|>=|==|!=|<>|&&|\|\||\S/gi) || [];
  let i = 0;
  const num = (w) => {
    let m;
    if ((m = /^0x([0-9a-f]+)$/i.exec(w)) || (m = /^\$([0-9a-f]+)$/i.exec(w)) || (m = /^([0-9][0-9a-f]*)h$/i.exec(w))) return parseInt(m[1], 16);
    if ((m = /^([01]+)b$/i.exec(w))) return parseInt(m[1], 2);
    if ((m = /^([0-7]+)[qo]$/i.exec(w))) return parseInt(m[1], 8);
    if (/^[0-9]+d?$/i.test(w)) return parseInt(w, 10);
    return null;
  };
  const prim = () => {
    const t = toks[i++];
    if (t === undefined) fail('%if: expression expected');
    if (t === '(') { const v = expr(0); if (toks[i++] !== ')') fail("%if: missing ')'"); return v; }
    if (t === '-') return -prim();
    if (t === '+') return prim();
    if (t === '!') return prim() ? 0 : 1;
    if (t === '~') return ~prim();
    const n = num(t);
    if (n !== null) return n;
    if (defines.has(t)) { const d = defines.get(t); return d === '' ? 0 : condValue(d, defines, fail, depth + 1); }
    return fail(`%if: '${t}' is not a number or a %define`);
  };
  const LEVELS = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!=', '<>', '<', '<=', '>', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
  const ap = (op, a, b) => {
    switch (op) {
      case '||': return a || b ? 1 : 0; case '&&': return a && b ? 1 : 0;
      case '|': return a | b; case '^': return a ^ b; case '&': return a & b;
      case '==': return a === b ? 1 : 0; case '!=': case '<>': return a !== b ? 1 : 0;
      case '<': return a < b ? 1 : 0; case '<=': return a <= b ? 1 : 0; case '>': return a > b ? 1 : 0; case '>=': return a >= b ? 1 : 0;
      case '<<': return a << b; case '>>': return a >> b;
      case '+': return a + b; case '-': return a - b; case '*': return a * b;
      case '/': if (!b) fail('%if: division by zero'); return Math.trunc(a / b);
      default: if (!b) fail('%if: division by zero'); return a % b;
    }
  };
  const expr = (lv) => {
    if (lv === LEVELS.length) return prim();
    let a = expr(lv + 1);
    while (LEVELS[lv].includes(toks[i])) { const op = toks[i++]; a = ap(op, a, expr(lv + 1)); }
    return a;
  };
  const v = expr(0);
  if (i < toks.length) fail(`%if: unexpected '${toks[i]}'`);
  return v;
}

/* ------------------------------------------------------------ expressions: NASM operators -> FASM */

// NASM's C-like operators and their precedence (low to high). FASM writes them as words and orders them differently
// (shl/shr bind tightest, + and - loosest), so converted expressions are fully parenthesized.
const BIN = [['|'], ['^'], ['&'], ['<<', '>>'], ['+', '-'], ['*', '/', '//', '%']];
const FASM_OP = { '|': 'or', '^': 'xor', '&': 'and', '<<': 'shl', '>>': 'shr', '%': 'mod', '//': '/', '+': '+', '-': '-', '*': '*', '/': '/' };
const NEEDS = /[&|^~%]|<<|>>/;

function tokenize(s) {
  const toks = [];
  const re = /\s+|'[^']*'|"[^"]*"|<<|>>|\/\/|[-+*\/%&|^~()]|[A-Za-z0-9_.$@?#]+|./g;
  for (const m of s.matchAll(re)) if (!/^\s+$/.test(m[0])) toks.push({ t: m[0], at: m.index, end: m.index + m[0].length });
  return toks;
}

/** Parses tokens[i..] as a NASM expression; returns { text (FASM), end (token index), converted } or null. */
function parseExpr(toks, i) {
  let converted = false;
  const tok = (k) => toks[k]?.t;
  const primary = () => {
    const t = tok(i);
    if (t === undefined) return null;
    if (t === '(') {
      i++;
      const e = level(0);
      if (e === null || tok(i) !== ')') return null;
      i++;
      return /^\(.*\)$/.test(e) && balanced(e.slice(1, -1)) ? e : `(${e})`; // no double parentheses
    }
    if (t === '-' || t === '+') { i++; const e = primary(); return e === null ? null : t + e; }
    if (t === '~') { i++; const e = primary(); converted = true; return e === null ? null : `(not ${e})`; }
    if (/^[A-Za-z0-9_.$@?#'"]/.test(t)) { i++; return t; }
    return null;
  };
  const level = (n) => {
    if (n === BIN.length) return primary();
    let left = level(n + 1);
    if (left === null) return null;
    while (BIN[n].includes(tok(i))) {
      const op = tok(i++);
      const right = level(n + 1);
      if (right === null) return null;
      if (FASM_OP[op] !== op) converted = true;
      left = `(${left} ${FASM_OP[op]} ${right})`;
    }
    return left;
  };
  const text = level(0);
  return text === null ? null : { text, end: i, converted };
}

const KEYWORDS = new Set(['strict', 'byte', 'word', 'dword', 'qword', 'short', 'near', 'far', 'ptr', 'dup']);
const OPERATOR_TOKENS = new Set(['|', '^', '&', '<<', '>>', '+', '-', '*', '/', '//', '%']);
const NOT_START = new Set([',', '[', ']', '{', '}', ':', '=']);

/** Converts NASM-only operators in the expressions of one (already translated) line; the rest stays as written. */
export function convertOperators(code) {
  if (!NEEDS.test(code.replace(/'[^']*'|"[^"]*"/g, ''))) return code;
  const toks = tokenize(code);
  const edits = []; // [from, to, text]
  let depth = 0;
  for (let i = 0; i < toks.length;) {
    const t = toks[i].t;
    if (t === '[') depth++;
    if (t === ']') depth--;
    // an operand expression starts here? (not inside a memory operand: FASM addressing stays as written; a word
    // followed by another operand word is a label, mnemonic or directive)
    const word = /^[A-Za-z_.$@?#][\w.$@?#]*$/.test(t);
    const nextIsOperand = i + 1 < toks.length && !OPERATOR_TOKENS.has(toks[i + 1].t) && toks[i + 1].t !== ',' && toks[i + 1].t !== ')';
    if (depth === 0 && !NOT_START.has(t) && !KEYWORDS.has(t.toLowerCase()) && !(word && nextIsOperand)) {
      const e = parseExpr(toks, i);
      if (e && e.end > i) {
        if (e.converted) {
          let text = e.text;
          if (/^\(.*\)$/.test(text) && balanced(text.slice(1, -1))) text = text.slice(1, -1); // the operand as a whole needs no parentheses
          edits.push([toks[i].at, toks[e.end - 1].end, text]);
        }
        i = e.end;
        continue;
      }
    }
    i++;
  }
  let res = code;
  for (const [from, to, text] of edits.reverse()) res = res.slice(0, from) + text + res.slice(to);
  return res;
}
const balanced = (s) => { let d = 0; for (const c of s) { if (c === '(') d++; else if (c === ')' && --d < 0) return false; } return d === 0; };

/**
 * NASM source text -> FASM source text (used to offer the built-in examples and snippets in both dialects, and when
 * the user switches the syntax). Comments stay on their lines; operators and macro parameters are converted.
 */
export function nasmToFasm(text) {
  const lines = text.replace(/\n$/, '').split('\n');
  const out = toFasmLines(lines).map((code, i) => {
    const raw = lines[i];
    const codePart = stripComment(raw);
    const comment = raw.slice(codePart.length);
    const conv = (code.startsWith(';') ? code : convertOperators(code)).replace(/\s+$/, '');
    if (!comment) return conv;
    if (!conv.trim()) return codePart + comment;                 // a comment-only line keeps its indentation
    return (conv.length < codePart.length ? conv.padEnd(codePart.length) : conv + ' ') + comment;
  });
  return out.join('\n') + (text.endsWith('\n') ? '\n' : '');
}
