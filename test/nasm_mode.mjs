// Compares NASM-mode output of PocketASM against the real nasm for all examples and snippets.
import { assemble } from '../js/asm.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'nm-'));
let bad = 0, n = 0;
function check(name, src) {
  n++;
  const f = join(dir, 'a.asm'), o = join(dir, 'a.bin');
  writeFileSync(f, src);
  let ref;
  try { execFileSync('nasm', ['-f', 'bin', f, '-o', o], { stdio: 'pipe' }); ref = readFileSync(o); }
  catch (e) { console.log('NASM rejects', name, String(e.stderr).split('\n')[0]); bad++; return; }
  const r = assemble(src, { syntax: 'nasm' });
  if (!r.ok) { console.log('MINE rejects', name, JSON.stringify(r.errors[0])); bad++; return; }
  if (Buffer.compare(Buffer.from(r.bytes), ref) !== 0) {
    let i = 0; while (i < ref.length && ref[i] === r.bytes[i]) i++;
    console.log('DIFF', name, 'first difference at', i, 'sizes', ref.length, r.bytes.length); bad++;
  }
}
for (const ex of EXAMPLES) check('example ' + ex.id, ex.code);
for (const s of BUILTIN_SNIPPETS) {
  let src = /^\s*org\b/m.test(s.code) ? s.code : 'bits 16\norg 100h\n' + s.code;
  if (s.needs.length) src += '\nold9 dd 0\n';
  check('snippet ' + s.id, src);
}
const extra = {
  prec: `bits 16\norg 0x100\ndw 1+2*3, 1<<2+1, 6&3|8, 7^2&3, 17 % 5, 17//5, (1+2)*3, ~0 & 0xff, -3+10\n`,
  times: `bits 16\norg 100h\nstart: nop\nbuf: times 16 db 'x'\ntimes 510-($-$$) db 0\ndw 0xAA55\n`,
  equ: `bits 16\norg 100h\nmsg db 'abc'\nlen equ $ - msg\nmov cx, len\nmov ax, 0b1010\nmov bx, 1010b\n%define FOO 7\nmov dl, FOO\n%assign N 3\nmov dh, N\n`,
  macro: `bits 16\norg 100h\n%macro twice 2\n  mov ax, %1\n  mov bx, %2\n%%l: dec ax\n  jnz %%l\n%endmacro\ntwice 3, 4\ntwice 5, 6\n`,
  segs: `bits 16\norg 100h\nsection .text\nglobal start\nstart:\nmov ax, 0A000h\nmov es, ax\nmov [es:di], al\nmov word [es:0], 0x1F41\nmov byte [bx+si+2], 5\nlodsb\nrep stosw\nmov eax, [ebx*2+4]\nmovzx ax, byte [si]\njmp far [cs:ptr]\njmp 0x1000:0x20\ncall far [ptr]\nptr dd 0\nresvd resb 4\nalign 4\nxor eax, eax\n`,
  locals: `bits 16\norg 100h\nf: mov cx, 3\n.l: loop .l\ng: mov cx, 2\n.l: loop .l\njmp f.l\n`,
};
for (const [k, v] of Object.entries(extra)) check('extra ' + k, v);
console.log(n, 'programs compared,', bad, 'problems');
