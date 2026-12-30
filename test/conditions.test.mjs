// Conditions: %if... in NASM syntax, if in FASM syntax, also inside macros.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are the same as nasm's and fasm's (checked below where they're installed)
const NASM = [
  ["%macro m 0-3\n%if %1 > 2\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 1\n m 3\n m 1+2", "000101"],
  ["%macro m 0-3\n%if %1 = 3\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 3\n m 4", "0100"],
  ["%macro m 0-3\n%ifn %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 0\n m 4", "0100"],
  ["%macro m 0-3\n%ifidn %1,ax\n db 1\n%else\n db 0\n%endif\n%endmacro\n m ax\n m AX\n m bx", "010000"],
  ["%macro m 0-3\n%ifidni %1 , AX\n db 1\n%else\n db 0\n%endif\n%endmacro\n m ax\n m bx", "0000"],
  ["%macro m 0-3\n%ifnidn %1,%2\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 1,1\n m 1,2", "0001"],
  ["%macro m 0-3\n%ifnum %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 5\n m 0x10\n m ax\n m \"a\"\n m -3\n m 1+1\n m 10h", "01010000010101"],
  ["%macro m 0-3\n%ifid %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m ax\n m foo\n m 5\n m \"a\"\n m [bx]", "0101000000"],
  ["%macro m 0-3\n%ifstr %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 'a'\n m \"b c\"\n m 5\n m x", "01010000"],
  ["%macro m 0-3\n%ifempty %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m \n m 1", "0100"],
  ["%macro m 0-3\n%ifnempty %2\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 1\n m 1,2", "0001"],
  ["%macro m 0-3\n%if %1 == \"a\"\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 'a'\n m 'b'", "0100"],
  ["%macro m 0-3\n%ifnnum %1\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 5\n m ax", "0001"],
  ["%macro m 0-3\n%ifidn %1, 'a,b'\n db 1\n%else\n db 0\n%endif\n%endmacro\n m 'a,b'", "01"],
  ["%define r ax\n%macro m 0-3\n%ifidn %1,r\n db 1\n%else\n db 0\n%endif\n%endmacro\n m ax\n m bx", "0100"],
  ["%macro q 1-2\n%endmacro\n%ifmacro q\n db 1\n%endif\n%ifmacro q 2\n db 2\n%endif\n%ifmacro q 3\n db 3\n%endif\n%ifnmacro z\n db 4\n%endif", "010204"],
  ["%macro m 1\n%if %1\n%macro in 0\n db 7\n%endmacro\n%else\n%macro in 0\n db 8\n%endmacro\n%endif\n%endmacro\n m 0\n in", "08"],
  ["%assign i 1\n%assign i i+1\n%if i = 2\n db i\n%endif\n%assign i i*5\n%if i == 10\n db i\n%endif", "020a"],
  ["%if 1\n%error stop here\n%endif", "3: stop here"],
  ["%if 0\n%error no\n%elifidn a,a\n db 3\n%endif", "03"],
  ["%macro m 1\n%ifidn %1,1\n db 1\n%elifidn %1,2\n db 2\n%elifnum %1\n db 3\n%else\n db 4\n%endif\n%endmacro\n m 1\n m 2\n m 9\n m x", "01020304"],
  ["%if 3 = 3 && 1 != 2\n db 1\n%endif", "01"],
  ["%if 5 % 3 == 2\n db 1\n%endif", "01"],
  ["N equ 4\n%if N = 4\n db 1\n%endif", "01"],
  ["%warning hi\n db 1", "01"],
  ["%ifdef a\n%elifndef a\n db 1\n%endif", "01"],
  ["%if 1 ^^ 1\n db 1\n%else\n db 2\n%endif", "02"],
];
const FASM_SYNTAX = [
  ["macro m a, b {\n if a > 2\n db 1\n else\n db 0\n end if\n}\n m 1\n m 3", "0001"],
  ["macro m a, b {\n if a eq ax\n db 1\n else\n db 0\n end if\n}\n m ax\n m AX\n m bx\n m [ax]", "01010000"],
  ["macro m a, b {\n if a eq\n db 1\n else\n db 0\n end if\n}\n m \n m 1", "0100"],
  ["macro m a, b {\n if ~ a eq\n db 1\n else\n db 0\n end if\n}\n m \n m 1", "0001"],
  ["macro m a, b {\n if a = 3 | b = 4\n db 1\n else\n db 0\n end if\n}\n m 3,0\n m 1,4\n m 1,1", "010100"],
  ["macro m a, b {\n if a >= 1 & b <> 4\n db 1\n else\n db 0\n end if\n}\n m 3,0\n m 1,4\n m 0,0", "010000"],
  ["macro m a, b {\n if a in <ax, bx>\n db 1\n else\n db 0\n end if\n}\n m ax\n m bx\n m cx", "010100"],
  ["macro m a, b {\n if a eqtype 0\n db 1\n else\n db 0\n end if\n}\n m 5\n m ax\n m \"a\"\n m [bx]\n m 1+2\n m lab\nlab:", "010000000101"],
  ["macro m a, b {\n if a eqtype ax\n db 1\n else\n db 0\n end if\n}\n m cx\n m al\n m 5", "010100"],
  ["macro m a, b {\n if a eqtype ''\n db 1\n else\n db 0\n end if\n}\n m 'xy'\n m 5", "0100"],
  ["macro m a, b {\n if (a = 1) & ~ (b = 2)\n db 1\n else\n db 0\n end if\n}\n m 1,2\n m 1,3", "0001"],
  ["macro m a, b {\n if a eq 'x y'\n db 1\n else\n db 0\n end if\n}\n m 'x y'\n m 'xy'", "0100"],
  ["macro m a, b {\n if a+1 = 3\n db 1\n else\n db 0\n end if\n}\n m 2\n m 3", "0100"],
  ["macro m a, b {\n if a\n db 1\n else\n db 0\n end if\n}\n m 0\n m 2", "0001"],
  [" if defined x\n db 1\n else\n db 2\n end if\nx:", "01"],
  [" if defined y\n db 1\n else\n db 2\n end if", "02"],
  [" if e - b > 2\n db 1\n end if\nb: db 1,2,3\ne:", "01010203"],
  [" if 0\n db 1\n else if 1\n db 2\n else\n db 3\n end if", "02"],
  [" if 1\n if 0\n db 1\n else\n db 5\n end if\n else\n db 2\n end if", "05"],
  [" if used f\nf: ret\n end if\n db 1", "01"],
  [" call f\n if used f\nf: ret\n end if\n db 1", "e80000c301"],
  [" if 1\n db 1", "2: 'if' without 'end if'"],
  [" else\n db 1", "2: 'else' without 'if'"],
  [" end if", "2: 'end if' without 'if'"],
  [" if 0\nx: this is nonsense ??\n end if\n db 1", "01"],
  [" if $ = 100h\n db 1\n end if", "01"],
  [" if x = 101h\n db 1\n end if\nx:", ""],
  [" if x = 100h\n db 1\n end if\nx:", "1: an 'if' depends on what it assembles: it never settles"],
  [" if defined x & x = 100h\n db 7\n end if\n db 1\nx = 100h", "0701"],
  [" if 'a' = 61h\n db 1\n end if", "01"],
  [" if ax eq AX\n db 1\n end if", "01"],
  [" if 5 eq 5\n db 1\n end if\n if x eq X\n db 2\n end if", "01"],
];

