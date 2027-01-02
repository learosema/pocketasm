// nasm.js - translates NASM lines into the assembler's internal (FASM-flavoured) dialect (NasmLines; macros are expanded
// before that, in macros.js), and whole NASM sources into FASM ones for the user (nasmToFasm).
//
// Supported NASM subset: bits 16, org, db/dw/dd/dq/dt, resb/resw/resd/resq/rest, times N db/dw/dd/nop, equ, %define and
// %xdefine (also with parameters), %assign, %rep, %macro/%endmacro (positional %1.., %%local labels), align/alignb,
// section/global/extern/cpu (ignored),
// %pragma pocketasm regs r,rm | rm,r (other pragmas are ignored, like nasm does), local .labels, C-like operator precedence (the expression evaluator switches precedence in NASM mode).

import { splitTop } from './macros.js';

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

const IGNORED = /^\s*(?:section|segment|global|extern|common|cpu|default|warning)\b/i;

// %+1: a condition code (jumps: j%+1), %-1 the opposite one
const CONDITION = /%(?:([-+])(\d+)|\{([-+])(\d+)\})/g, CODES = 'a ae b be c e g ge l le o p s z'.split(' ');
const OPPOSITE = new Map([...CODES.flatMap((c) => [[c, 'n' + c], ['n' + c, c]]), ['pe', 'po'], ['po', 'pe']]);
// in a macro: %1 or %{1}, %{2:4} (a list), %0 (how many), %%label
const PARAMETER = /%(\d+)|%\{(-?\d+)(?::(-?\d+))?\}/g, LOCAL = /%%([A-Za-z_.@?$][\w.@$?#~]*)/g;
/**
 * A line of a macro with its parameters and new names for its local labels put in; frame: { args, locals, unique }. The names
 * start with .. so that they don't end the reach of the .labels around the macro (in FASM's syntax too).
 */
export const fillNasm = (text, { args, locals, unique }, no) => outsideText(text, (code) => code
  .replace(CONDITION, (all, sign, n, sign2, n2) => {
    const c = (args[(n ?? n2) - 1] ?? '').trim().toLowerCase(), minus = (sign ?? sign2) === '-';
    if (!OPPOSITE.has(c) && (minus || !/^e?cxz$/.test(c))) failAt(no, `${all}: '${c}' is no condition code (like z or nc)`);
    return minus ? OPPOSITE.get(c) : c;
  })
  .replace(LOCAL, (_, n) => { if (!locals.has(n)) locals.set(n, unique('..' + n)); return locals.get(n); })
  .replace(PARAMETER, (_, n, from, to) => {
    if (n) return +n ? args[n - 1] ?? '' : args.length;
    const at = (x) => (x < 0 ? args.length + +x : x - 1), a = at(from), b = to === undefined ? a : at(to);
    return Array.from({ length: Math.abs(b - a) + 1 }, (_x, k) => args[a < b ? a + k : a - k] ?? '').join(',');
  }));
const failAt = (line, msg) => { throw Object.assign(new Error(msg), { macroLine: line }); };

/**
 * `%macro name 1-3+ 5, 'x'` -> { name, min, max, rest (the last parameter takes the rest of the line), defaults (of the
 * optional ones), any (1-*: any number), nocase (%imacro), recursive (%rmacro: it can use itself) }; null if the line is none.
 */
export function macroHeader(line) {
  const m = /^\s*%(i?)(r?)macro\s+(\S+)\s*(.*)$/i.exec(line)?.slice(1);
  if (!m) return null;
  const nocase = !!m.shift(), recursive = !!m.shift();
  m.unshift('');
  const n = /^(\d+)(?:-(\d+|\*))?(\+)?/.exec(m[2].trim()), any = n?.[2] === '*', min = n ? +n[1] : 0;
  const after = n ? m[2].trim().slice(n[0].length).replace(/^\.nolist\b/i, '').trim() : '';
  const defaults = after ? splitText(after).map((x) => x.trim()) : [];
  return { name: m[1], min, max: any ? Infinity : n?.[2] ? +n[2] : min, rest: !!n?.[3], defaults, any, nocase, recursive };
}

/** `%elifnidn a, b` -> { word: '%elifnidn', start (an %if...), not, kind: 'idn', arg: 'a, b' }; null if the line is no condition. */
function parseCondition(t) {
  const m = /^%(?:(el)?if(n(?=def|macro|idn|num|id\b|str|empty|ctx|\b))?(def|macro|idni|idn|num|id|str|empty|ctx)?|else|endif)(?![\w.])\s*(.*)$/i.exec(t);
  return m && { word: /^%\w+/.exec(t)[0].toLowerCase(), start: /^%if/i.test(t), not: !!m[2], kind: (m[3] ?? '').toLowerCase(), arg: m[4].trim() };
}
/** Splits at commas outside quotes. */
const splitText = (s) => s.split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/);

/** Whether `name` means the macro (%imacro: in upper or lower case). */
export const sameName = (m, name) => m.name === name || (m.nocase && m.name.toLowerCase() === name.toLowerCase());
/** Whether a macro (or a macroHeader) takes n parameters; whether there's a number that both take. */
export const takes = ({ min, max, rest }, n) => n >= min && (n <= max || rest);
const overlap = (a, b) => a.min <= (b.rest ? Infinity : b.max) && b.min <= (a.rest ? Infinity : a.max);

// %define name(a, b) value: no space before the bracket
const FUNCTION = new RegExp(`^\\s*%(x?)define\\s+(${IDENT})\\((.*)$`, 'i');
const WORDS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[\w.@$?]+|[^\w.@$?'"]+|['"]/g;

/** The parameters in brackets that start at text[at], or after spaces there: { args, end }; null: no bracket, args null: it isn't closed. */
function callArgs(text, at) {
  while (/\s/.test(text[at] ?? '')) at++;
  if (text[at] !== '(') return null;
  const args = [];
  let cur = '', depth = 0, braces = 0, q = null;
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === q) q = null; } else if (c === "'" || c === '"') q = c;
    else if (c === '{') braces++;
    else if (c === '}') braces--;
    else if (braces > 0) { /* {a, b} is one parameter */ } else if (c === '(') depth++;
    else if (c === ')' && depth-- === 0) { args.push(cur); return { args: args.map((a) => a.trim().replace(/^\{([^{}]*)\}/, '$1').trim()), end: i + 1 }; }
    else if (c === ',' && depth === 0) { args.push(cur); cur = ''; continue; }
    cur += c;
  }
  return { args: null, end: text.length };
}

