// Hot loops on the GPU (#227, experiment). The core hands a loop over at its head (run() returns 'gpu'); this
// compiles it (translate.js), runs a batch of iterations as a compute shader, and applies what they wrote. It only does
// so when the batch proves itself: every iteration started from the head's state with the counters advanced, ended in
// the next one's, and none read a byte that the loop writes. Then running them side by side is the same as one after the
// other. Anything else (a BIOS call, an FPU special case, the loop's exit) ends the batch there, and the CPU goes on.
// The last iteration of a batch always runs on the CPU, so registers, flags, FPU and scratch memory end up as usual.

import { translate, MEM, PROBE_STRIDE, MAIN_STRIDE, OUT, why } from './translate.js';
import { region } from '../jit/x86.js';
import { f64Constants } from './f64.js';

const BATCH = 65536, PROBE = 64, MIN_BATCH = 64;
// the first batches are small and timed: a shader that's slower than the CPU would stall the program (and one that runs
// for seconds loses the device)
const TRIAL = 256;
const CPU_MS = 5e-6; // about what the CPU takes for an instruction (200 million a second)
const LONGEST = 3000; // instructions an iteration may take: longer ones are outer loops, not pixels

export class GpuLoops {
  /** The engine for `machine`, or null without WebGPU. `log(text)` hears what it does. */
  static async create(machine, log = () => {}) {
    const adapter = await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const url = new URL('./f64.wgsl', import.meta.url);
    const f64 = url.protocol === 'file:' ? await (await import('node:fs/promises')).readFile(url, 'utf8') : await (await fetch(url)).text();
    return new GpuLoops(machine, device, f64, log);
  }

