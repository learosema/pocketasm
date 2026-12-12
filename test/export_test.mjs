import { base85Encode, base85Decode, qbasicBase85, qbasicData, cArray } from '../js/export.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/machine.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import assert from 'node:assert';
for (let n = 0; n < 300; n++) {
  const len = Math.floor(Math.random() * 40);
  const b = Uint8Array.from({ length: len }, () => Math.floor(Math.random() * 256));
  const e = base85Encode(b);
  assert(!e.includes('"'));
  for (const ch of e) assert(ch.charCodeAt(0) >= 35 && ch.charCodeAt(0) <= 119);
  assert.deepEqual([...base85Decode(e, len)], [...b]);
}
assert(qbasicBase85(new Uint8Array([1,2,3])).includes('DATA "'));
console.log('base85 ok');
for (const ex of EXAMPLES) {
  const r = assemble(ex.code, { syntax: 'nasm' });
  assert(r.ok, ex.id + ' ' + JSON.stringify(r.errors));
  const m = new Machine(); m.load(r.bytes, r.org);
  let st = m.run(300000);
  console.log(ex.id, r.bytes.length, 'bytes ->', st, 'mode', m.mode);
}
let bad = 0;
for (const s of BUILTIN_SNIPPETS) {
  const r = assemble('bits 16\norg 100h\n' + s.code + (s.needs.length ? '\nold9 dd 0' : ''), { syntax: 'nasm' });
  if (!r.ok && !(s.needs||[]).length) { bad++; console.log('snippet fail', s.id, r.errors[0]); }
}
console.log('snippet failures', bad);
