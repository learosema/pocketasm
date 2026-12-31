// node tools/loops/real.mjs millions program ...: runs each program on one machine and with the loop finder and
// helpers, with a key now and then at the same instructions; are they alike, and how long do they take?
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { Machine } from '../../js/core/machine.js';
import { Drive } from '../../js/core/dosfs.js';
import { LoopPool } from '../../js/core/loops/pool.js';
import { LoopRunner } from '../../js/core/loops/runner.js';
import { assemble } from '../../js/asm.js';

// the clock stands still: programs read it (the BIOS and DOS get the host's time), and two runs must see the same
const Host = Date;
globalThis.Date = class extends Host { constructor(...a) { if (a.length) super(...a); else super(2000, 0, 1, 12, 0, 0, 0); } };

const HELPERS = +(process.env.HELPERS || 4), IPF = +(process.env.IPF || 1e7), SLICE = 5e6;
const [millions, ...paths] = process.argv.slice(2);

function load(path) {
  const m = new Machine();
  m.jitEnabled = true;
  if (path.endsWith('.asm')) {
    const r = assemble(readFileSync(path, 'utf8'));
    m.load(r.bytes, r.org);
  } else {
    const drive = new Drive(), dir = dirname(path);
    for (const f of readdirSync(dir)) { const s = statSync(join(dir, f)); if (s.isFile() && s.size < 8e6) drive.put(f.toUpperCase(), new Uint8Array(readFileSync(join(dir, f)))); }
    m.dos.mount('C', drive);
    const bytes = new Uint8Array(readFileSync(path)), exe = bytes[0] === 0x4d && bytes[1] === 0x5a;
    m.load(bytes, exe ? 0 : 0x100, { exe, path: 'C:\\' + basename(path).toUpperCase() });
  }
  m.ipf = IPF;
  return m;
}

const state = (m) => {
  let digest = 0;
  for (let i = 0; i < 0x110000; i++) digest = (Math.imul(digest, 31) + m.physMem[i]) | 0;
  if (!m.x.pa_get_mode || true) for (const v of m.renderFrame(true).pixels ?? []) digest = (Math.imul(digest, 31) + v) | 0;
  return JSON.stringify([m.cpu.icount, m.cpu.ip, m.cpu.fl, [...m.cpu.r], [...m.cpu.s], digest]);
};
const press = (m) => { m.key('Enter', 'Enter', true); m.key('Enter', 'Enter', false); };

const spawn = () => {
  const w = new Worker(new URL('../../js/core/loops/node-helper.js', import.meta.url));
  return { post: (d) => w.postMessage(d), onmessage: (f) => w.on('message', f), terminate: () => w.terminate() };
};
/** One run in a process of its own (the engine keeps compiled WebAssembly: a second run in a process gets it free). */
async function child(mode, path, keys) {
  const total = +millions * 1e6, m = load(path), log = [];
  if (mode === 'finder') {
    const pool = new LoopPool(spawn, HELPERS), runner = new LoopRunner(m, pool, { log: (t) => log.push(t) }), at = [];
    await new Promise((resolve) => setTimeout(resolve, 1500)); // (the helpers start up)
    const t = performance.now();
    let res = 'ok';
    for (let n = 1; m.cpu.icount < total && !m.exited && res !== 'error' && res !== 'halt' && n < 4000; n++) {
      res = await runner.run(Math.min(SLICE, total - m.cpu.icount));
      if (m.cpu.waiting || n % 8 === 0) { at.push(m.cpu.icount); press(m); }
    }
    const seconds = (performance.now() - t) / 1000;
    runner.close();
    await pool.close();
    return { seconds, keys: at, end: m.cpu.icount, state: state(m), stats: runner.stats, log };
  }
  const t = performance.now();
  for (const at of [...keys.keys, keys.end]) {
    while (m.cpu.icount < at && !m.exited) { const before = m.cpu.icount; const r = m.run(at - m.cpu.icount); if (m.cpu.icount === before && r !== 'ok') break; }
    if (at !== keys.end) press(m);
  }
  return { seconds: (performance.now() - t) / 1000, state: state(m) };
}

if (process.env.CHILD) {
  const { mode, path, keys } = JSON.parse(process.env.CHILD);
  process.stdout.write(JSON.stringify(await child(mode, path, keys)) + '\n');
} else {
  const ask = (mode, path, keys) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), millions], { env: { ...process.env, CHILD: JSON.stringify({ mode, path, keys }) }, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 400000 }).trim().split('\n').pop());
  for (const path of paths) {
    try {
      const a = ask('finder', path), b = ask('one', path, { keys: a.keys, end: a.end }), s = a.stats;
      console.log(basename(path).padEnd(14), a.state === b.state ? 'identical' : 'DIFFERENT', `one ${b.seconds.toFixed(2)} s, with the finder ${a.seconds.toFixed(2)} s (${(b.seconds / a.seconds).toFixed(2)}x)`,
        `| ${(a.end / 1e6).toFixed(0)}M instr, tried ${s.tried}, given up ${s.given_up}, iterations on helpers ${s.iterations}`);
      if (process.env.LOG) console.log(a.log.join('\n'));
    } catch (err) { console.log(basename(path).padEnd(14), 'failed:', String(err.message).split('\n').slice(0, 3).join(' | ')); }
  }
}
