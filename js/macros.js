// macros.js - expands macros and text constants, for both syntaxes, before the assembler reads the lines.
//
// A macro's body is kept as it's written. Each use puts the parameters and new names for the local labels in, and the
// result goes through the same steps as any other line: so a macro can use and define macros and constants.
// NASM: %macro name 2 ... %endmacro, %1, %{1}, %0, %rotate, %%label, %+. Its lines are translated (nasm.js) after that.
// FASM: macro name a, b* , c=5, rest& { ... }, [a, b] with forward / reverse / common, local label, #, `name; struc.
// Repeated blocks work the same way: NASM's %rep, FASM's rept, irp, irps and match (repeat and while: asm.js, while assembling).

import { NasmLines, macroHeader, outsideText, fillNasm, takes, sameName } from './nasm.js';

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
 * macro: { min, max (parameters), rest (the last one takes the rest of the line), params, body: [{ text, no }] }
 * args(text) -> the parameters of a use, as they're written; plain(arg): without the brackets that keep commas together
 * use(macro, args, unique) -> { lines: the body for one use, frame: what fill(text, frame) puts into each line when its
 * turn comes (NASM: %rotate changes it on the way) }
 * line(text, no) -> the line for the assembler, with the text constants replaced; null where a macro's definition or a
 * repeated block starts;
 * end(no): after the last line; state() / reset(state): the open conditions, for leaving a block early
 */

const nasmSyntax = (options) => {
  const translate = new NasmLines(options);
  return {
    define(lines, i, unique, first) {
      const rep = /^\s*%rep\b(.*)$/i.exec(stripComment(first)), word = rep ? 'rep' : 'macro';
      const start = new RegExp(`^\\s*%${rep ? '' : 'i?r?'}${word}\\b`, 'i'), stop = new RegExp(`^\\s*%end${word}\\b`, 'i');
      let end = i + 1;
      for (let inner = 0; end < lines.length; end++) { // (a macro can define macros)
        if (start.test(lines[end].text)) inner++;
        else if (stop.test(lines[end].text) && --inner < 0) break;
      }
      if (end >= lines.length) fail(lines[i].no, `'%${word}' without '%end${word}'`);
      if (rep) { const body = lines.slice(i + 1, end); return { count: translate.repCount(rep[1], lines[i].no), round: () => body, next: end + 1 }; }
      const head = macroHeader(stripComment(first));
      return { name: head.name, macro: { ...head, body: lines.slice(i + 1, end).map(({ text, no }) => ({ text: stripComment(text), no })).filter((l) => l.text.trim()) }, next: end + 1 };
    },
    args: (text) => splitTop(text).map((a) => a.trim()),
    plain: (arg) => (/^\{.*\}$/.test(arg) ? arg.slice(1, -1).trim() : arg),
    use({ body, defaults, min }, given, unique) {
      const args = [...given];
      for (let i = args.length; i - min < defaults.length; i++) args.push(defaults[i - min]);
      return { lines: body, frame: { args, locals: new Map(), unique } };
    },
    fill: fillNasm,
    rotate({ args }, text, no) {
      if (!args.length) fail(no, "'%rotate' in a macro without parameters");
      const n = translate.number(text, (msg) => fail(no, msg.replace(/^%if/, '%rotate'))) % args.length;
      args.push(...args.splice(0, n < 0 ? n + args.length : n));
    },
    line: (text, no) => translate.line(translate.join(translate.prepare(text, no), no), no),
    end: (no) => translate.end(no),
    state: () => translate.conds.length,
    reset(n) { translate.conds.length = n; },
  };
};

