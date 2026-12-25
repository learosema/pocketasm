// disasm-source.js - turns a .COM (or a flat binary) into assembler source that assembles back to exactly the same bytes.
//
// 1. Finds the code: follows the program from its entry point (jumps, both ways of a conditional jump, calls and what
//    comes after them, interrupt handlers installed with INT 21h AH=25h); it stops at ret/iret/jmp, at INT 20h/27h and
//    INT 21h with AH=4Ch/31h/00h, and at jumps it can't follow (jmp [table]). Everything it doesn't reach is data.
// 2. Labels: jump/call targets (loc_0123), data the code points at (dat_0456: [0x456], mov si, 0x456).
// 3. Writes NASM-syntax source: instructions, `db` lines for data (text in quotes).
// 4. Checks: assembles the source and compares every statement's bytes with the file. An instruction the assembler
//    encodes differently (`mov ax, bx` has two encodings, a long jump where a short one fits, ...) becomes `db` with the
//    instruction in a comment; repeated until the whole file is identical. The result says whether it is (always,
//    unless the assembler fails).

import { disasm } from './disasm.js';
import { assemble } from './asm.js';

const PREFIX = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf2, 0xf3]);
const h4 = (v) => v.toString(16).padStart(4, '0');
const hx = (v) => '0x' + v.toString(16);

/**
 * bytes: the file; org: where it's loaded (0x100 for a .COM); name: the file's name (for the header comment).
 * Returns { text, ok (assembles back to `bytes`), code (bytes decoded as instructions), data (bytes as db), asDb (instructions
 * written as db) }.
 */
export function disassembleToSource(bytes, { org = 0x100, name = 'PROGRAM.COM', entry = org } = {}) {
  const end = org + bytes.length;
  const at = (a) => (a >= org && a < end ? bytes[a - org] : 0);
  const inFile = (a) => a >= org && a < end;
  const insns = new Map(); // address -> decoded instruction
  const owner = new Int32Array(bytes.length).fill(-1); // byte -> the instruction's address covering it
  const codeTargets = new Set([entry]);
  const work = [entry];

  /* 1. the code */
  while (work.length) {
    let a = work.pop();
    let ah = -1, ax = -1, dx = -1; // known register values in this straight run (for INT 21h)
    while (inFile(a) && !insns.has(a)) {
      if (owner[a - org] >= 0) break; // inside another instruction: not a valid start
      const d = disasm((k) => at(a + k), a);
      if (d.bad || a + d.len > end) break;
      let clash = false;
      for (let k = 0; k < d.len; k++) if (owner[a - org + k] >= 0) clash = true;
      if (clash) break;
      for (let k = 0; k < d.len; k++) owner[a - org + k] = a;
      insns.set(a, d);
      const t = d.text, m = d.mnem;
      let stop = false;
      if (d.target !== undefined && inFile(d.target)) { codeTargets.add(d.target); work.push(d.target); }
      if (/^(ret|retf|iret|iretd|iretw|hlt)$/.test(m) || /^jmp/.test(m) || /^jmp/.test(t)) stop = true;
      // register values that matter for INT 21h (anything else touching AH or DX forgets them)
      let mm;
      if ((mm = /^mov ah,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]);
      else if ((mm = /^mov ax,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]) >> 8;
      else if ((mm = /^mov dx,(0x[0-9a-f]+|\d+)$/.exec(t))) dx = Number(mm[1]);
      else if (/^int 0x2[07]$/.test(t)) stop = true;
      else if (t === 'int 0x21') {
        if (ah === 0x4c || ah === 0x31 || ah === 0x00) stop = true;
        if (ah === 0x25 && inFile(dx)) { codeTargets.add(dx); work.push(dx); } // an interrupt handler
        ah = dx = -1;
      } else {
        if (/\b(ah|ax|eax)\b/.test(t) || /^(int|call|pop|mul|imul|div|idiv|cwd|cdq|lods|in |xchg)/.test(t)) ah = -1;
        if (/\b(dx|dl|dh|edx)\b/.test(t) || /^(int|call|pop|mul|imul|div|idiv|cwd|cdq|xchg)/.test(t)) dx = -1;
      }
      a += d.len;
      if (stop) break;
    }
  }

  /* 2. labels */
  const labelOf = new Map(); // address -> name
  for (const a of codeTargets) if (insns.has(a)) labelOf.set(a, 'loc_' + h4(a));
  const dataStart = (a) => inFile(a) && owner[a - org] < 0;
  const mayLabel = (a) => insns.has(a) || dataStart(a);
  const nameFor = (a) => labelOf.get(a) ?? (insns.has(a) ? 'loc_' + h4(a) : 'dat_' + h4(a));
  // data references: [0x1234], [bx+0x1234], and pointers moved into si/di/dx/bx
  const refs = new Map(); // address of the instruction -> { re, a }
  for (const [ia, d] of insns) {
    let mm;
    if ((mm = /\[(?:[a-z]{2}:)?(?:(?:bx|bp|si|di)(?:\+(?:si|di))?\+)?(0x[0-9a-f]{3,4})\]/.exec(d.text)) && d.target === undefined) {
      const v = Number(mm[1]);
      if (v >= org && mayLabel(v)) refs.set(ia, { lit: mm[1], a: v });
    } else if ((mm = /^mov (?:si|di|dx|bx),(0x[0-9a-f]{3,4})$/.exec(d.text))) {
      const v = Number(mm[1]);
      if (v >= org && (dataStart(v) || labelOf.has(v))) refs.set(ia, { lit: mm[1], a: v });
    }
  }
  for (const { a } of refs.values()) if (!labelOf.has(a)) labelOf.set(a, nameFor(a));

  /* 3 + 4. each instruction on its own (at its address, labels as their values): different bytes -> db; then the whole file */
  const asDb = new Set();
  const valueOf = new Map([...labelOf].map(([v, n]) => [n, v]));
  const cache = new Map();
  for (const [a, d] of insns) {
    const line = sourceOf(a, d, labelOf, refs, at);
    const relative = d.target !== undefined;
    const key = relative ? null : line + '|' + Array.from({ length: d.len }, (_, k) => at(a + k)).join(','); // the same text can be other bytes (67h AC is lodsb too)
    let good = key !== null ? cache.get(key) : undefined;
    if (good === undefined) {
      const used = (line.match(/\b(?:loc|dat)_[0-9a-f]{4}\b/g) || []).map((n) => `${n} equ ${hx(valueOf.get(n))}`).join('\n');
      const r = assemble(`${used}\norg ${hx(a)}\n${line}\n`, { syntax: 'nasm' });
      good = r.ok && r.bytes.length === d.len && r.bytes.every((x, k) => x === at(a + k));
      if (key !== null) cache.set(key, good);
    }
    if (!good) asDb.add(a);
  }
  let text = '', ok = false;
  for (let pass = 0; pass < 40; pass++) {
    const lines = [], lineAddr = []; // the source lines, and the file address of each statement line
    const push = (s, a = -1) => { lines.push(s); lineAddr.push(a); };
    push(`; ${name}, disassembled by PocketASM. Assembling this file gives exactly the same bytes.`);
    push('; Code the disassembler could follow is written as instructions; the rest as db (data, or code it');
    push("; couldn't see: reached through a jump table, for example). db lines with an instruction in the comment are");
    push('; code the assembler would encode differently (the same instruction, other bytes).');
    push('');
    push(`        org ${hx(org)}`);
    push('');
    let a = org;
    while (a < end) {
      if (labelOf.has(a)) { if (lines[lines.length - 1] !== '') push(''); push(`${labelOf.get(a)}:`); }
      const d = insns.get(a);
      if (d && !asDb.has(a)) {
        push('        ' + sourceOf(a, d, labelOf, refs, at), a);
        a += d.len;
      } else if (d) {
        push(`        db ${Array.from({ length: d.len }, (_, k) => hx(at(a + k))).join(', ')}  ; ${d.text}`, a);
        a += d.len;
      } else {
        // data up to the next label or instruction, 16 bytes a line at most; text in quotes
        let b = a;
        while (b < end && b - a < 16 && !insns.has(b) && (b === a || !labelOf.has(b))) b++;
        push('        db ' + dbList(bytes.subarray(a - org, b - org)), a);
        a = b;
      }
    }
    text = lines.join('\n') + '\n';
    const r = assemble(text, { syntax: 'nasm' });
    if (!r.ok) {
      // a line the assembler rejects: its instruction becomes db
      let changed = false;
      for (const e of r.errors) { const la = lineAddr[e.line - 1]; if (la >= 0 && insns.has(la) && !asDb.has(la)) { asDb.add(la); changed = true; } }
      if (!changed) break;
      continue;
    }
    // different: another length, or other bytes at the right address (after a length difference everything behind it
    // moves; those are judged in the next pass)
    let changed = false;
    for (const s of r.stmts) {
      const la = lineAddr[s.line - 1];
      if (la === undefined || la < 0 || !insns.has(la) || asDb.has(la)) continue;
      const len = insns.get(la).len;
      const differs = s.bytes.length !== len || (s.addr === la && !s.bytes.every((x, k) => x === at(la + k)));
      if (differs) { asDb.add(la); changed = true; }
    }
    if (!changed) { ok = r.bytes.length === bytes.length && r.bytes.every((x, i) => x === bytes[i]); break; }
  }
  let code = 0;
  for (const [a, d] of insns) if (!asDb.has(a)) code += d.len;
  return { text, ok, code, data: bytes.length - code, asDb: asDb.size };
}

