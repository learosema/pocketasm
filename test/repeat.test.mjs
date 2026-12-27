// Repeated blocks: %rep in NASM syntax; rept, irp, irps, repeat and while in FASM syntax.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are the same as nasm's and fasm's, which also refuse what's an error here
const NASM = [
  ["%rep 3\n db 1\n%endrep", "010101"],
  ["%rep 0\n db 1\n%endrep\n db 2", "02"],
  ["%rep -1\n db 1\n%endrep\n db 2", "02"],
  ["%assign i 0\n%rep 4\n db i\n%assign i i+1\n%endrep\n db i", "0001020304"],
  ["%assign i 0\n%rep 100\n%if i = 3\n%exitrep\n%endif\n db i\n%assign i i+1\n%endrep\n db 0xff", "000102ff"],
  ["%assign i 0\n%rep 100\n db i\n%if i = 2\n%exitrep\n db 0xee\n%endif\n db 0xaa\n%assign i i+1\n%endrep\n db i", "00aa01aa0202"],
  ["%rep 2\n%rep 3\n db 1\n%endrep\n db 2\n%endrep", "0101010201010102"],
  ["%rep 2\n%rep 3\n db 1\n%exitrep\n%endrep\n db 2\n%endrep", "01020102"],
  ["%macro m 2\n%rep %1\n db %2\n%endrep\n%endmacro\n m 2,5\n m 0,1\n m 3,7", "0505070707"],
  ["%macro m 1\n%rep %1\n jmp %%x\n%endrep\n%%x:\n%endmacro\n m 2\n m 1", "eb02eb00eb00"],
  ["%macro m 0\n%rep 2\n%%x: db 1\n%endrep\n%endmacro\n m", "6: symbol 'L_x__1' is already defined"],
  ["N equ 2\n%rep N\n db 1\n%endrep", "0101"],
  ["%define N 1+1\n%rep N*2\n db 1\n%endrep", "010101"],
  ["a: db 1\n%rep a+2\n db 3\n%endrep", "2: %rep: 'a' is not a number or a %define"],
  ["%rep 2\n db 1", "1: '%rep' without '%endrep'"],
  [" db 1\n%endrep", "2: '%endrep' without '%rep'"],
  ["%exitrep\n db 1", "1: '%exitrep' outside of '%rep'"],
  ["%if 0\n%rep 2\n%if 1\n db 1\n%endif\n%endrep\n%endif\n db 2", "02"],
  ["%rep 2\n%macro m 0\n db 4\n%endmacro\n m\n%endrep", "0404"],
  ["%rep 3\n%if 1\n db 1\n%endrep\n%endif", "1: '%if' and '%endif' must both be inside '%rep'"],
  ["%xdefine n 1\n%rep 3\n db n\n%xdefine n n+1\n%endrep", "010203"],
  ["%macro m 0\n%exitrep\n%endmacro\n%rep 3\n db 1\n m\n db 2\n%endrep\n db 3", "0103"],
  ["%rep\n db 1\n%endrep", "1: '%rep' needs a number"],
  ["%rep 2 ; twice\n db 1 ; x\n%endrep ; end", "0101"],
  ["%rep 2, 3\n db 1\n%endrep", "0101"],
  ["%REP 2\n db 1\n%EndRep", "0101"],
  ["%assign i 0\n%rep 2\n%assign j 0\n%rep 2\n db i*16+j\n%assign j j+1\n%endrep\n%assign i i+1\n%endrep", "00011011"],
  ["%macro m 0\n%rep 2\n%endmacro\n m\n db 1\n%endrep", "4: '%rep' without '%endrep'"],
];
const FASM_SYNTAX = [
  ["rept 3 { db 1 }", "010101"],
  ["rept 3\n{\n db 1\n}", "010101"],
  ["rept 3 i { db i }", "010203"],
  ["rept 3 i:0 { db i }", "000102"],
  ["rept 3 i:5, j:7 { db i, j }", "050706080709"],
  ["rept 0 { db 1 }\n db 2", "02"],
  ["N equ 2\nrept N { db 1 }", "0101"],
  ["N = 2\nrept N { db 1 }", "2: rept: 'N' has no value yet: rept repeats before the program is assembled (repeat does it while assembling)"],
  ["rept 1+1 { db 1 }", "0101"],
  ["rept 2 { db \"i\" }", "6969"],
  ["rept 2 i { rept 2 j \\{ db i, j \\} }", "0101010202010202"],
  ["rept 2 i { local x\n jmp x\nx: }", "eb00eb00"],
  ["macro m n { rept n i \\{ db i \\} }\n m 3\n m 1", "01020301"],
  ["rept { db 1 }", "1: rept: missing expression"],
  ["rept -1 { db 1 }", "1: rept: -1 is no number of repetitions"],
  ["rept 2 i { I db i\n db i+1 }", "1: symbol 'I' is already defined"],
  ["rept 2 I { db i }", "1: undefined symbol 'i'"],
  ["rept 2 i:1+1 { db i }", "0203"],
  ["rept 3 i { db i*2 }", "020406"],
  ["rept 2 i { db 10h-i }", "0f0e"],
  ["irp x, 1, 2, 3 { db x }", "010203"],
  ["irp x, <1,2>, 3 { db x }", "010203"],
  ["irp x { db 1 }", "1: irp needs a name and a list: irp x, 1, 2, 3"],
  ["irp r, ax, bx, cx { push r }", "505351"],
  ["irp x*, 1,2 { db x }", "0102"],
  ["irp x=7, 1,,2 { db x }", "010702"],
  ["irp <a,b>, 1,2,3,4 { db a,b }", "1: irp needs a name and a list: irp x, 1, 2, 3"],
  ["irp [a,b], 1,2,3,4 { db a,b }", "1: irp needs a name and a list: irp x, 1, 2, 3"],
  ["irp x, 1, 2\n{\n db x\n}", "0102"],
  ["irp x, 'a,b', 1 { db x }", "612c6201"],
  ["irps x, 1 2 3 { db x }", "010203"],
  ["irps r, ax bx cx { push r }", "505351"],
  ["irp r, ax { \\local x\n db 1 }", "1: unknown instruction 'local'"],
  ["repeat 3\n db 1\nend repeat", "010101"],
  ["repeat 3\n db %\nend repeat", "010203"],
  ["repeat 3\n db %, %%\nend repeat", "2: unexpected '%' in expression"],
  ["repeat 0\n db 1\nend repeat\n db 2", "02"],
  ["repeat 2\n repeat 3\n db %\n end repeat\n db %\nend repeat", "0102030101020302"],
  ["repeat 5\n if % = 3\n break\n end if\n db %\nend repeat\n db 9", "010209"],
  ["times 3 db %", "010203"],
  ["times 3 db %%", "1: unexpected '%' in expression"],
  ["times 2 db %, %-1", "01000201"],
  ["times 3 dw % shl 4", "100020003000"],
  [" db %", "00"],
  ["repeat 3\n times % db %\n db %\nend repeat", "010101020201020303"],
  ["repeat -1\n db 1\nend repeat", "1: repeat needs a number of repetitions"],
  ["repeat e-b\n db 1\nend repeat\nb: db 1,2\ne:", "01010102"],
  ["a = 3\nwhile a > 0\n db a\n a = a - 1\nend while", "030201"],
  ["a = 0\nwhile a < 3 & 1\n a = a + 1\n if a = 2\n break\n end if\n db a\nend while\n db 7", "0107"],
  ["while 0\n db 1\nend while\n db 2", "02"],
  ["a=0\nwhile a<2\n a=a+1\n b=0\n while b<2\n b=b+1\n db a*16+b\n end while\nend while", "11122122"],
  ["while $ < 4\n db $\nend while", "00010203"],
  ["a=0\nwhile a<3\na=a+1\ndb %\nend while", "010203"],
  ["repeat 2\n db 1", "1: 'repeat' without 'end repeat'"],
  [" db 1\nend repeat", "2: 'end repeat' without 'repeat'"],
  ["break", "1: 'break' outside of a loop"],
  ["repeat 2\n if 1\n db 1\nend repeat\nend if", "1: 'repeat' without 'end repeat'"],
  ["macro m n { repeat n\n db %\n end repeat }\n m 3", "010203"],
  ["repeat 2\n.x: db 1\nend repeat", "2: symbol '.x' is already defined"],
  ["repeat 2\nx: db 1\nend repeat", "2: symbol 'x' is already defined"],
  ["repeat 2\n x = %\n db x\nend repeat", "0102"],
  ["if 0\nrepeat 2\n db 1\nend repeat\nend if\n db 5", "05"],
  ["repeat 2\n mov ax, [bx+%]\nend repeat", "8b47018b4702"],
  ["l: repeat 2\n db 1\n end repeat", "0101"],
  ["repeat 3\n jmp e\nend repeat\ne:", "eb04eb02eb00"],
  ["l: while 0\nend while", ""],
  ["a=0\nwhile % < 3\n db %\n a=a+1\nend while", "0102"],
  ["repeat 2\n if 1\n repeat 3\n break\n end repeat\n end if\n db %\nend repeat", "0102"],
  ["lab: rept 2 { db 1 }", "0101"],
  ["rept 2 { db '}' }", "7d7d"],
  ["rept 1 { db '{' }\n db 1", "7b01"],
  ["rept 2 i:-1 { db i }", "ff00"],
  ["macro m { rept 2 i \\{ rept 2 j \\\\{ db i,j \\\\} \\} }\n m", "0101010202010202"],
  ["irp x, 1,2 { rept x \\{ db x \\} }", "010202"],
  ["macro m x { irp y, 1, 2 \\{ db x, y \\} }\n m 5", "05010502"],
  ["macro m x { rept 2 x \\{ db \\x \\} }\n m 5", "2: rept: unexpected '5' in expression"],
  ["macro m x { rept 2 \\x \\{ db \\x \\} }\n m 5", "0102"],
  ["rept 2 { macro q \\{ db 1 \\} }\n q", "01"],
  ["rept 2 { x equ 1\n}\n db x", "01"],
  ["rept 3 i { x = i\n db x }", "010203"],
  ["repeat 1.5\nend repeat", "1: unexpected '.5' in expression"],
  ["repeat 2\n db 1\nend repeat ; c", "0101"],
  ["end while", "1: 'end while' without 'while'"],
  ["repeat 2\nend while", "1: 'repeat' without 'end repeat'"],
];

