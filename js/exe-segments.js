// exe-segments.js - which segment DS and ES point to at each instruction of a disassembled .EXE, so the source can name
// the data (disasm-source.js).
//
// Segment values come from the words the loader fixes up (`mov ax, seg` / `mov ds, ax`, `push seg` / `pop ds`) and from CS
// (`push cs` / `pop ds`). They are followed through registers, the stack, jumps and calls. Where several paths meet, a
// value stays only if all of them agree. Paths the disassembler can't see (a call through a pointer into a routine that is
// also called directly) are not known here. The names never change the bytes: a name stands for the same number.
//
// 1. Each routine by itself, starting with symbols ('Eds': DS as the caller had it): what DS, ES and BP are when it
//    returns, and how many words it takes off the stack. Repeated until nothing changes (routines call each other).
// 2. The whole program from its entry point, with those results at the calls.

const R16 = ['ax', 'bx', 'cx', 'dx', 'si', 'di', 'bp'];
const MENTIONS = { ax: /\b(e?ax|al|ah)\b/, bx: /\b(e?bx|bl|bh)\b/, cx: /\b(e?cx|cl|ch)\b/, dx: /\b(e?dx|dl|dh)\b/, si: /\be?si\b/, di: /\be?di\b/, bp: /\be?bp\b/ };
const KEYS = ['ds', 'es', ...R16, 'ah'];
const COND = /^(j(?!mp)\w+|loop\w*)$/;

/*
 * A state: KEYS -> a value or null (not known). Values: a number (a segment; AH: the byte), 'Eds' 'Ees' 'Ebp' (as at the
 * routine's start), 'F<n>' (BP: the stack pointer when `n` words were on the stack).
 * The stack: depth (words since the routine's start), vals ([index, value] of the known ones), known (false: depth only
 * counts from somewhere, after a path whose stack use isn't known).
 */
const fresh = (init) => ({ ...Object.fromEntries(KEYS.map((k) => [k, null])), ...init, depth: 0, vals: [], known: true });

/** What holds on both paths; null if that's just `a`. */
function meet(a, b) {
  const m = { ...a };
  let changed = false;
  for (const k of KEYS) if (a[k] !== null && a[k] !== b[k]) { m[k] = null; changed = true; }
  if (a.known && !(b.known && b.depth === a.depth)) { m.known = false; changed = true; }
  const vals = a.vals.filter(([i, v]) => b.vals.some(([j, x]) => x === v && a.depth - i === b.depth - j));
  if (vals.length !== a.vals.length) { m.vals = vals; changed = true; }
  return changed ? m : null;
}

const push = (s, n, v = null) => { s.depth += n; if (v !== null) s.vals = [...s.vals, [s.depth - 1, v]]; };
function pop(s, n) {
  const v = n === 1 ? s.vals.find(([i]) => i === s.depth - 1)?.[1] ?? null : null;
  s.depth -= n;
  if (s.vals.some(([i]) => i >= s.depth)) s.vals = s.vals.filter(([i]) => i < s.depth);
  return v;
}
const lose = (s) => { s.known = false; s.vals = []; };
function spFromBp(s) {
  const f = typeof s.bp === 'string' && s.bp[0] === 'F' ? Number(s.bp.slice(1)) : -1;
  if (f < 0) { lose(s); return; }
  s.vals = s.known ? s.vals.filter(([i]) => i < f) : [];
  s.depth = f; s.known = true;
}
function set(s, reg, v) { s[reg] = v; if (reg === 'ax') s.ah = null; }

