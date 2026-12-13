// All built-in examples and snippets, converted to FASM syntax, must assemble to the same bytes as the NASM originals
// with both real fasm and PocketASM's FASM mode. Needs nasm and fasm (set FASM=/path/to/fasm if it's not on the PATH).
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { skipUnless, FASM, snippetProgram } from './helpers.mjs';

let dir;
function check(nasmSrc) {
  writeFileSync(join(dir, 'n.asm'), nasmSrc);
  execFileSync('nasm', ['-f', 'bin', join(dir, 'n.asm'), '-o', join(dir, 'n.bin')], { stdio: 'pipe' });
  const want = readFileSync(join(dir, 'n.bin'));
  const fsrc = nasmToFasm(nasmSrc);
  writeFileSync(join(dir, 'f.asm'), fsrc);
  try { execFileSync(FASM, [join(dir, 'f.asm'), join(dir, 'f.bin')], { stdio: 'pipe' }); }
  catch (e) { assert.fail('fasm rejects the converted source: ' + String(e.stdout).split('\n').slice(-4).join(' | ')); }
  assert.ok(Buffer.compare(readFileSync(join(dir, 'f.bin')), want) === 0, 'fasm output differs from nasm');
  const mine = assemble(fsrc);
  assert.deepEqual(mine.errors, []);
  assert.ok(Buffer.compare(Buffer.from(mine.bytes), want) === 0, 'PocketASM FASM output differs from nasm');
}

const skip = skipUnless('nasm', ['-v']) || skipUnless(FASM);
describe('FASM mode (converted sources) vs fasm and nasm', { skip }, () => {
  before(() => { dir = mkdtempSync(join(tmpdir(), 'fm-')); });
  describe('examples', () => { for (const ex of EXAMPLES) it(ex.id, () => check(ex.code)); });
  describe('snippets', () => { for (const s of BUILTIN_SNIPPETS) it(s.id, () => check(snippetProgram(s))); });
  it('C-like operators (converted to FASM words)', () => check('bits 16\norg 100h\nN equ 1100\nmov al, (N / 2 - 1) & 0FFh\nmov al, (N / 2 - 1) >> 8\nmov ax, 1 << 4 | 3\ndw ~5 & 0FFFh, 7 % 3, 2 + 3 * 4 << 1\nmov cx, 3 ^ 5 | 8 & 12\n'));
  it('macros, equ, times', () => check('bits 16\norg 100h\n%macro twice 2\n  mov ax, %1\n  mov bx, %2\n%%l: dec ax\n  jnz %%l\n%endmacro\ntwice 3, 4\ntwice 5, 6\nmsg db "x"\nlen equ $-msg\nmov cx, len\ntimes 8 db 0\ntimes 4 nop\n'));
});