  constructor(m, device, f64, log) {
    Object.assign(this, { m, device, f64, log });
    this.stats = { batches: 0, iterations: 0, instructions: 0, rejected: 0 };
    this.seen = new Set(); // heads that have had their turn
    this.queue = [];       // candidates: { cs, ip, exit }
    this.loop = null;      // the one that has the core's attention
    this.error = null;
    device.onuncapturederror = (e) => { this.error = e.error.message; };
    const buffer = (size, usage) => device.createBuffer({ size, usage });
    const S = GPUBufferUsage.STORAGE, IN = S | GPUBufferUsage.COPY_DST;
    const out = Math.max(BATCH * MAIN_STRIDE, PROBE * PROBE_STRIDE) * 4;
    this.buf = {
      head: buffer(48 * 4, IN), mem: buffer(MEM, IN), scratch: buffer(MEM / 8, IN),
      reads: buffer(MEM / 8, IN | GPUBufferUsage.COPY_SRC), out: buffer(out, S | GPUBufferUsage.COPY_SRC),
      outRead: buffer(out, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
      readsRead: buffer(MEM / 8, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
    };
  }

  /** A region the JIT compiled: a backward branch in it that goes around FPU code is a loop worth a try. */
  consider(reg) {
    for (const bb of reg.blocks) {
      for (const x of bb.list) {
        if ((x.op !== 'jcc' && x.op !== 'loop' && x.op !== 'jmp') || x.target === undefined || x.target > x.addr) continue;
        const cs = bb.cs, head = x.target, id = `${cs}:${head}`;
        if (this.seen.has(id) || this.queue.some((c) => c.id === id)) continue;
        this.queue.push({ id, cs, ip: head, exit: (x.addr + x.len) & 0xffff, size: x.addr - head });
      }
    }
  }

  /** The next candidate, if the core's attention is free: the longest first, FPU code only. */
  next() {
    if (this.loop || !this.queue.length || this.error) return;
    this.queue.sort((a, b) => b.size - a.size);
    const c = this.queue.shift();
    this.seen.add(c.id);
    const reg = region(this.reader(), c.cs, c.ip, 400, 100);
    const fpu = reg.blocks.some((bb) => bb.list.some((x) => x.op === 'fpu'));
    const closes = reg.blocks.some((bb) => bb.list.some((x) => x.target === c.ip));
    if (!fpu || !closes) return;
    this.loop = { ...c, key: ((c.cs << 16) | c.ip) >>> 0, lin: ((c.cs << 4) + c.ip) & 0xfffff, hits: [], misses: 0, scratch: null, pipeline: null, compiling: false, empty: 0, wait: 0, per: 0, trials: 0 };
    this.arm(true);
  }

  reader() { const mem = this.m.mem; return (lin) => mem[lin]; }

  arm(on) {
    this.m.x.pa_gpu_head(on ? this.loop.key : 0xffffffff);
    // compiled code must not go around the loop inside itself: no regions with the head in them
    this.m.gpuStop = on ? this.loop.cs * 0x10000 + this.loop.ip : undefined; // (see region()'s stop)
    this.m.flushJit();
  }

  drop(why) {
    this.log(`loop at ${hex(this.loop.cs)}:${hex(this.loop.ip)} stays on the CPU: ${why}`);
    this.stats.rejected++;
    this.arm(false);
    this.loop = null;
  }

  state() {
    const m = this.m, l = this.layout ??= new Uint32Array(m.x.memory.buffer, m.x.pa_jit_layout(), 30).slice();
    const w = (i) => new Uint16Array(m.x.memory.buffer, l[i], 1)[0];
    return { ic: m.cpu.icount, r: Uint32Array.from(m.cpu.r), s: Uint16Array.from(m.cpu.s), top: (w(22) >> 11) & 7, tags: w(23), cw: w(21), fl: m.cpu.fl, l };
  }

  /**
   * run() returned 'gpu': the machine is at the loop's head. Returns 0 to just go on, or, when a batch goes to the GPU,
   * a promise: the machine mustn't be touched until it settles.
   */
  handle() {
    const L = this.loop, m = this.m;
    const goOn = () => { m.x.pa_gpu_skip(); return 0; };
    if (!L) { m.x.pa_gpu_head(0xffffffff); return 0; }
    if (L.wait > 0) { L.wait--; return goOn(); }
    const now = this.state();
    // the counters: what changes from one head to the next, the same twice
    if (!L.steps) {
      L.hits.push(now);
      if (L.hits.length < 3) return goOn();
      const [a, b, c] = L.hits.splice(0);
      if (Math.min(b.ic - a.ic, c.ic - b.ic) > LONGEST) { this.drop('an iteration is too long'); return 0; }
      const step = (p, q) => Array.from(q.r, (v, i) => (v - p.r[i]) >>> 0);
      const s1 = step(a, b), s2 = step(b, c), dt = (b.top - a.top) & 7;
      if (s1.some((v, i) => v !== s2[i]) || dt !== ((c.top - b.top) & 7) || a.s.some((v, i) => v !== c.s[i]) || a.tags !== 0xffff || c.tags !== 0xffff) {
        if (++L.misses > 40) { this.drop('no steady counters'); return 0; }
        return goOn();
      }
      // (a counter in a 16-bit register wraps at 64 KB, the upper half stays)
      const masks = s1.map((v, i) => ((a.r[i] >>> 16) === (c.r[i] >>> 16) ? 0xffff : 0xffffffff));
      L.steps = s1.map((v, i) => (v & masks[i]) >>> 0); L.masks = masks; L.topStep = dt;
    }
    if (!L.pipeline) {
      if (!L.compiling) this.compile(L);
      return goOn(); // (the CPU goes on while the shader compiles: see compile())
    }
    return this.batch(L, now);
  }

  async compile(L) {
    L.compiling = true;
    this.arm(false); // (no handing over while it compiles; the JIT runs the loop)
    try {
      const t = performance.now();
      const made = translate(this.reader(), L.cs, L.ip, L.exit, this.f64);
      const code = f64Constants(made.code);
      this.log(`compiling the loop at ${hex(L.cs)}:${hex(L.ip)} (${made.instructions} instructions) for the GPU…`);
      const module = this.device.createShaderModule({ code });
      const errors = (await module.getCompilationInfo()).messages.filter((x) => x.type === 'error');
      if (errors.length) throw new Error(`${errors[0].lineNum}: ${errors[0].message}`);
      const pipeline = await this.device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      if (this.loop !== L) return;
      L.addresses = made.addresses;
      L.pipeline = pipeline;
      const { head, mem, scratch, reads, out } = this.buf;
      L.bind = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [head, mem, scratch, reads, out].map((b, binding) => ({ binding, resource: { buffer: b } })) });
      this.log(`compiled in ${((performance.now() - t) / 1000).toFixed(1)} s`);
      this.arm(true);
    } catch (err) {
      if (this.loop === L) this.drop(`the shader doesn't compile: ${err.message}`);
    }
  }

