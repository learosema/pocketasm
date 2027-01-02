// params.js - what parameters a disassembled program's routines take, as comments (#262; describe.js puts them above the
// routine).
//
// 1. How many bytes: `ret 6` (the routine removes them: Pascal, QuickBASIC), or `add sp, 6` after the calls (the caller
//    does: C). Near or far from the ret. A value comes back if the routine sets AX and a caller reads it.
// 2. Kinds, from how [bp+...] is read: a byte, a word, a far pointer (written through: a `var` parameter), a 32-bit
//    number, a real.
// 3. Meaning: a parameter passed on to a library routine known by name (fingerprints.js) gets that routine's word for
//    it (ROLES below). Through arithmetic it's marked "probably".
// 4. Registers, only in a program with Watcom's runtime: its default convention passes parameters in AX, DX, BX and CX
//    (a pair, DX:AX or CX:BX, for a far pointer or a 32-bit number), the rest on the stack. They're what a routine, or
//    one it calls, reads before setting them; pushing a register that's popped again only saves it.

/**
 * What library routines' parameters are, in the order the source gives them. Turbo Pascal's (Unit_Name) are pushed
 * first to last, C's last to first. A pointer is ['name', 2]: two words.
 */
const AREA = ['left column', 'top row', 'right column', 'bottom row'], LINE = ['x1', 'y1', 'x2', 'y2'];
const ARC = ['x', 'y', 'start angle', 'end angle'];
const PASCAL = {
  Crt_GotoXY: ['column', 'row'], Crt_Window: AREA, Crt_TextColor: ['colour'], Crt_TextBackground: ['colour'], Crt_TextMode: ['text mode'],
  Crt_Delay: ['milliseconds'], Crt_Sound: ['frequency'],
  Graph_PutPixel: ['x', 'y', 'colour'], Graph_GetPixel: ['x', 'y'], Graph_MoveTo: ['x', 'y'], Graph_LineTo: ['x', 'y'],
  Graph_Line: LINE, Graph_Rectangle: LINE, Graph_Bar: LINE, Graph_Circle: ['x', 'y', 'radius'], Graph_Arc: [...ARC, 'radius'],
  Graph_Ellipse: [...ARC, 'x radius', 'y radius'], Graph_SetColor: ['colour'], Graph_SetBkColor: ['colour'],
  Graph_SetFillStyle: ['fill pattern', 'colour'], Graph_SetLineStyle: ['line style', 'line pattern', 'thickness'],
  Graph_SetTextStyle: ['font', 'direction', 'size'], Graph_FloodFill: ['x', 'y', 'border colour'],
  Graph_OutTextXY: ['x', 'y', ['text', 2]], Graph_SetViewPort: [...LINE, 'clipping'],
};
// (only 16-bit numbers: a pointer's size depends on the memory model)
const C = {
  gotoxy: ['column', 'row'], window: AREA, textcolor: ['colour'], textbackground: ['colour'], textmode: ['text mode'],
  delay: ['milliseconds'], sound: ['frequency'],
  putpixel: ['x', 'y', 'colour'], getpixel: ['x', 'y'], moveto: ['x', 'y'], lineto: ['x', 'y'], line: LINE, rectangle: LINE, bar: LINE,
  circle: ['x', 'y', 'radius'], arc: [...ARC, 'radius'], ellipse: [...ARC, 'x radius', 'y radius'], setcolor: ['colour'],
  setbkcolor: ['colour'], setfillstyle: ['fill pattern', 'colour'], floodfill: ['x', 'y', 'border colour'],
};
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

