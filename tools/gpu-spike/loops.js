// Which loops could run on a GPU? Found by experiment, not by reading the code (#227, phase 1).
//
// A loop's iterations are independent if iteration k does the same when it's run on its own: from the state at the
// loop's first head (or at a much later one), with only the counters set to their values for k. The counters are the
// places (registers or memory) that change by the same step from head to head. So: run the loop normally and record
// what some iterations write; then run those iterations again out of order and compare.
//
// The machine's state is compared as bytes (registers, flags, FPU registers, RAM, VGA planes), so no instruction has
// to be understood. The screen is filled with noise first, so that stale pictures don't pass for results. It is a test with samples, not a proof: it can approve a loop whose rare paths do depend on
// earlier iterations. So its count of qualifying loops is an upper bound.

const IF = 0x200;
const REGS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'], SEGS = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];

/** The bytes of the wasm memory that are the machine's architectural state. */
function areas(m) {
  const l = new Uint32Array(m.x.memory.buffer, m.x.pa_jit_layout(), 30);
  const list = [
    { at: l[0], len: 32, name: (o) => REGS[o >> 2] }, { at: l[1], len: 12, name: (o) => SEGS[o >> 1] },
    { at: l[2], len: 4, name: () => 'ip' }, { at: l[3], len: 4, name: () => 'flags' },
    { at: l[20], len: 64, name: (o) => `FPU register ${o >> 3}` },
    { at: l[22], len: 2, name: () => 'FPU status', mask: [0x80, 0xff] }, // (the exception bits are sticky)
    { at: l[23], len: 2, name: () => 'FPU tags' },
    { at: m.physMem.byteOffset, len: m.physMem.length, name: (o) => `memory ${o.toString(16).padStart(5, '0')}h` },
  ];
  for (let p = 0; p < 4; p++) list.push({ at: m.x.pa_vga_plane(p), len: 0x10000, name: (o) => `VGA plane ${p}:${o.toString(16)}` });
  return list;
}

/** The addresses of the state bytes that differ between two copies of the memory. */
function diff(list, a, b) {
  const out = [], a32 = new Uint32Array(a.buffer), b32 = new Uint32Array(b.buffer);
  for (const { at, len, mask } of list) {
    for (let i = at; i < at + len;) {
      if ((i & 3) === 0 && i + 4 <= at + len && a32[i >> 2] === b32[i >> 2]) { i += 4; continue; }
      const k = mask ? mask[i - at] : 0xff;
      if ((a[i] & k) !== (b[i] & k)) out.push(i);
      i++;
    }
  }
  return out;
}

/* The FPU stack is relative to TOP, and a loop may move TOP by the same step each time (FSTP ST3 and the like): then TOP
   is a counter, and the registers move with it. What an empty register holds doesn't matter. */
const top = (mem, sw) => (mem[sw + 1] >> 3) & 7;
/** Moves TOP by `n` registers, contents and tags along: the logical stack stays as it was. */
function turn(mem, list, n) {
  const fst = list[4].at, sw = list[5].at, tw = list[6].at, regs = mem.slice(fst, fst + 64), tags = read(mem, tw, 2);
  let t = 0;
  for (let i = 0; i < 8; i++) {
    const to = (i + n) & 7;
    mem.set(regs.subarray(i * 8, i * 8 + 8), fst + to * 8);
    t |= ((tags >> (2 * i)) & 3) << (2 * to);
  }
  write(mem, tw, 2, t);
  mem[sw + 1] = (mem[sw + 1] & ~0x38) | (((top(mem, sw) + n) & 7) << 3);
}

const read = (mem, at, size) => { let v = 0; for (let i = size - 1; i >= 0; i--) v = v * 256 + mem[at + i]; return v; };
const write = (mem, at, size, v) => { for (let i = 0; i < size; i++) { mem[at + i] = v % 256; v = Math.floor(v / 256); } };

/**
 * Tests the loop whose head is `head` (a linear address) and whose exit is `exit`, starting anywhere before its head.
 * Returns { verdict: 'independent' | 'carried' | 'io' | 'short' | 'not reached', trips, instructions (per iteration),
 * counters: [names], carried: [names], writes (bytes an iteration writes) }. Leaves the machine as it was.
 */