// incbin "name"[, start[, length]] -> file "name"[:start][, length]
const included = (s) => s.replace(new RegExp(`^(\\s*(?:${IDENT}\\s*:?\\s+)?(?:times\\s+.+?\\s+)?)incbin\\s+('[^']*'|"[^"]*")\\s*(.*)$`, 'i'), (_, pre, name, rest) => {
  const [start, length] = rest.trim().startsWith(',') ? splitTop(rest.trim().slice(1)).map((x) => x.trim()) : [];
  return `${pre}file ${name}${start ? `:${start}` : ''}${length ? `, ${length}` : ''}`;
});
// resb/resw/resd/resq/rest -> rb/rw/rd/rq/rt
const reserve = (s) => s.replace(new RegExp(`^(\\s*(?:${IDENT}\\s*:?\\s+)?(?:times\\s+.+?\\s+)?)res([bwdqt])\\b`, 'i'), (_, pre, k) => `${pre}r${k.toLowerCase()}`);

/** Translates lines one by one, in their order (it remembers constants and which %if branch it's in). */
export class NasmLines {
  /** macros(name): the macros of that name (for %ifmacro). */
  constructor({ mz = false, fasm = false, macros = () => [] } = {}) {
    this.mz = mz;
    this.macros = macros;
    this.fasm = fasm; // for the user: only what FASM knows
    this.defines = new Map(); // %define / %assign name -> value text ('' for a flag)
    this.texts = new Map(); // the ones of %define only: they're replaced in the source (%assign makes a constant)
    this.functions = new Map(); // %define name(a, b): name -> [{ params, body }], the newest first
    this.nocase = new Map(); // %idefine, %iassign: the name in lower case -> the name
    this.contexts = []; // %push: { name, id }, the innermost last
    this.pushed = 0; // how many there were
    this.no = 0; // the line it's at, for errors
    this.constants = new Map(); // name equ number (for %if)
    this.lookup = { has: (n) => this.defines.has(this.known(n)) || this.constants.has(n), get: (n) => this.defines.get(this.known(n)) ?? this.constants.get(n) };
    this.conds = []; // { on: this branch is assembled, done: a branch was taken, outer: the enclosing state }
  }

  get active() { return !this.conds.length || this.conds[this.conds.length - 1].on; }

  /** A constant's name as it was defined, if upper and lower case don't matter for it. */
  known(name) { return this.nocase.size ? this.nocase.get(name.toLowerCase()) ?? name : name; }

  /** %idefine, %ixdefine, %iassign -> the one without the i, which knows then that case doesn't matter. */
  plain(s) {
    const m = new RegExp(`^(\\s*%)(i?)(x?define|assign|undef|defstr|deftok|strlen|substr|strcat)(\\s+)(${IDENT})(.*)$`, 'i').exec(s);
    if (!m || !this.active) return s;
    if (m[2]) this.nocase.set(m[5].toLowerCase(), this.known(m[5]));
    return m[1] + m[3] + m[4] + this.known(m[5]) + m[6];
  }

  /** A line without its comment, with %$name (a name of the innermost %push), %$$name (of the one around it) as plain names. */
  prepare(raw, no) {
    const s = stripComment(raw);
    return this.plain(outsideText(s, (code) => code.replace(/%(\$+)([A-Za-z_.@?][\w.@$?#~]*)/g, (all, levels, name) => {
      const context = this.contexts.at(-levels.length);
      if (!context && this.active) failAt(no, `'${all}' needs ${levels.length === 1 ? 'a' : levels.length + ' open'} '%push'`);
      return context ? `..@${context.id}.${name}` : all;
    })));
  }

  /** %push name, %pop name, %repl name: true if `t` is one. */
  context(t, no) {
    const m = /^%(push|pop|repl)\b\s*(.*)$/i.exec(t);
    if (!m) return false;
    const word = m[1].toLowerCase(), name = m[2].trim(), top = this.contexts.at(-1);
    if (word === 'push') { this.contexts.push({ name, id: ++this.pushed }); return true; }
    if (!top) failAt(no, `'%${word}' without '%push'`);
    if (word === 'repl') top.name = name;
    else {
      if (name && name.toLowerCase() !== top.name.toLowerCase()) failAt(no, `'%pop ${name}', but the last one is '%push${top.name && ' ' + top.name}'`);
      this.contexts.pop();
    }
    return true;
  }

  /** %strlen, %substr, %strcat, %defstr, %deftok -> the %assign or %define with the result; other lines stay. */
  textFunction(s, no) {
    const m = new RegExp(`^(\\s*)%(strlen|substr|strcat|defstr|deftok)\\s+(${IDENT})\\s*(.*)$`, 'i').exec(s);
    if (!m) return s;
    const [, space, w, name, rest] = m, word = w.toLowerCase(), text = this.expand(rest).trim();
    const define = (value) => `${space}%define ${name} ${value}`, quote = (x) => `'${x.replaceAll("'", "''")}'`;
    if (word === 'defstr') return define(quote(outsideText(text, (code) => code.replace(/\s+/g, ' '))));
    const parts = word === 'strcat' ? splitTop(text) : [text];
    const texts = parts.map((x) => {
      const q = /^\s*('(?:[^']|'')*'|"(?:[^"]|"")*")/.exec(x);
      if (!q) failAt(no, `'%${word}' needs a text in quotes`);
      return { value: q[1].slice(1, -1).replaceAll(q[1][0].repeat(2), q[1][0]), after: x.slice(q[0].length) };
    });
    const [{ value, after }] = texts;
    if (word === 'strcat') return define(quote(texts.map((x) => x.value).join('')));
    if (word === 'deftok') return define(value);
    if (word === 'strlen') return `${space}%assign ${name} ${[...value].length}`;
    const number = (x) => this.number(x, (msg) => failAt(no, msg.replace(/^%if/, '%substr')));
    const [from, count] = splitTop(after.replace(/^\s*,/, '')).map((x) => x.trim()), chars = [...value];
    if (!from) failAt(no, "'%substr' needs a position: %substr name 'text' 2, 1");
    const start = Math.max(0, number(from) - 1), n = count ? number(count) : 1; // (a negative count: up to that place from the end)
    return define(quote(chars.slice(start, n < 0 ? Math.max(start, chars.length + n + 1) : start + n).join('')));
  }

  /** The constants of `map` in `text` replaced by their values, and the ones in those; a name isn't replaced in its own value. */
  expand(text, map = this.defines, within = []) {
    if (!map.size && !this.functions.size && !this.nocase.size) return text;
    const words = new RegExp(WORDS);
    let out = '';
    for (let m; (m = words.exec(text));) {
      const w = this.known(m[0]), call = !within.includes(w) && !map.has(w) && this.functions.has(w) ? this.call(w, text, words.lastIndex, within) : null;
      if (call) { out += this.expand(call.text, map, [...within, call.key]); words.lastIndex = call.end; } else out += map.has(w) && !within.includes(w) ? this.expand(map.get(w), map, [...within, w]) : w;
    }
    return out;
  }