/** One instruction (not a call) as a function that changes a state. sg: its code segment; seg: the fixed-up immediate, or null. */
function compile(d, sg, seg) {
  const t = d.text;
  let m;
  if ((m = /^mov (ds|es),(\w+)$/.exec(t))) { const [, to, from] = m; return (s) => { s[to] = s[from] ?? null; }; }
  if ((m = /^mov ([a-d]x|si|di|bp),(cs|ds|es|[a-d]x|si|di)$/.exec(t))) { const [, to, from] = m; return (s) => set(s, to, from === 'cs' ? sg : s[from]); }
  if (t === 'mov bp,sp') return (s) => { s.bp = s.known && s.depth >= 0 ? 'F' + s.depth : null; };
  if (t === 'mov sp,bp') return spFromBp;
  if (t === 'leave') return (s) => { spFromBp(s); s.bp = pop(s, 1); };
  if ((m = /^enter (0x[0-9a-f]+),0x0$/.exec(t))) {
    const n = Number(m[1]);
    return (s) => { push(s, 1, s.bp); s.bp = s.known && s.depth >= 0 ? 'F' + s.depth : null; if (n & 1) lose(s); else push(s, n / 2); };
  }
  if ((m = /^mov ([a-d]x|si|di|bp),0x[0-9a-f]+$/.exec(t)) && seg !== null) { const r = m[1]; return (s) => set(s, r, seg); }
  if ((m = /^mov a([hx]),(0x[0-9a-f]+)$/.exec(t))) { const v = m[1] === 'h' ? Number(m[2]) : Number(m[2]) >> 8; return (s) => { s.ax = null; s.ah = v; }; }
  if ((m = /^mov ([a-d])l,/.exec(t))) { const r = m[1] + 'x'; return (s) => { s[r] = null; }; } // (AH stays)
  if ((m = /^push (cs|ds|es|[a-d]x|si|di|bp)$/.exec(t))) { const r = m[1]; return (s) => push(s, 1, r === 'cs' ? sg : s[r]); }
  if ((m = /^pop (ds|es|[a-d]x|si|di|bp)$/.exec(t))) { const r = m[1]; return (s) => set(s, r, pop(s, 1)); }
  if (/^push word 0x/.test(t)) return (s) => push(s, 1, seg);
  if (/^(o32 )?push /.test(t)) { const n = /^o32|^push (dword|e[a-z][a-z]\b)/.test(t) ? 2 : 1; return (s) => push(s, n); }
  if ((m = /^pop (dword |e([a-z][a-z])$)?/.exec(t))) { const n = m[1] ? 2 : 1, r = m[2]; if (r === 'sp' || t === 'pop sp') return lose; return (s) => { pop(s, n); if (r) set(s, r, null); }; }
  if ((m = /^(pusha|pushf)([wd]?)$/.exec(t))) { const n = (m[1] === 'pusha' ? 8 : 1) * (m[2] === 'd' ? 2 : 1); return (s) => push(s, n); }
  if ((m = /^popf([wd]?)$/.exec(t))) { const n = m[1] === 'd' ? 2 : 1; return (s) => { pop(s, n); }; }
  if ((m = /^popa([wd]?)$/.exec(t))) { const n = m[1] === 'd' ? 16 : 8; return (s) => { pop(s, n); for (const r of R16) set(s, r, null); }; }
  if ((m = /^(add|sub) sp,(?:byte |word )?([+-]?)(0x[0-9a-f]+)$/.exec(t))) {
    const n = Number(m[3]) * (m[2] === '-' ? -1 : 1) * (m[1] === 'add' ? 1 : -1);
    if (n & 1 || Math.abs(n) >= 0x8000) return lose;
    return (s) => { if (n > 0) pop(s, n / 2); else push(s, -n / 2); };
  }
  if ((m = /^int 0x([0-9a-f]+)$/.exec(t))) {
    const dos = m[1] === '21';
    return (s) => {
      // DOS keeps DS and ES but for a few services; other interrupts may return a segment in ES
      if (!dos || s.ah === null || [0x2f, 0x34, 0x35, 0x52].includes(s.ah)) s.es = null;
      if (dos && [0x1b, 0x1c, 0x1f, 0x32].includes(s.ah)) s.ds = null;
      for (const r of R16) if (r !== 'bp') set(s, r, null);
    };
  }
  if (/^(cmp|test|out|nop|cl[cdi]|st[cdi]|cmc|j\w+)\b/.test(t) || (/^mov (byte |word |dword )?\[/.test(t))) return null; // (no register changes)
  // anything else: forget the registers it mentions or changes without saying so
  const kill = R16.filter((r) => MENTIONS[r].test(t));
  const op = t.split(' ')[t.startsWith('rep') ? 1 : 0];
  if (/^(mul|imul|div|idiv|cwd|cdq|rdtsc|cpuid|cmpxchg\w*)$/.test(op)) kill.push('ax', 'dx');
  if (op === 'cpuid') kill.push('bx', 'cx');
  if (/^(cbw|cwde|aa[amsd]|da[as]|lahf|salc|xlatb?|in|fstsw|fnstsw)$/.test(op)) kill.push('ax');
  if (/^(movs|cmps|stos|lods|scas|ins|outs)[bwd]?$/.test(op)) kill.push('ax', 'cx', 'si', 'di');
  if (/^loop/.test(op)) kill.push('cx');
  const sp = /\be?sp\b/.test(t.replace(/\[[^\]]*\]/, ''));
  const segs = [...t.replace(/\[[^\]]*\]/, '').matchAll(/\b(ds|es)\b/g)].map((x) => x[1]);
  if (op === 'lds' || op === 'les') segs.push(op.slice(1));
  if (!kill.length && !sp && !segs.length) return null;
  return (s) => { for (const r of kill) set(s, r, null); for (const r of segs) s[r] = null; if (sp) lose(s); };
}

