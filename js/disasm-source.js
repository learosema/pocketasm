// disasm-source.js - turns a .COM, a flat binary or an .EXE into assembler source that assembles back to exactly the
// same bytes (an .EXE: see disassembleExe below; the source writes the MZ header itself).
//
// 1. Finds the code: follows the program from its entry point (jumps, both ways of a conditional jump, calls and what
//    comes after them, interrupt handlers installed with INT 21h AH=25h, jump tables: jmp [bx+table], sized by a cmp
//    before it); it stops at ret/iret/jmp, at INT 20h/27h and INT 21h with AH=4Ch/31h/00h, and at jumps it can't follow.
//    Everything it doesn't reach is data.
// 2. Labels: jump/call targets (loc_0123), data the code points at (dat_0456: [0x456], mov si, 0x456).
// 3. Writes NASM-syntax source: instructions, `db` lines for data (text in quotes).
// 4. Checks: assembles the source and compares every statement's bytes with the file. An instruction the assembler
//    encodes differently (`mov ax, bx` has two encodings, a long jump where a short one fits, ...) becomes `db` with the
//    instruction in a comment; repeated until the whole file is identical. The result says whether it is (always,
//    unless the assembler fails).
// 5. Comments: what interrupts, ports and routines do (describe.js), and which routines are nearly the same as a
//    library's or another of the program (similar.js).

import { matcher } from './fingerprints.js';
import { FINGERPRINTS } from './fingerprints-data.js';
import { alike, features, similarIndex } from './similar.js';
import { SIMILAR } from './similar-data.js';
import { probability, region } from './classify.js';
import { MODEL } from './classify-model.js';
import { disasm } from './disasm.js';
import { assemble } from './asm.js';
import { segmentsAt } from './exe-segments.js';
import { describe, textFrom } from './describe.js';
import { isWatcom } from './params.js';

const PREFIX = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf2, 0xf3]);
const h4 = (v) => v.toString(16).padStart(4, '0');
const SAME = 32; // this many equal bytes in a row are one `times` line
/** INT 21h services (AH) that take a pointer in DS:DX. */
const DS_DX = new Set([0x09, 0x0a, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x1a, 0x21, 0x22, 0x23, 0x24, 0x25, 0x27, 0x28,
  0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3f, 0x40, 0x41, 0x43, 0x4b, 0x4e, 0x56, 0x5a, 0x5b]);
const hx = (v) => '0x' + v.toString(16);

/**
 * bytes: the file; org: where it's loaded (0x100 for a .COM); name: the file's name (for the header comment).
 * Returns { text, ok (assembles back to `bytes`), code (bytes decoded as instructions), data (bytes as db), asDb (instructions
 * written as db) }.
 */
let builtIn = null, builtInAlike = null; // the matchers of the two data files, made when first needed

/** Is what starts at sg:ip code? The trained model's answer (classify.js). */
const modelSays = (env, sg, ip, framed, sure = 0.5) => {
  const r = region(env, sg, ip, framed);
  return !!r && probability(r.features, MODEL) > sure;
};
/** For what only a table of words points to: how sure the model must be, and what share of the table must lead to code. */
const SURE = 0.9, TABLE = 0.75;

/** An .EXE with this much behind its program can get that data as a file of its own (dataFile). */
export const DATA_APART = 64 * 1024;

