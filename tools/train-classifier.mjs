// Trains the code-or-data model (js/classify.js) and writes js/classify-model.js (#123):
//
//   node tools/train-classifier.mjs train-folder [--test name folder] ...
//
// A folder holds linked DOS programs with their linker maps (NAME.exe, NAME.map), which say which segments are code:
// Open Watcom (wcl -fm), Microsoft (LINK /MAP) and Borland (TPC /GS) maps are read. Every 5th program of the training
// folder is not trained on, and scored like the --test folders, beside not searching at all.
//
// The committed model was trained on the Open Watcom 2 C library examples (samples/clibexam and samples/goodies,
// built with `wcl -bcl=dos -m[smcl] -fm=NAME.map`), and tested on those built with QuickC 2 and on Turbo Pascal 7
// programs. Only weights are committed, no program code.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { disassembleToSource } from '../js/disasm-source.js';
import { probability, region } from '../js/classify.js';

const [trainDir, ...rest] = process.argv.slice(2);
if (!trainDir) { console.error('usage: node tools/train-classifier.mjs train-folder [--test name folder] ...'); process.exit(2); }
const tests = [];
for (let i = 0; i + 2 < rest.length; i += 3) if (rest[i] === '--test') tests.push([rest[i + 1], rest[i + 2]]);

const printable = (c) => (c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13;

/** A program and what each byte of its image is: 1 code, 0 data, 2 padding (not judged). */
function load(dir, name) {
  const exe = Uint8Array.from(readFileSync(`${dir}/${name}.exe`));
  const w = (o) => exe[o] | (exe[o + 1] << 8);
  const img = exe.subarray(w(8) * 16, Math.min(exe.length, w(4) * 512 - (w(2) ? 512 - w(2) : 0)));
  const truth = new Uint8Array(img.length);
  const map = readFileSync(`${dir}/${name}.map`, 'latin1');
  const code = (a, len) => truth.fill(1, Math.min(a, img.length), Math.min(a + len, img.length));
  for (const m of map.matchAll(/^\S+\s+CODE\s+\S+\s+([0-9a-f]{4}):([0-9a-f]{4})\s+([0-9a-f]{8})/gm)) code(parseInt(m[1], 16) * 16 + parseInt(m[2], 16), parseInt(m[3], 16)); // Watcom
  for (const m of map.matchAll(/^\s*([0-9A-F]{5})H [0-9A-F]{5}H ([0-9A-F]{5})H \S+\s+CODE\s*$/gm)) code(parseInt(m[1], 16), parseInt(m[2], 16)); // Microsoft, Borland
  // strings compilers put among the code are data
  for (let p = 0, q; p < img.length; p = q + 1) {
    for (q = p; q < img.length && printable(img[q]);) q++;
    const s = String.fromCharCode(...img.subarray(p, q));
    if (q - p >= 10 && / /.test(s) && /[a-z]{3}/.test(s)) truth.fill(0, p, q);
  }
  for (let p = 0, q; p < img.length; p = q + 1) {
    for (q = p; q < img.length && (img[q] === 0 || img[q] === 0x90 || img[q] === 0xcc);) q++;
    if (q - p >= 2) for (let r = p; r < q; r++) if (truth[r]) truth[r] = 2;
  }
  return { exe, img, truth };
}
const names = (dir) => readdirSync(dir).filter((x) => /\.exe$/i.test(x)).map((x) => x.slice(0, -4)).sort();
// (library names and similar routines don't matter here, and take time)
const quick = { org: 0, library: { match: () => null }, similar: { match: () => null } };

let seed = 1; // (the same data gives the same model)
const random = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };

