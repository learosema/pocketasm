// node tools/jit-spike/bench.mjs <sieve|mandel|sort|interp|blit> [instructions]
// The interpreter and the JIT run the same program to the same instruction count; prints both speeds and whether the
// final state (registers, flags, ip, the first megabyte, the instruction count) is the same.
import { readFileSync } from 'node:fs';
import { Machine } from '../../js/core/machine.js';
import { assemble } from '../../js/asm.js';
import { Jit } from './jit.mjs';

const [name, nArg] = process.argv.slice(2);
const N = Number(nArg || 100e6);
const r = assemble(readFileSync(new URL(`bench/${name}.asm`, import.meta.url), 'utf8'), { syntax: 'nasm' });
const mk = () => { const m = new Machine(); m.load(r.bytes, r.org); m.ipf = 1e9; return m; };
const state = (m) => ({ r: [...m.cpu.r], ip: m.x.pa_get_ip(), fl: m.x.pa_get_fl(), ic: m.x.pa_get_icount(), mem: Buffer.from(m.mem.slice(0, 0x100000)) });

const a = mk(), ic0 = a.x.pa_get_icount();
let t = performance.now(); a.run(N); const ti = performance.now() - t;
const sa = state(a);
const b = mk(), jit = new Jit(b);
t = performance.now(); jit.run(sa.ic); const tj = performance.now() - t;
const sb = state(b);

const diffs = [];
if (sa.ic !== sb.ic) diffs.push(`icount ${sa.ic} vs ${sb.ic}`);
for (const k of ['ip', 'fl']) if (sa[k] !== sb[k]) diffs.push(`${k} ${sa[k].toString(16)} vs ${sb[k].toString(16)}`);
sa.r.forEach((v, i) => { if (v !== sb.r[i]) diffs.push(`r${i} ${v.toString(16)} vs ${sb.r[i].toString(16)}`); });
if (!sa.mem.equals(sb.mem)) { let i = 0; while (sa.mem[i] === sb.mem[i]) i++; diffs.push(`memory differs from ${i.toString(16)}`); }
const mips = (ms) => ((sa.ic - ic0) / ms / 1000).toFixed(1);
console.log(`${name.padEnd(7)} interpreter ${mips(ti).padStart(6)} MIPS | JIT ${mips(tj).padStart(6)} MIPS  x${(ti / tj).toFixed(1)} | ${jit.compiled} regions, ${jit.compileMs.toFixed(1)} ms compiling | ${diffs.length ? 'DIFFERENT: ' + diffs.slice(0, 6).join(', ') : 'same state'}`);
