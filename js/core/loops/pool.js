// A loop on several machines (#227). The real machine stands at the loop's head; helpers (helper.js) run chunks of its
// iterations side by side, and their results are applied in order, each only if it is what the real machine would
// have done itself:
//
// - memory: every byte a chunk read before writing it had, at its start, the value it has after the chunks before;
// - CPU: the registers and flags that are read again (liveness.js) and the FPU are what the chunk started with;
// - nothing else happened: a helper stops before an INT, a port and the like, and the real machine takes that
//   iteration; a chunk that would run past the next timer or sound event is run by the real machine instead.
//
// So the machine only ever moves from one correct state to the next; a loop that fails a check goes on as usual.

import { region } from '../jit/x86.js';
import { MEM } from './helper.js';
import { getState, setState, fits } from './state.js';
import { liveAtHead, sameLive } from './liveness.js';

const CHUNK = 1_000_000; // instructions a chunk should take: long against the copying, short against uneven work
const PER_HELPER = 24;    // chunks of a batch for each helper (whoever is done takes the next)
const MEASURE = 3;       // iterations on the real machine that find the counters
const BUDGET = 1e9;

/** A helper in a worker: `spawn()` gives { post(data), onmessage(fn), terminate() }. */
function channel(worker) {
  const waiting = new Map();
  let next = 0;
  worker.onmessage(({ id, result, error }) => {
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error)); else resolve(result);
  });
  return {
    ask: (message) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { resolve, reject }); worker.post({ id, message }); }),
    terminate: () => worker.terminate(),
  };
}

export class LoopPool {
  /** `spawn` makes a worker that runs helper.js; `count` of them. chunk: instructions a chunk should take. */
  constructor(spawn, count, { chunk = CHUNK } = {}) {
    this.helpers = Array.from({ length: count }, () => channel(spawn()));
    this.chunk = chunk;
  }

  close() { return Promise.all(this.helpers.map((h) => h.terminate())); }