export function analyzeLoop(m, head, exit, { samples = 12, maxTrips = 70000, budget = 30e6, seed = 1 } = {}) {
  // (no compiled code while the memory is rewound: the JIT's table is in it, its other half is in JavaScript)
  const jit = m.jitEnabled;
  m.jitEnabled = false; m.jit?.reset(); m.x.pa_jit_flush();
  const mem = new Uint8Array(m.x.memory.buffer), original = mem.slice(), list = areas(m);
  const where = (at) => { const a = list.find((x) => at >= x.at && at < x.at + x.len); return a.name(at - a.at); };
  const lin = () => ((m.cpu.s[1] << 4) + m.cpu.ip) & 0xfffff;
  const bps = (on) => { m.breakpoints.clear(); if (on) { m.breakpoints.add(head); m.breakpoints.add(exit); } };
  // to the next head or exit. (A step first: run() would stop at once on a breakpoint it wasn't stopped at.)
  const next = () => {
    m.stepOne();
    const res = lin() === head || lin() === exit ? 'breakpoint' : m.run(budget);
    return res === 'breakpoint' ? (lin() === head ? 'head' : 'exit') : 'lost';
  };
  const done = (result) => { bps(false); mem.set(original); m.jitEnabled = jit; return result; };
  try {
    // the head of a fresh entry: leave the running one first
    bps(true);
    let at = lin() === head ? 'head' : next();
    for (let n = 0, start = m.cpu.icount; at === 'head' && n < maxTrips && m.cpu.icount - start < budget; n++) at = next();
    if (at === 'exit') { at = next(); while (at === 'exit') at = next(); }
    if (at === 'lost') return done({ verdict: 'not reached' });
    m.cpu.fl &= ~IF; // (no interrupts in the middle of an iteration)
    // noise on the screen: else a picture that's drawn the same every time hides that a pixel reads its neighbour (the
    // old one is as good as the new one), and writing what's there already can't be seen at all
    let noise = seed;
    const scramble = (at, len) => { for (let i = 0; i < len; i++) { noise = (Math.imul(noise, 1103515245) + 12345) >>> 0; mem[at + i] = noise >>> 16; } };
    scramble(m.physMem.byteOffset + 0xa0000, 0x20000);
    for (let p = 0; p < 4; p++) scramble(m.x.pa_vga_plane(p), 0x10000);
    const first = mem.slice();
    let trips = 1;
    const start = m.cpu.icount; // (a loop that never ends: stop counting after a while)
    while (trips < maxTrips && m.cpu.icount - start < budget && next() === 'head') trips++;
    if (trips < 32) return done({ verdict: 'short', trips });

    // what changes from head to head, then which of it changes by the same step each time
    const STEPS = 8, changed = new Set();
    mem.set(first);
    let prev = first.slice();
    for (let i = 0; i < STEPS; i++) {
      next();
      for (const a of diff(list, prev, mem)) changed.add(a);
      prev = mem.slice();
    }
    const starts = [...changed].sort((a, b) => a - b), values = [];
    const probe = (a, size) => values.map((v) => read(v.mem, v.index.get(a) ?? 0, size));
    mem.set(first);
    for (let i = 0; i <= STEPS; i++) {
      if (i) next();
      const copy = new Uint8Array(starts.length * 8), index = new Map();
      starts.forEach((a, n) => { copy.set(mem.subarray(a, a + 8), n * 8); index.set(a, n * 8); });
      values.push({ mem: copy, index });
    }
    const counters = [], covered = new Set(), flagsAt = list[3].at, fstAt = list[4].at, swAt = list[5].at;
    // TOP's step, from head to head
    mem.set(first);
    const tops = [top(mem, swAt)];
    for (let i = 0; i < 3; i++) { next(); tops.push(top(mem, swAt)); }
    const topStep = (tops[1] - tops[0]) & 7;
    if (tops.some((t, i) => i && ((t - tops[i - 1]) & 7) !== topStep)) return done({ verdict: 'carried', trips, carried: ['FPU TOP'] });
    for (const a of starts) {
      if (covered.has(a) || (a >= flagsAt && a < flagsAt + 4) || (a >= fstAt && a < fstAt + 64) || (a >= swAt && a < swAt + 4)) continue;
      for (const size of [4, 2, 1]) {
        const v = probe(a, size), mod = 256 ** size, step = (v[1] - v[0] + mod) % mod;
        if (!step || v.some((x, i) => i && (x - v[i - 1] + mod) % mod !== step)) continue;
        counters.push({ at: a, size, step, from: read(first, a, size) });
        for (let i = 0; i < size; i++) covered.add(a + i);
        break;
      }
    }

    // some iterations in order: what each writes
    let s = seed;
    const rnd = (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 8) % n; };
    const range = Math.min(trips - 1, 400), ks = [...new Set([1, ...Array.from({ length: samples - 1 }, () => 1 + rnd(range - 1))])].sort((a, b) => a - b);
    const seq = [];
    let io = 0, pixels = 0, instructions = 0, k = 0;
    const calls = new Set();
    mem.set(first);
    for (const want of ks) {
      while (k < want) { next(); k++; }
      const before = mem.slice();
      let n = 0, touched = false, drew = false;
      bps(false);
      do {
        let p = lin();
        while ([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf2, 0xf3].includes(m.mem[p])) p++;
        const op = m.mem[p];
        // a BIOS pixel write (INT 10h AH=0Ch) is a plain write to the screen, which a shader can do; other calls aren't
        if (op === 0xcd && m.mem[p + 1] === 0x10 && ((m.cpu.r[0] >> 8) & 0xff) === 0x0c) drew = true;
        else if (op === 0xcd) { touched = true; calls.add(`INT ${m.mem[p + 1].toString(16)}h`); }
        else if ((op >= 0xe4 && op <= 0xe7) || (op >= 0xec && op <= 0xef) || (op >= 0x6c && op <= 0x6f)) { touched = true; calls.add('ports'); }
        m.stepOne();
        n++;
      } while (lin() !== head && lin() !== exit && n < 1e6);
      bps(true);
      k++;
      if (touched) io++;
      if (drew) pixels++;
      instructions += n;
      seq.push({ k: want, writes: diff(list, before, mem), after: mem.slice() });
    }
    instructions = Math.round(instructions / ks.length);
    const last = mem.slice(); // (a head far into the loop)

    // the same iterations on their own, from the first head and from the later one
    const carried = new Set();
    for (const base of [first, last]) {
      for (const { k, writes, after } of seq) {
        mem.set(base);
        for (const c of counters) write(mem, c.at, c.size, (c.from + c.step * k) % 256 ** c.size);
        turn(mem, list, (tops[0] + topStep * k - top(mem, swAt)) & 7);
        const before = mem.slice();
        next();
        // everything either run changed has to end up as in the sequential run
        const tags = read(after, list[6].at, 2);
        for (const a of new Set([...writes, ...diff(list, before, mem)])) {
          if (a >= fstAt && a < fstAt + 64 && ((tags >> (2 * ((a - fstAt) >> 3))) & 3) === 3) continue; // (an empty register)
          const mask = a === list[5].at ? 0x80 : 0xff; // (FPU status: the exception bits are sticky)
          if ((mem[a] & mask) !== (after[a] & mask)) carried.add(where(a));
        }
      }
    }
    const bytes = Math.round(seq.reduce((n, x) => n + x.writes.length, 0) / seq.length);
    const result = { trips, instructions, writes: bytes, counters: [...counters.map((c) => where(c.at)), ...(topStep ? ['FPU TOP'] : [])], carried: [...carried].slice(0, 6) };
    if (pixels) result.biosPixels = true;
    if (calls.size) result.calls = [...calls];
    result.verdict = io > ks.length / 2 ? 'io' : carried.size ? 'carried' : 'independent';
    return done(result);
  } catch (err) {
    return done({ verdict: `failed: ${err.message}` });
  }
}