const FASM_BLOCK = new RegExp(`^\\s*(?:(?:(${IDENT})\\s*:\\s*)?(rept|irps?|match)\\b(?!\\s*:)|(macro|struc)\\s+(${IDENT}))\\s*`, 'i');
const hideQuoted = (s) => s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (q) => '_'.repeat(q.length));
/** Splits at commas, but not inside < > (plainGroup takes those off). */
const splitGroups = (s) => {
  const out = [], opens = (t) => /^(?:[\w.@$*]+\s*=\s*)?</.test(t) && (hideQuoted(t).match(/</g) ?? []).length > (hideQuoted(t).match(/>/g) ?? []).length;
  for (const part of splitTop(s)) if (out.length && opens(out.at(-1))) out[out.length - 1] += ',' + part.trimEnd(); else out.push(part.trim());
  return out;
};
const plainGroup = (p) => (/^<.*>$/.test(p) ? p.slice(1, -1).trim() : p);
/** The symbols of a text, for irps: names, numbers, text in quotes, other characters one by one. */
const symbolsOf = (s) => s.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s+\-*/=<>()[\]{}:,|&~#`\\'"]+|\S/g) ?? [];
/**
 * FASM's match: pattern a, b=:c -> [name, text] for each name in it, or null if the text is something else. A name takes one
 * symbol if another name follows, everything if it's the last, otherwise as little as
 * possible before the next sign of the pattern.
 */