const SIZES = { byte: 1, word: 2, dword: 4, qword: 8, tword: 10 };
const FLOATS = { fld: { 4: 'a single', 8: 'a double', 10: 'an extended' }, fild: { 4: 'a 32-bit integer', 8: 'a 64-bit integer' } };
const R16 = /^(e?[abcd]x|[abcd][lh]|e?[sd]i)$/;
const reg = (r) => (/^[abcd][lhx]$/.test(r) ? r[0] + 'x' : /^e([abcd]x|[sd]i)$/.test(r) ? r.slice(1) : r); // al -> ax
const parse = (text) => {
  const t = text.replace(/^(?:rep\w* )/, ''), sp = t.indexOf(' ');
  return sp < 0 ? [t] : [t.slice(0, sp), ...t.slice(sp + 1).split(',')];
};
/** An operand [bp+0x6] (`byte [ss:bp+0x6]`, ...) -> { at: 6, size (null: not said) }. */
const inFrame = (op) => {
  const m = /^(?:(byte|word|dword|qword|tword) )?\[(?:ss:)?bp\+(0x[0-9a-f]+|\d+)\]$/.exec(op ?? '');
  return m && { at: Number(m[2]), size: m[1] ? SIZES[m[1]] : null };
};

/** Whether the program was made by Watcom C: its runtime library says so. */
export const isWatcom = (bytes) => {
  for (let i = bytes.indexOf(0x57), s = 'WATCOM C'; i >= 0; i = bytes.indexOf(0x57, i + 1)) {
    if ([...s].every((c, k) => (bytes[i + k] ?? 0) === c.charCodeAt(0) || (bytes[i + k] ?? 0) === c.toLowerCase().charCodeAt(0))) return true;
  }
  return false;
};

/* ------------------------------------------------------------------ registers (Watcom) */

const ARGS = ['ax', 'dx', 'bx', 'cx']; // the parameters, in this order
const BITS = { al: 1, ah: 2, ax: 3, dl: 4, dh: 8, dx: 12, bl: 16, bh: 32, bx: 48, cl: 64, ch: 128, cx: 192 };
const ALL = 255;
const bits = (op) => BITS[/^e[abcd]x$/.test(op ?? '') ? op.slice(1) : op] ?? 0;
/** The registers an operand in memory is addressed with. */
const addressed = (op) => (/\[[^\]]*\bbx\b/.test(op ?? '') ? BITS.bx : 0);

/** The parts of AX, DX, BX and CX an instruction (not a call) reads and sets: [read, set]. */
function effects(text) {
  const [m, a, b] = parse(text);
  const ab = bits(a), bb = bits(b), mem = addressed(a) | addressed(b), rep = text.startsWith('rep') ? BITS.cx : 0;
  const byte = /^(byte|[a-d][lh])\b/.test(a ?? '');
  if (/^(mov|movzx|movsx|lea|les|lds|pop)$/.test(m)) return [bb | mem, ab];
  if (/^(xor|sub|sbb)$/.test(m) && a === b) return [0, ab];
  if (/^(push|cmp|test|out)$/.test(m)) return [ab | bb | mem, 0];
  if (m === 'in') return [bb, ab];
  if (m === 'xchg') return [ab | bb | mem, ab | bb];
  if (/^(mul|imul|div|idiv)$/.test(m)) {
    if (b !== undefined) return [bb | mem, ab];
    const wide = byte ? BITS.ax : BITS.ax | BITS.dx;
    return [ab | mem | (/div$/.test(m) ? wide : byte ? BITS.al : BITS.ax), wide];
  }
  if (m === 'cbw') return [BITS.al, BITS.ah];
  if (m === 'cwd') return [BITS.ax, BITS.dx];
  if (/^lods/.test(m)) return [rep, m === 'lodsb' ? BITS.al : BITS.ax];
  if (/^(stos|scas)/.test(m)) return [rep | (m.endsWith('b') ? BITS.al : BITS.ax), rep];
  if (/^(movs|cmps|outs|ins)[bwd]$/.test(m)) return [rep | (/^(outs|ins)/.test(m) ? BITS.dx : 0), rep];
  if (/^(loop|jcxz)/.test(m)) return [BITS.cx, 0];
  if (m === 'int') return [0, ALL]; // (what it reads isn't known: nothing after it counts as a parameter)
  return [ab | bb | mem, a && !a.includes('[') ? ab : 0];
}