/**
 * The loops a running program spends its time in: it is stepped for `count` instructions (the machine goes on).
 * Returns [{ head, exit (linear), share (of the sampled instructions) }], outer loops before the ones inside them.
 */
export function findLoops(m, count = 200000) {
  const edges = new Map();
  for (let i = 0; i < count; i++) {
    const cs = m.cpu.s[1], ip = m.cpu.ip, p = ((cs << 4) + ip) & 0xfffff, op = m.mem[p];
    m.stepOne();
    if (m.cpu.s[1] !== cs || m.cpu.ip > ip || ip - m.cpu.ip > 4000) continue;
    let len = 0;
    if ((op >= 0x70 && op <= 0x7f) || (op >= 0xe0 && op <= 0xe2) || op === 0xeb) len = 2;
    else if (op === 0xe9) len = 3;
    else if (op === 0x0f && (m.mem[p + 1] & 0xf0) === 0x80) len = 4;
    if (!len) continue;
    const head = ((cs << 4) + m.cpu.ip) & 0xfffff, key = `${head}:${p + len}`;
    const e = edges.get(key);
    if (!e) { edges.set(key, { head, exit: p + len, inside: 0, last: i }); continue; }
    // from one jump back to the next is one iteration, calls and all (much longer apart: the loop was left meanwhile)
    if (i - e.last < 20000) e.inside += i - e.last;
    e.last = i;
  }
  const loops = [...edges.values()].map((e) => ({ head: e.head, exit: e.exit, share: e.inside / count }));
  return loops.filter((l) => l.share >= 0.05).sort((a, b) => b.share - a.share || (b.exit - b.head) - (a.exit - a.head));
}
