// All built-in examples and snippets, converted to FASM syntax, must assemble to the same bytes as the NASM originals
// with both real fasm and PocketASM's FASM mode.
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const FASM = process.env.FASM || 'fasm', dir = mkdtempSync(join(tmpdir(), 'fm-'));
let bad = 0, n = 0;
function check(name, nasmSrc) {
  n++;
  writeFileSync(join(dir, 'n.asm'), nasmSrc);
  execFileSync('nasm', ['-f', 'bin', join(dir, 'n.asm'), '-o', join(dir, 'n.bin')]);
  const want = readFileSync(join(dir, 'n.bin'));
  const fsrc = nasmToFasm(nasmSrc);
  writeFileSync(join(dir, 'f.asm'), fsrc);
  let fasmBytes = null;
  try { execFileSync(FASM, [join(dir, 'f.asm'), join(dir, 'f.bin')], { stdio: 'pipe' }); fasmBytes = readFileSync(join(dir, 'f.bin')); }
  catch (e) { console.log('FASM rejects', name, String(e.stdout).split('\n').slice(-4).join(' | ')); bad++; }
  const mine = assemble(fsrc);
  if (!mine.ok) { console.log('MINE rejects', name, JSON.stringify(mine.errors[0])); bad++; }
  if (fasmBytes && Buffer.compare(fasmBytes, want)) { console.log('fasm differs from nasm:', name, fasmBytes.length, want.length); bad++; }
  if (mine.ok && Buffer.compare(Buffer.from(mine.bytes), want)) { console.log('mine differs:', name, mine.bytes.length, want.length); bad++; }
}
for (const ex of EXAMPLES) check('example ' + ex.id, ex.code);
for (const s of BUILTIN_SNIPPETS) {
  let src = /^\s*org\b/m.test(s.code) ? s.code : 'bits 16\norg 100h\n' + s.code;
  if (s.needs.length) src += '\nold9 dd 0\n';
  check('snippet ' + s.id, src);
}
check('macro', 'bits 16\norg 100h\n%macro twice 2\n  mov ax, %1\n  mov bx, %2\n%%l: dec ax\n  jnz %%l\n%endmacro\ntwice 3, 4\ntwice 5, 6\nmsg db "x"\nlen equ $-msg\nmov cx, len\ntimes 8 db 0\ntimes 4 nop\n');
console.log(n, 'programs checked,', bad, 'problems');
