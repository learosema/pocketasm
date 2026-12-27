// Compares NASM-mode output of PocketASM against the real nasm for all examples and snippets.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { skipUnless, snippetProgram, reference } from './helpers.mjs';

let dir;
function check(src) {
  const f = join(dir, 'a.asm'), o = join(dir, 'a.bin');
  writeFileSync(f, src);
  execFileSync('nasm', ['-f', 'bin', f, '-o', o], { stdio: 'pipe' });
  const ref = readFileSync(o);
  const r = assemble(src, { syntax: 'nasm' });
  assert.deepEqual(r.errors, []);
  let i = 0; while (i < ref.length && ref[i] === r.bytes[i]) i++;
  assert.ok(Buffer.compare(Buffer.from(r.bytes), ref) === 0, `first difference at ${i}, sizes nasm ${ref.length} / mine ${r.bytes.length}`);
}

const EXTRA = {
  precedence: `bits 16\norg 0x100\ndw 1+2*3, 1<<2+1, 6&3|8, 7^2&3, 17 % 5, 17//5, (1+2)*3, ~0 & 0xff, -3+10\n`,
  times: `bits 16\norg 100h\nstart: nop\nbuf: times 16 db 'x'\ntimes 510-($-$$) db 0\ndw 0xAA55\n`,
  equ: `bits 16\norg 100h\nmsg db 'abc'\nlen equ $ - msg\nmov cx, len\nmov ax, 0b1010\nmov bx, 1010b\n%define FOO 7\nmov dl, FOO\n%assign N 3\nmov dh, N\n`,
  macro: `bits 16\norg 100h\n%macro twice 2\n  mov ax, %1\n  mov bx, %2\n%%l: dec ax\n  jnz %%l\n%endmacro\ntwice 3, 4\ntwice 5, 6\n`,
  segments: `bits 16\norg 100h\nsection .text\nglobal start\nstart:\nmov ax, 0A000h\nmov es, ax\nmov [es:di], al\nmov word [es:0], 0x1F41\nmov byte [bx+si+2], 5\nlodsb\nrep stosw\nmov eax, [ebx*2+4]\nmovzx ax, byte [si]\njmp far [cs:ptr]\njmp 0x1000:0x20\ncall far [ptr]\nptr dd 0\nresvd resb 4\nalign 4\nxor eax, eax\n`,
  locals: `bits 16\norg 100h\nf: mov cx, 3\n.l: loop .l\ng: mov cx, 2\n.l: loop .l\njmp f.l\n`,
  conditionals: `bits 16
%define com_file
%define LEVEL 3
%ifdef com_file
  org 0x100
%else
  org 0x7c00
%endif
%ifndef missing
  db 1
%endif
%if LEVEL > 2 && (LEVEL < 5 || 0)
  db 2
  %if 0
    db 99
  %elif LEVEL == 3
    db 3
  %else
    db 98
  %endif
%elif 1
  db 97
%else
  db 96
%endif
%ifdef missing
  db 95
%elifdef com_file
  db 4
%endif
%undef com_file
%ifdef com_file
  db 94
%endif
`,
  'segment prefixes on their own': `bits 16\norg 100h\ncs xlat\nes lodsb\nss movsw\nds stosb\nfs lodsw\ngs xlatb\nmov ax, cs\n`,
};

// FASM's directives are ordinary names in NASM
const FASM_WORDS = ['end', 'if', 'else', 'local', 'macro', 'label', 'format', 'dup', 'use16', 'rb', 'rq'];
describe('NASM: names that are directives in FASM only', () => {
  const src = FASM_WORDS.map((w, i) => ` db ${i}\n${w} db 0x${10 + i}\n dw ${w}`).join('\n') + '\n mov dx, end\n mov al, [local]\nmsg db "x"\nelse2: resb 1';
  it('can be variables', () => {
    const r = assemble(src, { syntax: 'nasm' });
    assert.deepEqual(r.errors, []);
    assert.deepEqual([...r.bytes.slice(0, 8)], [0, 0x10, 1, 0, 1, 0x11, 5, 0]);
    if (!skipUnless('nasm', ['-v'])) assert.equal(Buffer.from(r.bytes).toString('hex'), reference('nasm', ['-f', 'bin', '-o'], src));
  });
});

describe('NASM mode vs nasm', { skip: skipUnless('nasm', ['-v']) }, () => {
  before(() => { dir = mkdtempSync(join(tmpdir(), 'nm-')); });
  describe('examples', () => { for (const ex of EXAMPLES) it(ex.id, () => check(ex.code)); });
  describe('snippets', () => { for (const s of BUILTIN_SNIPPETS) it(s.id, () => check(snippetProgram(s))); });
  describe('language features', () => { for (const [k, v] of Object.entries(EXTRA)) it(k, () => check(v)); });
});
