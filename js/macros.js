// macros.js - expands macros and text constants, for both syntaxes, before the assembler reads the lines.
//
// A macro's body is kept as it's written. Each use puts the parameters and new names for the local labels in, and the
// result goes through the same steps as any other line: so a macro can use and define macros and constants.
// NASM: %macro name 2 ... %endmacro, %1 ... %9, %%label. Its lines are translated (nasm.js) after that.
// FASM: macro name a, b* , c=5, rest& { ... }, local label.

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
 * A syntax: define(lines, i) -> the macro that's defined at lines[i]: { name, macro, next (the line after it) };
 * macro: { min, max (parameters), rest (the last one takes the rest of the line), params, body: [text] }
 * use(macro, args, unique) -> the body's lines for one use
 * line(text, no) -> the line for the assembler, with the text constants replaced; null where a macro's definition starts;
 * end(no): after the last line
 */

const nasmSyntax = (options) => {
  const translate = new NasmLines(options);
  return {
    define(lines, i) {
      const head = macroHeader(stripComment(lines[i].text));
      let end = i + 1;
      for (let inner = 0; end < lines.length; end++) { // (a macro can define macros)
        if (/^\s*%macro\b/i.test(lines[end].text)) inner++;
        else if (/^\s*%endmacro\b/i.test(lines[end].text) && --inner < 0) break;
      }
      if (end >= lines.length) fail(lines[i].no, "'%macro' without '%endmacro'");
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
  };
};

const FASM_HEADER = new RegExp(`^\\s*macro\\s+(${IDENT})\\s*([^{]*)(\\{.*)?$`, 'i');
/** FASM's text constants: name equ value, restore name. A value is taken as it is at that line (`x equ x+1` adds up). */
const fasmConstants = () => {
  const all = new Map(); // name -> its values, the last one counts
  const equ = new RegExp(`^\\s*(${IDENT})\\s+equ\\b\\s*(.*)$`, 'i');
  const expand = (s) => (all.size ? outsideText(s, (code) => code.replace(/[\w.@$]+/g, (w) => all.get(w)?.at(-1) ?? w)) : s);
  return (s) => {
    const c = equ.exec(s), restore = /^\s*restore\s+(.*)$/i.exec(s);
    if (c) { const value = expand(c[2].trim()); if (all.has(c[1])) all.get(c[1]).push(value); else all.set(c[1], [value]); return ''; }
    if (restore) { for (const n of restore[1].split(',')) { const values = all.get(n.trim()); if (values?.pop() !== undefined && !values.length) all.delete(n.trim()); } return ''; }
    return expand(s);
  };
};

const fasmSyntax = (constants = fasmConstants()) => ({
  define(lines, i) {
    const m = FASM_HEADER.exec(stripComment(lines[i].text)), { no } = lines[i];
    // name, name* (required), name=default; the last one with & takes the rest of the line, commas included
    const params = splitTop(m[2]).map((p) => p.trim()).filter(Boolean).map((p) => {
      const rest = p.endsWith('&');
      const [name, ...d] = p.replace(/\s*&$/, '').split('=');
      return { name: name.replace(/\*\s*$/, '').trim(), def: d.join('=').trim(), required: /\*\s*$/.test(name), rest };
    });
    if (params.slice(0, -1).some((p) => p.rest)) fail(no, "only a macro's last parameter can take the rest of the line (&)");
    let cur = m[3], j = i;
    if (cur === undefined) {
      j++;
      while (j < lines.length && !stripComment(lines[j].text).trim()) j++;
      cur = stripComment(lines[j]?.text ?? '').trim();
      if (!cur.startsWith('{')) fail(no, `macro '${m[1]}' is missing '{'`);
    }
    // the body goes to the matching brace
    let depth = 0, text = '';
    for (;;) {
      let done = false;
      for (let k = 0; k < cur.length; k++) {
        if (cur[k] === '{') depth++;
        else if (cur[k] === '}' && --depth === 0) { cur = cur.slice(0, k); done = true; break; }
      }
      text += cur + '\n';
      if (done) break;
      if (++j >= lines.length) fail(no, `macro '${m[1]}' is missing '}'`);
      cur = stripComment(lines[j].text);
    }
    const body = text.replace(/^\s*\{/, '').split('\n').map((l) => l.replace(/^\s*\{/, '')).filter((l) => l.trim());
    return { name: m[1], macro: { min: 0, max: params.length, rest: !!params[params.length - 1]?.rest, params, body }, next: j + 1 };
  },
  use({ params, body }, args, unique) {
    const names = new Map(params.map((p, i) => [p.name, args[i] || p.def])), lines = [];
    for (const l of body) {
      const local = /^\s*local\s+(.*)$/i.exec(l);
      if (local) for (const n of local[1].split(',')) names.set(n.trim(), unique(n.trim())); else lines.push(l);
    }
    return lines.map((l) => outsideText(l, (code) => code.replace(new RegExp(IDENT, 'g'), (w) => names.get(w) ?? w)));
  },
  line(text) { const s = stripComment(text); return FASM_HEADER.test(s) ? null : constants(s); },
  end() {},
});

/* ------------------------------------------------------------------ expanding */

/**
 * The source's lines -> [{ text, no }]: no macros and text constants left, in the assembler's own (FASM-like) syntax;
 * `no` is the line it comes from (for a macro: where it's used). isInstruction(name): NASM uses a macro named like an
 * instruction only with its own number of parameters. Errors are thrown with `macroLine`.
 */
export function expandMacros(rawLines, { nasm = false, mz = false, isInstruction = () => false } = {}) {
  const macros = new Map(), syntax = nasm ? nasmSyntax({ mz, macro: (name) => macros.get(name.toLowerCase()) }) : fasmSyntax();
  const out = [];
  let count = 0;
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

  const run = (lines, depth) => {
    for (let i = 0; i < lines.length;) {
      const { no } = lines[i];
      if (depth > 30) fail(no, 'macro nesting too deep');
      const text = syntax.line(lines[i].text, no);
      if (text === null) { // a macro's definition
        const { name, macro, next } = syntax.define(lines, i);
        macros.set(name.toLowerCase(), macro);
        i = next;
        continue;
      }
      i++;
      const s = text, u = use.exec(s), macro = u && macros.get(u[2].toLowerCase());
      const args = macro ? parameters(u[2], macro, u[3], no) : null;
      if (!args) { out.push({ text: s, no }); continue; }
      if (u[1]) out.push({ text: u[1] + ':', no });
      run(syntax.use(macro, args, unique).map((l) => ({ text: l, no })), depth + 1);
    }
  };
  run(rawLines.map((text, i) => ({ text, no: i + 1 })), 0);
  syntax.end(rawLines.length);
  return out;
}