  /** name(1, 2) with its brackets at text[at]: { text: the value with the parameters put in, end, key (for `within`) }; null if it's only the name. */
  call(name, text, at, within) {
    const found = callArgs(text, at);
    if (!found || (!this.active && !found.args)) return null;
    const { args, end } = found, all = this.functions.get(name);
    if (!args) failAt(this.no, `'${name}(' without ')'`);
    const f = all.find(({ params }) => params.length === args.length || (!params.length && args.length === 1 && !args[0])); // (name() is none or an empty one)
    if (!f) {
      if (!this.active) return null;
      const counts = all.map(({ params }) => params.length).sort((a, b) => a - b).join(' or ');
      failAt(this.no, `'${name}' takes ${counts} parameter${counts === '1' ? '' : 's'}, not ${args.length}`);
    }
    const key = `${name}(${f.params.length}`; // (one with another number of parameters can be in its value)
    if (within.includes(key)) return null;
    const values = new Map(f.params.map((p, i) => [p, args[i]]));
    return { text: outsideText(f.body, (code) => code.replace(/[\w.@$?]+/g, (w) => values.get(w) ?? w)), end, key };
  }

  /** For FASM, which has no %define with parameters: their values where they're used; other constants stay. */
  calls(s) {
    const [, head, rest] = /^(\s*%(?:(?:x?define|assign)\s+[^\s(]+(?=\s)|rep\b))?(.*)$/i.exec(s);
    if ((!this.functions.size && !this.nocase.size) || /^\s*%/.test(rest)) return s;
    const text = this.expand(rest, new Map());
    return text === rest ? s : (head ?? '') + this.join(text);
  }

  /** %define name(a, b) value: true if `t` is one. */
  defineFunction(t, no) {
    const m = FUNCTION.exec(t);
    if (!m) return false;
    const [, now, name, rest] = m, close = rest.indexOf(')'), list = rest.slice(0, close).trim();
    if (close < 0) failAt(no, `'${name}(' without ')'`);
    if (this.defines.has(name)) failAt(no, `'${name}' is defined both with and without parameters`);
    const params = list ? list.split(',').map((p) => p.trim()) : [], bad = params.find((p) => p && !/^[A-Za-z_.@?$][\w.@$?]*$/.test(p));
    if (bad) failAt(no, `'${bad}' can't be the name of a parameter`);
    let body = rest.slice(close + 1).trim();
    if (now) body = this.expand(body, this.defines, params);
    this.functions.set(name, [{ params, body }, ...(this.functions.get(name) ?? []).filter((f) => f.params.length !== params.length)]);
    return true;
  }

  /** a %+ b -> ab, with the constants (%assign's too) replaced first. */
  join(text, no = this.no) {
    this.no = no;
    if (!/%\+/.test(text) || !/%\+/.test(text.replace(/'[^']*'|"[^"]*"/g, ''))) return text;
    if (FUNCTION.test(text)) return text; // (where it's used)
    const [, head, rest] = /^(\s*%(?:x?define|assign)\s+\S+)?(.*)$/i.exec(stripComment(text));
    if (/^\s*%define/i.test(head ?? '')) return text; // (where it's used)
    return (head ?? '') + outsideText(this.expand(outsideText(rest, (code) => code.replace(/%\+(?!\d)/g, '\x01')), new Map([...this.defines].filter(([, v]) => v))), (code) => (/^\s*\x01\s*$/.test(code) ? ' ' : code.replace(/%\+(?!\d)/g, '\x01').replace(/\s*\x01\s*/g, ''))); // (\x01: %+, whatever is replaced after it)
  }

  /** The number `text` gives. Constants go in as text, so with `%define N 1+1`, N*2 is 1+1*2; one without a value counts as 0. */
  number(text, fail) { return condValue(this.expand(text, new Map([...this.texts].filter(([, v]) => v))), this.lookup, fail); }

  /** Whether the condition of %if<n><kind> holds. */
  test({ word, not, kind, arg }, no) {
    const fail = (msg) => failAt(no, msg);
    let on;
    if (kind === '') on = this.number(arg, fail) !== 0;
    else if (kind === 'def') { if (!new RegExp(`^${IDENT}$`).test(arg)) fail(`${word} needs a name`); on = this.defines.has(this.known(arg)) || this.functions.has(this.known(arg)); }
    else if (kind === 'ctx') on = arg.split(/[\s,]+/).some((n) => n && n.toLowerCase() === this.contexts.at(-1)?.name.toLowerCase());
    else if (kind === 'macro') {
      const h = macroHeader(`%macro ${arg}`);
      if (!h) fail(`${word} needs a name`);
      on = this.macros(h.name).some((m) => sameName(m, h.name) && (!/\s/.test(arg) || overlap(h, m)));
    } else {
      const text = this.expand(arg).trim();
      if (kind === 'idn' || kind === 'idni') {
        // (like nasm: spaces between words count as one, those around operators don't, but one before the comma does)
        const plain = (x) => x.split(/('[^']*'|"[^"]*")/).map((part, i) => (i % 2 ? `"${part.slice(1, -1)}"` : part.replace(/\s+/g, ' ').replace(/(?<=[^\w.@$?#~ ]) | (?=[^\w.@$?#~ ])/g, ''))).join('');
        const sides = splitText(text).map((x, i) => plain(x.trim()) + (i === 0 && /\s$/.test(x) ? ' ' : ''));
        if (sides.length !== 2) fail(`${word} needs two texts: ${word} a, b`);
        on = kind === 'idn' ? sides[0] === sides[1] : sides[0].toLowerCase() === sides[1].toLowerCase();
      } else if (kind === 'num') on = /^[-+\s]*(?:0x[0-9a-f_]+|\$?[0-9][0-9a-z_]*)(?![\w.])/i.test(text); // (these three look at the first word)
      else if (kind === 'id') on = new RegExp(`^${IDENT}`).test(text);
      else if (kind === 'str') on = /^(?:'[^']*'|"[^"]*")/.test(text);
      else on = text === ''; // empty
    }
    return on !== not;
  }

  /** %if..., %elif..., %else, %endif: true if `t` is one of them. */
  condition(t, no) {
    const c = parseCondition(t);
    if (!c) return false;
    const { conds } = this;
    if (c.start) { const outer = this.active, on = outer && this.test(c, no); conds.push({ on, done: on, outer }); return true; }
    const top = conds[conds.length - 1];
    if (!top) failAt(no, `'${c.word}' without '%if'`);
    if (c.word === '%endif') conds.pop();
    else if (c.word === '%else') { top.on = top.outer && !top.done; top.done = true; }
    else { const on = top.outer && !top.done && this.test(c, no); top.on = on; top.done ||= on; }
    return true;
  }

  /** After the last line. */
  end(no) { if (this.conds.length) failAt(no, "'%if' without '%endif'"); }

  /** Goes through the %rep block at lines[i] only for what it does to constants and conditions; returns the line after it. */
  repeat(lines, i, budget = { left: 20000 }) {
    let end = i + 1;
    for (let inner = 0; end < lines.length; end++) if (/^\s*%rep\b/i.test(lines[end])) inner++; else if (/^\s*%endrep\b/i.test(lines[end]) && --inner < 0) break;
    const open = this.conds.length;
    let left = false;
    try {
      for (let n = this.repCount(/^\s*%rep\b(.*)$/i.exec(stripComment(lines[i]))[1], i + 1); n > 0 && !left; n--) {
        for (let k = i + 1; k < end && !left; k++) {
          if (--budget.left < 0) return end + 1;
          if (this.active && /^\s*%rep\b/i.test(lines[k])) k = this.repeat(lines, k, budget) - 1;
          else if (this.active && /^\s*%exitrep\b/i.test(lines[k])) left = true;
          else this.line(lines[k], k + 1);
        }
        this.conds.length = open;
      }
    } catch (e) { if (!e.macroLine) throw e; } // (the assembler reports it)
    this.conds.length = open;
    return end + 1;
  }

  /** How often `%rep text` repeats: numbers and constants, no labels. */
  repCount(text, no) {
    const arg = splitText(text)[0].replace(/\.nolist\b/i, '').trim();
    if (!arg) failAt(no, "'%rep' needs a number");
    return Math.max(0, this.number(arg, (msg) => failAt(no, msg.replace(/^%if/, '%rep'))));
  }

  /** A line for the assembler ('' if there's nothing to do); null: a macro's definition or a %rep starts here. */
  line(raw, no) {
    const s = this.prepare(raw, no), t = s.trim();
    this.no = no;
    if (this.condition(t, no) || !this.active) return '';
    if (/^%(?:i?r?macro\s+\S|rep\b)/i.test(t)) return null;
    return /^%/.test(t) ? this.join(this.expand(this.translate(s, no), this.texts)) : this.translate(this.join(this.expand(s, this.texts)), no);
  }

  /** A line that isn't %if... or %macro. */
  translate(s, no) {
    if (this.context(s.trim(), no)) return '';
    s = this.textFunction(s, no);
    let t = s.trim(), m, assigned; // (the value of %assign, with the constants as they were before it)
    this.no = no;
    if (this.defineFunction(t, no)) return '';
    if ((m = new RegExp(`^%(?:define|assign|xdefine)\\s+(${IDENT})(?:\\s+(.*))?$`, 'i').exec(t))) {
      if (this.functions.has(m[1])) failAt(no, `'${m[1]}' is defined both with and without parameters`);
      let value = (m[2] ?? '').trim();
      // %assign takes the value now (`%assign i i+1`); one that needs the assembler (a label) stays as it is
      if (/^%assign/i.test(t)) try { value = String(this.number(value, (msg) => { throw new Error(msg); })); } catch { value = value === m[1] || new RegExp(`(?<![\\w.@$])${m[1].replace(/[.$?]/g, '\\$&')}(?![\\w.@$])`).test(value) ? '0' : value; }
      if (/^%xdefine/i.test(t)) value = this.expand(value); // (its value now, not where it's used)
      if (/^%assign/i.test(t)) assigned = this.fasm ? m[2] : this.expand(m[2] ?? '', this.texts);
      this.defines.set(m[1], value);
      if (/^%x?define/i.test(t)) this.texts.set(m[1], value); else this.texts.delete(m[1]);
    }
    if ((m = new RegExp(`^%undef\\s+(${IDENT})\\s*$`, 'i').exec(t))) { for (const map of [this.defines, this.texts, this.functions]) map.delete(m[1]); return ''; }
    if (new RegExp(`^%x?define\\s+${IDENT}\\s*$`, 'i').test(t)) return ''; // a flag for %ifdef

    // [bits 16] / [org 100h] style directives
    m = /^\[\s*(.*?)\s*\]$/.exec(t);
    if (m && /^(bits|org|section|segment|absolute|global|extern|cpu|default)\b/i.test(m[1])) { s = m[1]; t = s; }

    if ((m = /^%pragma\b\s*(.*)$/i.exec(t))) {
      const own = /^pocketasm\b\s*(.*)$/i.exec(m[1]);
      if (!own) return '';
      const r = /^regs\s+(r\s*,\s*rm|rm\s*,\s*r)$/i.exec(own[1]);
      if (!r) failAt(no, "%pragma pocketasm: 'regs r,rm' or 'regs rm,r' expected");
      return `pasm_regs ${r[1].replace(/\s/g, '').toLowerCase()}`;
    }

    // MZ (.exe, like NASM -f obj): `segment name [attributes]`; the combine type `stack` makes it the stack segment
    if (this.mz && (m = /^(?:segment|section)\s+([A-Za-z_.@?$][\w.@$?#~]*)(.*)$/i.exec(t))) return `segment ${m[1]}${/\bstack\b/i.test(m[2]) ? ' stack' : ''}`;
    if (/^(?:section|segment)\b/i.test(t)) return 'pasm_section'; // (it ends `absolute`)
    if (IGNORED.test(s)) return '';
    if (/^bits\s+16\b/i.test(t)) return 'use16';
    if (/^bits\s+32\b/i.test(t)) return 'use32';

    if ((m = new RegExp(`^%x?define\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) return this.fasm ? `${m[1]} equ ${/^%x/i.test(t) ? this.defines.get(m[1]) : m[2]}` : ''; // (%xdefine: its value now)
    if ((m = new RegExp(`^%assign\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) return `${m[1]} = ${assigned}`;
    if ((m = /^%(error|fatal|warning)\b\s*(.*)$/i.exec(t))) { if (/^w/i.test(m[1])) return ''; failAt(no, m[2].replace(/^(['"])(.*)\1$/, '$2') || `%${m[1]}`); }
    if (/^%/.test(t)) return t; // unsupported preprocessor directive: reported by the assembler

    // name equ expr  ->  name = expr  (NASM's equ is a numeric constant)
    if ((m = new RegExp(`^(${IDENT})\\s*:?\\s+equ\\s+(.*)$`, 'i').exec(t))) {
      try { this.constants.set(m[1], String(this.number(m[2], (msg) => { throw new Error(msg); }))); } catch { /* it needs the assembler: %if can't use it */ }
      return `${m[1]} = ${m[2]}`;
    }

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

    // label istruc name (the colon is optional); at member, data
    if ((m = new RegExp(`^(${IDENT})\\s+(istruc\\s.*)$`, 'i').exec(t))) return `${m[1]}: ${m[2]}`;
    if ((m = new RegExp(`^((?:${IDENT}\\s*:\\s*)?at\\s+[^,]+,)(.+)$`, 'i').exec(t))) return m[1] + this.translate(m[2], no);

    return this.fasm ? included(reserve(s)) : reserve(s);
  }
}

/**
 * A NASM condition inside a macro as a FASM one (its parameters' names are in already); null if FASM has nothing like it.
 * FASM decides it while assembling, and takes & and | from left to right.
 */
function toFasmCondition({ word, start, not, kind, arg }) {
  if (word === '%endif') return 'end if';
  if (word === '%else') return 'else';
  let test = null;
  const hidden = arg.replace(/'[^']*'|"[^"]*"/g, (q) => '_'.repeat(q.length));
  if (kind === '') {
    if (/<<|>>|\^|~|%|!(?!=)|(?<!&)&(?!&)|(?<!\|)\|(?!\|)/.test(hidden) || (/&&/.test(hidden) && /\|\|/.test(hidden))) return null;
    test = outsideText(arg, (code) => code.replace(/&&/g, '&').replace(/\|\|/g, '|').replace(/==/g, '=').replace(/!=/g, '<>'));
  } else if (kind === 'idn' || kind === 'idni') { const [a, b] = splitText(arg); if (b !== undefined) test = `${a.trim()} eq ${b.trim()}`; } else if (kind === 'str') test = `${arg} eqtype ''`;
  else if (kind === 'empty') test = `${arg} eq`;
  return test === null ? null : `${start ? 'if' : 'else if'} ${not ? `~ (${test})` : test}`;
}

/**
 * FASM has one macro for a name: NASM macros of one name with different numbers of parameters get a name each (name_1,
 * name_2_4). headers: the ones that aren't skipped, [{ ...macroHeader, i: its line }].
 * Returns { header(i): the name for the %macro in line i or undefined, use(code, i, nasm): the line with it }.
 */
function macroNames(lines, headers) {
  const all = new Map(), byLine = new Map(), taken = new Set(lines.join('\n').toLowerCase().match(/[\w.@$?#~]+/g));
  const range = ({ min, max, rest }) => min + (rest || max === Infinity ? '_more' : max > min ? `_${max}` : '');
  for (const h of headers) { const key = h.name.toLowerCase(); all.set(key, [{ ...h }, ...(all.get(key) ?? [])]); }
  for (const [key, list] of all) {
    if (new Set(list.map(range)).size === 1) { all.delete(key); continue; }
    let end = '';
    while (list.some((h) => taken.has(`${key}_${range(h)}${end}`))) end += '_';
    for (const h of list) byLine.set(h.i, h.as = `${h.name}_${range(h)}${end}`);
  }
  const use = new RegExp(`^(\\s*(?:${IDENT}\\s*:\\s*)?)(${IDENT})(?![\\w.@$?#~])(.*)$`);
  return {
    header: (i) => byLine.get(i),
    of: (h, i) => all.get(h.name.toLowerCase())?.find((x) => x.i < i && range(x) === range(h))?.as ?? h.name, // (for %unmacro)
    use(code, i, nasm) {
      const m = all.size ? use.exec(code) : null, list = m && all.get(m[2].toLowerCase());
      if (!list) return code;
      const text = nasm.expand(m[3], nasm.texts).trim(), n = text ? splitTop(text).length : 0;
      const h = list.find((x) => x.i < i && takes(x, n)) ?? list.find((x) => takes(x, n)); // (a macro can use a later one)
      return h ? m[1] + h.as + m[3] : code;
    },
  };
}

/**
 * NASM's structures for FASM, which has no names for these: `virtual at 0` for struc (a line can become two), zeros up to
 * the member for istruc; `absolute` is a virtual too. Returns { line(code, join): the change for one converted line after the
 * other (join: FASM's # in macros), end: what's missing after the last one }.
 */
function structuresToFasm() {
  let struc = '', inst = '', absolute = null;
  const line = (code, join) => {
    const m = new RegExp(`^(\\s*(?:${IDENT}\\s*:\\s*)?)(struc|endstruc|istruc|at|iend|absolute|pasm_section)(?![\\w.@$?#~:])\\s*(.*)$`, 'i').exec(code);
    if (!m) return code;
    const [, pre, word, rest] = m, size = (name) => `${name}${join}_size`, fill = (to) => `${pre}times ${to}-($-_istruc) db 0`;
    switch (word.toLowerCase()) {
      case 'struc': { const [name, offset] = splitTop(rest).map((x) => x.trim()); struc = name; return `${pre}virtual at ${offset ?? 0}\n${name}:`; }
      case 'endstruc': return struc ? `${pre}${size(struc)} = $-$$\nend virtual${absolute === null ? '' : `\nend virtual\nvirtual at ${absolute}`}` : code; // (nasm: back to the start of `absolute`)
      case 'absolute': { const before = absolute === null ? '' : 'end virtual\n'; absolute = rest.trim(); return `${before}${pre}virtual at ${absolute}`; }
      case 'pasm_section': { const open = absolute !== null; absolute = null; return open ? 'end virtual' : ''; }
      case 'istruc': inst = rest.trim(); return `${pre}_istruc = $`;
      case 'at': {
        const [member] = splitTop(rest), data = rest.slice(member.length + 1).trim();
        return inst ? fill(`${member.trim()[0] === '.' ? inst : ''}${member.trim()}-${inst}`) + (data ? `\n${/^\s*/.exec(pre)[0]}${data}` : '') : code;
      }
      default: return inst ? fill(size(inst)) : code;
    }
  };
  return { line, end: () => (absolute === null ? [] : ['end virtual']) };
}

/** The line of the %end<word> that belongs to the %<word> in line i (or the number of lines). */
function blockEnd(lines, i, word) {
  const start = new RegExp(`^\\s*%${word === 'rep' ? '' : 'i?r?'}${word}\\b`, 'i'), stop = new RegExp(`^\\s*%end${word}\\b`, 'i');
  let end = i + 1;
  for (let inner = 0; end < lines.length; end++) if (start.test(lines[end])) inner++; else if (stop.test(lines[end]) && --inner < 0) break;
  return end;
}
const USE = new RegExp(`^(\\s*)(?:(${IDENT})\\s*:\\s*)?(${IDENT})(?![\\w.@$?#~])\\s*(.*)$`);

/**
 * The macros and %rep blocks that FASM can't express, by the number of their first line: what's left of NASM's own signs
 * after converting them (%0, %rotate, %-1, contexts, ...), macros that use themselves, and what uses one of these.
 */
function hardBlocks(lines) {
  const hard = new Set(), names = new Set(), blocks = [], heads = lines.map((l) => macroHeader(stripComment(l))).filter(Boolean);
  // names that a line uses with other parameters than the macro takes (then it's the instruction), in other letters (%imacro), or
  // with a {group} where the rest of the line goes
  const others = new Set();
  if (heads.length) for (const l of lines) {
    const u = USE.exec(stripComment(l)), all = u ? heads.filter((h) => h.name.toLowerCase() === u[3].toLowerCase()) : [];
    if (all.length && !(!(/\{/.test(u[4]) && all.some((h) => h.rest)) && all.some((h) => h.name === u[3]) && all.some((h) => takes(h, u[4].trim() ? splitTop(u[4]).length : 0)))) others.add(u[3].toLowerCase());
  }
  lines.forEach((raw, i) => {
    const head = macroHeader(stripComment(raw)), rep = !head && /^\s*%rep\b/i.test(raw);
    if (!head && !rep) return;
    const end = blockEnd(lines, i, head ? 'macro' : 'rep');
    if (end >= lines.length) return;
    if (rep && lines.slice(i + 1, end).some((l) => macroHeader(stripComment(l)))) hard.add(i);
    const uses = new Set(lines.slice(i + 1, end).map((l) => USE.exec(stripComment(l))?.[3].toLowerCase()).filter(Boolean));
    let own = !!head?.recursive || (head && others.has(head.name.toLowerCase())) || (head && lines.slice(i + 1, end).some((l) => macroHeader(stripComment(l)) || /^\s*%(?:el)?ifn?idni\b/i.test(l)));
    if (head && !own) {
      try {
        own = toFasmLines(lines.slice(i, end + 1), [], new Set()).some((l) => /^\s*%/.test(l) || /%(?:[-+]?\d|[{%$+])/.test(l.replace(/'[^']*'|"[^"]*"/g, '')));
      } catch (e) { if (!e.macroLine) throw e; } // (the assembler reports it)
    }
    blocks.push({ i, uses, name: head?.name.toLowerCase() });
    if (own) { hard.add(i); names.add(head.name.toLowerCase()); }
  });
  for (let more = true; more;) {
    more = false;
    for (const { i, uses, name } of blocks) if (!hard.has(i) && [...uses].some((u) => u !== name && names.has(u))) { hard.add(i); if (name) names.add(name); more = true; }
  }
  return hard;
}

/**
 * NASM's macros that FASM can't express, written out where they're used: what a use makes, as NASM lines without macros.
 * nasm: the state of the lines so far (constants, conditions); emit(line, no): for each line it makes.
 */
class WrittenOut {
  constructor(nasm, emit) { this.nasm = nasm; this.emit = emit; this.macros = new Map(); this.left = 20000; this.depth = 0; }

  define(head, body, hard) {
    this.remove(head);
    this.macros.get(head.name.toLowerCase()).unshift({ ...head, body, hard });
  }

  /** The macro with exactly these numbers of parameters goes; returns it. */
  remove({ name, min, max, rest }) {
    const key = name.toLowerCase(), all = this.macros.get(key) ?? [], gone = all.find((m) => sameName(m, name) && m.min === min && m.max === max && m.rest === rest);
    this.macros.set(key, all.filter((m) => m !== gone));
    return gone;
  }

  /** The macro a line uses, if it's one of the hard ones: { macro, args, space, label }. */
  use(line, inside = new Set()) {
    const m = USE.exec(line), all = m && this.macros.get(m[3].toLowerCase());
    if (!all?.length) return null;
    const { nasm } = this, args = splitTop(nasm.join(nasm.expand(m[4], nasm.texts))).map((a) => a.trim()), n = args.length === 1 && !args[0] ? args.pop() ?? 0 : args.length;
    const macro = all.find((x) => sameName(x, m[3]) && takes(x, +n));
    if (!macro?.hard || inside.has(macro)) return null; // (in itself, it's the instruction of that name)
    const plain = (a) => (/^\{.*\}$/.test(a) ? a.slice(1, -1).trim() : a), { min, max, rest, defaults } = macro;
    if (rest && max && args.length >= max) {
      const tail = args.splice(max - 1);
      args.push(plain(tail[0]) !== tail[0] ? tail[0] : `{${tail.join(', ')}}`);
    }
    const given = args.map(plain);
    for (let i = given.length; i - min < defaults.length; i++) given.push(defaults[i - min]);
    return { macro, args: given, space: m[1], label: m[2] };
  }

  /** Writes out what `use` found. */
  write({ macro, args, space, label }, no, inside = new Set()) {
    if (label) this.emit(`${space}${label}:`, no);
    const id = ++this.nasm.pushed; // (%%name: like nasm's own names for them, which don't end the reach of .labels)
    if (++this.depth > 200) failAt(no, 'macro nesting too deep');
    const left = this.run(macro.body, no, { args, locals: new Map(), unique: (n) => `..@${id}.${n.replace(/^\.\./, '')}` }, macro.recursive ? inside : new Set([...inside, macro]));
    this.depth--;
    return left;
  }

  /** Writes out some lines; frame: the use of the macro they're from. True if %exitrep ended them early. */
  run(lines, no, frame = null, inside = new Set()) {
    const { nasm } = this;
    for (let i = 0; i < lines.length; i++) {
      if (--this.left < 0) failAt(no, 'macros that FASM can\'t express make more than 20000 lines');
      const text = stripComment(lines[i]), s = nasm.prepare(frame ? fillNasm(text, frame, no) : text, no), t = s.trim();
      nasm.no = no;
      if (nasm.condition(t, no) || !nasm.active || !t) continue;
      const word = /^%(\w+)\b\s*(.*)$/.exec(t), head = macroHeader(s);
      if (head) { const end = blockEnd(lines, i, 'macro'); this.define(head, lines.slice(i + 1, end), true); i = end; continue; } // (its %1 is its own, not this macro's)
      switch (word?.[1].toLowerCase()) {
        case 'rep': {
          const end = blockEnd(lines, i, 'rep'), open = nasm.conds.length;
          for (let n = nasm.repCount(word[2], no); n > 0; n--) {
            const left = this.run(lines.slice(i + 1, end), no, frame, inside);
            nasm.conds.length = open;
            if (left) break;
          }
          i = end;
          continue;
        }
        case 'exitrep': return true;
        case 'rotate': {
          const { args } = frame ?? failAt(no, "'%rotate' outside of a macro"), n = args.length && nasm.number(word[2], (msg) => failAt(no, msg)) % args.length;
          args.push(...args.splice(0, n < 0 ? n + args.length : n));
          continue;
        }
        case 'unmacro': case 'unimacro': if (this.remove(macroHeader(`%macro ${word[2]}`))?.hard) continue; break;
        case 'pragma': nasm.translate(s, no); continue;
        default: if (word && nasm.defineFunction(t, no)) continue;
      }
      const joined = word ? s : nasm.join(nasm.calls(s)), use = word ? null : this.use(joined, inside);
      if (use) { if (this.write(use, no, inside)) return true; } else this.emit(joined, no);
    }
    return false;
  }
}

/**
 * NASM lines -> FASM lines for the user, one for each line (two for some of struc and istruc): macros stay macros, their parameters get the names from the
 * %macro line's comment ("%macro setdac 4 ; index, r, g, b") or _p1, _p2, ...; %if lines, what they skip and %pragma
 * lines become comments. %if in a macro or in %rep can change with every use: it becomes FASM's `if`, and %rep `repeat`.
 * Macros that FASM can't express become comments, and so does each use, followed by the lines it makes (hard: hardBlocks()).
 */
function toFasmLines(lines, known = null, hard = hardBlocks(lines)) {
  const out = [], headers = [], nasm = new NasmLines({ fasm: true, macros: (name) => written.macros.get(name.toLowerCase()) ?? [] }), names = macroNames(lines, known ?? []), structures = structuresToFasm();
  const groups = (s) => (/^\s*%|%\{/.test(s) ? s : outsideText(s, (code) => code.replace(/\{/g, '<').replace(/\}/g, '>'))); // {a, b}
  let params = null, loops = 0; // inside a macro: its parameters' names; inside %rep at the top: how deep
  let made = []; // the lines that a use of a hard macro makes
  const written = new WrittenOut(nasm, (s, no) => made.push(structures.line(groups(nasm.translate(names.use(s, no - 1, nasm), no)), '')));
  const commented = { to: -1, after: null }; // a hard macro or %rep up to that line, and what it makes
  const madeBy = (write) => { made = []; write(); return made.filter((l) => l.trim()).map((l) => '\n' + l).join(''); };
  lines.forEach((raw, idx) => {
    if (idx <= commented.to) {
      const text = stripComment(raw).trim();
      out.push((text && '; ' + text) + (idx === commented.to && commented.after ? madeBy(commented.after) : ''));
      return;
    }
    let s = params || loops ? nasm.plain(stripComment(raw)) : nasm.prepare(raw, idx + 1), t = s.trim(); // (contexts in a macro: when it's used)
    const asComment = () => out.push(t ? '; ' + t : ''); // (nasmToFasm adds the line's own comment)
    if (!params && !loops && (nasm.condition(t, idx + 1) || !nasm.active)) { asComment(); return; }
    if (!params && !loops && nasm.defineFunction(t, idx + 1)) { asComment(); return; }
    nasm.no = idx + 1;
    if (!params && !loops) {
      const head = macroHeader(t), rep = !head && /^%rep\b/i.test(t);
      if (head) written.define(head, lines.slice(idx + 1, blockEnd(lines, idx, 'macro')), hard.has(idx));
      if ((head || rep) && hard.has(idx)) {
        commented.to = blockEnd(lines, idx, head ? 'macro' : 'rep');
        commented.after = rep ? () => written.run(lines.slice(idx, commented.to + 1), idx + 1) : null;
        asComment();
        return;
      }
      const use = /^%/.test(t) ? null : written.use(nasm.calls(s));
      if (use) { out.push('; ' + t + madeBy(() => written.write(use, idx + 1))); return; }
    }
    s = names.use(nasm.calls(s), idx, nasm);
    t = s.trim();
    const loop = /^%(rep|endrep|exitrep)\b\s*(.*)$/i.exec(t)?.slice(1);
    if (loop && !params) {
      if (/^rep$/i.test(loop[0]) && loops++ === 0) nasm.repeat(lines, idx); // (what it does to the constants, for the lines after it)
      else if (/^endrep$/i.test(loop[0])) loops--;
    }
    if (/^%pragma\b/i.test(t)) { nasm.translate(s, idx + 1); asComment(); return; }
    if (params || loops || loop) {
      if (/^%endmacro\b/i.test(t)) { out.push('}'); params = null; return; }
      const brackets = /^\[\s*((?:bits|org|section|segment|absolute|global|extern|cpu|default)\b.*?)\s*\]$/i.exec(t);
      const named = outsideText(brackets ? brackets[1] : params ? included(reserve(s)) : s, (code) => code.replace(LOCAL, (_, n) => '..' + n)
        // (a parameter next to a word needs FASM's # between them; there's nothing for %0 and lists)
        .replace(PARAMETER, (all, n, from, to, at) => {
          const k = n ?? from, word = /[\w.@$?]/;
          if (!(k > 0) || to !== undefined) return all;
          return (word.test(code[at - 1] ?? '') ? '#' : '') + (params?.[k - 1] || '_p' + k) + (word.test(code[at + all.length] ?? '') || /^%[\d{]/.test(code.slice(at + all.length)) ? '#' : '');
        })
        .replace(/\s*%\+(?!\d)\s*/g, params ? '#' : '$&').replace(/##/g, '#')
        .replace(/^(\s*)%(rep|endrep|exitrep)\b/i, (_, space, w) => space + { rep: 'repeat', endrep: 'end repeat', exitrep: 'break' }[w.toLowerCase()])
        .replace(new RegExp(`^(\\s*)%assign\\s+(${IDENT})\\s+`, 'i'), '$1$2 = '));
      const condition = parseCondition(named.trim()), fasm = condition && toFasmCondition(condition);
      out.push(fasm ? /^\s*/.exec(named)[0] + fasm : params || /^\s*%/.test(named) ? named : /\S/.test(named) ? new NasmLines({ fasm: true }).translate(named, idx + 1) : '');
      out.push(structures.line(groups(out.pop()), params ? '#' : ''));
      return;
    }
    const remove = /^%uni?macro\s+(\S+)/i.exec(t);
    if (remove && written.remove(macroHeader(`%macro ${t.replace(/^%\w+\s+/, '')}`))?.hard) { asComment(); return; }
    if (remove) { out.push(`purge ${names.of(macroHeader(`%macro ${t.replace(/^%\w+\s+/, '')}`), idx)}`); return; }
    const head = macroHeader(t);
    if (!head) { out.push(structures.line(groups(nasm.translate(s, idx + 1)), '')); return; }
    headers.push({ ...head, i: idx });
    // what's in the body: %%locals, the highest %1 ... %9, other words
    const locals = new Set(), words = new Set();
    let used = 0, j = idx + 1;
    for (; j < lines.length; j++) {
      const l = stripComment(lines[j]);
      if (/^\s*%endmacro\b/i.test(l)) break;
      for (const [, d] of l.matchAll(/%\{?([1-9]\d*)\b/g)) used = Math.max(used, +d);
      for (const [, n] of l.matchAll(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g)) locals.add('..' + n);
      for (const [w] of l.replace(/%%?[\w.@$?#~]+/g, ' ').matchAll(/[A-Za-z_.@?$][\w.@$?#~]*/g)) words.add(w.toLowerCase());
    }
    if (j >= lines.length) failAt(idx + 1, "'%macro' without '%endmacro'");
    const n = head.any ? Math.max(head.min, used) : head.max;
    params = Array.from({ length: n }, (_, i) => '_p' + (i + 1));
    // names from the comment, if it lists exactly n plain names that don't occur in the body otherwise
    const given = raw.slice(stripComment(raw).length).replace(/^;\s*/, '').split(',').map((x) => x.trim());
    if (given.length === n && given.every((x) => /^[A-Za-z_][\w]*$/.test(x) && !words.has(x.toLowerCase())) && new Set(given.map((x) => x.toLowerCase())).size === n) params = given;
    const declared = params.map((p, i) => p + (i >= head.min && head.defaults[i - head.min] ? '=' + head.defaults[i - head.min] : '') + (head.rest && !head.any && i === n - 1 ? '&' : ''));
    if (head.any || (head.rest && !n)) declared.push('_more&'); // (accepted, whatever it is)
    out.push(`macro ${names.header(idx) ?? head.name} ${declared.join(', ')} {` + (locals.size ? ` local ${[...locals].join(', ')}` : ''));
  });
  nasm.end(lines.length);
  return known || new Set(headers.map((h) => h.name.toLowerCase())).size === headers.length ? [...out, ...structures.end()] : toFasmLines(lines, headers, hard); // (again, with names)
}

/**
 * Value of a %if / %elif condition: numbers, %define'd names, ( ), unary - ! ~, * / % + - << >> < <= > >= == != & ^ |
 * && ||. Comparisons and logic give 1 or 0, like NASM.
 */
function condValue(text, defines, fail, depth = 0) {
  if (depth > 20) fail('%if: definitions nest too deep');
  const toks = text.match(/'[^']*'|"[^"]*"|0[xh][0-9a-f_]+|0[by][01_]+|0[oqd][0-9_]+|\$[0-9a-f_]+|[0-9][0-9a-f_]*[hbqod]?|[A-Za-z_.@?$][\w.@$?#~]*|<<|>>|<=|>=|==|!=|<>|&&|\|\||\^\^|\/\/|\S/gi) || [];
  let i = 0;
  const num = (w) => {
    let m;
    w = w.replace(/_/g, (u, at) => (/^[$0-9]/.test(w) && at ? '' : u));
    if ((m = /^0b([01]+)$/i.exec(w)) || (m = /^0y([01]+)$/i.exec(w))) return parseInt(m[1], 2);
    if ((m = /^0[oq]([0-7]+)$/i.exec(w))) return parseInt(m[1], 8);
    if ((m = /^0d([0-9]+)$/i.exec(w))) return parseInt(m[1], 10);
    if ((m = /^0[xh]([0-9a-f]+)$/i.exec(w)) || (m = /^\$([0-9a-f]+)$/i.exec(w)) || (m = /^([0-9][0-9a-f]*)h$/i.exec(w))) return parseInt(m[1], 16);
    if ((m = /^([01]+)b$/i.exec(w))) return parseInt(m[1], 2);
    if ((m = /^([0-7]+)[qo]$/i.exec(w))) return parseInt(m[1], 8);
    if (/^[0-9]+d?$/i.test(w)) return parseInt(w, 10);
    return null;
  };
  const prim = () => {
    const t = toks[i++];
    if (t === undefined) fail('%if: expression expected');
    if (/^['"]./.test(t)) return [...t.slice(1, -1)].reduceRight((v, c) => v * 256 + c.charCodeAt(0), 0);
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
  const LEVELS = [['||'], ['^^'], ['&&'], ['|'], ['^'], ['&'], ['==', '=', '!=', '<>', '<', '<=', '>', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '//', '%']];
  const ap = (op, a, b) => {
    switch (op) {
      case '||': return a || b ? 1 : 0; case '&&': return a && b ? 1 : 0; case '^^': return !a !== !b ? 1 : 0;
      case '|': return a | b; case '^': return a ^ b; case '&': return a & b;
      case '==': case '=': return a === b ? 1 : 0; case '!=': case '<>': return a !== b ? 1 : 0;
      case '<': return a < b ? 1 : 0; case '<=': return a <= b ? 1 : 0; case '>': return a > b ? 1 : 0; case '>=': return a >= b ? 1 : 0;
      case '<<': return a << b; case '>>': return a >> b;
      case '+': return a + b; case '-': return a - b; case '*': return a * b;
      case '/': case '//': if (!b) fail('%if: division by zero'); return Math.trunc(a / b);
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

const KEYWORDS = new Set(['strict', 'byte', 'word', 'dword', 'pword', 'fword', 'qword', 'short', 'near', 'far', 'ptr', 'dup']);
const OPERATOR_TOKENS = new Set(['|', '^', '&', '<<', '>>', '+', '-', '*', '/', '//', '%']);
const NOT_START = new Set([',', '[', ']', '{', '}', ':', '=']);

// `jmp`/`call` through memory with a size: `jmp dword far [x]`, `call far word [es:di]`, `jmp dword [x]`
const JUMP_SIZE = /^([^'";]*\b(?:jmp|call)\s+)(?:(far)\s+(d?word)|(d?word)\s+(far)|(dword))(\s*(?:[c-gs]s\s*:\s*)?\[)/i;
const DIRECT_SIZE = /^([^'";]*\b(?:jmp|call)\s+)(?:far\s+)?(d?word)(?:\s+far)?(\s+[^'";:[\]]+:)/i; // `jmp dword 08h:start32`
/** NASM's size of a far pointer names the offset, FASM's all of it; FASM takes a dword without `far` for a far pointer, too. */
const jumpSize = (code) => code.replace(JUMP_SIZE, (_, jump, f1, s1, s2, f2, near, mem) =>
  jump + (near ? 'near dword' : (s1 ?? s2).toLowerCase() === 'word' ? 'far dword' : 'far pword') + mem)
  .replace(DIRECT_SIZE, (_, jump, size, to) => jump + (size.toLowerCase() === 'word' ? 'dword' : 'pword') + to);

/** Converts NASM-only operators in the expressions of one (already translated) line, and the sizes of far jumps; the rest stays as written. */
export function convertOperators(line) {
  const code = jumpSize(line);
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
    const raw = lines[i] ?? ''; // (`absolute` can need a line after the last one)
    const codePart = stripComment(raw);
    const comment = raw.slice(codePart.length);
    const operators = (c) => (/^;|^\s*(?:else\s+)?if\b/.test(c) ? c : convertOperators(c));
    if (/^;.*\n/.test(code)) { // a use of a macro that FASM can't express, and what it makes
      const [use, ...made] = code.split('\n');
      return [use + (comment && ' ' + comment), ...made.map((c) => operators(c).trimEnd())].join('\n');
    }
    const conv = (/^;|^\s*(?:else\s+)?if\b/.test(code) ? code : code.split('\n').map(convertOperators).join('\n')).replace(/\s+$/, '');
    if (!comment) return conv;
    if (!conv.trim()) return codePart + comment;                 // a comment-only line keeps its indentation
    return (conv.length < codePart.length ? conv.padEnd(codePart.length) : conv + ' ') + comment;
  });
  return out.join('\n') + (text.endsWith('\n') ? '\n' : '');
}