  /** Runs `n` iterations from `now`; returns the output words (and, for the main run, the bytes read). */
  async dispatch(L, now, n, probe) {
    const { device, buf } = this, m = this.m;
    const head = new Uint32Array(48);
    head.set(now.r, 0); head.set(L.steps, 8); head.set(L.masks, 16);
    head.set(Array.from(now.s, (s) => s << 4), 24);
    head[30] = now.top; head[31] = L.topStep; head[32] = now.fl; head[33] = probe ? 1 : 0;
    device.queue.writeBuffer(buf.head, 0, head);
    device.queue.writeBuffer(buf.mem, 0, m.physMem.subarray(0, MEM));
    const size = n * (probe ? PROBE_STRIDE : MAIN_STRIDE) * 4;
    const enc = device.createCommandEncoder();
    enc.clearBuffer(buf.reads);
    const pass = enc.beginComputePass();
    pass.setPipeline(L.pipeline); pass.setBindGroup(0, L.bind); pass.dispatchWorkgroups(Math.ceil(n / 64)); pass.end();
    enc.copyBufferToBuffer(buf.out, 0, buf.outRead, 0, size);
    enc.copyBufferToBuffer(buf.reads, 0, buf.readsRead, 0, MEM / 8);
    device.queue.submit([enc.finish()]);
    await Promise.all([buf.outRead.mapAsync(GPUMapMode.READ, 0, size), buf.readsRead.mapAsync(GPUMapMode.READ)]);
    const out = new Uint32Array(buf.outRead.getMappedRange(0, size).slice(0)), reads = new Uint32Array(buf.readsRead.getMappedRange().slice(0));
    buf.outRead.unmap(); buf.readsRead.unmap();
    return { out, reads };
  }

