// macros.js - expands macros and text constants, for both syntaxes, before the assembler reads the lines.
//
// A macro's body is kept as it's written. Each use puts the parameters and new names for the local labels in, and the
// result goes through the same steps as any other line: so a macro can use and define macros and constants.
// NASM: %macro name 2 ... %endmacro, %1 ... %9, %%label. Its lines are translated (nasm.js) after that.
// FASM: macro name a, b* , c=5, rest& { ... }, local label.
// Repeated blocks work the same way: NASM's %rep, FASM's rept, irp and irps (repeat and while: asm.js, while assembling).

import { NasmLines, macroHeader, outsideText, PARAMETER, LOCAL } from './nasm.js';

const IDENT = '[A-Za-z_.@][\\w.@$]*';

/** Splits at `sep`, but not inside quotes or brackets. */
export function splitTop(s, sep = ',') {
  const out = [];
  let depth = 0, q = null, cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) { if (s[i + 1] === q) cur += s[++i]; else q = null; }
      continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

export function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) { if (s[i + 1] === q) i++; else q = null; } }
    else if (c === "'" || c === '"') q = c;
    else if (c === ';') return s.slice(0, i);
  }
  return s;
}

const fail = (line, msg) => { throw Object.assign(new Error(msg), { macroLine: line }); };

/* ------------------------------------------------------------------ the two syntaxes */

/*
 * A syntax: define(lines, i, unique) -> what starts at lines[i]: a macro { name, macro, next (the line after it) } or a
 * repeated block { count, round(k) -> its lines [{ text, no }] the k-th time (from 0), next, label (in front of it) };
 * macro: { min, max (parameters), rest (the last one takes the rest of the line), params, body: [text] }
 * use(macro, args, unique) -> the body's lines for one use
 * line(text, no) -> the line for the assembler, with the text constants replaced; null where a macro's definition or a
 * repeated block starts;
 * end(no): after the last line; state() / reset(state): the open conditions, for leaving a block early
 */

const nasmSyntax = (options) => {
  const translate = new NasmLines(options);
  return {
    define(lines, i) {
      const rep = /^\s*%rep\b(.*)$/i.exec(stripComment(lines[i].text)), word = rep ? 'rep' : 'macro';
      const start = new RegExp(`^\\s*%${word}\\b`, 'i'), stop = new RegExp(`^\\s*%end${word}\\b`, 'i');
      let end = i + 1;
      for (let inner = 0; end < lines.length; end++) { // (a macro can define macros)
        if (start.test(lines[end].text)) inner++;
        else if (stop.test(lines[end].text) && --inner < 0) break;
      }
      if (end >= lines.length) fail(lines[i].no, `'%${word}' without '%end${word}'`);
      if (rep) { const body = lines.slice(i + 1, end); return { count: translate.repCount(rep[1], lines[i].no), round: () => body, next: end + 1 }; }
      const head = macroHeader(stripComment(lines[i].text));
      return { name: head.name, macro: { ...head, body: lines.slice(i + 1, end).map((l) => stripComment(l.text)).filter((l) => l.trim()) }, next: end + 1 };
    },
    use({ body, defaults, min }, args, unique) {
      const locals = new Map();
      const local = (_, n) => { if (!locals.has(n)) locals.set(n, unique('L_' + n)); return locals.get(n); };
      return body.map((l) => outsideText(l, (code) => code.replace(LOCAL, local)))
        .map((l) => outsideText(l, (code) => code.replace(PARAMETER, (_, d) => args[d - 1] || defaults[d - 1 - min] || '')));
    },
    line(text, no) { const s = translate.line(text, no); return s && translate.expand(s, translate.texts); },
    end: (no) => translate.end(no),
    state: () => translate.conds.length,
    reset(n) { translate.conds.length = n; },
  };
};

const FASM_BLOCK = new RegExp(`^\\s*(?:(?:(${IDENT})\\s*:\\s*)?(rept|irps?)\\b(?!\\s*:)|macro\\s+(${IDENT}))\\s*`, 'i');
const hideQuoted = (s) => s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (q) => '_'.repeat(q.length));
/** Splits at commas; `<a, b>` is one part, without the < >. */
const splitGroups = (s) => {
  const out = [];
  for (const part of splitTop(s)) {
    const open = out.at(-1);
    if (open?.startsWith('<') && !/>\s*$/.test(hideQuoted(open))) out[out.length - 1] += ',' + part; else out.push(part.trim());
  }
  return out.map((p) => (/^<.*>$/.test(p) ? p.slice(1, -1).trim() : p));
};
/** The symbols of a text, for irps: names, numbers, text in quotes, other characters one by one. */
const symbolsOf = (s) => s.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s+\-*/=<>()[\]{}:,|&~#`\\'"]+|\S/g) ?? [];
/** name, name* (required), name=default; & (the rest of the line, commas included) */
const fasmParameter = (p) => {
  const rest = p.endsWith('&'), [name, ...d] = p.replace(/\s*&$/, '').split('=');
  return { name: name.replace(/\*\s*$/, '').trim(), def: d.join('=').trim(), required: /\*\s*$/.test(name), rest };
};

