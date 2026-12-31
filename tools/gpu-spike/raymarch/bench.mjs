// node tools/gpu-spike/raymarch/bench.mjs [picture.png]: assembles raymarch.asm, times it, checks its loop.
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { assemble } from '../../../js/asm.js';
import { Machine } from '../../../js/core/machine.js';
import { drawHighColour } from '../../../js/screen.js';
import { analyzeLoop } from '../loops.js';

const r = assemble(readFileSync(new URL('raymarch.asm', import.meta.url), 'utf8'));
if (r.errors.length) { console.log(r.errors.slice(0, 8)); process.exit(1); }
const at = (m, name) => ((m.cpu.s[1] << 4) + r.symbols.get(name).v) & 0xfffff;
const make = (jit) => { const m = new Machine(); m.load(r.bytes, r.org); m.ipf = 1e9; m.jitEnabled = jit; return m; };
/** runs to the end of the frame: the `inc [ticks]` after the pixel loop */
const frame = (m, end) => {
  const c = m.cpu.icount;
  m.breakpoints.add(end);
  while (m.run(5e8) !== 'breakpoint' && !m.cpu.error) { /* on */ }
  m.breakpoints.clear();
  m.cpu.step();
  return m.cpu.icount - c;
};

const m = make(true);
// (the frame's end: the instruction after JB PIXEL)
const bytes = r.bytes, cmp = [0x66, 0x81, 0xff];
let endOff = -1;
for (let i = 0; i < bytes.length - 8; i++) if (cmp.every((b, k) => bytes[i + k] === b)) { endOff = i + 7 + (bytes[i + 7] === 0x0f ? 4 : 2); break; }
const end = ((m.cpu.s[1] << 4) + 0x100 + endOff) & 0xfffff;
const n = frame(m, end);
console.log('instructions in the first frame:', (n / 1e6).toFixed(1), 'M,', Math.round(n / 64000), 'per pixel', m.cpu.error || '');

if (process.argv[2]) {
  const f = m.renderFrame(true), rgba = new Uint32Array(f.width * f.height);
  drawHighColour(rgba, f.pixels, f.bits);
  const w = f.width, h = f.height, raw = Buffer.alloc((w * 4 + 1) * h), px = Buffer.from(rgba.buffer);
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  writeFileSync(process.argv[2], Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

for (const jit of [true, false]) {
  const t = make(jit);
  t.run(20e6);
  const i0 = t.cpu.icount, t0 = performance.now();
  t.run(jit ? 600e6 : 100e6);
  const mips = (t.cpu.icount - i0) / (performance.now() - t0) / 1000;
  const s = t.jitStats();
  console.log(jit ? 'JIT        ' : 'interpreter', mips.toFixed(0), 'M instructions/s,', (mips * 1e6 / n).toFixed(1), 'frames/s', jit ? `(${(100 * s.ran / t.cpu.icount).toFixed(0)}% compiled, ${s.failed} regions failed)` : '');
}

const a = make(true);
frame(a, end);
a.run(1e6);
console.log('loop analysis:', JSON.stringify(analyzeLoop(a, at(a, 'pixel'), end, { budget: 30e6 })));
