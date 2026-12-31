// A helper machine (#227): runs chunks of another machine's loop in a worker. It gets that machine's memory and CPU
// state, runs some iterations with the JIT, and says what they wrote, what they read before writing it, and how they
// ended. Its memory is put back after each chunk, so every chunk of a batch starts from the same.

import { Machine } from '../machine.js';
import { getState, setState } from './state.js';

export const MEM = 0x110000; // the first MB and the HMA
const MASK_PICS = Uint8Array.of(0xb0, 0xff, 0xe6, 0x21, 0xe6, 0xa1, 0xf4); // mov al, 0ffh; out 21h, al; out 0a1h, al; hlt

export class Helper {
  constructor() {
    const m = new Machine();
    m.load(MASK_PICS, 0x100);
    m.run(100); // (no interrupts here, ever: timer and keyboard belong to the real machine)
    m.ipf = 1e9;
    m.jitEnabled = true;
    this.m = m;
    this.codeBits = new Uint32Array(m.x.memory.buffer, m.x.pa_jit_layout(), 30)[5]; // a bit per byte of compiled code
    this.base = new Uint8Array(MEM);
  }

  /** The loop: { cs, head, exit }. */
  loop({ loop }) {
    this.m.setLoop({ ...loop, contain: true });
    this.m.flushJit(); // (maybe another program altogether)
    this.m.tracking = true;
    this.start = loop;
  }

  /** The real machine's memory and CPU at the loop's head, for the chunks to come. */
  batch({ mem, state }) {
    const m = this.m, fresh = new Uint8Array(mem);
    // the memory is written from here, which the JIT doesn't see: compiled code made from bytes that change goes
    const code = new Uint32Array(m.x.memory.buffer, this.codeBits, 0x8000), stale = [];
    for (let i = 0; i < 0x8000; i++) {
      for (let bits = code[i], a = 32 * i; bits; bits >>>= 1, a++) if (bits & 1 && m.physMem[a] !== fresh[a]) stale.push(a);
    }
    this.base.set(fresh);
    m.physMem.set(fresh);
    for (const a of stale) m.x.pa_jit_written(a, 1);
    this.state = state;
  }

  /**
   * Up to `count` iterations from `from` = { r: the registers, top: the FPU's TOP, mem: [[address, size, value]] } (the
   * state of the batch with the counters advanced). Returns { done (complete iterations), end: 'range' | 'exit' |
   * 'stop' (before something a helper mustn't do) | 'bad', state, writes (address << 8 | byte), exposed ([index, bits]
   * pairs of the bitmap of bytes read before written), instructions }.
   */
  chunk({ from, count, budget }) {
    let result = this.run(from, count, budget);
    // stopped in the middle of an iteration: the complete ones once more, without its half
    if (result.end === 'stop') result = { ...(result.done ? this.run(from, result.done, budget) : this.nothing()), end: 'stop', done: result.done };
    return result;
  }

  nothing() { return { state: null, writes: new Uint32Array(), exposed: new Uint32Array(), instructions: 0 }; }

  run(from, count, budget) {
    const m = this.m;
    const start = { ...this.state, r: from.r, ip: this.start.head, sw: (this.state.sw & ~0x3800) | (from.top << 11) };
    if (from.st) Object.assign(start, { st: from.st, tw: from.tw });
    setState(m, start);
    m.cpu.halted = false;
    for (const [a, size, value] of from.mem) for (let i = 0; i < size; i++) m.physMem[a + i] = (value >>> (8 * i)) & 255;
    m.tracked.read.fill(0);
    m.tracked.written.fill(0);
    m.loopLeft = count;
    const before = m.cpu.icount, res = m.run(budget);
    const instructions = m.cpu.icount - before, state = getState(m);
    let end = 'bad', done = 0;
    if (res === 'loop') {
      if (state.ip === this.start.head && !m.loopLeft) { end = 'range'; done = count; }
      else if (state.ip === this.start.exit) { end = 'exit'; done = count - m.loopLeft; }
      else { end = 'stop'; done = Math.max(0, count - m.loopLeft - 1); }
    }
    const result = { done, end, state, instructions, ...this.changes() };
    for (const [a, size] of from.mem) m.physMem.set(this.base.subarray(a, a + size), a);
    return result;
  }

  /** What was written and exposed; the memory goes back to the batch's. */
  changes() {
    const { read, written } = this.m.tracked, mem = this.m.physMem, writes = [], exposed = [];
    const w = new Uint32Array(written.buffer, written.byteOffset, 0x8000), r = new Uint32Array(read.buffer, read.byteOffset, 0x8000);
    // (what compiled code was made from has been read as well; the interpreter records its own instruction bytes)
    const code = new Uint32Array(this.m.x.memory.buffer, this.codeBits, 0x8000);
    for (let i = 0; i < 0x8000; i++) {
      if (r[i] | code[i]) exposed.push(i, (r[i] | code[i]) >>> 0);
      if (!w[i]) continue;
      for (let k = 0; k < 32; k++) {
        if (!((w[i] >>> k) & 1)) continue;
        const a = 32 * i + k;
        writes.push(((a << 8) | mem[a]) >>> 0);
        const changed = mem[a] !== this.base[a];
        mem[a] = this.base[a];
        if (changed && (code[i] >>> k) & 1) this.m.x.pa_jit_written(a, 1); // (compiled again from what's put back)
      }
    }
    return { writes: Uint32Array.from(writes), exposed: Uint32Array.from(exposed) };
  }

  /** A message from the pool: { do: 'loop' | 'batch' | 'chunk', … }; returns the answer. */
  handle(message) { return this[message.do](message) ?? null; }
}
