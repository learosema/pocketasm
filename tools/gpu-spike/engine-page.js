// Runs in a test page: a program with and without the GPU loops, to the same instruction count; are they alike?
import { Machine } from '../../js/core/machine.js';
import { GpuLoops } from '../../js/core/gpu/engine.js';

function state(m) {
  const l = new Uint32Array(m.x.memory.buffer, m.x.pa_jit_layout(), 30);
  const w = (i) => new Uint16Array(m.x.memory.buffer, l[i], 1)[0];
  return { icount: m.cpu.icount, ip: m.cpu.ip, r: [...m.cpu.r], s: [...m.cpu.s], fl: m.cpu.fl, st: [...new BigUint64Array(m.x.memory.buffer, l[20], 8)].map(String), sw: w(22), tw: w(23) };
}

/** `bytes`: a .com file; runs `total` instructions in slices. */
export async function compare(bytes, total, { slice = 3e6, ipf = 3e6 } = {}) {
  const log = [];
  const mk = () => { const m = new Machine(); m.load(bytes, 0x100); m.ipf = ipf; m.jitEnabled = true; return m; };
  const a = mk(), b = mk();
  const gpu = await GpuLoops.create(b, (t) => log.push(t));
  if (!gpu) return { error: 'no WebGPU' };
  b.onRegion = (reg) => gpu.consider(reg);
  let gpuMs = 0, bRun = 0;
  const t0 = performance.now();
  while (b.cpu.icount < total && !b.exited) {
    const res = b.run(Math.min(slice, total - b.cpu.icount));
    if (res === 'gpu') { const t = performance.now(); await gpu.handle(); gpuMs += performance.now() - t; continue; }
    if (res === 'error' || res === 'halt') { log.push(`stopped: ${res} ${b.cpu.error}`); break; }
    gpu.next();
    if (gpu.loop?.compiling && !gpu.loop.pipeline) while (gpu.loop && !gpu.loop.pipeline) await new Promise((r) => setTimeout(r, 200)); // (the test waits for the compiler)
    if (performance.now() - t0 > 400000) { log.push('timeout'); break; }
  }
  bRun = performance.now() - t0;
  while (a.cpu.icount < b.cpu.icount && !a.exited) a.run(b.cpu.icount - a.cpu.icount);
  const sa = state(a), sb = state(b), differs = [];
  for (const k of Object.keys(sa)) if (JSON.stringify(sa[k]) !== JSON.stringify(sb[k])) differs.push(`${k}: cpu ${JSON.stringify(sa[k])} gpu ${JSON.stringify(sb[k])}`);
  let bytesDiffer = 0, first = null;
  for (let i = 0; i < 0x110000; i++) if (a.physMem[i] !== b.physMem[i]) { bytesDiffer++; first ??= i.toString(16); }
  return { differs, bytesDiffer, first, stats: gpu.stats, gpuMs, ms: bRun, log, error: gpu.error };
}