function matchPattern(pattern, text) {
  const want = [], symbols = symbolsOf(pattern), have = [];
  for (let i = 0; i < symbols.length; i++) {
    if (symbols[i] === '=' && i + 1 < symbols.length) want.push({ sign: symbols[++i] });
    else want.push(/^[^\s+\-*/=<>()[\]{}:,|&~#`\\'"]/.test(symbols[i]) ? { name: symbols[i] } : { sign: symbols[i] });
  }
  let from = 0, steps = 0;
  for (const s of symbolsOf(text)) { const start = text.indexOf(s, from); from = start + s.length; have.push({ s, start, end: from }); }
  const same = (a, b) => a === b || (/^['"]/.test(a) && /^['"]/.test(b) && a.slice(1, -1) === b.slice(1, -1));
  const rest = (i, at) => { // the names from want[i] on, for the symbols from have[at] on
    if (i === want.length) return at === have.length ? [] : null;
    if (at >= have.length || ++steps > 100000) return null;
    const { sign, name } = want[i], next = want[i + 1];
    if (sign !== undefined) return same(sign, have[at].s) ? rest(i + 1, at + 1) : null;
    const last = next && next.sign === undefined ? at + 1 : have.length;
    for (let end = next ? at + 1 : last; end <= last; end++) {
      const others = rest(i + 1, end);
      if (others) return [[name, text.slice(have[at].start, have[end - 1].end)], ...others];
    }
    return null;
  };
  return rest(0, 0);
}
/** name, name* (required), name=default; & (the rest of the line, commas included) */
const fasmParameter = (p) => {
  const rest = p.endsWith('&'), [name, ...d] = p.replace(/\s*&$/, '').split('=');
  return { name: name.replace(/\*\s*$/, '').trim(), def: plainGroup(d.join('=').trim()), required: /\*\s*$/.test(name), rest };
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

const FASM_WORD = new RegExp(`'(?:[^']|'')*'|"(?:[^"]|"")*"|\\\\+(?:${IDENT}|\\S)|[0-9][\\w.@$]*|${IDENT}|\\s+|.`, 'g');
/** A line with `names` (name -> text) put in, and in a struc its label in front of .names; a#b joins two words or texts, `name makes it a text, a \\ protects a word once. */
function fillFasm(text, names, label = null) {
  let out = '', join = false, quote = false, last = ''; // (last: the text in quotes that `out` ends with)
  for (const [w] of text.matchAll(FASM_WORD)) {
    if (w === '#') { out = out.trimEnd(); join = true; continue; }
    if (w === '`') { quote = true; continue; }
    if (!w.trim()) { if (!join && !quote) out += w; continue; }
    let t = w[0] === '\\' ? w.slice(1) : names.get(w) ?? (label && w[0] === '.' ? label + (w === '.' ? '' : w) : w);
    if (quote && t) { const [first] = symbolsOf(t); if (!/^['"]/.test(first)) t = `'${first}'` + t.slice(first.length); }
    if (join && last && /^(['"])(?:(?!\1).|\1\1)*\1$/.test(t)) { // 'ab'#"cd"
      const both = [last, t].map((q) => q.slice(1, -1).replaceAll(q[0] + q[0], q[0])).join('');
      out = out.slice(0, -last.length);
      t = `'${both.replaceAll("'", "''")}'`;
    } else if (join && t && (last || /^['"]/.test(t))) t = ' ' + t;
    out += t;
    if (t) last = /^\s*(['"]).*\1$/.test(t) ? t.trim() : '';
    join = quote = false;
  }
  return out;
}

/**
 * The lines of one use of a { } body. groups: for each repetition the names -> texts of the [a, b] parameters (one empty
 * group if there are none); common: the same for the parts that see all of them at once. local names a new label.
 * label: what a struc is used for.
 */
function useFasm(body, names, unique, groups = [[]], common = [], label = null) {
  const parts = [{ how: 'forward', lines: [] }];
  for (const l of body) {
    const m = /^\s*(forward|reverse|common)\b(?!\s*:)\s*(.*)$/i.exec(l.text);
    if (m) parts.push({ how: m[1].toLowerCase(), lines: m[2] ? [{ ...l, text: m[2] }] : [] }); else parts.at(-1).lines.push(l);
  }
  const each = groups.map((g) => new Map([...names, ...g])), all = new Map([...names, ...common]), out = [];
  for (const { how, lines } of parts) {
    const locals = lines.map((l) => /^\s*local\s+(.*)$/i.exec(l.text)?.[1].split(',').map((n) => n.trim()));
    for (const n of locals.flat()) if (n) { if (how === 'common') { const u = unique(n); for (const m of [all, ...each]) m.set(n, u); } else for (const m of each) m.set(n, unique(n)); }
    const rest = lines.filter((_, i) => !locals[i]);
    for (const m of how === 'common' ? [all] : how === 'reverse' ? [...each].reverse() : each) for (const l of rest) out.push({ text: fillFasm(l.text, m, label), no: l.no });
  }
  return out;
}

/** FASM's text constants: name equ value, restore name. A value is taken as it is at that line (`x equ x+1` adds up). */
const fasmConstants = () => {
  const all = new Map(); // name -> its values, the last one counts
  const equ = new RegExp(`^\\s*(${IDENT})\\s+equ\\b\\s*(.*)$`, 'i'), define = new RegExp(`^(?:(\\s*${IDENT}\\s*:)\\s*|\\s*)define\\s+(${IDENT})(?:\\s+(.*))?$`, 'i');
  const expand = (s) => (all.size ? outsideText(s, (code) => code.replace(/[\w.@$]+/g, (w) => all.get(w)?.at(-1) ?? w)) : s);
  return (s) => {
    const d = define.exec(s), label = d?.splice(1, 1)[0] ?? '', c = d ?? equ.exec(s), restore = new RegExp(`^\\s*restore\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*)\\s*$`, 'i').exec(s);
    if (c) { const value = d ? (c[2] ?? '').trim() : expand(c[2].trim()); // (define: as it's written)
      if (all.has(c[1])) all.get(c[1]).push(value); else all.set(c[1], [value]); return label; }
    if (restore) { for (const n of restore[1].split(',')) { const values = all.get(n.trim()); if (values?.pop() !== undefined && !values.length) all.delete(n.trim()); } return ''; }
    return expand(s);
  };
};

const fasmSyntax = (evaluate, constants = fasmConstants()) => ({
  define(lines, i, unique) {
    const [start, label, loop, kind, name] = FASM_BLOCK.exec(stripComment(lines[i].text)), { no } = lines[i];
    const { header, body, next } = fasmBlock(lines, i, name ? `${kind.toLowerCase()} '${name}'` : `'${loop.toLowerCase()}'`), rest = header.slice(start.length).trim();
    if (name) {
      const list = splitGroups(rest).filter(Boolean), group = list.findIndex((p) => p.startsWith('['));
      if (group >= 0 && group < list.length - 1) fail(no, 'a [group] of parameters must be the last one');
      const params = (group < 0 ? list : [...list.slice(0, group), ...splitGroups(list[group].replace(/^\[|\]$/g, ''))]).map(fasmParameter);
      if (group >= 0 && params.at(-1).rest) fail(no, 'parameters in [ ] can\'t take the rest of the line (&)');
      if (params.slice(0, -1).some((p) => p.rest)) fail(no, "only a macro's last parameter can take the rest of the line (&)");
      return { name, macro: { struc: /^s/i.test(kind), min: 0, max: group < 0 ? params.length : Infinity, group, rest: !!params.at(-1)?.rest, params, body }, next };
    }
    const block = (count, names) => ({ count, round: (k) => useFasm(body, new Map(names(k)), unique), next, label });
    if (loop.toLowerCase() === 'match') { // match pattern, text: once if the text is like that
      const comma = splitTop(rest.replace(/=\S/g, '=\x01'))[0].length;
      if (comma >= rest.length) fail(no, 'match needs a pattern and a text: match a+b, 1+2');
      const found = matchPattern(rest.slice(0, comma), constants(rest.slice(comma + 1)));
      return block(found ? 1 : 0, () => found);
    }
    if (loop.toLowerCase() === 'rept') { // rept count name:start, ...
      const m = new RegExp(`^(.*?)(?:\\s+(${IDENT}\\s*(?:[:,].*)?))?$`).exec(constants(rest)), number = (text) => evaluate(text, no, 'rept');
      const counters = m[2] ? splitTop(m[2]).map((c) => { const [n, ...from] = c.split(':'); return [n.trim(), from.length ? number(from.join(':')) : 1]; }) : [];
      const count = number(m[1]);
      if (!Number.isInteger(count) || count < 0) fail(no, `rept: ${m[1].trim()} is no number of repetitions`);
      return block(count, (k) => counters.map(([n, from]) => [n, String(from + k)]));
    }
    const [first, ...list] = splitTop(rest), p = fasmParameter(first.trim());
    if (!new RegExp(`^${IDENT}$`).test(p.name) || !list.length) fail(no, `${loop.toLowerCase()} needs a name and a list: ${loop.toLowerCase()} x, ${loop.length === 3 ? '1, 2, 3' : '1 2 3'}`);
    const values = loop.length === 3 ? splitGroups(constants(list.join(','))).map(plainGroup) : symbolsOf(constants(list.join(',')));
    if (p.required && values.some((v) => !v)) fail(no, `irp needs a value for '${p.name}'`);
    return block(values.length, (k) => [[p.name, values[k] || p.def]]);
  },
  args: splitGroups,
  plain: plainGroup,
  use({ params, body, group }, args, unique, label = null) {
    if (group < 0) return { lines: useFasm(body, new Map(params.map((p, i) => [p.name, args[i] || p.def])), unique, undefined, undefined, label) };
    const many = params.slice(group), rounds = [];
    for (let i = group; i === group || i < args.length; i += many.length) rounds.push(many.map((p, k) => [p.name, args[i + k] || p.def]));
    const together = many.map((p, k) => [p.name, rounds.map((g) => g[k][1]).join(',')]);
    return { lines: useFasm(body, new Map(params.slice(0, group).map((p, i) => [p.name, args[i] || p.def])), unique, rounds, together, label) };
  },
  line(text) { const s = stripComment(text); return FASM_BLOCK.test(s) ? null : constants(s); },
  end() {},
  state: () => 0,
  reset() {},
});

/* ------------------------------------------------------------------ expanding */

/**
 * The source's lines -> [{ text, no }]: no macros and text constants left, in the assembler's own (FASM-like) syntax;
 * `no` is the line it comes from (for a macro: where it's used). isInstruction(name): NASM uses a macro named like an
 * instruction only with its own number of parameters, and macros of one name can take different numbers of them.
 * evaluate(text, no, what): the number a FASM expression gives without labels. Errors are thrown with `macroLine`.
 */
const MOST_LINES = 200000; // (a typing mistake in a %rep shouldn't freeze the page)
export function expandMacros(rawLines, { nasm = false, mz = false, isInstruction = () => false, evaluate = (text) => +text } = {}) {
  // NASM: the name in lower case -> its macros, the newest first; FASM: name -> { ...macro, before: the one it replaced }
  const macros = new Map(), strucs = new Map(); // (strucs: FASM's)
  const syntax = nasm ? nasmSyntax({ mz, macros: (name) => macros.get(name.toLowerCase()) ?? [] }) : fasmSyntax(evaluate);
  const out = [];
  let count = 0, done = 0, loops = 0;
  const unique = (name) => `${name}__${++count}`;
  const use = new RegExp(`^\\s*(?:(${IDENT})\\s*:\\s*)?(${IDENT})\\b\\s*(.*)$`);

  const define = (name, macro) => {
    if (nasm) { remove(macro); macros.get(name.toLowerCase()).unshift(macro); return; }
    const map = macro.struc ? strucs : macros;
    map.set(name, { ...macro, before: map.get(name) });
  };
  /** NASM: the macro of that name with exactly these numbers of parameters goes. */
  const remove = ({ name, min, max, rest }) => {
    const key = name.toLowerCase();
    macros.set(key, (macros.get(key) ?? []).filter((m) => !sameName(m, name) || m.min !== min || m.max !== max || m.rest !== rest));
  };
  /** %unmacro name 1, purge name, restruc name: true if the line is one. */
  const removal = (text, no) => {
    const m = (nasm ? /^\s*%un(i?)macro\b\s*(.*)$/i : /^\s*(purge|restruc)\s+([^\s:=].*)$/i).exec(text);
    if (!m) return false;
    if (nasm) { const h = macroHeader(`%macro ${m[2]}`); if (!h) fail(no, "'%unmacro' needs a name"); remove(h); return true; }
    const map = /^p/i.test(m[1]) ? macros : strucs;
    for (const name of m[2].split(',').map((n) => n.trim())) { const before = map.get(name)?.before; if (before) map.set(name, before); else map.delete(name); }
    return true;
  };
  /** The macros that `name` means: [] if none; FASM's macro (or struc) in itself is the one it replaced. */
  const named = (map, name, inside) => {
    if (nasm) return map === macros ? (macros.get(name.toLowerCase()) ?? []).filter((m) => sameName(m, name)) : [];
    const key = (map === strucs ? 'struc ' : '') + name, m = inside.has(key) ? inside.get(key) : map.get(name);
    return m ? [m] : [];
  };

  const useStruc = new RegExp(`^\\s*(${IDENT}\\s*:\\s*)?(${IDENT})\\s+(${IDENT})(?![\\w.@$])\\s*(.*)$`);

  /** Which of the macros of one name a use means, and its parameters: { macro, args }; null: the instruction of that name. */
  const choose = (name, all, text, no, inside) => {
    const what = all[0].struc ? 'struc' : 'macro';
    const args = text.trim() ? syntax.args(text) : [], given = args.length, macro = all.find((m) => takes(m, given));
    if (!macro) {
      if (nasm && isInstruction(name.toLowerCase())) return null;
      if (all.every((m) => !m.max)) fail(no, `${what} '${name}' takes no parameters`);
      const counts = [...all].sort((a, b) => a.min - b.min).map(({ min, max, rest }) => (rest || max === Infinity ? `at least ${min}` : min === max ? `${max}` : nasm ? `${min} to ${max}` : `at most ${max}`)).join(' or ');
      fail(no, `${what} '${name}' takes ${counts} parameter${/\b1$/.test(counts) ? '' : 's'}, not ${given}`);
    }
    if (nasm && inside.has(macro)) return null; // (in itself, it's the instruction)
    return { macro, args: parameters(name, macro, args, no) };
  };

  /** The parameters as the macro gets them. */
  const parameters = (name, { max, rest, params }, args, no) => {
    const given = args.length;
    if (rest && max && given >= max) { // (nasm: a {group} there is the whole parameter)
      const tail = args.splice(max - 1);
      return [...args.map(syntax.plain), nasm && syntax.plain(tail[0]) !== tail[0] ? syntax.plain(tail[0]) : tail.join(', ')];
    }
    const missing = params?.find((p, i) => p.required && !args[i] && !p.def);
    if (missing) fail(no, `macro '${name}' needs its parameter '${missing.name}'`);
    return args.map(syntax.plain);
  };

  /**
   * Expands the lines into `out`; frame: the macro they're in (NASM); inside: the macros they're in: NASM's
   * themselves, for FASM the name -> what it means there (the macro before it, or nothing: `macro push` can use push). True if %exitrep ended them early.
   */
  const run = (lines, depth, frame = null, inside = new Map()) => {
    for (let i = 0; i < lines.length;) {
      const { no } = lines[i];
      if (++done > MOST_LINES + rawLines.length) fail(no, `macros and repeated blocks make more than ${MOST_LINES} lines`);
      if (depth > 200) fail(no, 'macro nesting too deep');
      const source = frame ? syntax.fill(lines[i].text, frame, no) : lines[i].text, text = syntax.line(source, no);
      if (text === null) { // a macro's definition or a repeated block
        const block = syntax.define(lines, i, unique, source);
        i = block.next;
        if (block.macro) { define(block.name, block.macro); continue; }
        if (block.label) out.push({ text: block.label + ':', no });
        loops++;
        for (let k = 0; k < block.count; k++) {
          const state = syntax.state();
          if (++done > MOST_LINES + rawLines.length) fail(no, `macros and repeated blocks make more than ${MOST_LINES} lines`);
          const left = run(block.round(k), depth + 1, frame, inside);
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
      const rotate = nasm && /^\s*%rotate\b(.*)$/i.exec(text);
      if (rotate) { if (!frame) fail(no, "'%rotate' outside of a macro"); syntax.rotate(frame, rotate[1], no); continue; }
      if (removal(text, no)) continue;
      const u = use.exec(text), all = u ? named(macros, u[2], inside) : [], chosen = all.length ? choose(u[2], all, u[3], no, inside) : null;
      const s = !chosen && strucs.size ? useStruc.exec(text) : null, [struc] = s ? named(strucs, s[3], inside) : [];
      if (struc) { // label name parameters
        const { args } = choose(s[3], [struc], s[4], no, inside), label = s[2];
        if (s[1]) out.push({ text: s[1], no });
        if (!struc.body.some((l) => l.text.match(FASM_WORD)?.includes('.'))) out.push({ text: label + ':', no }); // (or the body says where it is)
        run(syntax.use(struc, args, unique, label).lines.map((l) => ({ ...l, no })), depth + 1, null, new Map([...inside, ['struc ' + s[3], struc.before]]));
        continue;
      }
      if (!chosen) { out.push({ text, no }); continue; }
      if (u[1]) out.push({ text: u[1] + ':', no });
      const body = syntax.use(chosen.macro, chosen.args, unique);
      if (run(body.lines.map(({ text: t }) => ({ text: t, no })), depth + 1, body.frame, chosen.macro.recursive ? inside : new Map([...inside, nasm ? [chosen.macro] : [u[2], chosen.macro.before]]))) return true;
    }
    return false;
  };
  run(rawLines.map((text, i) => ({ text, no: i + 1 })), 0);
  syntax.end(rawLines.length);
  return out;
}