  /**
   * Runs the loop { cs, head, exit } that `m` is about to reach (or stands in) for as long as that works. Returns
   * { status, reason, iterations (on helpers), serial (run here for a chunk that stopped), batches }; status: 'done' (the loop has ended), 'rejected' (it goes on
   * as usual, from a correct state) or 'stopped' (run() returned something else: `result`). The machine can simply run
   * on afterwards, whatever the status.
   */
  async run(m, loop, { keep = false, longest = Infinity, atLeast = 0, shape = null, pause = null } = {}) {
    const stats = { status: 'done', reason: '', iterations: 0, serial: 0, batches: 0 };
    const end = (status, reason = '') => { if (!keep || (status !== 'done' && status !== 'paused')) m.setLoop(null); return Object.assign(stats, { status, reason }); };
    if (!fits(m)) return end('rejected', 'not plain real mode, or a planar screen');
    const { cs } = loop, key = (ip) => cs * 0x10000 + ip, exit = loop.exit;
    const mem = m.mem, reg = region((a) => mem[a], cs, loop.head, 400, 100, { head: key(loop.head), exit: key(exit), contain: true });
    const live = liveAtHead(reg, { head: key(loop.head) });
    const code = reg.code.map(([s, a, len]) => [((s << 4) + a) & 0xfffff, len]);
    const isCode = new Uint8Array(MEM);
    for (const [a, len] of code) isCode.fill(1, a, a + len);

    m.setLoop(loop);
    /** the real machine, `n` iterations on: 'head', 'exit', or what run() said */
    const step = (n, budget = BUDGET) => {
      m.loopLeft = n;
      const res = m.run(budget);
      return res === 'loop' ? (m.cpu.ip === exit && m.cpu.s[1] === cs ? 'exit' : 'head') : res;
    };
    const ahead = (at) => (at === 'exit' ? end('done') : Object.assign(end('stopped'), { result: at }));
    let at = step(0);
    if (at !== 'head') return ahead(at);

    // the counters: registers and memory words that change by the same step from one head to the next
    const heads = [getState(m)], snaps = [m.physMem.slice(0, MEM)];
    const counts = [m.cpu.icount];
    for (let i = 0; i < MEASURE; i++) {
      at = step(1, longest);
      if (at === 'ok') return end('rejected', 'an iteration is too long');
      if (at !== 'head') return ahead(at);
      heads.push(getState(m));
      snaps.push(m.physMem.slice(0, MEM));
      counts.push(m.cpu.icount);
    }
    let per = Math.max(1, Math.round((counts[MEASURE] - counts[0]) / MEASURE));
    const counters = findCounters(heads, snaps, isCode);
    // nothing counts: it waits (for the timer, a key), which one machine skips for free
    if (!counters.mem.length && counters.r.every((c) => !c.step)) return end('rejected', 'it only waits');
    // is there enough left to be worth it? The first part of it runs here, and finds out
    if (atLeast) {
      // (with a limit: a head that's also an inner loop's counts differently from what was measured)
      at = step(Math.ceil(atLeast / per), atLeast * 8);
      if (at === 'ok') return end('rejected', 'it goes on and on without coming round');
      if (at === 'exit') return end('rejected', 'too little to do');
      if (at !== 'head') return ahead(at);
    }

    // (a program that draws frames comes back to the same loop: the helpers keep their compiled code)
    const id = JSON.stringify([loop, code]);
    if (id !== this.loop) { this.loop = id; await Promise.all(this.helpers.map((h) => h.ask({ do: 'loop', loop, code }))); }
    // where this visit is, in iterations since the batches began; and what's seen of its shape for the next one
    let done = 0;
    const seen = [];
    for (let stops = 0; ;) {
      if (!fits(m)) return end('rejected', 'the machine left plain real mode');
      // (between batches the machine is at the head: the caller may want it back, to go on with the loop later)
      if (stats.batches && pause?.()) return end('paused');
      // (a frame's instructions at the most: the timer ticks every four frames or so)
      const size = Math.max(1, Math.round(Math.min(this.chunk, m.ipf) / per));
      const base = getState(m), memory = m.physMem.slice(0, MEM);
      const plan = cut_(done, size, shape, this.helpers.length);
      /** the state the chunk `offset` iterations on starts with: the batch's, the counters advanced */
      const from = (offset) => ({
        r: Uint32Array.from(base.r, (v, n) => counters.r[n].at(v, offset)),
        top: (((base.sw >> 11) & 7) + counters.top * offset) & 7,
        ...turned(base, counters.top * offset),
        mem: counters.mem.map((c) => [c.a, c.size, (read(memory, c.a, c.size) + c.step * offset) % 256 ** c.size]),
      });
      await Promise.all(this.helpers.map((h) => h.ask({ do: 'batch', mem: memory.buffer, state: base })));
      // the results in order, each as soon as it and those before it are there: the helpers work on copies, so the real
      // machine can move on meanwhile. A chunk that stopped is finished here, and the next checked against what that gave.
      const results = new Array(plan.length);
      let length = 0;
      let next = 0, cut = plan.length, applied = 0, failed = '', finished = false, left = false, ticked = false, stale = false;
      const drain = () => {
        for (; applied < cut && (results[applied] || plan[applied].here) && !failed && !finished && !left && !stale; applied++) {
          const { offset, count, here: ours } = plan[applied], r = ours ? { end: 'stop', done: 0 } : results[applied];
          if (r.end === 'bad') { failed = 'a chunk did not come to an end'; break; }
          // a chunk that would run past the next timer or sound event is run here instead: the interrupt then comes at
          // the same instruction as ever
          const late = r.done && r.instructions >= m.x.pa_loop_room();
          if (r.done && !late) {
            const why = check(m, r, from(offset - done), base, getState(m), applied ? live : null, memory, isCode);
            // (after an interrupt, the copies the helpers work on may be out of date: a new batch then)
            if (why) { if (ticked) stale = true; else failed = why; break; }
            apply(m, r);
            stats.iterations += r.done;
            per = Math.max(1, Math.round(r.instructions / r.done));
          }
          finished = r.end === 'exit' && !late;
          if (finished) length = offset + r.done;
          if (!late && r.end !== 'stop') continue;
          if (late) ticked = true; else if (!ours) { stops++; seen.push(offset + r.done); }
          else seen.push(offset);
          const here = late ? count : count - r.done; // (with the iteration a helper must not run)
          stats.serial += here;
          at = step(here, here * per * 30 + 1_000_000);
          if (at === 'exit') { finished = true; length = offset + count; } else if (at !== 'head') left = true;
          // (more here than on the helpers: not worth the copying)
          if (stops >= 4 && stats.serial > stats.iterations) failed = 'it stops too often';
        }
      };
      // whoever is free takes the next chunk. Each helper has a second one waiting, so that it doesn't stand idle while
      // the real machine checks and applies, or runs a chunk itself
      await Promise.all([...this.helpers, ...this.helpers].map(async (h) => {
        while (next < cut && !failed && !finished && !left && !stale) {
          const i = next++, { offset, count, here } = plan[i];
          if (here) { drain(); continue; }
          results[i] = await h.ask({ do: 'chunk', from: from(offset - done), count, budget: count * per * 30 + 1_000_000 });
          if (results[i].end === 'exit' || results[i].end === 'bad') cut = Math.min(cut, i + 1); // (nothing after this one counts)
          drain();
        }
      }));
      stats.batches++;
      drain(); // (an iteration that's ours may be the last of the plan)
      // on to where the next batch begins
      const last = plan[applied - 1];
      if (last) done = last.offset + last.count;
      if (left) return ahead(at);
      if (failed) return end('rejected', failed);
      if (finished) { stats.shape = { length, stops: [...new Set(seen)].slice(0, 16) }; return end('done'); }
    }
  }
}

