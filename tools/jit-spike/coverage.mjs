// node tools/jit-spike/coverage.mjs <folder> <program.exe> [instructions]
// Runs a DOS program (the folder is drive C:) with timer interrupts, the JIT where it can: what share of the
// instructions ran compiled. (For local measurements with programs that stay out of the repo.)
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { Machine } from '../../js/core/machine.js';
import { Drive } from '../../js/core/dosfs.js';
import { Jit } from './jit.mjs';

const [dir, exe, nArg] = process.argv.slice(2);
const m = new Machine(), d = new Drive();
const add = (p0, pre) => { for (const f of readdirSync(p0)) { const p = join(p0, f), st = statSync(p); if (st.isDirectory()) { d.dirs.add((pre + f).toUpperCase()); add(p, pre + f + '\\'); } else if (st.size < 8e6) d.put((pre + f).toUpperCase(), new Uint8Array(readFileSync(p))); } };
add(dir, '');
m.dos.mount('C', d);
m.load(new Uint8Array(readFileSync(join(dir, exe))), 0, { exe: true, path: 'C:\\' + basename(exe).toUpperCase(), cwd: '' });
m.ipf = 1e9;
m.run(30e6); // (past the start-up)
const jit = new Jit(m);
jit.run(m.x.pa_get_icount() + Number(nArg || 40e6), 50, { events: true });
const all = jit.jitInstr + jit.interpInstr;
console.log(`${basename(exe)}: ${(100 * jit.jitInstr / all).toFixed(1)}% of ${(all / 1e6).toFixed(0)}M instructions ran compiled, ${jit.compiled} regions (${jit.compileMs.toFixed(0)} ms compiling)${m.cpu.error ? ', error: ' + m.cpu.error : ''}`);