/**
 * insns: Map position -> { d, sg, ip } (positions in the image, sg: the code segment as a paragraph of the image);
 * entry: the program's first instruction; segAt(p): the fixed-up word at p, or null; tableAt(insn): the positions its
 * jump table leads to, or null; others: routines nothing visible calls (looked at only where the program's own paths
 * don't come by, with nothing known at their start). Returns Map position -> { ds, es, ah }: the known values before each instruction it reaches.
 */
export function segmentsAt(insns, entry, segAt, tableAt, others = []) {
  const code = new Map(); // position -> { run, next, to: [positions] | null (can't be followed), kind }
  for (const [p, ins] of insns) {
    const { d, sg, ip } = ins, t = d.text, next = sg * 16 + ((ip + d.len) & 0xffff);
    const c = { run: null, next, to: [], kind: 'op', far: false, args: 0 };
    let m;
    if ((m = /^(retf?)(?: 0x([0-9a-f]+))?$/.exec(t))) { c.kind = 'ret'; c.far = m[1] === 'retf'; c.args = m[2] ? parseInt(m[2], 16) : 0; }
    else if (/^(iret\w*|hlt|int 0x2[07])$/.test(t)) c.kind = 'end';
    else if (/^(jmp|call)\b/.test(t)) {
      c.kind = t.startsWith('jmp') ? 'jmp' : 'call';
      if (d.target !== undefined) c.to = [sg * 16 + d.target];
      else if (d.far && segAt(p + d.len - 2) !== null) { c.to = [d.far[0] * 16 + d.far[1]]; c.far = true; }
      else c.to = tableAt(ins);
      if (c.to && !c.to.every((x) => insns.has(x))) c.to = null;
    } else {
      if (d.target !== undefined && COND.test(d.mnem)) c.to = insns.has(sg * 16 + d.target) ? [sg * 16 + d.target] : null;
      c.run = compile(d, sg, d.len >= 3 ? segAt(p + d.len - 2) : null);
    }
    code.set(p, c);
  }

  const results = new Map(); // routine -> what it returns with (missing: it hasn't returned yet)
  /** The state after a call, or null if no called routine returns. */
  const afterCall = (s, c) => {
    const n = { ...s };
    for (const r of R16) if (r !== 'bp') set(n, r, null);
    if (!c.to) { n.ds = n.es = null; lose(n); return n; } // (BP: compilers' routines keep it)
    let out = null;
    for (const f of c.to) {
      const res = results.get(f);
      if (!res) continue;
      const x = { ...n }, back = (v, k) => (v === 'E' + k ? s[k] : typeof v === 'number' ? v : null);
      for (const k of ['ds', 'es', 'bp']) x[k] = back(res[k], k);
      // words it takes off besides the return address (`push cs` / `call` near / `retf`: the CS too)
      const words = res.pops === null || (c.far && !res.far) ? null : res.pops + (res.far && !c.far ? 1 : 0);
      if (words === null) lose(x); else pop(x, words);
      out = out ? meet(out, x) ?? out : x;
    }
    return out;
  };
  /** Follows the code from `starts`: position -> state before it. onReturn(state, code) at each ret; calls: enter the routines too. */
  const follow = (starts, { onReturn = null, calls = false }) => {
    const at = new Map(), work = [];
    const go = (p, s) => {
      if (!insns.has(p)) { onReturn?.(null); return; }
      const old = at.get(p), m = old ? meet(old, s) : s;
      if (m) { at.set(p, m); work.push(p); }
    };
    for (const [p, s] of starts) go(p, s);
    while (work.length) {
      const p = work.pop(), c = code.get(p), s = at.get(p);
      if (c.kind === 'end') continue;
      if (c.kind === 'ret') { onReturn?.(s, c); continue; }
      if (c.kind === 'jmp') { if (c.to) for (const x of c.to) go(x, s); else onReturn?.(null); continue; }
      if (c.kind === 'call') {
        if (calls && c.to) for (const x of c.to) go(x, fresh({ ds: s.ds, es: s.es }));
        const n = afterCall(s, c);
        if (n) go(c.next, n);
        continue;
      }
      if (insns.get(p).d.text === 'int 0x21' && [0x00, 0x31, 0x4c].includes(s.ah)) continue; // the program ends
      let n = s;
      if (c.run) { n = { ...s }; c.run(n); }
      if (c.to) for (const x of c.to) go(x, n); else onReturn?.(null);
      go(c.next, n);
    }
    return at;
  };

  /* 1. the routines; one is looked at again when a routine it calls changed */
  const callers = new Map(); // routine -> routines that call it
  const todo = new Set();
  for (const c of code.values()) if (c.kind === 'call' && c.to) for (const f of c.to) todo.add(f);
  for (const f of todo) { // (a Set: what's added while iterating comes again)
    todo.delete(f);
    let res = null;
    const at = follow([[f, fresh({ ds: 'Eds', es: 'Ees', bp: 'Ebp' })]], { onReturn: (s, c) => {
      const pops = s && s.known && s.depth === 0 && !(c.args & 1) ? c.args / 2 : null;
      const x = s ? { ds: s.ds, es: s.es, bp: s.bp, pops, far: c.far } : { ds: null, es: null, bp: null, pops: null, far: false };
      if (!res) { res = x; return; }
      for (const k of ['ds', 'es', 'bp', 'pops']) if (res[k] !== x[k]) res[k] = null;
      if (res.far !== x.far) res.pops = null;
    } });
    for (const p of at.keys()) { const c = code.get(p); if (c.kind === 'call' && c.to) for (const g of c.to) { if (!callers.has(g)) callers.set(g, new Set()); callers.get(g).add(f); } }
    const old = results.get(f);
    if (res && (!old || Object.keys(res).some((k) => res[k] !== old[k]))) { results.set(f, res); for (const g of callers.get(f) || []) todo.add(g); }
  }

  /* 2. the program */
  const at = follow([[entry, fresh({})]], { calls: true });
  for (const [p, s] of follow(others.filter((x) => !at.has(x)).map((x) => [x, fresh({})]), {})) if (!at.has(p)) at.set(p, s);
  return at;
}
