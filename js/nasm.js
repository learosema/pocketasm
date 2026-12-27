// nasm.js - translates NASM source into the assembler's internal (FASM-flavoured) dialect.
// The translation is line-preserving (one output line per input line), so error line numbers stay correct.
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

const IGNORED = /^\s*(?:section|segment|global|extern|common|cpu|default|absolute|warning)\b/i;

/**
 * NASM lines -> internal (FASM-flavoured) lines, one output line per input line (comments are dropped).
 * Option `readableParams`: name macro parameters after the %macro line's comment ("%macro setdac 4 ; index, r, g, b")
 * instead of _p1, _p2 ... (used when showing the code to the user).
 */
export function translateNasm(lines, { readableParams = false, mz = false } = {}) {
  const out = [];
  let macro = null; // { name, params: [names for %1, %2, ...] }
  // conditional assembly: %ifdef / %ifndef / %if, %elif…, %else, %endif. A skipped line becomes an empty line (or, when
  // the code is converted for the user, a comment), so the line numbers stay the same.
  const defines = new Map(); // %define / %assign name -> value text ('' for a flag)
  const conds = []; // { on: this branch is assembled, done: a branch was taken, outer: the enclosing state }
  const active = () => !conds.length || conds[conds.length - 1].on;
  const skip = (raw) => { const code = stripComment(raw).trim(); out.push(readableParams && code ? '; ' + code : ''); }; // (nasmToFasm adds the line's comment)

  const toLocal = (name) => 'L_' + name;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    let s = stripComment(raw);
    let t = s.trim();

    const c = /^%(ifdef|ifndef|if|elifdef|elifndef|elif|else|endif)\b\s*(.*)$/i.exec(t);
    if (c && !macro) {
      const kind = c[1].toLowerCase(), arg = c[2].trim();
      const fail = (msg) => { throw Object.assign(new Error(msg), { nasmLine: idx + 1 }); };
      const test = (k) => {
        if (k.endsWith('def')) { if (!/^[A-Za-z_.@?$][\w.@$?#~]*$/.test(arg)) fail(`%${kind} needs a name`); return defines.has(arg) === !k.endsWith('ndef'); }
        return condValue(arg, defines, fail) !== 0;
      };
      if (kind.startsWith('if')) { const outer = active(); const on = outer && test(kind.slice(2)); conds.push({ on, done: on, outer }); }
      else {
        const top = conds[conds.length - 1];
        if (!top) fail(`'%${kind}' without '%if'`);
        if (kind === 'endif') conds.pop();
        else if (kind === 'else') { top.on = top.outer && !top.done; top.done = true; }
        else { const on = top.outer && !top.done && test(kind.slice(4)); top.on = on; top.done ||= on; }
      }
      skip(raw);
      continue;
    }
    if (!active()) { skip(raw); continue; }
    let dm;
    if (!macro && (dm = /^%(?:define|assign|xdefine)\s+([A-Za-z_.@?$][\w.@$?#~]*)(?:\s+(.*))?$/i.exec(t))) defines.set(dm[1], (dm[2] ?? '').trim());
    if (!macro && (dm = /^%undef\s+([A-Za-z_.@?$][\w.@$?#~]*)\s*$/i.exec(t))) { defines.delete(dm[1]); out.push(''); continue; }
    if (!macro && (dm = /^%define\s+([A-Za-z_.@?$][\w.@$?#~]*)\s*$/i.exec(t))) { out.push(''); continue; } // a flag for %ifdef

    // [bits 16] / [org 100h] style directives
    let m = /^\[\s*(.*?)\s*\]$/.exec(t);
    if (m && /^(bits|org|section|segment|global|extern|cpu|default)\b/i.test(m[1])) { s = m[1]; t = s; }

    if ((m = /^%pragma\b\s*(.*)$/i.exec(t))) {
      const own = /^pocketasm\b\s*(.*)$/i.exec(m[1]);
      if (own) {
        const r = /^regs\s+(r\s*,\s*rm|rm\s*,\s*r)$/i.exec(own[1]);
        if (!r) throw Object.assign(new Error("%pragma pocketasm: 'regs r,rm' or 'regs rm,r' expected"), { nasmLine: idx + 1 });
        s = `pasm_regs ${r[1].replace(/\s/g, '').toLowerCase()}`;
      } else s = '';
      if (readableParams) s = '; ' + t; // (FASM has no such line)
      out.push(s);
      continue;
    }

    if (macro) {
      if (/^%endmacro\b/i.test(t)) {
        out.push('}');
        macro = null;
        continue;
      }
      s = s.replace(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g, (_, n) => toLocal(n))
        .replace(/%([1-9])\b/g, (_, n) => macro.params[n - 1] || '_p' + n);
      out.push(s);
      continue;
    }

    if ((m = /^%macro\s+(\S+)\s*(.*)$/i.exec(t))) {
      // collect %%locals in the body first
      const locals = new Set();
      const bodyWords = new Set();
      let used = 0; // the highest %1 ... %9 in the body
      let j = idx + 1;
      for (; j < lines.length; j++) {
        const bl = stripComment(lines[j]);
        if (/^\s*%endmacro\b/i.test(bl)) break;
        for (const [, d] of bl.matchAll(/%([1-9])\b/g)) used = Math.max(used, +d);
        for (const lm of bl.matchAll(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g)) locals.add(toLocal(lm[1]));
        for (const w of bl.replace(/%%?[\w.@$?#~]+/g, ' ').matchAll(/[A-Za-z_.@?$][\w.@$?#~]*/g)) bodyWords.add(w[0].toLowerCase());
      }
      if (j >= lines.length) throw Object.assign(new Error("'%macro' without '%endmacro'"), { nasmLine: idx + 1 });
      // the number of parameters: 2, 1-3, 1-* (any number), and with + the last one takes the rest of the line
      const nm = /^(\d+)(?:-(\d+|\*))?(\+)?/.exec(m[2].trim()), any = nm?.[2] === '*';
      const min = nm ? +nm[1] : 0;
      const defaults = (nm ? m[2].trim().slice(nm[0].length).replace(/^\.nolist\b/i, '').trim() : '').split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/).map((x) => x.trim()); // those of the optional ones
      const n = any ? Math.max(min, used) : nm?.[2] ? +nm[2] : min;
      let params = Array.from({ length: n }, (_, i) => '_p' + (i + 1));
      if (readableParams) {
        // names from the comment, if it lists exactly n plain names that don't occur in the body otherwise
        const names = raw.slice(stripComment(raw).length).replace(/^;\s*/, '').split(',').map((x) => x.trim());
        if (names.length === n && names.every((x) => /^[A-Za-z_][\w]*$/.test(x) && !bodyWords.has(x.toLowerCase())) && new Set(names.map((x) => x.toLowerCase())).size === n) params = names;
      }
      const declared = params.map((p, i) => p + (!readableParams && i < min ? '*' : '') + (i >= min && defaults[i - min] ? '=' + defaults[i - min] : '') + (nm?.[3] && !any && i === n - 1 ? '&' : ''));
      if (any || (nm?.[3] && !n)) declared.push('_more&'); // (accepted, whatever it is)
      out.push(`macro ${m[1]} ${declared.join(', ')} {` + (locals.size ? ` local ${[...locals].join(', ')}` : ''));
      macro = { name: m[1], params };
      continue;
    }

    // MZ (.exe, like NASM -f obj): `segment name [attributes]`; the combine type `stack` makes it the stack segment
    if (mz && (m = /^(?:segment|section)\s+([A-Za-z_.@?$][\w.@$?#~]*)(.*)$/i.exec(t))) {
      out.push(`segment ${m[1]}${/\bstack\b/i.test(m[2]) ? ' stack' : ''}`);
      continue;
    }
    if (IGNORED.test(s)) { out.push(''); continue; }
    if (/^bits\s+16\b/i.test(t)) { out.push('use16'); continue; }
    if (/^bits\s+32\b/i.test(t)) { out.push('use32'); continue; }

    if ((m = new RegExp(`^%define\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) { out.push(`${m[1]} equ ${m[2]}`); continue; }
    if ((m = new RegExp(`^%assign\\s+(${IDENT})\\s+(.*)$`, 'i').exec(t))) { out.push(`${m[1]} = ${m[2]}`); continue; }
    if (/^%/.test(t)) { out.push(t); continue; } // unsupported preprocessor directive: reported by the assembler

    // name equ expr  ->  name = expr  (NASM's equ is a numeric constant)
    if ((m = new RegExp(`^(${IDENT})\\s*:?\\s+equ\\s+(.*)$`, 'i').exec(t))) { out.push(`${m[1]} = ${m[2]}`); continue; }

    // [label[:]] times N db/dw/dd ... (nested times and other instructions: the assembler repeats the statement itself)
    const nested = /\btimes\b.*\btimes\b/i.test(t);
    if (!nested && (m = new RegExp(`^((?:${IDENT}\\s*:\\s*|${IDENT}\\s+(?=times\\b))?)times\\s+(.+?)\\s+(db|dw|dd|dq|dt)\\b\\s*(.*)$`, 'i').exec(t))) {
      out.push(`${m[1]}${m[3]} ${m[2]} dup (${m[4]})`);
      continue;
    }
    if (!nested && (m = new RegExp(`^((?:${IDENT}\\s*:\\s*|${IDENT}\\s+(?=times\\b))?)times\\s+(.+?)\\s+nop\\s*$`, 'i').exec(t))) {
      out.push(`${m[1]}db ${m[2]} dup (0x90)`);
      continue;
    }

    // resb/resw/resd/resq/rest -> rb/rw/rd/rq/rt ; alignb -> align
    s = s.replace(new RegExp(`^(\\s*(?:${IDENT}\\s*:?\\s+)?)res([bwdqt])\\b`, 'i'), (_, pre, k) => `${pre}r${k.toLowerCase()}`)
      .replace(/^(\s*(?:[A-Za-z_.@?$][\w.@$?#~]*\s*:?\s+)?)alignb\b/i, '$1align');
    out.push(s);
  }
  if (conds.length) throw Object.assign(new Error("'%if' without '%endif'"), { nasmLine: lines.length });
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
  const out = translateNasm(lines, { readableParams: true }).map((code, i) => {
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
