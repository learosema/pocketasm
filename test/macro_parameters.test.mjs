// Macro parameters: any number of them, names joined from them, parameters with commas.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are the same as nasm's and fasm's, which also refuse what's an error here
const NASM = [
  ["%macro m 0-*\n db %0\n%endmacro\n m \n m 1\n m 1,2,3\n m {1,2},3", "00010302"],
  ["%macro m 1-3 7,8\n db %0,%1,%2,%3\n%endmacro\n m 1\n m 1,2", "0301070803010208"],
  ["%macro m 0-1\n db %0\n%endmacro\n m \n m 1", "0001"],
  ["%macro m 1-*\n%rep %0\n db %1\n%rotate 1\n%endrep\n%endmacro\n m 1,2,3\n m 9", "01020309"],
  ["%macro m 1-*\n%rep %0\n%rotate -1\n db %1\n%endrep\n%endmacro\n m 1,2,3", "030201"],
  ["%macro m 3\n%rotate 2\n db %1,%2,%3\n%endmacro\n m 1,2,3", "030102"],
  ["%macro m 3\n%rotate 4\n db %1\n%endmacro\n m 1,2,3", "02"],
  ["%macro m 0-*\n%rotate 1\n db 1\n%endmacro\n m ", "5: '%rotate' in a macro without parameters"],
  ["%rotate 1\n db 1", "1: '%rotate' outside of a macro"],
  ["%macro m 1\nl%1: db 1\n db l%1\n%endmacro\n m 5", "0100"],
  ["%macro m 1\nl%{1}x: db 1\n db l5x\n%endmacro\n m 5", "0100"],
  ["%macro m 1\n db %{1}5\n%endmacro\n m 1", "0f"],
  ["%macro m 1\n db %15\n%endmacro\n m 1", ""],
  ["%macro m 1-*\n db %10\n%endmacro\n m 1,2,3,4,5,6,7,8,9,10", "0a"],
  ["%macro m 1-*\n db %{11}\n%endmacro\n m 1,2,3,4,5,6,7,8,9,10,11", "0b"],
  ["%macro m 11\n db %11, %1\n%endmacro\n m 1,2,3,4,5,6,7,8,9,10,11", "0b01"],
  ["%macro m 2\n db %1\n db %2\n%endmacro\n m {1,2}, 3", "010203"],
  ["%macro m 1\n mov ax, %1\n%endmacro\n m {[bx+si]}", "8b00"],
  ["%macro m 2\n db %1 %2\n%endmacro\n m {1,2},{ }", "0102"],
  ["%macro m 1\n db %1\n%endmacro\n m {{1}}", "4: unexpected character '{'"],
  ["%macro m 1\n db \"%1\"\n%endmacro\n m 4", "2531"],
  ["%macro m 1\na %+ %1: db 1\n db a5\n%endmacro\n m 5", "0100"],
  ["%define a b\nx %+ a: db 1\n db xb", "0100"],
  ["%assign i 0\n%rep 3\nlab %+ i: db i\n%assign i i+1\n%endrep\n db lab2", "00010202"],
  [" db 1 %+ 2", "0c"],
  ["a%+b: db 1\n db ab", "0100"],
  ["%define j mo %+ v\n j al, 1", "b001"],
  ["%assign i 3\n db i %+ i", "21"],
  ["%define s 'a' %+ 'b'\n db s", "2: unexpected 'b' in expression"],
  ["%macro m 1\n j%1 x\nx:\n%endmacro\n m nz", "7500"],
  ["%macro m 1\n %1 ax\n%endmacro\n m inc\n m {push cx\n", "5: syntax error"],
  ["%macro m 2\n j%1 %%a\n db %2\n%%a:\n%endmacro\n m z,1\n m nz,2", "740101750102"],
  ["%macro m 1-*\n%if %0 > 1\n db 2\n%else\n db 1\n%endif\n%endmacro\n m 1\n m 1,2", "0102"],
  ["%macro m 0-*\n db %1 + 0\n%endmacro\n m 3", "03"],
  ["%macro m 1\n%macro n 0\n db %1\n%endmacro\n n\n%endmacro\n m 6", ""],
  ["%macro m 1+\n db %1\n%endmacro\n m 1,2,3\n m {1,2},3", "0102030102"],
  ["%macro m 2+\n db %2\n%endmacro\n m 1,2,3\n m 1,{2,3}", "02030203"],
  ["%macro m 1-2+\n db %0\n%endmacro\n m 1\n m 1,2,3", "0102"],
  ["%macro m 2\n db 7 % %1\n%endmacro\n m 3,2", "01"],
  ["%macro m 1\n%rep %1\n%%x%+__LINE__: db 1\n%endrep\n%endmacro\n m 1", "01"],
  ["%macro m 1-*\n db %{1:2}\n%endmacro\n m 1,2,3", "0102"],
  ["%macro m 1-*\n db %{-1:1}\n%endmacro\n m 1,2,3", "030201"],
  ["%macro m 1-*\n%rep %0/2\n dw %2\n db %1\n%rotate 2\n%endrep\n%endmacro\n m 1,2,3,4", "020001040003"],
  ["%macro m 1\n.%1: db 1\n db .q\n%endmacro\n m q", "0100"],
  ["%macro m 1\n%%%1: db 1\n%endmacro\n m q", "4: syntax error"],
];
const FASM_SYNTAX = [
  ["macro m [a] {\n db a\n}\n m 1,2,3\n m 4", "01020304"],
  ["macro m a,[b] {\n db a,b\n}\n m 1,2,3\n m 9,8", "010201030908"],
  ["macro m a,[b] {\n db a,b\n}\n m 1", "4: missing data value"],
  ["macro m [a,b] {\n db b,a\n}\n m 1,2,3,4", "02010403"],
  ["macro m [a,b] {\n db b+0,a\n}\n m 1,2,3", "02010003"],
  ["macro m [a] {\n common\n db a\n}\n m 1,2,3", "010203"],
  ["macro m [a] {\n reverse\n db a\n}\n m 1,2,3", "030201"],
  ["macro m [a] {\n common\n db 0\n forward\n db a\n reverse\n db a\n common\n db 9, a\n}\n m 1,2", "0001020201090102"],
  ["macro m [a] {\n forward\n local l\n dw l\n forward\nl: db a\n}\n m 1,2", "040005000102"],
  ["macro m [a] {\n common\n local l\n dw l\n forward\n db a\n common\nl:\n}\n m 1,2", "04000102"],
  ["macro m [a] {\n db a\n common\n db 7\n}\n m 1,2", "010207"],
  ["macro m p,[a] {\n common\n p a\n}\n m db,1,2", "0102"],
  ["macro m a,[b,c] {\n db a\n common db b\n forward db c\n}\n m 1,2,3,4,5", "010102040305"],
  ["macro m [a&] {\n db a\n}\n m 1,2", "1: parameters in [ ] can't take the rest of the line (&)"],
  ["macro m a {\nl#a: db 1\n db l5\n}\n m 5", "0100"],
  ["macro m a {\nl#a#x: db 1\n db l5x\n}\n m 5", "0100"],
  ["macro m a {\nl # a: db 1\n db l5\n}\n m 5", "0100"],
  ["macro m a,b {\na#b: db 1\n db xy\n}\n m x,y", "0100"],
  ["macro m a {\n j#a x\nx:\n}\n m nz", "7500"],
  ["macro m a {\n db 'q'#a\n}\n m 'z'", "717a"],
  ["macro m a {\n db a#'q'\n}\n m x", "4: unexpected 'q' in expression"],
  ["macro m a {\n db `a\n}\n m hello", "68656c6c6f"],
  ["macro m a {\n db `a\n}\n m a+b", "4: undefined symbol 'b'"],
  ["macro m a {\n db `x\n}\n m 1", "78"],
  ["macro m a {\n db `a#5\n}\n m x", "4: unexpected '5' in expression"],
  ["macro m a {\n db `a#'5'\n}\n m x", "7835"],
  ["macro m a {\n db ` a\n}\n m x", "78"],
  ["macro m a {\n db `a\n}\n m \"q\"", "71"],
  [" db 1#2", "1: unexpected character '#'"],
  ["db `x", "1: unexpected character '`'"],
  ["macro m a {\n db a\n}\n m <1,2>", "0102"],
  ["macro m a,b {\n db b,a\n}\n m <1,2>,3", "030102"],
  ["macro m [a] {\n db a,0\n}\n m <1,2>,3", "0102000300"],
  ["macro m [a,b] {\n db a,0,b\n}\n m <1,2>,3", "01020003"],
  ["macro m a=<1,2> {\n db a\n}\n m ", "0102"],
  ["macro m a,b {\n db a\n db b\n}\n m <<1,2>>,3", "5: unexpected character '<'"],
  ["macro m a {\n db a\n}\n m <1>2", "4: unexpected character '<'"],
  ["macro m a {\n if a in <1,2>\n db 5\n end if\n}\n m 2", "05"],
  ["macro m a& {\n db a\n}\n m 1,<2,3>", "4: unexpected character '<'"],
  ["macro m a {\n local x\nx#a: db 1\n db x#a\n}\n m 5", "0100"],
  ["rept 3 i { l#i: db i }\n db l2", "01020301"],
  ["irp r, a,b { push r#x }", "5053"],
  ["irps x, 1+2 { db `x }", "312b32"],
  ["irps x, a,b { db `x }", "612c62"],
  ["irps x, \"ab\" c1 { db `x }", "61626331"],
  ["macro m [r] { irps x, r \\{ push x \\} }\n m ax, bx", "5053"],
  ["macro m [r] { common irps x, r \\{ push x \\} }\n m ax bx", "5053"],
  ["macro m a {\n rept 2 i \\{ a\\#i: db i \\}\n db a#2\n}\n m q", "010201"],
  ["macro m a {\n rept 2 i \\{ a#i: db i \\}\n\n}\n m q", "5: symbol 'qi' is already defined"],
  ["macro m [a] {\n push a\n}\n m ax,bx", "5053"],
  ["macro m [a] {\n common\n if a eq\n db 1\n end if\n forward\n db 2\n}\n m \n m 3", "010202"],
  ["macro m [a*] {\n db a\n}\n m 1,2", "0102"],
  ["macro m [a=5] {\n db a\n}\n m 1,,2", "010502"],
  ["macro m a*,[b] {\n db a\n db b\n}\n m 1,2", "0102"],
  ["macro m  {\n forward\n db 1\n}\n m ", "01"],
  ["macro m [a] {\n reverse local q\n q: db a\n}\n m 1,2", "0201"],
  ["macro m [a] {\n forward\n if a = 1\n db 8\n end if\n}\n m 1,2", "08"],
  ["macro m a {\n a#1 equ 5\n db q1\n}\n m q", "05"],
  ["macro m a {\n db a#h\n}\n m 10", "10"],
];

