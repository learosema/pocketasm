// NASM -> FASM conversion (what the user sees when switching the syntax, and the built-in examples and snippets
// in FASM mode): comments stay, operators and macro parameters are converted, and the result assembles to the
// same bytes. Needs no external tools (the fasm_mode suite also checks against the real fasm).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm, convertOperators } from '../js/nasm.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { snippetProgram } from './helpers.mjs';

function sameBytes(nasm) {
  const a = assemble(nasm, { syntax: 'nasm' });
  assert.deepEqual(a.errors, [], 'NASM source has errors');
  const fasm = nasmToFasm(nasm);
  const b = assemble(fasm, { syntax: 'fasm' });
  assert.deepEqual(b.errors, [], 'converted source has errors:\n' + fasm);
  assert.deepEqual([...b.bytes], [...a.bytes], 'converted source assembles differently:\n' + fasm);
  return fasm;
}
// outside strings and comments, no NASM-only syntax may remain
const nasmOnly = (fasm) => fasm.split('\n').map((l) => l.replace(/'[^']*'|"[^"]*"/g, '').replace(/;.*$/, ''))
  .filter((l) => /%(macro|endmacro|define|assign|\d)|<<|>>|[&|^~]/.test(l));

describe('NASM -> FASM conversion', () => {
  it('keeps comments on their lines, at their columns', () => {
    const src = '; header\norg 100h\n        mov ax, 1   ; one\nmsg db "a;b", 0 ; text\n    ; indented comment\n';
    assert.equal(nasmToFasm(src), '; header\norg 100h\n        mov ax, 1   ; one\nmsg db "a;b", 0 ; text\n    ; indented comment\n');
  });

  it('converts the C-like operators to FASM words, with parentheses for NASM precedence', () => {
    assert.equal(convertOperators('  mov al, (N / 2 - 1) & 0FFh'), '  mov al, ((N / 2) - 1) and 0FFh');
    assert.equal(convertOperators('  mov ax, 1 << 4 | 3'), '  mov ax, (1 shl 4) or 3');
    assert.equal(convertOperators('  dw ~5 & 0FFFh, 7 % 3'), '  dw (not 5) and 0FFFh, 7 mod 3');
    assert.equal(convertOperators('  mov [bx+si+2], al'), '  mov [bx+si+2], al');
    assert.equal(convertOperators("  db '&|^', 0"), "  db '&|^', 0");
    for (const src of [
      'org 100h\nN equ 1100\n  mov al, (N / 2 - 1) & 0FFh\n  mov al, (N / 2 - 1) >> 8\n  mov ax, 1 << 4 | 3\n  dw ~5 & 0FFFh, 7 % 3, 2 + 3 * 4 << 1\n  mov cx, 3 ^ 5 | 8 & 12',
      'org 100h\nK equ (1 << 6) | 2\n  times K & 7 db 0\n  mov bx, -2 >> 1',
    ]) sameBytes(src);
  });

  it('names macro parameters after the comment of the %macro line', () => {
    const fasm = sameBytes('org 100h\n%macro setdac 4  ; index, r, g, b\n  mov dx, 3C8h\n  mov al, %1\n  out dx, al\n  inc dx\n  mov al, %2\n  out dx, al\n  mov al, %3\n  out dx, al\n  mov al, %4\n  out dx, al\n%endmacro\n  setdac 1, 63, 0, 0\n');
    assert.match(fasm, /^macro setdac index, r, g, b \{/m);
    assert.match(fasm, /mov al, index/);
  });

  it('%if lines and what they skip become comments, unchanged and with their own comment once', () => {
    assert.equal(nasmToFasm('%if 0 ; off\n  db 1 + 2 << 3 ; x\n%else\nnop ; y\n%endif\n'), '; %if 0 ; off\n; db 1 + 2 << 3 ; x\n; %else\nnop ; y\n; %endif\n');
  });

  it('keeps _p1 ... when the comment does not name the parameters (or the names occur in the body)', () => {
    assert.match(nasmToFasm('%macro m 2 ; a register and a value\n mov %1, %2\n%endmacro\n'), /macro m _p1, _p2 \{/);
    assert.match(nasmToFasm('%macro m 1 ; dx\n mov dx, %1\n%endmacro\n'), /macro m _p1 \{/);
  });

  describe('built-in examples assemble to the same bytes in both dialects', () => {
    for (const ex of EXAMPLES) it(ex.id, () => { const f = sameBytes(ex.code); assert.deepEqual(nasmOnly(f), []); });
  });
  describe('built-in snippets assemble to the same bytes in both dialects', () => {
    for (const s of BUILTIN_SNIPPETS) it(s.id, () => { const f = sameBytes(snippetProgram(s)); assert.deepEqual(nasmOnly(f), []); });
  });
});