/** What starts at lines[i] and has its body in { }: { header (the text before it), body: [{ text, no }], next }. */
function fasmBlock(lines, i, what) {
  const { no } = lines[i], first = stripComment(lines[i].text), brace = (s) => /(?<!\\)\{/.exec(hideQuoted(s))?.index ?? -1;
  let at = brace(first), j = i, cur = first;
  const header = at < 0 ? first : first.slice(0, at);
  if (at < 0) {
    do cur = stripComment(lines[++j]?.text ?? ''); while (j < lines.length && !cur.trim());
    if (!cur.trim().startsWith('{')) fail(no, `${what} is missing '{'`);
    at = brace(cur);
  }
  cur = cur.slice(at + 1);
  // the body goes to the matching brace; \{ and \} are for a block inside of it
  const body = [];
  for (let depth = 1; ;) {
    const hidden = hideQuoted(cur);
    let end = -1;
    for (let k = 0; k < cur.length && end < 0; k++) {
      if (hidden[k] === '\\') { while (hidden[k + 1] === '\\') k++; k++; } else if (hidden[k] === '{') depth++; else if (hidden[k] === '}' && --depth === 0) end = k;
    }
    const text = end < 0 ? cur : cur.slice(0, end);
    if (text.trim()) body.push({ text, no: lines[j].no });
    if (end >= 0) return { header, body, next: j + 1 };
    if (++j >= lines.length) fail(no, `${what} is missing '}'`);
    cur = stripComment(lines[j].text);
  }
}

/** The body's lines with `names` (name -> text) and new names for its local labels put in; a \ protects a word once. */
function fillFasm(body, names, unique) {
  const lines = [];
  for (const l of body) {
    const local = /^\s*local\s+(.*)$/i.exec(l.text);
    if (local) for (const n of local[1].split(',')) names.set(n.trim(), unique(n.trim())); else lines.push(l);
  }
  const word = new RegExp(`\\\\+(?:${IDENT}|\\S)|${IDENT}`, 'g');
  return lines.map(({ text, no }) => ({ text: outsideText(text, (code) => code.replace(word, (w) => (w[0] === '\\' ? w.slice(1) : names.get(w) ?? w))), no }));
}

/** FASM's text constants: name equ value, restore name. A value is taken as it is at that line (`x equ x+1` adds up). */
const fasmConstants = () => {
  const all = new Map(); // name -> its values, the last one counts
  const equ = new RegExp(`^\\s*(${IDENT})\\s+equ\\b\\s*(.*)$`, 'i');
  const expand = (s) => (all.size ? outsideText(s, (code) => code.replace(/[\w.@$]+/g, (w) => all.get(w)?.at(-1) ?? w)) : s);
  return (s) => {
    const c = equ.exec(s), restore = new RegExp(`^\\s*restore\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*)\\s*$`, 'i').exec(s);
    if (c) { const value = expand(c[2].trim()); if (all.has(c[1])) all.get(c[1]).push(value); else all.set(c[1], [value]); return ''; }
    if (restore) { for (const n of restore[1].split(',')) { const values = all.get(n.trim()); if (values?.pop() !== undefined && !values.length) all.delete(n.trim()); } return ''; }
    return expand(s);
  };
};

const fasmSyntax = (evaluate, constants = fasmConstants()) => ({
  define(lines, i, unique) {
    const [start, label, loop, name] = FASM_BLOCK.exec(stripComment(lines[i].text)), { no } = lines[i];
    const { header, body, next } = fasmBlock(lines, i, name ? `macro '${name}'` : `'${loop.toLowerCase()}'`), rest = header.slice(start.length).trim();
    if (name) {
      const params = splitTop(rest).map((p) => p.trim()).filter(Boolean).map(fasmParameter);
      if (params.slice(0, -1).some((p) => p.rest)) fail(no, "only a macro's last parameter can take the rest of the line (&)");
      return { name, macro: { min: 0, max: params.length, rest: !!params.at(-1)?.rest, params, body }, next };
    }
    const block = (count, names) => ({ count, round: (k) => fillFasm(body, new Map(names(k)), unique), next, label });
    if (loop.toLowerCase() === 'rept') { // rept count name:start, ...
      const m = new RegExp(`^(.*?)(?:\\s+(${IDENT}\\s*(?:[:,].*)?))?$`).exec(constants(rest)), number = (text) => evaluate(text, no, 'rept');
      const counters = m[2] ? splitTop(m[2]).map((c) => { const [n, ...from] = c.split(':'); return [n.trim(), from.length ? number(from.join(':')) : 1]; }) : [];
      const count = number(m[1]);
      if (!Number.isInteger(count) || count < 0) fail(no, `rept: ${m[1].trim()} is no number of repetitions`);
      return block(count, (k) => counters.map(([n, from]) => [n, String(from + k)]));
    }
    const [first, ...list] = splitTop(rest), p = fasmParameter(first.trim());
    if (!new RegExp(`^${IDENT}$`).test(p.name) || !list.length) fail(no, `${loop.toLowerCase()} needs a name and a list: ${loop.toLowerCase()} x, ${loop.length === 3 ? '1, 2, 3' : '1 2 3'}`);
    const values = loop.length === 3 ? splitGroups(constants(list.join(','))) : symbolsOf(constants(list.join(',')));
    if (p.required && values.some((v) => !v)) fail(no, `irp needs a value for '${p.name}'`);
    return block(values.length, (k) => [[p.name, values[k] || p.def]]);
  },
  use: ({ params, body }, args, unique) => fillFasm(body, new Map(params.map((p, i) => [p.name, args[i] || p.def])), unique).map((l) => l.text),
  line(text) { const s = stripComment(text); return FASM_BLOCK.test(s) ? null : constants(s); },
  end() {},
  state: () => 0,
  reset() {},
});

/* ------------------------------------------------------------------ expanding */

/**
 * The source's lines -> [{ text, no }]: no macros and text constants left, in the assembler's own (FASM-like) syntax;
 * `no` is the line it comes from (for a macro: where it's used). isInstruction(name): NASM uses a macro named like an
 * instruction only with its own number of parameters. evaluate(text, no, what): the number a FASM expression gives without
 * labels. Errors are thrown with `macroLine`.
 */
const MOST_LINES = 200000; // (a typing mistake in a %rep shouldn't freeze the page)
export function expandMacros(rawLines, { nasm = false, mz = false, isInstruction = () => false, evaluate = (text) => +text } = {}) {
  const macros = new Map(), syntax = nasm ? nasmSyntax({ mz, macro: (name) => macros.get(name.toLowerCase()) }) : fasmSyntax(evaluate);
  const out = [];
  let count = 0, done = 0, loops = 0;
  const unique = (name) => `${name}__${++count}`;
  const use = new RegExp(`^\\s*(?:(${IDENT})\\s*:\\s*)?(${IDENT})\\b\\s*(.*)$`);

  /** The parameters of a use; null: not this macro but the instruction of that name. */
  const parameters = (name, macro, text, no) => {
    const { min, max, rest, params } = macro;
    const args = text.trim() ? splitTop(text).map((a) => a.trim()) : [], given = args.length;
    if ((given > max && !rest) || given < min) {
      if (nasm && isInstruction(name.toLowerCase())) return null;
      if (!max) fail(no, `macro '${name}' takes no parameters`);
      const takes = rest ? `at least ${min}` : min === max ? `${max}` : nasm ? `${min} to ${max}` : `at most ${max}`;
      fail(no, `macro '${name}' takes ${takes} parameter${/\b1$/.test(takes) ? '' : 's'}, not ${given}`);
    }
    if (rest && max && given > max) args.push(args.splice(max - 1).join(', '));
    const missing = params?.find((p, i) => p.required && !args[i] && !p.def);
    if (missing) fail(no, `macro '${name}' needs its parameter '${missing.name}'`);
    return args;
  };

  /** Expands the lines into `out`; true if %exitrep ended them early. */
  const run = (lines, depth) => {
    for (let i = 0; i < lines.length;) {
      const { no } = lines[i];
      if (++done > MOST_LINES + rawLines.length) fail(no, `macros and repeated blocks make more than ${MOST_LINES} lines`);
      if (depth > 30) fail(no, 'macro nesting too deep');
      const text = syntax.line(lines[i].text, no);
      if (text === null) { // a macro's definition or a repeated block
        const block = syntax.define(lines, i, unique);
        i = block.next;
        if (block.macro) { macros.set(block.name.toLowerCase(), block.macro); continue; }
        if (block.label) out.push({ text: block.label + ':', no });
        loops++;
        for (let k = 0; k < block.count; k++) {
          const state = syntax.state();
          if (++done > MOST_LINES + rawLines.length) fail(no, `macros and repeated blocks make more than ${MOST_LINES} lines`);
          const left = run(block.round(k), depth + 1);
          if (!left && syntax.state() !== state) fail(no, "'%if' and '%endif' must both be inside '%rep'");
          syntax.reset(state);
          if (left) break;
        }
        loops--;
        continue;
      }
      i++;
      if (nasm && /^\s*%(?:exitrep|endrep)\b/i.test(text)) {
        if (/%endrep/i.test(text)) fail(no, "'%endrep' without '%rep'");
        if (!loops) fail(no, "'%exitrep' outside of '%rep'");
        return true;
      }
      const s = text, u = use.exec(s), macro = u && macros.get(u[2].toLowerCase());
      const args = macro ? parameters(u[2], macro, u[3], no) : null;
      if (!args) { out.push({ text: s, no }); continue; }
      if (u[1]) out.push({ text: u[1] + ':', no });
      if (run(syntax.use(macro, args, unique).map((l) => ({ text: l, no })), depth + 1)) return true;
    }
    return false;
  };
  run(rawLines.map((text, i) => ({ text, no: i + 1 })), 0);
  syntax.end(rawLines.length);
  return out;
}
