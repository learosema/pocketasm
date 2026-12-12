// nasm.js - translates NASM source into the assembler's internal (FASM-flavoured) dialect.
// The translation is line-preserving (one output line per input line), so error line numbers stay correct.
//
// Supported NASM subset: bits 16, org, db/dw/dd, resb/resw/resd, times N db/dw/dd/nop, equ, %define,
// %assign, %macro/%endmacro (positional %1.., %%local labels), align/alignb, section/global/extern/cpu (ignored),
// local .labels, C-like operator precedence (the expression evaluator switches precedence in NASM mode).

const IDENT = '[A-Za-z_.@?$][\\w.@$?#~]*';

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; } else if (c === "'" || c === '"') q = c; else if (c === ';') return s.slice(0, i);
  }
  return s;
}

const IGNORED = /^\s*(?:section|segment|global|extern|common|cpu|default|absolute|warning)/i;

export function translateNasm(lines) {
  const out = [];
  let macro = null; // {name, nparams, bodyStart, locals:Set}

  const toLocal = (name) => 'L_' + name;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    let s = stripComment(raw);
    let t = s.trim();

    // [bits 16] / [org 100h] style directives
    let m = /^\[\s*(.*?)\s*\]$/.exec(t);
    if (m && /^(bits|org|section|segment|global|extern|cpu|default)\b/i.test(m[1])) { s = m[1]; t = s; }

    if (macro) {
      if (/^%endmacro\b/i.test(t)) {
        out.push('}');
        macro = null;
        continue;
      }
      s = s.replace(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g, (_, n) => toLocal(n))
        .replace(/%([1-9])\b/g, (_, n) => '_p' + n);
      out.push(s);
      continue;
    }

    if ((m = /^%macro\s+(\S+)\s*(.*)$/i.exec(t))) {
      // collect %%locals in the body first
      const locals = new Set();
      let j = idx + 1;
      for (; j < lines.length; j++) {
        const bl = stripComment(lines[j]);
        if (/^\s*%endmacro\b/i.test(bl)) break;
        for (const lm of bl.matchAll(/%%([A-Za-z_.@?$][\w.@$?#~]*)/g)) locals.add(toLocal(lm[1]));
      }
      if (j >= lines.length) throw Object.assign(new Error("'%macro' without '%endmacro'"), { nasmLine: idx + 1 });
      const nm = /^(\d+)(?:-(\d+|\*))?/.exec(m[2].trim());
      let n = 0;
      if (nm) n = nm[2] && nm[2] !== '*' ? +nm[2] : +nm[1];
      const params = Array.from({ length: n }, (_, i) => '_p' + (i + 1)).join(', ');
      out.push(`macro ${m[1]} ${params} {` + (locals.size ? ` local ${[...locals].join(', ')}` : ''));
      macro = { name: m[1] };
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

    // [label[:]] times N db/dw/dd ...
    if ((m = new RegExp(`^((?:${IDENT}\\s*:\\s*|${IDENT}\\s+(?=times\\b))?)times\\s+(.+?)\\s+(db|dw|dd)\\b\\s*(.*)$`, 'i').exec(t))) {
      out.push(`${m[1]}${m[3]} ${m[2]} dup (${m[4]})`);
      continue;
    }
    if ((m = new RegExp(`^((?:${IDENT}\\s*:\\s*|${IDENT}\\s+(?=times\\b))?)times\\s+(.+?)\\s+nop\\s*$`, 'i').exec(t))) {
      out.push(`${m[1]}db ${m[2]} dup (0x90)`);
      continue;
    }

    // resb/resw/resd -> rb/rw/rd ; alignb -> align
    s = s.replace(new RegExp(`^(\\s*(?:${IDENT}\\s*:?\\s+)?)res([bwd])\\b`, 'i'), (_, pre, k) => `${pre}r${k.toLowerCase()}`)
      .replace(/^(\s*(?:[A-Za-z_.@?$][\w.@$?#~]*\s*:?\s+)?)alignb\b/i, '$1align');
    out.push(s);
  }
  return out;
}

/** NASM source text -> FASM source text (used to offer the built-in examples and snippets in both dialects). */
export function nasmToFasm(text) {
  return translateNasm(text.replace(/\n$/, '').split('\n')).join('\n') + (text.endsWith('\n') ? '\n' : '');
}
