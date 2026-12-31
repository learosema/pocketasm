// node tools/gpu-spike/analyze.mjs program.com|exe ...: which of each program's hot loops could run on a GPU (#227).
// Each program runs in its own process; its folder is drive C:. A key is pressed now and then.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const POINTS = [3e6, 30e6, 150e6, 500e6]; // where in a run the loops are looked at (instructions)
export const WORTH = 200000; // instructions per run of a loop that pay for a trip to the GPU (about 1 ms)

async function one(path) {
  const { Machine } = await import('../../js/core/machine.js');
  const { Drive } = await import('../../js/core/dosfs.js');
  const { analyzeLoop, findLoops } = await import('./loops.js');
  const drive = new Drive(), dir = dirname(path), name = basename(path).toUpperCase();
  for (const f of readdirSync(dir)) if (statSync(join(dir, f)).isFile() && statSync(join(dir, f)).size < 8e6) drive.put(f.toUpperCase(), new Uint8Array(readFileSync(join(dir, f))));
  const m = new Machine();
  m.dos.mount('C', drive);
  const bytes = new Uint8Array(readFileSync(path)), exe = bytes[0] === 0x4d && bytes[1] === 0x5a;
  m.load(bytes, exe ? 0 : 0x100, { exe, path: 'C:\\' + name });
  m.ipf = 300000;
  m.jitEnabled = true;
  m.idleSkip = false;
  const cr0 = () => new Uint32Array(m.x.memory.buffer, new Uint32Array(m.x.memory.buffer, m.x.pa_jit_layout(), 30)[28], 1)[0];
  const press = (code, key) => { m.key(code, key, true); m.key(code, key, false); };
  const seen = new Set(), loops = [], notes = new Set();
  const start = m.cpu.icount, deadline = Date.now() + 90000;
  for (const point of POINTS) {
    for (let n = 0; m.cpu.icount - start < point && !m.exited && Date.now() < deadline; n++) {
      const res = m.run(1e6);
      if (res === 'error' || res === 'halt') break;
      const space = n % 2 && !process.env.ENTER_ONLY; // (some programs quit on Space)
      if (m.cpu.waiting || n % 25 === 24) press(space ? 'Space' : 'Enter', space ? ' ' : 'Enter');
      if (m.cpu.waiting && n > 400) break;
    }
    if (m.exited || Date.now() > deadline) { notes.add(m.exited ? 'ended' : 'out of time'); break; }
    if (cr0() & 1) { notes.add('protected mode'); continue; }
    const done = [];
    for (const l of findLoops(m)) {
      const at = `${l.head}:${l.exit}:${m.mem[l.head]}:${m.mem[l.head + 1]}`;
      if (seen.has(at) || done.some((d) => l.head >= d.head && l.exit <= d.exit) || Date.now() > deadline) continue;
      seen.add(at);
      const r = analyzeLoop(m, l.head, l.exit, { budget: 20e6 });
      if (r.verdict === 'independent' && r.trips * r.instructions >= WORTH) done.push(l);
      if (r.verdict !== 'short' && r.verdict !== 'not reached') loops.push({ point, share: +l.share.toFixed(2), ...r });
    }
  }
  console.log(JSON.stringify({ name, loops, notes: [...notes] }));
}

// (no process.exit: on Windows it can crash Node while handles are closing)
if (process.argv[2] === '--one') await one(process.argv[3]);
else for (const path of process.argv.slice(2)) {
  let r;
  try {
    const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--one', path], { encoding: 'utf8', timeout: 180000, maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] });
    r = JSON.parse(out.trim().split('\n').pop());
  } catch (err) { r = { name: basename(path).toUpperCase(), loops: [], notes: [`failed: ${String(err.message).split('\n')[0].slice(0, 80)}`] }; }
  console.log(JSON.stringify(r));
}