const run = (src, syntax) => { const r = assemble('org 100h\n' + src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
const isError = (x) => /^\d+: /.test(x);

describe('conditions', () => {
  it('NASM: %if, %ifidn, %ifnum, %ifid, %ifstr, %ifempty, %ifmacro, their opposites and %elif...', () => {
    for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src);
  });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => {
    for (const [src, want] of NASM) if (isError(want)) assert.throws(() => reference('nasm', ['-f', 'bin', '-o'], 'org 100h\n' + src), undefined, src); else assert.equal(reference('nasm', ['-f', 'bin', '-o'], 'org 100h\n' + src), want, src);
  });
  it('FASM: if, else if, else, end if with comparisons, ~ & |, eq, eqtype, in, defined, used', () => {
    for (const [src, want] of FASM_SYNTAX) assert.equal(run(src, 'fasm'), want, src);
  });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => {
    for (const [src, want] of FASM_SYNTAX) if (isError(want)) assert.throws(() => reference(FASM, [], 'org 100h\n' + src), undefined, src); else assert.equal(reference(FASM, [], 'org 100h\n' + src), want, src);
  });
  it('FASM: & and | are taken from left to right; a condition with an error reports only that', () => {
    assert.equal(run(' if 1 = 1 | 1 = 0 & 0 = 1\n db 1\n else\n db 2\n end if', 'fasm'), '02');
    const r = assemble(' if nothing_here > 1\n nonsense\n else\n nop\n end if\n', { syntax: 'fasm' });
    assert.deepEqual(r.errors, [{ line: 1, msg: "undefined symbol 'nothing_here'" }]);
  });
  it('NASM to FASM: conditions in a macro become if; a macro with one FASM has nothing for is written out', () => {
    const src = `org 100h
%macro m 1-3 ; what, n, r
  %if %2 > 2 && %2 != 5 ; big?
 db 1
  %elifidn %3, ax
 db 2
  %elifstr %1
 db %1
  %elifempty %2
 db 4
  %elifnidn %1,x
 db 5
  %else
 db 6
  %endif
%endmacro
 m 1,3
 m 1,5,ax
 m 'ab',0
 m 1,0,bx
 m x,0
 m 1,0`;
    const fasm = nasmToFasm(src);
    assert.match(fasm, /^ {2}if n > 2 & n <> 5 +; big\?\n db 1\n {2}else if r eq ax\n db 2\n {2}else if what eqtype ''\n db what\n {2}else if n eq\n db 4\n {2}else if ~ \(what eq x\)\n db 5\n {2}else\n db 6\n {2}end if$/m);
    assert.equal(run(src, 'nasm'), '01026162050605');
    assert.equal(run(fasm, 'fasm'), '01026162050605');
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), '01026162050605');
    assert.equal(nasmToFasm('%macro m 1\n%ifnum %1\n db 1\n%else\n db 2\n%endif\n%endmacro\n m 5'), '; %macro m 1\n; %ifnum %1\n; db 1\n; %else\n; db 2\n; %endif\n; %endmacro\n; m 5\n db 1');
  });
});