const run = (src, syntax) => { const r = assemble(src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
const compare = (list, cmd, args) => { for (const [src, want] of list) if (/^\d+: /.test(want)) assert.throws(() => reference(cmd, args, src), undefined, src); else assert.equal(reference(cmd, args, src), want, src); };

describe('repeated blocks', () => {
  it('NASM: %rep, %exitrep, nested, in macros', () => { for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => compare(NASM, 'nasm', ['-f', 'bin', '-o']));
  it('FASM: rept, irp, irps, repeat, while, break, %', () => { for (const [src, want] of FASM_SYNTAX) assert.equal(run(src, 'fasm'), want, src); });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => compare(FASM_SYNTAX, FASM, []));

  it('stops a block that never ends, or makes far too many lines', () => {
    assert.equal(run('%rep 100000000\n nop\n%endrep', 'nasm'), '2: macros and repeated blocks make more than 200000 lines');
    assert.equal(run(' nop\nwhile 1\n nop\nend while', 'fasm'), "2: this loop doesn't end (after 500000 lines)");
    assert.equal(run('repeat 1000000000\nend repeat', 'fasm'), "1: this loop doesn't end (after 500000 lines)");
  });
  it('knows the source line of every repetition, and reports an error once', () => {
    const lines = (src, syntax) => { const r = assemble(src, { syntax }); assert.deepEqual(r.errors, []); return r.stmts.filter((s) => s.bytes.length).map((s) => s.line); };
    assert.deepEqual(lines('%rep 2\n nop\n ret\n%endrep', 'nasm'), [2, 3, 2, 3]);
    assert.deepEqual(lines('rept 2 {\n nop\n ret }', 'fasm'), [2, 3, 2, 3]);
    assert.deepEqual(lines('repeat 2\n nop\n ret\nend repeat', 'fasm'), [2, 3, 2, 3]);
    assert.deepEqual(assemble('repeat 3\n foo\nend repeat', { syntax: 'fasm' }).errors, [{ line: 2, msg: "unknown instruction 'foo'" }]);
  });
  it('NASM to FASM: %rep becomes repeat, with the conditions in it; later %if lines know what it counted', () => {
    const src = 'org 100h\n%macro sq 1 ; n\n%assign k 1\n%rep %1\n db k*k\n%assign k k+1\n%endrep\n%endmacro\n sq 3\n%assign i 0\n%rep 100 ; at most\n%if i = 3\n%exitrep\n%endif\n db i\n resb 1\n%assign i i+1\n%endrep\n%if i > 2\n db 0xff\n%endif';
    const fasm = nasmToFasm(src), want = '010409000001000200ff';
    assert.match(fasm, /^repeat 100 ; at most\nif i = 3\nbreak\nend if\n db i\n rb 1\ni = i\+1\nend repeat$/m);
    assert.equal(run(src, 'nasm'), want);
    assert.equal(run(fasm, 'fasm'), want);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), want);
  });
});
