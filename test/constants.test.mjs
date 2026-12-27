// Text constants (%define, equ in FASM syntax): defined again, removed, one used by another.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes]: the same as nasm's and fasm's
const NASM = [
  ['%define a 1\n db a\n%define a 2\n db a', '0102'],
  ['%define a b\n%define b 1\n db a\n%define b 2\n db a', '0102'], // (a's value is looked up where a is used)
  ['%define b 1\n%define a b\n db a', '01'],
  ['a equ 4\n%define a a+1\n db a', '05'],
  ['%define a 1\n%undef a\na: db 2', '02'],
  ['%define a 1\n%assign a a+1\n db a', '02'],
  ['%assign a 1\n%define a 7\n db a', '07'],
  ['%define r ax\n mov r, 1\n%define r bx\n mov r, 1', 'b80100bb0100'],
  ['%macro m 1\n%define v %1\n db v\n%endmacro\n m 1\n m 2\n db v', '010202'],
  ['%define a "x"\n db a, "a"', '7861'],
];
const FASM_SYNTAX = [
  ['x equ 1\n db x\nx equ 2\n db x', '0102'],
  ['a equ 1\nb equ a\na equ 2\n db b', '01'], // (a value is taken as it is at its line)
  ['x equ 1\nx equ x+1\n db x', '02'],
  ['x equ 1\nx equ 2\nrestore x\n db x', '01'],
  ['x equ 1\ny equ 2\nrestore x, y\nx = 5\ny = 6\n db x, y', '0506'],
  ['x equ 1\nrestore x\nrestore x\nx: db 3', '03'],
  ['macro m v { x equ v\n db x }\n m 1\n m 2\n db x', '010202'],
];
const run = (src, syntax) => { const r = assemble(src, { syntax }); assert.deepEqual(r.errors, [], src); return Buffer.from(r.bytes).toString('hex'); };

describe('text constants', () => {
  it('NASM: %define again, %undef, %assign', () => { for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => { for (const [src, want] of NASM) assert.equal(reference('nasm', ['-f', 'bin', '-o'], src), want, src); });
  it('FASM: equ again, restore', () => { for (const [src, want] of FASM_SYNTAX) assert.equal(run(src, 'fasm'), want, src); });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => { for (const [src, want] of FASM_SYNTAX) assert.equal(reference(FASM, [], src), want, src); });
});