/** An instruction's source: jump targets and data references as labels, the encoding's size where it's ambiguous. */
function sourceOf(a, d, labelOf, refs, at) {
  let t = d.text;
  if (d.target !== undefined && labelOf.has(d.target)) {
    t = t.replace(/0x[0-9a-f]+$/, labelOf.get(d.target));
    const op = at(a);
    // the near forms where a short one would fit: say so (the assembler picks the short one otherwise)
    if (op === 0xe9 && /^jmp /.test(t) && !/^jmp (short|near) /.test(t)) t = t.replace(/^jmp /, 'jmp near ');
  }
  // short conditional jumps: say so too (in a big file the assembler may keep a forward jump near: sizes settle late)
  let k = 0;
  while (PREFIX.has(at(a + k)) && k < 4) k++;
  if (at(a + k) >= 0x70 && at(a + k) <= 0x7f && !/ short /.test(t)) t = t.replace(/^(j\w+) /, '$1 short ');
  const ref = refs.get(a);
  if (ref) t = t.replace(ref.lit, labelOf.get(ref.a));
  // ndisasm's `mnemonic operands` with a space after the commas
  const sp = t.indexOf(' ');
  return sp < 0 ? t : t.slice(0, sp).padEnd(7) + ' ' + t.slice(sp + 1).replace(/,/g, ', ');
}

/** db operands: printable runs in quotes, the rest as hex. */
function dbList(b) {
  const out = [];
  let s = '';
  const flush = () => { if (s) { out.push(`'${s}'`); s = ''; } };
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    // a quoted run only when at least 3 printable characters come together
    const printable = (x) => x >= 0x20 && x < 0x7f && x !== 0x27;
    if (printable(c) && (s || (printable(b[i + 1]) && printable(b[i + 2])))) s += String.fromCharCode(c);
    else { flush(); out.push(hx(c)); }
  }
  flush();
  return out.join(', ');
}
