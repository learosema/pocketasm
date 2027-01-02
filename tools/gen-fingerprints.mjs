// Makes js/fingerprints-data.js from compilers' runtime libraries (.LIB, and Turbo Pascal 7's .TPL and .TPU) on your
// computer (#123):
//
//   node tools/gen-fingerprints.mjs "Open Watcom 16-bit" C:/WATCOM/LIB286/DOS/CLIBS.LIB ... "Borland C++ 3" C:/BC3/LIB/CS.LIB ...
//
// An argument that isn't a file names the compiler of the files after it. Only names and hashes are written, never code;
// whether a library's licence allows that is for whoever runs this to judge.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fingerprints, readLib } from '../js/fingerprints.js';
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