export function disassembleToSource(bytes, { org = 0x100, name = 'PROGRAM.COM', entry = org, dataFile = null, library = null, similar = null, guess = true, classify = modelSays } = {}) {
  const likes = similar ?? (builtInAlike ??= similarIndex(SIMILAR));
  if (org === 0 && bytes.length >= 0x1c && ((bytes[0] === 0x4d && bytes[1] === 0x5a) || (bytes[0] === 0x5a && bytes[1] === 0x4d))) {
    const exe = disassembleExe(bytes, name, dataFile, library ?? (builtIn ??= matcher(FINGERPRINTS)), likes, guess, classify);
    if (exe) return exe;
  }
  const end = org + bytes.length;
  const at = (a) => (a >= org && a < end ? bytes[a - org] : 0);
  const inFile = (a) => a >= org && a < end;
  const insns = new Map(); // address -> decoded instruction
  const owner = new Int32Array(bytes.length).fill(-1); // byte -> the instruction's address covering it
  const codeTargets = new Set([entry]);
  const handlers = new Set(); // interrupt handlers the program installs
  const tables = new Map(); // address -> [entries]: jump tables
  const work = [entry];

  /* 1. the code */
  while (work.length) {
    let a = work.pop();
    let ah = -1, ax = -1, dx = -1, bound = -1; // known register values in this straight run (for INT 21h; a jump table's size)
    while (inFile(a) && !insns.has(a)) {
      if (owner[a - org] !== -1) break; // inside another instruction (or a jump table): not a valid start
      const d = disasm((k) => at(a + k), a);
      if (d.bad || a + d.len > end) break;
      let clash = false;
      for (let k = 0; k < d.len; k++) if (owner[a - org + k] !== -1) clash = true;
      if (clash) break;
      for (let k = 0; k < d.len; k++) owner[a - org + k] = a;
      insns.set(a, d);
      const t = d.text, m = d.mnem;
      let stop = false;
      if (d.target !== undefined && inFile(d.target)) { codeTargets.add(d.target); work.push(d.target); }
      if (/^(ret|retf|iret|iretd|iretw|hlt)$/.test(m) || /^jmp/.test(m) || /^jmp/.test(t)) stop = true;
      // register values that matter for INT 21h (anything else touching AH or DX forgets them)
      let mm;
      if ((mm = /^cmp (?:bx|bl|si|di|ax|al),(0x[0-9a-f]+|\d+)$/.exec(t))) bound = Number(mm[1]);
      // a jump table: jmp/call word [bx+table] (DS is CS in a .COM) or [cs:bx+table]: its entries are code addresses
      if ((mm = /^(?:jmp|call) (?:word )?\[(?:cs:)?(?:bx|si|di)\+0x([0-9a-f]+)\]$/.exec(t))) comTable(parseInt(mm[1], 16), bound);
      if ((mm = /^mov ah,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]);
      else if ((mm = /^mov ax,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]) >> 8;
      else if ((mm = /^mov dx,(0x[0-9a-f]+|\d+)$/.exec(t))) dx = Number(mm[1]);
      else if (/^int 0x2[07]$/.test(t)) stop = true;
      else if (t === 'int 0x21') {
        if (ah === 0x4c || ah === 0x31 || ah === 0x00) stop = true;
        if (ah === 0x25 && inFile(dx)) { codeTargets.add(dx); handlers.add(dx); work.push(dx); }
        ah = dx = -1;
      } else {
        if (/\b(ah|ax|eax)\b/.test(t) || /^(int|call|pop|mul|imul|div|idiv|cwd|cdq|lods|in |xchg)/.test(t)) ah = -1;
        if (/\b(dx|dl|dh|edx)\b/.test(t) || /^(int|call|pop|mul|imul|div|idiv|cwd|cdq|xchg)/.test(t)) dx = -1;
      }
      a += d.len;
      if (stop) break;
    }
  }

  function comTable(tp, bound) {
    if (tables.has(tp) || !inFile(tp) || owner[tp - org] !== -1) return;
    const max = bound >= 0 && bound < 256 ? bound + 1 : 64, entries = [];
    for (let i = 0; i < max; i++) {
      const e = tp + 2 * i;
      if (!inFile(e + 1) || owner[e - org] !== -1 || owner[e + 1 - org] !== -1 || (i > 0 && codeTargets.has(e))) break;
      const v = at(e) | (at(e + 1) << 8);
      if (!inFile(v) || (v >= tp && v < e + 2) || (owner[v - org] !== -1 && owner[v - org] !== v)) break;
      if (disasm((k) => at(v + k), v).bad) break;
      entries.push(v);
    }
    if ((bound < 0 && entries.length < 2) || !entries.length) return; // (without a bound: at least two plausible entries)
    for (let i = 0; i < 2 * entries.length; i++) owner[tp - org + i] = -2;
    tables.set(tp, entries);
    for (const v of entries) { codeTargets.add(v); work.push(v); }
  }

  /* 2. labels */
  const labelOf = new Map(); // address -> name
  for (const a of codeTargets) if (insns.has(a)) labelOf.set(a, 'loc_' + h4(a));
  const dataStart = (a) => inFile(a) && owner[a - org] === -1;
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
  for (const tp of tables.keys()) labelOf.set(tp, 'tab_' + h4(tp));
  for (const [ia, d] of insns) {
    const mm = /^(?:jmp|call) (?:word )?\[(?:cs:)?(?:bx|si|di)\+(0x[0-9a-f]+)\]$/.exec(d.text);
    if (mm && tables.has(Number(mm[1]))) refs.set(ia, { lit: mm[1], a: Number(mm[1]) });
  }

  /* 3 + 4. each instruction on its own (at its address, labels as their values): different bytes -> db; then the whole file */
  const asDb = new Set();
  const regs = regsPlan([...insns].map(([a, d]) => [a, d.len]), at, (a) => labelOf.has(a));
  const valueOf = new Map([...labelOf].map(([v, n]) => [n, v]));
  const cache = new Map();
  for (const [a, d] of insns) {
    const line = sourceOf(a, d, labelOf, refs, at);
    const relative = d.target !== undefined;
    const key = relative ? null : regs.forms.get(a) + line + '|' + Array.from({ length: d.len }, (_, k) => at(a + k)).join(','); // the same text can be other bytes (67h AC is lodsb too)
    let good = key !== null ? cache.get(key) : undefined;
    if (good === undefined) {
      const used = (line.match(/\b(?:loc|dat|tab)_[0-9a-f]{4}\b/g) || []).map((n) => `${n} equ ${hx(valueOf.get(n))}`).join('\n');
      const r = assemble(`${REGS[regs.forms.get(a)]}\n${used}\norg ${hx(a)}\n${line}\n`, { syntax: 'nasm' });
      good = r.ok && r.bytes.length === d.len && r.bytes.every((x, k) => x === at(a + k));
      if (key !== null) cache.set(key, good);
    }
    if (!good) asDb.add(a);
  }
  const does = describe(new Map([...insns].map(([a, d]) => [a, { text: d.text, len: d.len, to: d.target }])),
    entry, [...handlers, ...[...tables.values()].flat()], handlers, (a, dx, stop) => textFrom((i) => (inFile(dx + i) ? at(dx + i) : undefined), stop), // (DS is CS)
    undefined, isWatcom(bytes));
  const calls = [...insns.values()].filter((d) => d.target !== undefined && /^call/.test(d.text)).map((d) => d.target);
  const same = alike(routineFeatures([entry, ...handlers, ...calls], (a) => insns.get(a)), labelOf, likes);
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
    if (regs.lines.has(-1)) push(regs.lines.get(-1)); // (from the start on)
    push('');
    let a = org;
    while (a < end) {
      if (regs.lines.has(a)) { if (lines[lines.length - 1] !== '') push(''); push(regs.lines.get(a)); }
      if (labelOf.has(a)) { if (lines[lines.length - 1] !== '') push(''); if (same.has(a)) push(`; ${same.get(a)}`); for (const l of above(does.routines.get(a))) push(l); push(`${labelOf.get(a)}:`); }
      const d = insns.get(a);
      if (d && !asDb.has(a)) {
        push(described(sourceOf(a, d, labelOf, refs, at), does.lines.get(a)), a);
        a += d.len;
      } else if (d) {
        push(`        db ${Array.from({ length: d.len }, (_, k) => hx(at(a + k))).join(', ')}  ; ${d.text}`, a);
        a += d.len;
      } else if (tables.has(a)) {
        const entries = tables.get(a);
        for (let i = 0; i < entries.length; i += 6) push('        dw ' + entries.slice(i, i + 6).map((v) => labelOf.get(v) ?? hx(v)).join(', '), a + 2 * i);
        a += 2 * entries.length;
      } else {
        // data up to the next label or instruction, 16 bytes a line at most; text in quotes
        const data = (b) => b < end && !insns.has(b) && !tables.has(b) && (b === a || !labelOf.has(b));
        let b = a;
        while (data(b) && at(b) === at(a)) b++;
        if (b - a >= SAME) { push(`        times ${hx(b - a)} db ${hx(at(a))}`, a); a = b; continue; }
        b = a;
        while (b - a < 16 && data(b)) b++;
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
  return { text, ok, code, data: bytes.length - code, asDb: asDb.size, states: does.states };
}

const REGS = { 'r,rm': '%pragma pocketasm regs r,rm', 'rm,r': '%pragma pocketasm regs rm,r' };
const REGS_NOTES = { 'r,rm': '  ; mov ax, bx is 8B C3 here, not 89 D8 (other assemblers ignore this line)', 'rm,r': '  ; mov ax, bx is 89 D8 again' };
const SWITCH_COST = 3; // a switch must save more db lines than this

/**
 * The lines that make the assembler write register-to-register instructions the way the program's are encoded:
 * `mov ax, bx` as 89 D8 like nasm (rm,r), or as 8B C3 like most C and Pascal compilers (r,rm). A program can be made of
 * parts with different ones; single odd instructions in between aren't worth a switch. `code`: [address, length] of the
 * instructions; labelled(address): a good place for the line. Returns { lines: address -> the line before it (-1: at the top), forms:
 * instruction's address -> the form that's on there }.
 */
function regsPlan(code, at, labelled) {
  const list = [...code].sort((a, b) => a[0] - b[0]);
  const formOf = ([a, len]) => {
    let k = 0;
    while (k < len && PREFIX.has(at(a + k))) k++;
    const op = at(a + k);
    if (len - k !== 2 || at(a + k + 1) < 0xc0) return null;
    return (op >= 0x88 && op <= 0x8b) || (op < 0x40 && (op & 7) < 4) ? (op & 2 ? 'r,rm' : 'rm,r') : null;
  };
  const both = list.map((x, i) => ({ i, form: formOf(x) })).filter((x) => x.form);
  // the cheapest way through: an instruction in the other form costs 1, a switch SWITCH_COST (nasm's form is on at first)
  let cost = { 'rm,r': 0, 'r,rm': 1 };
  const from = [];
  for (const { form } of both) {
    const next = {}, step = {};
    for (const f of ['rm,r', 'r,rm']) {
      const other = f === 'rm,r' ? 'r,rm' : 'rm,r', stay = from.length === 0 || cost[f] <= cost[other] + SWITCH_COST;
      step[f] = stay ? f : other;
      next[f] = (stay ? cost[f] : cost[other] + SWITCH_COST) + (form === f ? 0 : 1);
    }
    cost = next;
    from.push(step);
  }
  const chosen = [];
  for (let k = both.length - 1, f = cost['rm,r'] <= cost['r,rm'] ? 'rm,r' : 'r,rm'; k >= 0; k--) { chosen[k] = f; f = from[k][f]; }
  const lines = new Map(), forms = new Map(), starts = new Map(); // starts: index in `list` -> the form from there on
  let on = 'rm,r';
  both.forEach(({ i }, k) => {
    if (chosen[k] === on) return;
    on = chosen[k];
    // in front of the last label since the instruction before; the first one: at the top of the source
    let p = k > 0 ? i : 0;
    if (k > 0) for (let q = i; q > both[k - 1].i; q--) if (labelled(list[q][0])) { p = q; break; }
    lines.set(k > 0 ? list[p][0] : -1, REGS[on] + REGS_NOTES[on]);
    starts.set(p, on);
  });
  on = 'rm,r';
  list.forEach(([a], i) => { on = starts.get(i) ?? on; forms.set(a, on); });
  return { lines, forms };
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
  // an immediate in its long form where the short one would do: strict word
  const op = at(a + k), wide = Array.from({ length: k }, (_, i) => at(a + i)).includes(0x66) ? 'dword' : 'word';
  if (op === 0x68) t = t.replace(/^(?:o32 )?push (?:d?word )?/, `push strict ${wide} `);
  else if (op === 0x69 || op === 0x81 || (op < 0x40 && (op & 7) === 5)) t = t.replace(/,(?:d?word )?(0x[0-9a-f]+)$/, (m, v) => (Number(v) < 0x80 || Number(v) >= (wide === 'word' ? 0xff80 : 0xffffff80) ? `,strict ${wide} ${v}` : m));
  // ndisasm's `mnemonic operands` with a space after the commas
  const sp = t.indexOf(' ');
  return sp < 0 ? t : t.slice(0, sp).padEnd(7) + ' ' + t.slice(sp + 1).replace(/,/g, ', ');
}

/** Each routine's instructions, from its start to the next one's or the end of the code there -> features(). */
function routineFeatures(starts, insnAt) {
  const all = new Set(starts), out = new Map();
  for (const start of all) {
    const texts = [];
    for (let p = start, d; (d = insnAt(p)) && (p === start || !all.has(p)); p += d.len) texts.push(d.text);
    out.set(start, features(texts));
  }
  return out;
}

/** An instruction's line, with what it does as a comment. */
const described = (line, what) => (what ? `        ${line}`.padEnd(38) + '  ; ' + what : '        ' + line);
/** A routine's description as comment lines: its sentences, as many on a line as fit. */
function above(sentences = []) {
  const out = [];
  for (const t of sentences) if (out.length && out[out.length - 1].length + t.length < 110) out[out.length - 1] += '. ' + t; else out.push('; ' + t);
  return out;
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

/* ------------------------------------------------------------------ .EXE */

/**
 * An MZ executable as source that assembles back to exactly the same file: a flat binary that starts with the MZ header
 * (PocketASM runs such a file as an .EXE, like DOS does), then the relocation table, the program image and whatever
 * follows it in the file. The image is split into segments where the program's segment values point (CS, SS, the words
 * the loader fixes up, far jump targets); every segment starts with a label s_XXXX, and seg_XXXX is its paragraph in
 * the image (computed from the labels). A relocated word is written as seg_XXXX. The code is followed from CS:IP (near
 * and far jumps and calls, jump tables); everything else is data. Where DS (ES, CS) is known (exe-segments.js), the data
 * the code uses gets labels: `mov dx, dat_0012_0034 - s_0012`. null if the header doesn't describe the file.
 */
function disassembleExe(bytes, name, dataFile, library, similar, guess, classify) {
  const w = (o) => (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8);
  const cblp = w(2), cp = w(4), nrel = w(6), hp = w(8), ss = w(0x0e), ip0 = w(0x14), cs0 = w(0x16), relOff = w(0x18);
  const H = hp * 16;
  if (cp === 0 || H < 0x1c || H >= bytes.length || (nrel && relOff < 0x1c) || relOff + 4 * nrel > H) return null; // (no relocations: any table offset, DJGPP writes 0)
  const imgEnd = Math.min(bytes.length, cp * 512 - (cblp ? 512 - cblp : 0));
  if (imgEnd <= H) return null;
  const N = imgEnd - H;
  const img = bytes.subarray(H, imgEnd);
  const at = (p) => (p >= 0 && p < N ? img[p] : 0);
  const word = (p) => at(p) | (at(p + 1) << 8);

  // relocations: the image positions of the words the loader fixes up
  const relocAt = new Set();
  for (let i = 0; i < nrel; i++) { const p = w(relOff + 4 * i + 2) * 16 + w(relOff + 4 * i); if (p + 1 < N) relocAt.add(p); }
  const paras = Math.ceil(N / 16);
  const segs = new Set([0]);
  const addSeg = (v) => { if (v < paras) segs.add(v); };
  addSeg(cs0); addSeg(ss);
  for (const p of relocAt) addSeg(word(p));

  /* 1. the code: positions in the image; each instruction remembers the segment and IP it was reached with */
  const insns = new Map(); // position -> { d, sg, ip }
  const owner = new Int32Array(N).fill(-1); // -1 free, -2 a jump table, else the instruction's position
  const targets = new Set([cs0 * 16 + ip0]);
  const tables = new Map(); // position -> { sg, entries: [offsets] }
  const work = [[cs0, ip0]];
  const follow = () => { while (work.length) {
    let [sg, ip] = work.pop();
    let ah = -1, bound = -1;
    for (;;) {
      const p = sg * 16 + ip;
      if (p < 0 || p >= N || insns.has(p) || owner[p] !== -1) break;
      const d = disasm((k) => at(p + k), ip);
      if (d.bad || p + d.len > N) break;
      let clash = false;
      for (let k = 0; k < d.len; k++) if (owner[p + k] !== -1) clash = true;
      if (clash) break;
      for (let k = 0; k < d.len; k++) owner[p + k] = p;
      insns.set(p, { d, sg, ip });
      const t = d.text, m = d.mnem;
      let stop = /^(ret|retf|iret|iretd|iretw|hlt)$/.test(m) || /^jmp/.test(t);
      if (d.target !== undefined) { const tp = sg * 16 + d.target; if (tp < N) { targets.add(tp); work.push([sg, d.target]); } }
      if (d.far && relocAt.has(p + d.len - 2)) { // jmp/call seg:off with a segment the loader fixes up
        const [fs, fo] = d.far, tp = fs * 16 + fo;
        addSeg(fs);
        if (tp < N) { targets.add(tp); work.push([fs, fo]); }
      }
      let mm;
      if ((mm = /^cmp (?:bx|bl|si|di|ax|al),(0x[0-9a-f]+|\d+)$/.exec(t))) bound = Number(mm[1]);
      // a jump table in the code segment: jmp/call word [cs:bx+table] (the entries are offsets in this segment)
      if ((mm = /^(?:jmp|call) (?:word )?\[cs:(?:bx|si|di)\+0x([0-9a-f]+)\]$/.exec(t))) jumpTable(sg, sg * 16 + parseInt(mm[1], 16), bound);
      if ((mm = /^mov ah,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]);
      else if ((mm = /^mov ax,(0x[0-9a-f]+|\d+)$/.exec(t))) ah = Number(mm[1]) >> 8;
      else if (/^int 0x2[07]$/.test(t)) stop = true;
      else if (t === 'int 0x21') { if (ah === 0x4c || ah === 0x31 || ah === 0x00) stop = true; ah = -1; }
      else if (/\b(ah|ax|eax)\b/.test(t) || /^(int|call|pop|mul|imul|div|idiv|cwd|cdq|lods|in |xchg)/.test(t)) ah = -1;
      ip = (ip + d.len) & 0xffff;
      if (stop) break;
    }
  } };
  follow();
  const guessed = guess ? findMore() : new Set();
  function jumpTable(sg, tp, bound) {
    if (tables.has(tp) || tp < 0 || tp >= N || owner[tp] !== -1) return;
    const max = bound >= 0 && bound < 256 ? bound + 1 : 64, entries = [];
    for (let i = 0; i < max; i++) {
      const e = tp + 2 * i;
      if (e + 1 >= N || owner[e] !== -1 || owner[e + 1] !== -1 || (i > 0 && (targets.has(e) || relocAt.has(e)))) break;
      const v = word(e), dest = sg * 16 + v;
      if (dest >= N || (dest >= tp && dest < e + 2) || (owner[dest] !== -1 && owner[dest] !== dest)) break;
      if (disasm((k) => at(dest + k), v).bad) break;
      entries.push(v);
    }
    if (bound < 0 && entries.length < 2) return; // (without a bound: at least two plausible entries)
    if (!entries.length) return;
    for (let i = 0; i < 2 * entries.length; i++) owner[tp + i] = -2;
    tables.set(tp, { sg, entries });
    for (const v of entries) { targets.add(sg * 16 + v); work.push([sg, v]); }
  }

  /**
   * Code nothing visible leads to (called through pointers, tables in the data segment, ...), found by how it looks:
   * far pointers the loader fixes up, routines that start with push bp / mov bp, sp, what directly follows known
   * code, and what tables of words point to. Each is taken only if the model (classify.js) finds that what it leads to, up to a ret or jmp, looks like
   * code. Returns the positions.
   */
  function findMore() {
    const found = new Set();
    const take = (sg, p, framed, sure) => {
      const ip = p - sg * 16;
      if (ip < 0 || ip > 0xffff || p >= N || owner[p] !== -1 || !classify({ at, N, insns, owner, relocAt }, sg, ip, framed, sure)) return false;
      found.add(p); targets.add(p); work.push([sg, ip]); follow();
      return true;
    };
    for (const rp of relocAt) if (rp >= 2 && owner[rp] === -1 && owner[rp - 2] === -1 && word(rp - 2)) { const sg = word(rp); if (sg < paras) take(sg, sg * 16 + word(rp - 2), false); }
    const looks = () => {
    for (let more = true; more;) {
      more = false;
      const starts = [...segs].sort((a, b) => a - b);
      let sg = -1, si = 0; // the code segment here: that of the code before it, or the segment that starts in between
      for (let p = 0; p < N; p++) {
        while (si < starts.length && starts[si] * 16 <= p) { if (starts[si] * 16 === p) sg = starts[si]; si++; }
        if (owner[p] >= 0) { sg = insns.get(owner[p]).sg; continue; }
        if (owner[p] !== -1 || sg < 0) continue;
        // padding before a routine's frame: the routine is what's tried (taken from the padding, it would get no name)
        if ((at(p) === 0 || at(p) === 0x90 || at(p) === 0xcc) && at(p + 1) === 0x55 && ((at(p + 2) === 0x8b && at(p + 3) === 0xec) || (at(p + 2) === 0x89 && at(p + 3) === 0xe5))) continue;
        const framed = at(p) === 0x55 && ((at(p + 1) === 0x8b && at(p + 2) === 0xec) || (at(p + 1) === 0x89 && at(p + 2) === 0xe5));
        let after = p > 0 && owner[p - 1] !== -1; // right after code, or after the padding behind it
        if (!after && at(p)) { let q = p - 1; while (q >= 0 && p - q < 16 && owner[q] === -1 && (at(q) === 0 || at(q) === 0x90 || at(q) === 0xcc)) q--; after = q >= 0 && owner[q] !== -1; }
        if ((framed || after) && take(sg, p, framed)) more = true;
      }
    }
    };
    // Tables of offsets (routines called through them, wherever they lie): words one after the other that point into a
    // code segment, most of them to what the model takes for code. What is found there can be followed by more code, so
    // both take turns.
    const said = new Map(); // (asking takes time, and many words point to the same places)
    for (let before = -1; before !== found.size;) {
      looks();
      before = found.size;
      for (const sg of new Set([...insns.values()].map((i) => i.sg))) {
        const into = (o) => { const p = sg * 16 + word(o); return o >= 0 && o + 1 < N && owner[o] < 0 && word(o) && p < N && (owner[p] === -1 || insns.has(p)); };
        for (let o = 0; o + 1 < N; o++) {
          if (!into(o) || into(o - 2)) continue; // where a table would start
          const entries = new Set();
          for (let e = o; into(e); e += 2) entries.add(sg * 16 + word(e));
          if (entries.size < 2) continue;
          const looksRight = (p) => {
            if (insns.has(p)) return true;
            const ip = p - sg * 16, key = sg * N + p;
            if (ip < 0 || at(p) === 0 || at(p) === 0x90 || at(p) === 0xcc) return false;
            let yes = said.get(key);
            if (yes === undefined) said.set(key, (yes = classify({ at, N, insns, owner, relocAt }, sg, ip, false, SURE)));
            return yes;
          };
          const code = [...entries].filter(looksRight);
          if (code.length < TABLE * entries.size) continue; // numbers that only look like offsets (a sine table, row offsets)
          for (const p of code) take(sg, p, false, SURE);
        }
      }
    }
    return found;
  }

  /* 2. names */
  const segList = [...segs].sort((a, b) => a - b);
  const segOf = (p) => { let lo = 0, hi = segList.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (segList[mid] * 16 <= p) lo = mid; else hi = mid - 1; } return segList[lo]; };
  const segName = (v) => 'seg_' + h4(v);
  const segLabel = (v) => 's_' + h4(v);
  const labelOf = new Map(); // position -> name
  const nameAt = (p) => { const S = segOf(p); return `loc_${h4(S)}_${h4(p - S * 16)}`; };
  for (const p of targets) if (insns.has(p)) labelOf.set(p, nameAt(p));
  // routines of a compiler's library, known by their bytes (fingerprints.js), get its name: memcpy_2999_0189
  const libraryNames = new Map(); // position -> name
  for (const p of targets) {
    const found = insns.has(p) && library.match(img, p);
    if (found) { libraryNames.set(p, found); labelOf.set(p, found + nameAt(p).slice(3)); }
  }
  for (const tp of tables.keys()) { const S = segOf(tp); labelOf.set(tp, `tab_${h4(S)}_${h4(tp - S * 16)}`); }
  // data the code points at, where the segment is known: position of the instruction -> { lit, S, to }
  const tableAt = ({ d, sg }) => {
    const mm = /^(?:jmp|call) (?:word )?\[cs:(?:bx|si|di)\+0x([0-9a-f]+)\]$/.exec(d.text), tab = mm && tables.get(sg * 16 + parseInt(mm[1], 16));
    return tab ? tab.entries.map((v) => tab.sg * 16 + v) : null;
  };
  const known = segmentsAt(insns, cs0 * 16 + ip0, (p) => (relocAt.has(p) ? word(p) : null), tableAt, [...targets].filter((p) => insns.has(p)));
  const refs = new Map();
  const addRef = (p, S, lit) => {
    if (typeof S !== 'number' || !segs.has(S)) return;
    const to = S * 16 + Number(lit), { d } = insns.get(p);
    if (to >= N || !(insns.has(to) || tables.has(to) || (owner[to] === -1 && !relocAt.has(to - 1)))) return; // (no label possible there)
    for (let k = 0; k < d.len - 1; k++) if (relocAt.has(p + k) && word(p + k) === Number(lit)) return; // (a segment value with the same number)
    refs.set(p, { lit, S, to });
  };
  for (const [p, { d, sg }] of insns) {
    const st = known.get(p), t = d.text;
    let mm;
    if (d.target !== undefined || (/^(jmp|call) /.test(t) && tableAt({ d, sg }))) continue;
    // [0x12]: always an address; [bx+0x123] only from 100h up (below, it's rather a field of what bx points at)
    if ((mm = /\[(?:(cs|ds|es):)?(?:(?:bx|si|di)(?:\+(?:si|di))?\+(?=0x[0-9a-f]{3}))?(0x[0-9a-f]{1,4})\]/.exec(t))) addRef(p, mm[1] === 'cs' ? sg : st?.[mm[1] ?? 'ds'], mm[2]);
    else if ((mm = /^mov (?:si|bx),(0x[0-9a-f]{3,4})$/.exec(t))) addRef(p, st?.ds, mm[1]);
    else if ((mm = /^mov dx,(0x[0-9a-f]{1,4})$/.exec(t))) {
      // DX is as often a port or a count: only when DOS gets it as DS:DX
      for (let q = p + d.len, n = 0; n < 8 && insns.has(q); n++) {
        const u = insns.get(q).d;
        if (u.text === 'int 0x21') { if (DS_DX.has(known.get(q)?.ah) && st && known.get(q).ds === st.ds) addRef(p, st.ds, mm[1]); break; }
        if (u.target !== undefined || /^(jmp|call|int|ret|iret|pop|xchg|mul|imul|div|idiv|cwd|cdq)|\b(e?dx|d[lh])\b/.test(u.text)) break;
        q += u.len;
      }
    }
  }
  for (const { to } of refs.values()) if (!labelOf.has(to)) labelOf.set(to, insns.has(to) ? nameAt(to) : nameAt(to).replace('loc', 'dat'));
  const outSegs = new Set(); // segment values outside the image (seg_XXXX equ the number), known before writing
  for (const p of relocAt) if (!segs.has(word(p))) outSegs.add(word(p));
  for (const [p, { d }] of insns) if (d.far && relocAt.has(p + d.len - 2) && !segs.has(d.far[0])) outSegs.add(d.far[0]);
  const segRef = (v) => { if (!segs.has(v)) outSegs.add(v); return segName(v); };
  const offIn = (S, p) => (labelOf.has(p) ? `${labelOf.get(p)} - ${segLabel(S)}` : hx(p - S * 16));

  // an instruction's source: labels for jumps, seg_XXXX for fixed-up words; null if that can't be written safely
  const lineOf = (p, ins) => {
    const { d, sg } = ins;
    const tp = d.target !== undefined ? sg * 16 + d.target : undefined;
    const lab = new Map(); if (tp !== undefined && labelOf.has(tp)) lab.set(tp, labelOf.get(tp));
    let t = sourceOf(p, { ...d, target: tp }, lab, new Map(), at);
    const ref = refs.get(p);
    if (ref) t = t.replace(new RegExp(`${ref.lit}(\\]|$)`), `${offIn(ref.S, ref.to)}$1`);
    const inside = [];
    for (let k = 0; k < d.len - 1; k++) if (relocAt.has(p + k)) inside.push(p + k);
    if (d.far && relocAt.has(p + d.len - 2)) {
      const [fs, fo] = d.far;
      t = t.replace(`${hx(fs)}:${hx(fo)}`, `${segRef(fs)}:${segs.has(fs) ? offIn(fs, fs * 16 + fo) : hx(fo)}`);
      inside.splice(inside.indexOf(p + d.len - 2), 1);
    }
    const tm = /\[cs:(?:bx|si|di)\+(0x[0-9a-f]+)\]/.exec(t);
    if (tm && /^(jmp|call)/.test(d.text)) { const tp = sg * 16 + Number(tm[1]); if (tables.has(tp) && labelOf.has(tp)) t = t.replace(`+${tm[1]}]`, `+${labelOf.get(tp)} - ${segLabel(segOf(tp))}]`); }
    for (const rp of inside) {
      const v = word(rp), re = new RegExp(`(^|[\\s,\\[+:])${hx(v)}(?![0-9a-fx])`, 'g');
      if ((t.match(re) || []).length !== 1) return null;
      t = t.replace(re, `$1${segRef(v)}`);
    }
    return t;
  };

  /* 3. each instruction on its own (at its address, the names as their values); then the whole file */
  const asDb = new Set();
  const regs = regsPlan([...insns].map(([p, ins]) => [p, ins.d.len]), at, (p) => labelOf.has(p));
  const nameValue = (n) => {
    let mm;
    if ((mm = /^seg_([0-9a-f]{4})$/.exec(n))) return parseInt(mm[1], 16);
    if ((mm = /^s_([0-9a-f]{4})$/.exec(n))) return H + parseInt(mm[1], 16) * 16;
    if ((mm = /^\w+_([0-9a-f]{4})_([0-9a-f]{4})$/.exec(n))) return H + parseInt(mm[1], 16) * 16 + parseInt(mm[2], 16); // (loc_, dat_, a library routine's name)
    return 0;
  };
  const cache = new Map();
  for (const [p, ins] of insns) {
    const line = lineOf(p, ins);
    if (line === null) { asDb.add(p); continue; }
    const key = ins.d.target !== undefined || ins.d.far ? null : regs.forms.get(p) + line + '|' + Array.from({ length: ins.d.len }, (_, k) => at(p + k)).join(',');
    let good = key !== null ? cache.get(key) : undefined;
    if (good === undefined) {
      const used = [...new Set(line.match(/\b(?:(?:seg|s)_[0-9a-f]{4}|\w+_[0-9a-f]{4}_[0-9a-f]{4})\b/g) || [])].map((n) => `${n} equ ${hx(nameValue(n))}`).join('\n');
      const r = assemble(`${REGS[regs.forms.get(p)]}\n${used}\norg ${hx(H + p)}\n${line}\n`, { syntax: 'nasm' });
      good = r.ok && r.bytes.length === ins.d.len && r.bytes.every((x, k) => x === at(p + k));
      if (key !== null) cache.set(key, good);
    }
    if (!good) asDb.add(p);
  }

  const entries = [...tables.values()].flatMap(({ sg, entries: e }) => e.map((v) => sg * 16 + v));
  const jumpedTo = new Set([...insns.values()].filter(({ d }) => d.target !== undefined).map(({ d, sg }) => sg * 16 + d.target));
  const does = describe(new Map([...insns].map(([p, { d, sg }]) => {
    let fixed = false;
    for (let k = 0; k < d.len - 1; k++) if (relocAt.has(p + k)) fixed = true;
    const to = d.target !== undefined ? sg * 16 + d.target : d.far && relocAt.has(p + d.len - 2) ? d.far[0] * 16 + d.far[1] : undefined;
    return [p, { text: d.text, len: d.len, to, fixed }];
  })), cs0 * 16 + ip0, entries, [...guessed].filter((p) => !jumpedTo.has(p)), (p, dx, stop) => {
    const S = known.get(p)?.ds;
    return typeof S === 'number' ? textFrom((i) => (S * 16 + dx + i < N ? at(S * 16 + dx + i) : undefined), stop) : null;
  }, libraryNames, isWatcom(bytes));

  // routines: what is called, found by how it looks, or a library's
  const calls = [...insns.values()].flatMap(({ d, sg }) => (!/^call/.test(d.text) ? [] : d.target !== undefined ? [sg * 16 + d.target] : d.far ? [d.far[0] * 16 + d.far[1]] : []));
  const starts = [cs0 * 16 + ip0, ...calls, ...libraryNames.keys(), ...[...guessed].filter((p) => !jumpedTo.has(p))];
  const same = alike(routineFeatures(starts, (p) => insns.get(p)?.d), labelOf, similar, libraryNames);

  const imgSegs = segList.filter((v) => v * 16 < N);
  let text = '', ok = false;
  for (let pass = 0; pass < 40; pass++) {
    const lines = [], lineAddr = [];
    const push = (s, a = -1) => { lines.push(s); lineAddr.push(a); };
    const field = (expr, value, literal, what) => push(`        dw ${expr === null || literal !== value ? hx(literal) : expr}`.padEnd(44) + `; ${what}`);
    push(`; ${name}, disassembled by PocketASM. Assembling this file gives exactly the same bytes: the MZ header, the`);
    push('; relocation table, the program (and whatever follows it in the file). PocketASM runs it as an .EXE.');
    push('; The program is split into segments where its segment values point; s_XXXX labels a segment, seg_XXXX is');
    push('; its paragraph (what the loader adds the load segment to: the relocation table lists those words by address).');
    push('; Code the disassembler could follow is written as instructions; the rest as db. db lines with an instruction');
    push('; in the comment are code the assembler would encode differently.');
    push('');
    push('        org 0');
    if (regs.lines.has(-1)) push(regs.lines.get(-1)); // (from the start on)
    push('');
    for (const v of imgSegs) push(`${segName(v)} equ (${segLabel(v)} - image) / 16`);
    for (const v of [...outSegs].sort((a, b) => a - b)) push(`${segName(v)} equ ${hx(v)}`.padEnd(44) + '; (beyond the program in the file)');
    push('');
    push('; the MZ header');
    push(`        db '${String.fromCharCode(bytes[0], bytes[1])}'`);
    field('(image_end - $$) % 512', imgEnd % 512, cblp, 'bytes in the last 512-byte page');
    field('(image_end - $$ + 511) / 512', Math.ceil(imgEnd / 512), cp, '512-byte pages');
    field('(reloc_end - reloc_table) / 4', nrel, nrel, 'relocations');
    field('(image - $$) / 16', hp, hp, 'header size in paragraphs');
    field(null, 0, w(0x0a), 'memory needed after the program (paragraphs)');
    field(null, 0, w(0x0c), 'memory wanted after the program (paragraphs)');
    field(segs.has(ss) && ss * 16 < N ? segName(ss) : null, ss, ss, 'SS');
    field(null, 0, w(0x10), 'SP');
    field(null, 0, w(0x12), 'checksum');
    field(labelOf.has(cs0 * 16 + ip0) && segs.has(cs0) ? `${labelOf.get(cs0 * 16 + ip0)} - ${segLabel(cs0)}` : null, ip0, ip0, 'IP');
    field(segs.has(cs0) ? segName(cs0) : null, cs0, cs0, 'CS');
    field('reloc_table - $$', Math.max(relOff, 0x1c), relOff, 'the relocation table');
    field(null, 0, w(0x1a), 'overlay number');
    for (let o = 0x1c; o < relOff; o += 16) push('        db ' + dbList(bytes.subarray(o, Math.min(relOff, o + 16))));
    push('reloc_table:');
    for (let i = 0; i < nrel; i += 4) {
      const pairs = [];
      for (let k = i; k < Math.min(nrel, i + 4); k++) pairs.push(`${hx(w(relOff + 4 * k))}, ${hx(w(relOff + 4 * k + 2))}`);
      push('        dw ' + pairs.join(',  '));
    }
    push('reloc_end:');
    const padStart = Math.max(relOff, 0x1c) + 4 * nrel;
    if (padStart < H) {
      if (bytes.subarray(padStart, H).every((x) => x === 0)) push(`        times ${hx(H - padStart)} db 0`);
      else for (let o = padStart; o < H; o += 16) push('        db ' + dbList(bytes.subarray(o, Math.min(H, o + 16))));
    }
    push('');
    push('image:');
    let p = 0;
    const placed = new Set(); // segment labels written (the others start inside an instruction: an equ at the end)
    while (p < N) {
      if (regs.lines.has(p)) { if (lines[lines.length - 1] !== '') push(''); push(regs.lines.get(p)); }
      if (segs.has(p / 16) && p % 16 === 0) { push(''); push(`${segLabel(p / 16)}:`); placed.add(p / 16); }
      if (labelOf.has(p)) { if (lines[lines.length - 1] !== '' && !/^s_/.test(lines[lines.length - 1])) push(''); if (libraryNames.has(p)) push(`; ${libraryNames.get(p)}: a routine of a compiler's library, recognised by its bytes`); if (same.has(p)) push(`; ${same.get(p)}`); for (const l of above(does.routines.get(p))) push(l); push(`${labelOf.get(p)}:${guessed.has(p) ? '  ; (nothing visible leads here: found by how it looks)' : ''}`); }
      const ins = insns.get(p);
      if (ins && !asDb.has(p)) { push(described(lineOf(p, ins), does.lines.get(p)), H + p); p += ins.d.len; continue; }
      if (ins) {
        // as data: the fixed-up words stay seg_XXXX
        let q = p, first = true;
        const end = p + ins.d.len;
        while (q < end) {
          if (relocAt.has(q) && q + 1 < end) { push(`        dw ${segRef(word(q))}`, first ? H + p : -1); q += 2; first = false; continue; }
          let r = q;
          while (r < end && !(relocAt.has(r) && r + 1 < end)) r++;
          push(`        db ${Array.from({ length: r - q }, (_, k) => hx(at(q + k))).join(', ')}${first ? `  ; ${ins.d.text}` : ''}`, first ? H + p : -1);
          first = false; q = r;
        }
        p = end;
        continue;
      }
      if (tables.has(p)) {
        const { sg, entries } = tables.get(p);
        for (let i = 0; i < entries.length; i += 4) push('        dw ' + entries.slice(i, i + 4).map((v) => offIn(sg, sg * 16 + v)).join(', '));
        p += 2 * entries.length;
        continue;
      }
      if (relocAt.has(p) && p + 1 < N && owner[p + 1] === -1) { push(`        dw ${segRef(word(p))}`); p += 2; continue; }
      const data = (q) => q < N && !insns.has(q) && !tables.has(q) && !relocAt.has(q) && (q === p || (!labelOf.has(q) && !(segs.has(q / 16) && q % 16 === 0)));
      let q = p;
      while (data(q) && at(q) === at(p)) q++;
      if (q - p >= SAME) { push(`        times ${hx(q - p)} db ${hx(at(p))}`); p = q; continue; }
      q = p;
      while (q - p < 16 && data(q)) q++;
      if (q === p) q = p + 1;
      push('        db ' + dbList(img.subarray(p, q)));
      p = q;
    }
    push('image_end:');
    const inside = imgSegs.filter((v) => !placed.has(v));
    if (inside.length) {
      push('');
      push('; segments that start inside an instruction or a data word (no label possible there)');
      for (const v of inside) push(`${segLabel(v)} equ image + ${hx(v * 16)}`);
    }
    const apart = dataFile && bytes.length - imgEnd >= DATA_APART;
    if (apart) {
      push('');
      push('; what follows the program in the file (the loader doesn\'t load it: overlays, data, debug information),');
      push('; kept in a file of its own');
      push(`        incbin '${dataFile}'`);
    } else if (imgEnd < bytes.length) {
      push('');
      push('; what follows the program in the file (the loader doesn\'t load it: overlays, data, debug information)');
      for (let o = imgEnd; o < bytes.length; o += 16) push('        db ' + dbList(bytes.subarray(o, Math.min(bytes.length, o + 16))));
    }
    text = lines.join('\n') + '\n';
    const r = assemble(text, { syntax: 'nasm', binary: () => bytes.subarray(imgEnd) });
    if (!r.ok) {
      let changed = false;
      for (const e of r.errors) { const la = lineAddr[e.line - 1]; if (la >= 0 && insns.has(la - H) && !asDb.has(la - H)) { asDb.add(la - H); changed = true; } }
      if (!changed) break;
      continue;
    }
    let changed = false;
    for (const s of r.stmts) {
      const la = lineAddr[s.line - 1];
      if (la === undefined || la < 0) continue;
      const q = la - H;
      if (!insns.has(q) || asDb.has(q)) continue;
      const len = insns.get(q).d.len;
      if (s.bytes.length !== len || (s.addr === la && !s.bytes.every((x, k) => x === at(q + k)))) { asDb.add(q); changed = true; }
    }
    if (!changed) { ok = r.bytes.length === bytes.length && r.bytes.every((x, i) => x === bytes[i]); break; }
  }
  let code = 0;
  for (const [p, ins] of insns) if (!asDb.has(p)) code += ins.d.len;
  return { text, ok, code, data: bytes.length - code, asDb: asDb.size, segments: imgSegs.length, relocations: nrel, guessed: guessed.size, instructions: [...insns].map(([p, { d }]) => [p, d.len]), segmentsAt: known, states: does.states,
    ...(text.includes(`incbin '${dataFile}'`) ? { dataBytes: bytes.slice(imgEnd) } : {}) };
}