  async batch(L, now) {
    const m = this.m, x = m.x;
    const goOn = (wait = 0) => { L.wait = wait; x.pa_gpu_skip(); return 0; };
    // the shader assumes: an empty FPU stack at the head, DF clear, rounding to nearest, no planar VGA window
    if (now.tags !== 0xffff || (now.fl & 0x400) || (now.cw & 0xc00) || new Uint8Array(x.memory.buffer, now.l[10], 1)[0]) return goOn(100);
    // the bytes every iteration writes (stack, temporaries), from a first few
    if (!L.scratch) {
      const { out } = await this.dispatch(L, now, PROBE, true);
      if (this.error) { this.drop(this.error); return 0; }
      let common = null, good = 0;
      for (let i = 0; i < PROBE; i++) {
        const at = i * PROBE_STRIDE;
        if (out[at]) continue;
        const set = new Set(Array.from(out.subarray(at + 4, at + 4 + out[at + 2]), (w) => w >>> 8));
        common = common ? new Set([...common].filter((a) => set.has(a))) : set;
        L.per = out[at + 1];
        good++;
      }
      if (good < 2) {
        const s = out.find((v, i) => i % PROBE_STRIDE === 0 && v) ?? 0;
        if (++L.empty > 6) { this.drop(why(s) || 'nothing runs'); return 0; }
        return goOn(1 << L.empty);
      }
      L.scratch = common;
      const bits = new Uint32Array(MEM / 32);
      for (const a of common) bits[a >>> 5] |= 1 << (a & 31);
      this.device.queue.writeBuffer(this.buf.scratch, 0, bits);
    }
    // as many iterations as fit before the next timer or sound event
    const room = x.pa_gpu_room();
    const n = Math.min(L.trials < 3 ? TRIAL : BATCH, Math.floor(room / L.per));
    if (n < MIN_BATCH) return goOn(Math.max(0, Math.floor(room / L.per) - 1));
    const t = performance.now();
    const { out, reads } = await this.dispatch(L, now, n, false);
    if (this.error) { this.drop(this.error); return 0; }
    const ms = performance.now() - t;
    if (L.trials < 3 && ++L.trials > 1 && ms > 2 + n * L.per * CPU_MS) { this.drop(`the shader is slower than the CPU (${(ms * 1000 / n).toFixed(0)} µs an iteration)`); return 0; }
    let good = 0;
    while (good < n && !out[good * MAIN_STRIDE] && out[good * MAIN_STRIDE + 2] === L.scratch.size) good++;
    const apply = good - 1; // (the last good one is the CPU's)
    if (apply < MIN_BATCH / 2) {
      // (nothing gained: leave the CPU alone for longer and longer)
      if (++L.empty > 12) { this.drop(why(out[good * MAIN_STRIDE]) || 'the iterations don\'t write alike'); return 0; }
      return goOn(Math.max(good, 1 << Math.min(L.empty, 8)));
    }
    L.empty = 0;
    // no iteration may have read what the loop writes: then their order doesn't matter
    const read = (a) => reads[a >>> 5] & (1 << (a & 31));
    for (const a of L.scratch) if (read(a)) { this.drop('it reads what an earlier iteration left'); return 0; }
    for (const [a, len] of L.addresses) for (let i = 0; i < len; i++) if (L.scratch.has(a + i)) { this.drop('it writes into its own code'); return 0; }
    let lo = MEM, hi = -1, instructions = 0;
    const code = new Uint8Array(MEM);
    for (const [a, len] of L.addresses) code.fill(1, a, a + len);
    const writes = [];
    for (let i = 0; i < apply; i++) {
      const at = i * MAIN_STRIDE;
      instructions += out[at + 1];
      for (let k = 0; k < OUT; k++) {
        const w = out[at + 3 + k];
        if (!w) break;
        const a = (w >>> 8) & 0xfffff;
        if (read(a)) { this.drop('it reads what another iteration writes'); return 0; }
        if (code[a]) { this.drop('it writes into its own code'); return 0; }
        writes.push(w);
      }
    }
    for (const w of writes) {
      const a = (w >>> 8) & 0xfffff;
      m.physMem[a] = w & 255;
      if (a < lo) lo = a;
      if (a > hi) hi = a;
    }
    if (hi >= 0) x.pa_jit_written(lo, hi - lo + 1);
    // on to the first iteration that isn't done
    for (let r = 0; r < 8; r++) m.cpu.r[r] = (now.r[r] & ~L.masks[r]) | ((now.r[r] + Math.imul(L.steps[r], apply)) & L.masks[r]);
    const sw = new Uint16Array(x.memory.buffer, now.l[22], 1);
    sw[0] = (sw[0] & ~0x3800) | (((now.top + L.topStep * apply) & 7) << 11);
    m.cpu.icount += instructions;
    this.stats.batches++; this.stats.iterations += apply; this.stats.instructions += instructions;
    L.per = Math.ceil(instructions / apply);
    x.pa_gpu_skip();
    return instructions;
  }

  /** The program was loaded anew, or the setting went off. */
  reset() {
    if (this.loop) this.arm(false);
    this.loop = null;
    this.queue = [];
    this.seen.clear();
    this.error = null;
  }
}

const hex = (v) => v.toString(16).toUpperCase().padStart(4, '0');
