// Makes js/fingerprints-data.js and js/similar-data.js (similar.js) from compilers' runtime libraries (.LIB, and Turbo Pascal 7's .TPL and .TPU) on your
// computer (#123):
//
//   node tools/gen-fingerprints.mjs "Open Watcom 16-bit" C:/WATCOM/LIB286/DOS/CLIBS.LIB ... "Borland C++ 3" C:/BC3/LIB/CS.LIB ...
//
// An argument that isn't a file names the compiler of the files after it. Only names and hashes are written, never code
// (similar.js: hashes of runs of instructions without their addresses and registers);
// whether a library's licence allows that is for whoever runs this to judge.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fingerprints, libraryRoutines, readLib } from '../js/fingerprints.js';
import { features, packSketch } from '../js/similar.js';
import { disasm } from '../js/disasm.js';
import { readTpu } from './tpu.mjs';

const modules = [], from = new Map();
let label = 'Libraries';
for (const arg of process.argv.slice(2)) {
  if (!existsSync(arg)) { label = arg; continue; }
  const bytes = readFileSync(arg), read = /\.tp[ul]$/i.test(arg) ? readTpu(bytes) : readLib(bytes);
  modules.push(...read);
  from.set(label, [...(from.get(label) ?? []), basename(arg).toUpperCase()]);
  console.log(`${arg}: ${read.length} modules`);
}
if (!modules.length) { console.error('usage: node tools/gen-fingerprints.mjs [compiler name] file.lib|.tpl|.tpu ...'); process.exit(2); }
const entries = fingerprints(modules).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[3] < b[3] ? -1 : 1));
const lines = [...from].map(([name, files]) => `//   ${name}: ${files.join(', ')}`);
writeFileSync(new URL('../js/fingerprints-data.js', import.meta.url), `// Fingerprints of runtime library routines, made by tools/gen-fingerprints.mjs (names and hashes, no code) from:
${lines.join('\n')}
export const FINGERPRINTS = [
${entries.map((e) => JSON.stringify(e)).join(',\n')},
];
`);
console.log(`${entries.length} routines -> js/fingerprints-data.js`);

/* a routine's instructions, one after the other */
function texts(data, at, length) {
  const out = [];
  for (let p = at; p < at + length;) {
    const d = disasm((k) => data[p + k] ?? 0, p);
    out.push(d.bad ? '?' : d.text);
    p += d.bad ? 1 : d.len;
  }
  return out;
}
const sketches = new Map(); // name and sketch -> entry: many memory models' routines are the same here
for (const { name, data, at, length } of libraryRoutines(modules)) {
  const f = features(texts(data, at, length));
  if (f) sketches.set(`${name} ${f.size} ${f.sketch}`, [name, f.size, packSketch(f.sketch)]);
}
const alikeEntries = [...sketches.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || (a[2] < b[2] ? -1 : 1)));
writeFileSync(new URL('../js/similar-data.js', import.meta.url), `// Sketches of runtime library routines for similar.js, made by tools/gen-fingerprints.mjs (names and hashes, no code)
// from the libraries listed in fingerprints-data.js.
export const SIMILAR = [
${alikeEntries.map((e) => JSON.stringify(e)).join(',\n')},
];
`);
console.log(`${alikeEntries.length} routines -> js/similar-data.js`);