const all = names(trainDir), held = all.filter((_, i) => i % 5 === 0);
const examples = [];
for (const name of all.filter((_, i) => i % 5)) {
  const { exe, img, truth } = load(trainDir, name);
  // the share of a region's bytes that are code
  const share = (r) => {
    let code = 0, data = 0;
    for (const [p, len] of r.positions) for (let k = p; k < p + len; k++) { if (truth[k] === 1) code++; else if (truth[k] === 0) data++; }
    return code + data ? code / (code + data) : 0.7;
  };
  let env = null;
  // what the search for code asks about, answered from the map
  disassembleToSource(exe, { ...quick, classify: (e, sg, ip, framed) => {
    env = e;
    const r = region(e, sg, ip, framed);
    if (!r) return false;
    const y = share(r);
    if (y > 0.95 || y < 0.5) examples.push([r.features, y > 0.95 ? 1 : 0]);
    return y > 0.95;
  } });
  // and starts inside the data, which the search rarely gets to
  for (let tries = 0, got = 0; env && tries < 4000 && got < 150; tries++) {
    const p = random(img.length);
    if (truth[p] !== 0 || env.owner[p] !== -1) continue;
    const sg = Math.max(0, (p >> 4) - random(0x800));
    const r = region(env, sg, p - sg * 16);
    if (r && share(r) < 0.5) { examples.push([r.features, 0]); got++; }
  }
}
const positive = examples.filter((e) => e[1]).length;
console.log(`${examples.length} examples: ${positive} code, ${examples.length - positive} data`);

// logistic regression by stochastic gradient descent, over the features seen often enough; both kinds weigh the same
const seen = new Map();
for (const [f] of examples) for (const k of f.keys()) seen.set(k, (seen.get(k) ?? 0) + 1);
const model = { bias: 0, weights: Object.fromEntries([...seen].filter(([, c]) => c >= 30).map(([k]) => [k, 0]).sort()) };
const weigh = [examples.length / (2 * (examples.length - positive)), examples.length / (2 * positive)];
for (let epoch = 0; epoch < 30; epoch++) {
  const rate = 0.3 / (1 + epoch / 4);
  for (let i = examples.length - 1; i > 0; i--) { const j = random(i + 1); [examples[i], examples[j]] = [examples[j], examples[i]]; }
  for (const [f, y] of examples) {
    const g = (probability(f, model) - y) * weigh[y] * rate;
    model.bias -= g;
    for (const [k, v] of f) if (Object.hasOwn(model.weights, k)) model.weights[k] -= g * v + rate * 1e-4 * model.weights[k];
  }
}
const round = (v) => Math.round(v * 100) / 100;
const weights = Object.entries(model.weights).filter(([, v]) => Math.abs(v) >= 0.05).map(([k, v]) => [k, round(v)]);
writeFileSync(new URL('../js/classify-model.js', import.meta.url), `// The weights of classify.js's code-or-data model, made by tools/train-classifier.mjs from ${examples.length} examples. A feature
// with a positive weight speaks for code, one with a negative weight for data.
export const MODEL = {
  bias: ${round(model.bias)},
  weights: {
${weights.map(([k, v]) => `    ${JSON.stringify(k)}: ${v},`).join('\n')}
  },
};
`);
console.log(`${weights.length} weights -> js/classify-model.js`);

/* how much code is left as data, and data taken as code, with each way of deciding */
const MODEL = { bias: round(model.bias), weights: Object.fromEntries(weights) };
const ways = [
  ['no search', { guess: false }],
  ['model', { classify: (e, sg, ip, framed) => { const r = region(e, sg, ip, framed); return !!r && probability(r.features, MODEL) > 0.5; } }],
];
for (const [label, dir, list] of [['held out of training', trainDir, held], ...tests.map(([l, d]) => [l, d, names(d)])]) {
  console.log(`\n${label}: ${list.length} programs`);
  for (const [way, options] of ways) {
    let code = 0, missed = 0, data = 0, wrong = 0;
    for (const name of list) {
      const { exe, truth } = load(dir, name);
      const found = new Uint8Array(truth.length);
      for (const [p, len] of disassembleToSource(exe, { ...quick, ...options }).instructions) found.fill(1, p, p + len);
      for (let p = 0; p < truth.length; p++) {
        if (truth[p] === 1) { code++; if (!found[p]) missed++; } else if (truth[p] === 0) { data++; if (found[p]) wrong++; }
      }
    }
    console.log(`  ${way.padEnd(12)} code missed ${(100 * missed / code).toFixed(2)} %   data taken as code ${(100 * wrong / data).toFixed(2)} %  (${wrong} bytes)`);
  }
}