/**
 * The chunks of a batch that begins `from` iterations into the visit: [{ offset, count, here }]. With the shape of the
 * visit before ({ length, stops }), nothing is computed past its end, the chunks are cut where one had to stop, and
 * the iteration that did it is run on the real machine (`here`). A shape that no longer holds costs time, no more: every
 * chunk is checked as before.
 */
function cut_(from, size, shape, helpers) {
  const plan = [], end = shape && shape.length > from ? shape.length : Infinity;
  const stops = new Set(end < Infinity ? shape.stops : []);
  // (of a loop whose length is known, several chunks each, so that they finish about together)
  const step = end < Infinity ? Math.max(1, Math.min(size, Math.ceil((end - from) / (helpers * 6)))) : size;
  for (let offset = from; offset < end && plan.length < helpers * PER_HELPER;) {
    if (stops.has(offset)) { plan.push({ offset, count: 1, here: true }); offset++; continue; }
    let count = Math.min(step, end - offset);
    for (const s of stops) if (s > offset && s < offset + count) count = s - offset;
    plan.push({ offset, count, here: false });
    offset += count;
  }
  return plan;
}

const read = (mem, a, size) => { let v = 0; for (let i = size - 1; i >= 0; i--) v = v * 256 + mem[a + i]; return v; };

/**
 * From some heads in a row: { r: per register { step, mask, at(value, iterations) }, mem: [{ a, size, step }], top (the
 * FPU's TOP step) }. What doesn't step evenly has step 0; the checks decide whether that matters.
 */
