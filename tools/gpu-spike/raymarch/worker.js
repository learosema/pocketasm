// One "second processor": its own machine, with the JIT. It gets the frame's memory, runs chunks of pixels and sends
// back what they changed.
import { load } from './slices.js';

// the worker's name: '<variant>,<check>'
const [variant, check] = self.name.split(',');
const s = await load(variant);
s.start(); // (the program's setup: FPU, video mode, segments)
if (check === 'check') s.m.tracking = true; // record what a chunk writes, and reads before writing it (in the JIT too)
const words = new Uint32Array(s.m.mem.buffer, s.m.mem.byteOffset, 0x110000 / 4);
let base = null; // the frame's memory

/** What a chunk changed, as address << 8 | byte, found by comparing all of memory; then memory is put back. */
function changes() {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] === base[i]) continue;
    for (let k = 0; k < 4; k++) {
      const v = (words[i] >>> (8 * k)) & 255, a = 4 * i + k;
      if (v !== ((base[i] >>> (8 * k)) & 255) && !(a >= s.limit && a < s.limit + 4)) out.push(((a << 8) | v) >>> 0);
    }
    words[i] = base[i];
  }
  return Uint32Array.from(out);
}

/** The same from the tracking: every byte written; and which were read first, as pairs of bitmap index and bits. */
function tracked() {
  const { read, written } = s.m.tracked, mem = s.m.mem, old = new Uint8Array(base.buffer);
  const w = new Uint32Array(written.buffer, written.byteOffset, 0x8000), r = new Uint32Array(read.buffer, read.byteOffset, 0x8000);
  const out = [], exposed = [];
  for (let i = 0; i < 0x8000; i++) {
    if (r[i]) exposed.push(i, r[i]);
    if (!w[i]) continue;
    for (let k = 0; k < 32; k++) if ((w[i] >>> k) & 1) { const a = 32 * i + k; out.push(((a << 8) | mem[a]) >>> 0); mem[a] = old[a]; }
  }
  w.fill(0);
  r.fill(0);
  return { writes: Uint32Array.from(out), exposed: Uint32Array.from(exposed) };
}

onmessage = ({ data }) => {
  if (data.frame) {
    base = new Uint32Array(data.frame.mem);
    words.set(base);
    s.m.x.pa_jit_written(0xa0000, 0x10000);
    s.m.cpu.r.set(data.frame.r);
    s.m.cpu.s.set(data.frame.s);
    return;
  }
  const { from, to, chunk } = data;
  s.pixels(from, to);
  const result = s.m.tracked ? tracked() : { writes: changes(), exposed: new Uint32Array() };
  postMessage({ chunk, ...result }, [result.writes.buffer, result.exposed.buffer]);
};
postMessage({ ready: true });