/**
 * For every routine: Map start -> { live (read before set), clobbers (what a call of it may change) }. A callee's
 * parameters are read by its caller where it doesn't set them itself, so this goes on until nothing changes.
 */
function registers(insns, starts) {
  const out = new Map(), routines = [];
  for (const start of starts) {
    if (!insns.has(start)) continue;
    const texts = body(insns, start, starts).map((p) => insns.get(p).text);
    let saved = 0, written = 0;
    for (const r of ARGS) if (texts.includes('push ' + r) && texts.includes('pop ' + r)) saved |= BITS[r];
    for (const t of texts) if (!t.startsWith('call')) written |= effects(t)[1];
    out.set(start, { live: 0, clobbers: (BITS.ax | (written & ~saved)) & ALL, saved });
    routines.push(start);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const start of routines) {
      const me = out.get(start), seen = new Map(), todo = [[start, 0]]; // position -> what's set on every way there
      let live = 0;
      while (todo.length) {
        let [p, set] = todo.pop();
        while (insns.has(p)) {
          const before = seen.get(p);
          if (before !== undefined && (before & set) === before) break;
          set = before === undefined ? set : before & set;
          seen.set(p, set);
          if (p !== start && out.has(p)) { live |= out.get(p).live & ~set; break; } // goes on in another routine
          const { text, len, to } = insns.get(p);
          if (text.startsWith('call')) {
            const callee = out.get(to);
            live |= (callee?.live ?? 0) & ~set;
            set |= callee ? callee.clobbers | (callee.live & ~callee.saved) : ALL;
          } else {
            let [read, written] = effects(text);
            const push = /^push (ax|bx|cx|dx)$/.exec(text);
            if (push && me.saved & BITS[push[1]]) read = 0;
            live |= read & ~set;
            set |= written;
            if (to !== undefined) todo.push([to, set]);
          }
          if (/^(jmp|ret|retf|iret\w?|hlt)\b/.test(text)) break;
          p += len;
        }
      }
      if ((me.live | live) !== me.live) { me.live |= live; changed = true; }
    }
  }
  return out;
}

/** The register parameters' slots: Map 'ax' (a pair: its low half) -> { name, kind, written }, in the order they're passed. */
function inRegisters(insns, code, live, names) {
  const last = ARGS.reduce((n, r, i) => (live & BITS[r] ? i + 1 : n), 0);
  const slots = new Map(ARGS.slice(0, last).map((r) => {
    const m = live & BITS[r], low = BITS[r[0] + 'l'], name = m === BITS[r] ? r : m === low ? r[0] + 'l' : m ? r[0] + 'h' : r;
    return [r, { name: name.toUpperCase(), kind: !m ? 'not read here' : m === BITS[r] ? 'word' : 'byte', written: false }];
  }));
  const held = new Map([...slots.keys()].map((r) => [r, r])); // register -> the parameter it holds
  /** Two halves are one: a far pointer or a 32-bit number. */
  const join = (lo, hi, kind) => {
    if (!((lo === 'ax' && hi === 'dx') || (lo === 'bx' && hi === 'cx')) || !slots.has(lo) || !slots.has(hi)) return;
    Object.assign(slots.get(lo), { name: `${hi}:${lo}`.toUpperCase(), kind });
    slots.delete(hi);
  };
  const segment = {}; // 'es', 'ds' -> the parameter register it was loaded from
  let previous = null;
  for (const p of code) {
    const { text, to } = insns.get(p), [m, a, b] = parse(text);
    for (const op of [a, b]) {
      const x = /^(?:(?:byte|word|dword) )?\[(?:(ds|es):)?(bx|si|di)(?:[+-](?:byte [+-])?(?:0x[0-9a-f]{1,2}|\d+))?\]$/.exec(op ?? '');
      const at = x && held.get(x[2]);
      if (!at || m === 'lea' || !slots.has(at)) continue;
      const high = segment[x[1] ?? 'ds'];
      if (high) join(at, high, 'a far pointer'); else if (slots.get(at).kind === 'word') slots.get(at).kind = 'a near pointer';
      if (op === a && !/^(cmp|test|push|mul|imul|div|idiv|call|jmp)$/.test(m) && / pointer$/.test(slots.get(at)?.kind)) slots.get(at).written = true;
    }
    if (/^(adc|sbb)$/.test(m) && previous && /^(add|sub)$/.test(previous[0])) {
      join(held.get(previous[1]), held.get(a), 'a 32-bit number');
      join(held.get(previous[2]), held.get(b), 'a 32-bit number');
    }
    if (m === 'call') {
      if (/^[IU]4[MD]$/.test(names.get(to) ?? '')) for (const [lo, hi] of [['ax', 'dx'], ['bx', 'cx']]) if (held.get(lo) === lo && held.get(hi) === hi) join(lo, hi, 'a 32-bit number');
      held.clear();
    } else if (m === 'mov' && (a === 'es' || a === 'ds')) segment[a] = held.get(b) ?? null;
    else if ((m === 'pop' && (a === 'es' || a === 'ds')) || m === 'les' || m === 'lds') segment[m === 'pop' ? a : m === 'les' ? 'es' : 'ds'] = null;
    else if (m === 'mov' && /^(ax|bx|cx|dx|si|di)$/.test(a)) { if (held.has(b)) held.set(a, held.get(b)); else held.delete(a); }
    else if (!/^(add|sub|inc|dec|cmp|test|push)$/.test(m) && R16.test(a ?? '')) held.delete(reg(a));
    previous = [m, a, b];
  }
  return slots;
}