function findCounters(heads, snaps, isCode) {
  const r = Array.from({ length: 8 }, (_, n) => {
    const v = heads.map((h) => h.r[n]), mask = v.every((x) => x >>> 16 === v[0] >>> 16) ? 0xffff : 0xffffffff;
    const step = ((v[1] - v[0]) & mask) >>> 0;
    const even = v.every((x, i) => !i || (((x - v[i - 1]) & mask) >>> 0) === step);
    return { step: even ? step : 0, at: (value, k) => (even ? ((value & ~mask) | ((value + Math.imul(step, k)) & mask)) >>> 0 : value) };
  });
  // a counter changes at every step: only bytes that did are looked at (not, say, the 64 KB a bank switch swaps)
  const changed = [], w = snaps.map((s) => new Uint32Array(s.buffer));
  for (let i = 0; i < w[0].length; i++) {
    if (w[0][i] === w[1][i]) continue;
    for (let k = 4 * i; k < 4 * i + 4; k++) if (snaps.every((s, n) => !n || s[k] !== snaps[n - 1][k])) changed.push(k);
  }
  const mem = [], covered = new Set();
  for (const a of changed) {
    if (covered.has(a) || isCode[a]) continue;
    for (const size of [4, 2, 1]) {
      const v = snaps.map((s) => read(s, a, size)), mod = 256 ** size, step = (v[1] - v[0] + mod) % mod;
      if (!step || v.some((x, i) => i && (x - v[i - 1] + mod) % mod !== step)) continue;
      mem.push({ a, size, step });
      for (let i = 0; i < size; i++) covered.add(a + i);
      break;
    }
  }
  const tops = heads.map((h) => (h.sw >> 11) & 7), top = (tops[1] - tops[0]) & 7;
  return { r, mem, top: tops.every((t, i) => !i || ((t - tops[i - 1]) & 7) === top) ? top : 0 };
}

/** The FPU's registers and tags with TOP moved by `n`: the logical stack stays. */
function turned(state, n) {
  if (!(n & 7)) return {};
  const st = new BigUint64Array(8);
  let tw = 0;
  for (let i = 0; i < 8; i++) {
    const to = (i + n) & 7;
    st[to] = state.st[i];
    tw |= ((state.tw >> (2 * i)) & 3) << (2 * to);
  }
  return { st, tw };
}

/** Is the chunk's result what the machine would do from `now`? '' if so, else why not. */
function check(m, r, start, base, now, live, memory, isCode) {
  // what it read: the same as now (`start` had the counters set in `memory`)
  const counted = new Map();
  for (const [a, size, value] of start.mem) for (let i = 0; i < size; i++) counted.set(a + i, (value >>> (8 * i)) & 255);
  for (let i = 0; i < r.exposed.length; i += 2) {
    for (let bits = r.exposed[i + 1], k = 0; bits; bits >>>= 1, k++) {
      if (!(bits & 1)) continue;
      const a = 32 * r.exposed[i] + k;
      if ((counted.get(a) ?? memory[a]) !== m.physMem[a]) return `an iteration reads what an earlier one writes (${a.toString(16).padStart(5, '0')}h)`;
    }
  }
  for (const w of r.writes) if (isCode[w >>> 8]) return 'it writes into its own code';
  if (!live) return ''; // (the first chunk starts with the machine's own state)
  // what it started with: the batch's state with the counters advanced
  const { mask, readsStatus } = live;
  if (!sameLive(mask, now, { r: start.r, fl: base.fl })) return 'a register or flag carries a value on to the next iteration';
  const st = start.st ?? base.st, tw = start.tw ?? base.tw;
  if (((now.sw >> 11) & 7) !== start.top) return "the FPU's stack top moves unevenly";
  if (tw !== now.tw || base.cw !== now.cw || st.some((v, i) => ((tw >> (2 * i)) & 3) !== 3 && v !== now.st[i])) return 'the FPU carries a value on';
  if (readsStatus && ((base.sw ^ now.sw) & 0x4700)) return 'the FPU status carries a value on';
  return '';
}

/** A chunk's writes and end state. */
function apply(m, r) {
  let first = -1, last = -2;
  const flush = () => { if (first >= 0) m.x.pa_jit_written(first, last - first + 1); };
  for (const w of r.writes) {
    const a = w >>> 8;
    m.physMem[a] = w & 255;
    if (a !== last + 1) { flush(); first = a; }
    last = a;
  }
  flush();
  // (exception flags are sticky: they add up)
  const sticky = getState(m).sw & 0x7f;
  setState(m, { ...r.state, sw: r.state.sw | sticky });
  m.cpu.icount += r.instructions;
}
