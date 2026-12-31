// The JIT's host side: the core asks it to compile hot code (host_jit) and to throw away code whose bytes were written
// (host_jit_smc). Compiled regions are wasm functions in the core's function table; the core calls them directly.
// See Machine::jitLoop in core/src/machine.cpp for the other half.
import { region } from './x86.js';
import { generate } from './codegen.js';

/** Does this engine have wasm tail calls (return_call_indirect)? Chrome 112, Firefox 121, Safari 18.2, Node 20. */
const TAIL_CALLS = (() => {
  try {
    // (module (type (func)) (table 1 funcref) (func (return_call_indirect (type 0) (i32.const 0))))
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 4, 4, 1, 112, 0, 1,
      10, 9, 1, 7, 0, 65, 0, 19, 0, 0, 11]));
  } catch { return false; }
})();

const FPU_MAX = 100; // instructions of a region with FPU code, in its entry's segment (region(): 50)

export class Jit {
  /** x: the core's exports. */
  constructor(x) {
    this.x = x;
    const l = new Uint32Array(x.memory.buffer, x.pa_jit_layout(), 30);
    this.lay = { R: l[0], S: l[1], IP: l[2], FL: l[3], M: l[4], CM: l[5], SMC: l[6], SMCLEN: l[7], CSLIN: l[8], STOP: l[9], VGAP: l[10], VGALO: l[11], VGALEN: l[12],
      IDTBASE: l[13], IRQW: l[14], SHADOW: l[15], TOOKINT: l[16], JE: l[17], JEMASK: l[18], IRQREADY: l[19],
      FST: l[20], FCW: l[21], FSW: l[22], FTW: l[23], FOP: l[24], FIP: l[25], FDP: l[26], MMRAW: l[27], CR0: l[28], FPUUSED: l[29] };
    this.mem = new Uint8Array(x.memory.buffer, this.lay.M, 0x100000);
    this.codeMap = new Uint8Array(x.memory.buffer, this.lay.CM, 0x100000 / 8);
    this.table = x.__indirect_function_table;
    this.chain = TAIL_CALLS; // (chained regions: see codegen.js chainExit)
    this.imports = { env: { mem: x.memory, io_in: x.pa_jit_in, io_out: x.pa_jit_out, vga_rd: x.pa_jit_vga_read, vga_wr: x.pa_jit_vga_write, atan2: x.pa_jit_atan2, cos: x.pa_jit_cos, tbl: x.__indirect_function_table } };
    this.free = [];            // table slots to reuse
    this.regions = new Set();  // { cs, ip, slot, lins }
    this.byChunk = new Map();  // 256-byte chunk of linear memory -> the regions with code in it
    this.refs = new Uint16Array(0x100000); // how many regions were compiled from each byte
    this.stats = { compiled: 0, failed: 0, dropped: 0, ms: 0, instrs: 0 };
    this.queue = []; this.queued = new Set(); // deferred compiling (see defer)
  }

  /**
   * Deferred compiling (the app's worker): remembers cs:ip and returns 0 (the interpreter goes on); drain() compiles
   * the queue later, a few milliseconds at a time, so a burst of new code doesn't stall a frame.
   */
  defer(cs, ip) {
    const key = cs * 65536 + ip;
    if (!this.queued.has(key) && this.queue.length < 256) { this.queue.push([cs, ip]); this.queued.add(key); }
    return 0;
  }

  /** Compiles queued entries for up to `ms` milliseconds; returns the time it took. */
  drain(ms) {
    const t0 = performance.now();
    while (this.queue.length && performance.now() - t0 < ms) {
      const [cs, ip] = this.queue.shift();
      this.queued.delete(cs * 65536 + ip);
      const slot = this.compile(cs, ip);
      if (slot) this.x.pa_jit_add(cs, ip, slot, 0);
    }
    return performance.now() - t0;
  }

  /** Compiles the code at cs:ip; returns its function table index, or 0 if there's nothing to compile there. */
  compile(cs, ip) {
    const t0 = performance.now();
    const mem = this.mem, read = (lin) => mem[lin];
    const loop = this.loop ?? null;
    let reg = region(read, cs, ip, 50, 50, loop);
    // FPU code (a loop that computes every pixel) gains from larger regions; integer code compiles as before
    if (reg.blocks.some((bb) => bb.list.some((x) => x.op === 'fpu'))) reg = region(read, cs, ip, FPU_MAX, 50, loop);
    if (reg.blocks[0].list[0].op === 'exit') { this.stats.failed++; return 0; }
    let fn;
    try {
      fn = new WebAssembly.Instance(new WebAssembly.Module(generate(reg, this.lay, { chain: this.chain, track: this.track, loop })), this.imports).exports.run;
    } catch (err) {
      this.stats.failed++;
      if (typeof console !== 'undefined') console.warn(`JIT: ${cs.toString(16)}:${ip.toString(16)}: ${err.message}`);
      return 0;
    }
    this.onRegion?.(reg);
    const slot = this.free.length ? this.free.pop() : this.table.grow(1);
    this.table.set(slot, fn);
    const lins = [];
    for (const [s, a, len] of reg.code) for (let i = 0; i < len; i++) lins.push(((s << 4) + ((a + i) & 0xffff)) & 0xfffff);
    // the blocks inside the region are secondary entries (compiled code that stopped for an event goes on there)
    const entries = [];
    reg.blocks.forEach((bb, k) => { if (k && bb.list[0].op !== 'exit') { entries.push([bb.cs, bb.addr]); this.x.pa_jit_add(bb.cs, bb.addr, slot, k); } });
    const r = { cs, ip, slot, lins, entries };
    this.regions.add(r);
    for (const lin of lins) {
      if (this.refs[lin]++ === 0) this.codeMap[lin >> 3] |= 1 << (lin & 7);
      const ch = lin >> 8;
      let set = this.byChunk.get(ch);
      if (!set) this.byChunk.set(ch, (set = new Set()));
      set.add(r);
    }
    this.stats.compiled++; this.stats.instrs += reg.code.length; this.stats.ms += performance.now() - t0;
    return slot;
  }

  /** Bytes [lin, lin + len) were written: drop the regions compiled from any of them (all of them for len >= 1 MB). */
  invalidate(lin, len) {
    if (len >= 0x100000) { this.reset(true); return; }
    const hit = new Set();
    for (let ch = lin >> 8; ch <= (lin + len - 1) >> 8; ch++) {
      const set = this.byChunk.get(ch);
      if (set) for (const r of set) if (!hit.has(r) && r.lins.some((a) => a >= lin && a < lin + len)) hit.add(r);
    }
    for (const r of hit) this.drop(r);
  }

  drop(r) {
    this.regions.delete(r);
    this.x.pa_jit_drop(r.cs, r.ip, r.slot);
    for (const [s, a] of r.entries) this.x.pa_jit_drop(s, a, r.slot);
    this.table.set(r.slot, null);
    this.free.push(r.slot);
    for (const lin of r.lins) {
      if (--this.refs[lin] === 0) this.codeMap[lin >> 3] &= ~(1 << (lin & 7));
      this.byChunk.get(lin >> 8)?.delete(r);
    }
    this.stats.dropped++;
  }

  /** Forgets all compiled code (the core cleared its table entries and code map, or is about to). */
  reset(count = false) {
    for (const r of this.regions) { this.table.set(r.slot, null); this.free.push(r.slot); }
    if (count) this.stats.dropped += this.regions.size;
    this.regions.clear(); this.byChunk.clear(); this.refs.fill(0);
    this.queue = []; this.queued.clear();
  }
}