/** The instructions of the routine at `start`, in address order (up to where other routines begin). */
function body(insns, start, starts) {
  const seen = new Set(), todo = [start];
  while (todo.length) {
    let p = todo.pop();
    while (insns.has(p) && !seen.has(p) && (p === start || !starts.has(p))) {
      seen.add(p);
      const { text, len, to } = insns.get(p);
      if (to !== undefined && !text.startsWith('call')) todo.push(to);
      if (/^(jmp|ret|retf|iret\w?|hlt)\b/.test(text)) break;
      p += len;
    }
  }
  return [...seen].sort((a, b) => a - b);
}

/** What the caller takes off the stack after the call at `p`: { bytes, sure (false: `pop cx`, which may be restoring CX) }. */
function cleanup(insns, p) {
  let q = p + insns.get(p).len, i = insns.get(q);
  if (!i) return null;
  const add = /^add sp,(?:byte \+|word )?(0x[0-9a-f]+|\d+)$/.exec(i.text);
  if (add) return { bytes: Number(add[1]), sure: true };
  let bytes = 0;
  while (i && /^pop [bc]x$/.test(i.text) && bytes < 4) { bytes += 2; q += i.len; i = insns.get(q); }
  return bytes ? { bytes, sure: false } : null;
}

/** Whether what follows the call at `p` reads AX before setting it: 'AL', 'AX', 'DX:AX', or null. */
function resultRead(insns, p) {
  let q = p + insns.get(p).len, width = null, dxSet = false;
  for (let n = 0; n < 6 && insns.has(q); n++) {
    const { text, len, to } = insns.get(q);
    q += len;
    if (to !== undefined || /^(call|int|ret|retf|jmp)/.test(text)) break;
    const [m, a, b] = parse(text);
    if (/^add sp,/.test(text) || (m === 'pop' && /^[bc]x$/.test(a))) continue;
    if (/^(xor|sub)$/.test(m) && a === b) { if (/^a[lhx]$/.test(a) && !width) return null; if (reg(a) === 'dx') dxSet = true; continue; }
    const reads = (r) => b === r || (a === r && !/^(mov|pop|lea|les|lds|movzx|movsx)$/.test(m));
    if (!width) {
      if (reads('al')) width = 'AL';
      else if (reads('ax') || m === 'cbw' || m === 'cwd') width = 'AX';
      else if (b && /\[/.test(b) ? /^[a][lhx]$/.test(a) : /^(mov|pop|lea)$/.test(m) && /^a[lhx]$/.test(a)) return null; // set anew
      else if (/^(mul|imul|div|idiv|lods\w|in|xchg)$/.test(m)) return null;
      if (m === 'cwd' || (reg(a ?? '') === 'dx' && m === 'mov')) dxSet = true;
    }
    if (width && !dxSet && (reads('dx'))) return 'DX:AX';
    if (width && (m === 'cwd' || reg(a ?? '') === 'dx')) dxSet = true;
  }
  return width;
}

/** The parameters' slots: Map offset -> { size, kind, written }, from the accesses to [bp+first] and above. */
function accesses(insns, code, first, end) {
  const slots = new Map();
  const slot = (at) => { if (!slots.has(at)) slots.set(at, { size: 0, kind: null, written: false }); return slots.get(at); };
  const is = (at) => at >= first && at < end;
  const pointers = new Map(); // 'es:di' -> the parameter it was loaded from
  let last = null; // the instruction before
  const near = new Map(); // 'bx' -> the parameter it holds
  let dx = null, es = null; // the parameter whose high half is in DX, and in ES (a far pointer taken apart)
  for (const [i, p] of code.entries()) {
    const [m, a, b] = parse(insns.get(p).text);
    if (m === 'les' || m === 'lds') {
      const f = inFrame(b);
      const seg = m === 'les' ? 'es' : 'ds';
      for (const k of [...pointers.keys()]) if (k.startsWith(seg + ':') || k.endsWith(':' + a)) pointers.delete(k);
      if (f && is(f.at)) { const s = slot(f.at); s.size = 4; s.kind = 'a far pointer'; pointers.set(`${seg}:${a}`, f.at); }
    } else {
      for (const op of [a, b]) {
        const f = inFrame(op);
        if (!f || !is(f.at) || m === 'lea') continue;
        const s = slot(f.at), other = op === a ? b : a;
        const size = f.size ?? (/^[a-d][lh]$/.test(other ?? '') ? 1 : /^e/.test(other ?? '') ? 4 : 2);
        if (own(FLOATS, m)?.[size]) s.kind = FLOATS[m][size];
        s.size = Math.max(s.size, size);
      }
      // a near pointer: a word in BX, SI or DI that memory is then read or written at (a bigger offset: rather an index)
      for (const op of [a, b]) {
        const n = /^(?:(?:byte|word|dword) )?\[(?:ds:)?(bx|si|di)(?:\+(?:byte \+)?(?:0x[0-9a-f]{1,2}|\d+))?\]$/.exec(op ?? '');
        const at = n && near.get(n[1]);
        if (at === undefined || at === null || m === 'lea') continue;
        const s = slots.get(at);
        if (s.size === 2) { s.kind = 'a near pointer'; pointers.set('ds:' + n[1], at); }
      }
      // writes through a pointer parameter
      const w = /^(?:(?:byte|word|dword) )?\[(?:(cs|ds|es|ss):)?(bx|si|di)(?:\+[^\]]*)?\]$/.exec(a ?? '');
      if (w && !/^(cmp|test|push|mul|imul|div|idiv|call|jmp|fld|fild|fcom\w*)$/.test(m)) {
        const at = pointers.get(`${w[1] ?? 'ds'}:${w[2]}`);
        if (at !== undefined) slots.get(at).written = true;
      }
      if (/^(stos|movs)[bwd]$/.test(m) && pointers.has('es:di')) slots.get(pointers.get('es:di')).written = true;
      if (/^(bx|si|di)$/.test(a ?? '') && !/^(cmp|test|push)$/.test(m)) { const s = m === 'mov' && inFrame(b); near.set(a, s && is(s.at) ? s.at : null); }
      // a 32-bit number: its halves to DX:AX, or added or subtracted with carry; Turbo Pascal's real: to DX:BX:AX
      const f = inFrame(b), g = last && inFrame(last[2]);
      if (f && g && is(f.at) && is(g.at) && Math.abs(f.at - g.at) === 2) {
        const pair = `${last[0]} ${last[1]} ${m} ${a}`, lo = Math.min(f.at, g.at);
        // (CX, then BX, and soon a call: an operand of a compiler's 32-bit multiply or divide)
        const times = pair === 'mov cx mov bx' && f.at - g.at === 2 && code.slice(i + 1, i + 6).some((q) => insns.get(q).text.startsWith('call'));
        if (times || /^mov ax mov dx$|^mov dx mov ax$|^add ax adc dx$|^sub ax sbb dx$/.test(pair)) { const s = slot(lo); s.size = 4; s.kind = 'a 32-bit number'; if (a === 'dx' || last[1] === 'dx') dx = lo; }
        else if (pair === 'mov bx mov dx' && slots.has(lo - 2)) { const s = slot(lo - 2); s.size = 6; s.kind = 'a real'; }
      }
      if (dx !== null && m === 'mov' && a === 'es' && b === 'dx') { es = dx; slots.get(es).kind = 'a far pointer'; }
      else if (a === 'es') es = null;
      if (es !== null && /\[es:/.test(a ?? '') && !/^(cmp|test|push|mul|imul|div|idiv|call|jmp)$/.test(m)) slots.get(es).written = true;
      // SS:[DI+...] with DI from the first word: the frame of the routine this one is declared in
      if (m === 'mov' && /^(di|bx|si)$/.test(a) && inFrame(b)?.at === first) pointers.set('link:' + a, first);
      else if (R16.test(a ?? '') && /^(mov|pop|xor|add|sub|lea)$/.test(m)) for (const k of [...pointers.keys()]) if (k.endsWith(':' + reg(a))) pointers.delete(k);
      for (const op of [a, b]) {
        const l = /\[ss:(bx|si|di)[+-]/.exec(op ?? '');
        if (l && pointers.has('link:' + l[1]) && first === 4) slot(first).kind = 'the frame of the routine around this one';
      }
    }
    if (m === 'call' || m === 'int') { pointers.clear(); near.clear(); dx = es = null; }
    last = [m, a, b];
  }
  // what lies inside a bigger slot is part of it
  for (const [at, s] of [...slots].sort((x, y) => x[0] - y[0])) if (slots.get(at) === s) for (let k = at + 1; k < at + s.size; k++) slots.delete(k);
  return slots;
}

/**
 * Follows what's pushed for library routines: Map of the parameter's offset -> [what it is there]. names: position ->
 * the library routine's name; targets: positions jumps go to.
 */
function meanings(insns, code, names, targets, first, end, args = null) {
  const out = new Map();
  // what they hold: { at (a parameter's offset, or its register), exact } or null. args (Watcom): { slots, table }
  let regs = new Map([...(args?.slots.keys() ?? [])].map((r) => [r, { at: r, exact: true }])), stack = [];
  const say = (v, name, what) => {
    if (!v) return;
    const said = `${v.exact ? '' : 'probably '}${name}'s ${what}`;
    if (!out.has(v.at)) out.set(v.at, []);
    if (!out.get(v.at).includes(said)) out.get(v.at).push(said);
  };
  for (const p of code) {
    if (targets.has(p)) regs = new Map();
    const { text, len, to } = insns.get(p), [m, a, b] = parse(text);
    // (`push cs` before a near call of a far routine is part of the call, not an argument)
    if (text === 'push cs' && insns.get(p + len)?.text.startsWith('call')) continue;
    const value = (op) => {
      const f = inFrame(op);
      if (f) return f.at >= first && f.at < end ? { at: f.at, exact: true } : null;
      return regs.get(reg(op ?? '')) ?? null;
    };
    if (m === 'push') stack.push(value(a));
    else if (m === 'pop') regs.set(reg(a), stack.pop() ?? null);
    else if (m === 'call') {
      const name = names.get(to), pascal = name && own(PASCAL, name), roles = pascal || (name && own(C, name));
      if (roles && args) {
        if (!pascal) roles.slice(0, ARGS.length).forEach((what, k) => say(regs.get(ARGS[k]), name, what));
      } else if (roles) {
        // from the last pushed back: Pascal's last parameter, C's first
        const order = pascal ? [...roles].reverse() : roles;
        let i = stack.length - 1;
        for (const role of order) {
          const [what, words] = Array.isArray(role) ? role : [role, 1];
          const v = stack[i - words + 1];
          i -= words;
          say(v, name, what);
        }
      }
      // (a Watcom routine keeps the registers it doesn't take or return something in)
      const callee = args?.table.get(to);
      if (callee) for (const r of ARGS) { if (callee.clobbers & BITS[r]) regs.delete(r); }
      else regs = new Map();
      stack = [];
    } else if (/^(mov|movzx|movsx)$/.test(m) && R16.test(a)) {
      // (mov ah, 0 widens AL: it stays what it is)
      if (!(/h$/.test(a) && b && Number(b) === 0)) regs.set(reg(a), value(b));
    } else if ((m === 'xor' || m === 'sub') && a === b) { if (!/h$/.test(a)) regs.set(reg(a), null); }
    else if (/^(add|sub|inc|dec|shl|shr|sar|neg|and|or|adc|sbb)$/.test(m) && R16.test(a ?? '')) {
      const v = regs.get(reg(a)) ?? value(b);
      if (v) regs.set(reg(a), { at: v.at, exact: false });
    } else if (/^(mul|imul|div|idiv)$/.test(m)) { const v = regs.get('ax'); regs.set('ax', v ? { at: v.at, exact: false } : null); regs.delete('dx'); }
    else if (m === 'xchg') { const x = value(a), y = value(b); regs.set(reg(a), y); regs.set(reg(b), x); }
    else if (R16.test(a ?? '') && !/^(cmp|test)$/.test(m)) regs.set(reg(a), null);
  }
  return out;
}

/**
 * insns: as in describe(); starts: where routines begin; skip: the program's entry; names: position -> the name of a
 * library routine. Returns Map position -> [sentences].
 */
export function parameters(insns, starts, skip, names = new Map(), watcom = false) {
  const calls = new Map(); // routine -> the calls to it
  for (const [p, { text, to }] of insns) if (to !== undefined && text.startsWith('call')) { if (!calls.has(to)) calls.set(to, []); calls.get(to).push(p); }
  const targets = new Set([...insns.values()].filter((i) => i.to !== undefined && !i.text.startsWith('call')).map((i) => i.to));
  const table = watcom ? registers(insns, starts) : null;
  const out = new Map();
  for (const start of starts) {
    if (start === skip || !insns.has(start)) continue;
    const code = body(insns, start, starts), texts = code.map((p) => insns.get(p).text);
    // the ways out: all the same, or nothing can be said
    const rets = new Set(texts.filter((t) => /^(ret|retf|iret)/.test(t)));
    if (rets.size !== 1) continue;
    const ret = /^(ret|retf)(?: (0x[0-9a-f]+|\d+))?$/.exec([...rets][0]);
    if (!ret) continue;
    const far = ret[1] === 'retf', removed = Number(ret[2] ?? 0), first = far ? 6 : 4;
    const name = names.get(start), known = name && (own(PASCAL, name) ?? own(C, name));
    const framed = texts.slice(0, 4).some((t) => t === 'mov bp,sp' || t.startsWith('enter '));

    // Watcom's register parameters; a library routine's are known by name, or of no interest
    const inRegs = watcom && !name && calls.has(start) ? inRegisters(insns, code, table.get(start).live, names) : new Map();
    // how many bytes, and who removes them
    let bytes = removed, convention = removed ? `which it removes (${watcom ? 'Watcom' : "Pascal"}'s convention)` : '';
    const end = removed ? first + removed : 0x100;
    const slots = framed ? accesses(insns, code, first, end) : new Map();
    if (!removed) {
      const cleaned = (calls.get(start) ?? []).map((p) => cleanup(insns, p)).filter((c) => c && (c.sure || slots.size));
      const sizes = [...new Set(cleaned.map((c) => c.bytes))];
      const read = Math.max(0, ...[...slots].map(([at, s]) => at + s.size + (s.size & 1) - first));
      if (sizes.length && slots.size) {
        bytes = Math.max(read, Math.min(...sizes));
        convention = `which the caller removes (C's convention)${sizes.length > 1 ? ', more in some calls' : ''}`;
      } else if (slots.size) bytes = read;
      else if (sizes.length === 1 && cleaned[0].sure) { bytes = sizes[0]; convention = "which the caller removes (C's convention)"; }
    }

    const sentences = [];
    const results = (calls.get(start) ?? []).map((p) => resultRead(insns, p)).filter(Boolean);
    const sets = texts.some((t) => /^(mov|movzx|xor|add|sub|les|lds|lea|pop|inc|dec|and|or) (e?ax|al)\b|^(mul|imul|div|idiv|cbw|lods)/.test(t));
    const result = sets && results.length ? ['DX:AX', 'AX', 'AL'].find((w) => results.includes(w)) : null;
    const where = inRegs.size ? 'Parameters in registers' + (bytes ? ', and ' : " (Watcom's convention)") : '';
    const size = bytes ? `${bytes} byte${bytes === 1 ? '' : 's'} ${where ? 'on the stack' : 'of parameters'}${convention ? ', ' + convention : ''}` : '';
    if (where || size) sentences.push(`${far ? 'Far' : 'Near'}, ${where ? where[0].toLowerCase() + where.slice(1) : ''}${size}`);
    if (result) sentences.push(`Returns a value in ${result}`);
    if (known) sentences.push(`Parameters: ${known.map((r) => (Array.isArray(r) ? r[0] : r)).join(', ')}`);
    else if ((bytes && slots.size) || inRegs.size) {
      const means = name ? new Map() : meanings(insns, code, names, targets, first, first + bytes, watcom ? { slots: inRegs, table } : null);
      const pascal = removed > 0 && !watcom, list = [];
      const described = (what, s, roles) => {
        if (s.written) what += pascal ? ', written through (a var parameter, or a result)' : ', written through';
        const role = [...new Set(roles)];
        role.sort((a, b) => a.startsWith('probably ') - b.startsWith('probably ')); // (the certain ones first)
        return role.length ? `${what} (${role.slice(0, 3).join(', ')})` : what;
      };
      for (let at = first; slots.size && at < first + bytes;) {
        const s = slots.get(at);
        if (!s) { // nothing reads it here
          let to = at + 2;
          while (to < first + bytes && !slots.has(to)) to += 2;
          list.push({ at, what: `${to - at} bytes not read here` });
          at = to;
          continue;
        }
        const what = s.kind ?? (s.size === 1 ? 'byte' : s.size === 2 ? 'word' : `${s.size} bytes`);
        list.push({ at, what: described(what, s, Array.from({ length: s.size }, (_, k) => means.get(at + k) ?? []).flat()) });
        at += s.size + (s.size & 1);
      }
      if (pascal) list.reverse(); // pushed first to last: the first is the highest
      // in the order of the source; the convention isn't known when nobody cleans up in sight
      // registers first, then the stack
      const all = [...[...inRegs].map(([r, s]) => ({ where: s.name, what: described(s.kind, s, means.get(r) ?? []) })),
        ...list.map((x) => ({ where: `[bp+${x.at}]`, what: x.what }))];
      sentences.push(...all.map((x, i) => `${convention || inRegs.size ? `Parameter ${i + 1}, ` : ''}${x.where}: ${x.what}`));
    }
    if (sentences.length) out.set(start, sentences);
  }
  return out;
}