const run = (src, syntax) => { const r = assemble(src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
const compare = (list, cmd, args) => { for (const [src, want] of list) if (/^\d+: /.test(want)) assert.throws(() => reference(cmd, args, src), undefined, src); else assert.equal(reference(cmd, args, src), want, src); };

describe('macro parameters', () => {
  it('NASM: %0, %rotate, %{1}, %10, %{1:2}, %+, {a, b}', () => { for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => compare(NASM, 'nasm', ['-f', 'bin', '-o']));
  it('FASM: [a, b] with forward, reverse, common; #, `, <a, b>', () => { for (const [src, want] of FASM_SYNTAX) assert.equal(run(src, 'fasm'), want, src); });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => compare(FASM_SYNTAX, FASM, []));
  it('NASM to FASM: names joined from parameters get a #, {a, b} becomes <a, b>', () => {
    const src = '%macro m 2 ; name, v\nlab%1: db %2\n%{1}_x: db 1\n j%1 $\n%%l%1: db "%1"\n%endmacro\n m nz,{1,2}\n db labnz', want = '01020175fe253100';
    const fasm = nasmToFasm(src);
    assert.match(fasm, /^lab#name: db v\nname#_x: db 1\n j#name \$\n\.\.l#name: db "%1"\n\}\n m nz,<1,2>$/m);
    assert.equal(run(src, 'nasm'), want);
    assert.equal(run(fasm, 'fasm'), want);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), want);
  });
});
