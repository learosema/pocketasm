// One "second processor": its own machine, with the JIT. It gets the frame's memory, runs chunks of pixels and sends
// back what they changed.
import { load } from './slices.js';

const s = await load();
s.start(); // (the program's setup: FPU, video mode, segments)
const words = new Uint32Array(s.m.mem.buffer, s.m.mem.byteOffset, 0x110000 / 4);
let base = null; // the frame's memory

onmessage = ({ data }) => {
  if (data.frame) {
    base = new Uint32Array(data.frame.mem);
    words.set(base);
    s.m.x.pa_jit_written(0xa0000, 0x10000);
    s.m.cpu.r.set(data.frame.r);
    s.m.cpu.s.set(data.frame.s);
    return;
  }
  const { from, to } = data;
  s.pixels(from, to);
  // what changed, as address << 8 | byte; then put back, so the next chunk starts from the frame's memory again
  const out = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] === base[i]) continue;
    for (let k = 0; k < 4; k++) {
      const v = (words[i] >>> (8 * k)) & 255, a = 4 * i + k;
      if (v !== ((base[i] >>> (8 * k)) & 255) && !(a >= s.limit && a < s.limit + 4)) out.push(((a << 8) | v) >>> 0);
    }
    words[i] = base[i];
  }
  const writes = Uint32Array.from(out);
  postMessage({ writes }, [writes.buffer]);
};
postMessage({ ready: true });
