// node tools/loops/bench.mjs [chunk instructions]: raymarch.asm, one machine against helpers in worker threads.
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { assemble } from '../../js/asm.js';
import { Machine } from '../../js/core/machine.js';
import { LoopPool } from '../../js/core/loops/pool.js';

const r = assemble(readFileSync(new URL('raymarch.asm', import.meta.url), 'utf8'));
// (the JIT finds hot code for some ten frames: those aren't measured)
const WARM = 12, FRAMES = 8, chunk = +process.argv[2] || undefined;
const spawn = () => {
  const w = new Worker(new URL('../../js/core/loops/node-helper.js', import.meta.url));
  return { post: (d) => w.postMessage(d), onmessage: (f) => w.on('message', f), terminate: () => w.terminate() };
};
/** One machine: instructions a second on the program, over the instructions of a frame (the JIT, no helpers). */
function alone() {
  const m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = true;
  m.ipf = +(process.env.IPF || 1e7);
  const end = () => m.mem[((m.cpu.s[1] << 4) + r.symbols.get('ticks').v) & 0xfffff];
  const nextFrame = () => { const f = end(); while (end() === f) m.run(1e5); return m.cpu.icount; };
  for (let f = 0; f < WARM; f++) nextFrame(); // (compiling)
  const t = performance.now();
  let frames = 0;
  for (; frames < FRAMES; frames++) nextFrame();
  return frames / (performance.now() - t) * 1000;
}

/** Runs frames with `count` helpers; returns frames a second (without the first) and the last picture. */
async function measure(count) {
  const m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = true;
  m.ipf = +(process.env.IPF || 1e7);
  const cs = m.cpu.s[1], loop = { cs, head: r.symbols.get('pixel').v, exit: r.symbols.get('done').v };
  const pool = new LoopPool(spawn, count, { chunk });
  let t = 0, parallel = 0, batches = 0;
  for (let f = 0; f < WARM + FRAMES; f++) {
    if (f === WARM) t = performance.now();
    const res = await pool.run(m, loop);
    if (res.status !== 'done') throw new Error(`${res.status}: ${res.reason}`);
    parallel += res.iterations;
    batches += res.batches;
    if (f < WARM + FRAMES - 1) m.run(1); // (past the loop's exit)
  }
  const fps = FRAMES / (performance.now() - t) * 1000;
  const picture = m.renderFrame(true).pixels.slice(), ticks = m.mem[((m.cpu.s[1] << 4) + r.symbols.get('ticks').v) & 0xfffff];
  await pool.close();
  return { fps, picture, ticks, share: parallel / ((WARM + FRAMES) * 64000), batches: batches / (WARM + FRAMES) };
}

/** The same frame on one machine, to compare pictures. */
function frame(ticks) {
  const m = new Machine();
  m.load(r.bytes, r.org);
  m.jitEnabled = true;
  const done = r.symbols.get('done').v;
  m.setLoop({ cs: m.cpu.s[1], head: r.symbols.get('pixel').v, exit: done });
  for (let f = 0; ; f++) {
    m.loopLeft = 1e9;
    m.run(1e10);
    if (f === ticks) return m.renderFrame(true).pixels.slice();
    m.setLoop(null);
    m.run(1);
    m.setLoop({ cs: m.cpu.s[1], head: r.symbols.get('pixel').v, exit: done });
  }
}

console.log('logical cores:', availableParallelism());
console.log('no helpers  ', `${alone().toFixed(1)} fps`);
for (const n of (process.env.HELPERS || '1,2,4,8,12').split(',').map(Number)) {
  const x = await measure(n), one = frame(x.ticks);
  console.log(`${n} helpers`.padEnd(12), `${x.fps.toFixed(1)} fps, ${(100 * x.share).toFixed(0)}% on the helpers, ${x.batches.toFixed(0)} batches a frame, ${x.picture.filter((v, i) => v !== one[i]).length} pixels differ`);
}
