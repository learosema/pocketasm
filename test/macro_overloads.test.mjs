// NASM: macros of one name with different numbers of parameters, %define and %xdefine with parameters.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are the same as nasm's, which also refuses what's an error here
const MACROS = [
  ['%macro m 1\n db %1\n%endmacro\n%macro m 2\n db %2,%1\n%endmacro\n m 1\n m 1,2', '010201'],
  ['%macro m 0\n db 0\n%endmacro\n%macro m 1\n db %1\n%endmacro\n m\n m 1', '0001'],
  ['%macro m 1-2 9\n db %1,%2\n%endmacro\n%macro m 3\n db %3\n%endmacro\n m 1\n m 1,2\n m 1,2,3', '0109010203'],
  ['%macro m 0-1 5\n db %1\n%endmacro\n%macro m 2+\n db 9,%2\n%endmacro\n m\n m 1\n m 1,2,3', '0501090203'],
  // a macro can use the other one, also one that comes later
  ['%macro m 2\n m %1\n m %2\n%endmacro\n%macro m 1\n db %1\n%endmacro\n m 1,2', '0102'],
  // both take that number: the newest one counts
  ['%macro m 1-3\n db 1\n%endmacro\n%macro m 2\n db 2\n%endmacro\n m 5,6\n m 5', '0201'],
  ['%macro m 2\n db 2\n%endmacro\n%macro m 1-3\n db 1\n%endmacro\n m 5,6\n m 5', '0101'],
  ['%macro m 1+\n db %1\n%endmacro\n%macro m 2\n db 99\n%endmacro\n m 1\n m 1,2\n m 1,2,3', '0163010203'],
  ['%macro m 1\n db 1\n%endmacro\n%macro m 1\n db 2\n%endmacro\n m 5', '02'],
  ['%macro m 1\n db 1\n%endmacro\n%macro m 3\n db 3\n%endmacro\n m 5,6', "7: macro 'm' takes 1 or 3 parameters, not 2"],
  ['%macro inc 2\n inc %1\n inc %2\n%endmacro\n%macro inc 3\n inc %1,%2\n inc %3\n%endmacro\n inc ax\n inc ax,bx\n inc ax,bx,cx', '404043404341'],
  ['%macro m 1\n db 1,%1\n%endmacro\n%macro m 2\n db 2,%1,%2\n%endmacro\n m {5,6}\n m {5,6},7', '01050602050607'],
  ['%macro mk 1\n%macro z %1\n db %0\n%endmacro\n%endmacro\n mk 1\n mk 2\n z 1\n z 1,2', '0102'],
  ['%macro m 1\n%endmacro\n%macro m 3\n%endmacro\n%ifmacro m 1\n db 1\n%endif\n%ifmacro m\n db 2\n%endif\n%ifnmacro m 2\n db 3\n%endif\n%ifmacro m 2+\n db 4\n%endif', '01020304'],
];
const DEFINES = [
  ['%define f(x) x*2\n db f(3)\n db f(1+2)', '0605'],
  ['%define f(x,y) ((x)+(y)*256)\n dw 0+f(3,4)', '0304'],
  ['%define arg(n) [bp+4+2*(n)]\n mov ax, arg(1)\n mov ax, arg(1+1)', '8b46068b4608'],
  ['%define store(x,y) mov x,y\n store(ax,5)', 'b80500'],
  ['%define f( x , y ) x+y\n db f ( 1 , 2 )', '03'],
  ['%define f (5)\n db f', '05'],
  ['%define f(X) X+x\nx equ 5\n db f(3)', '08'],
  // by the number of parameters; f() has none or an empty one
  ['%define f(x) x\n%define f(x,y) y\n db f(1), f(1,2)', '0102'],
  ['%define f(x) 1\n%define f(x) 2\n db f(0)', '02'],
  ['%define f(x) 7 x\n%define f() 5\n db f()', '05'],
  ['%define f(x) 5 x\n db f()', '05'],
  ['%define f(x) x\n db f(1,2)', "2: 'f' takes 1 parameter, not 2"],
  ['%define f(x) x\n db f(1', "2: 'f(' without ')'"],
  ['%define f(1) 2\n db 1', "1: '1' can't be the name of a parameter"],
  // commas in a parameter
  ["%define f(x) x,0\n db f('a,)b')", '612c296200'],
  ['%define f(x) 0,x\n db f({1,2})', '000102'],
  ['%define f(x) x\n db f({1}+1)', '02'],
  ['%define g(x,y) x+y\n%define f(x) x\n db f(g(1,2))', '03'],
  // the parameters go in all at once, then the result is replaced again, but no name in its own value
  ['%define f(x,y) x-y\nx equ 9\ny equ 4\n db f(y,x)', 'fb'],
  ['%define two 1,2\n%define f(x) x,0\n%define f(x,y) y\n db f(two)', '010200'],
  ['%define g(x) h(x)\n%define h(x) x+1\n db g(1)', '02'],
  ['%define f(x) 0+x+1\n%define ap(h,x) h(x)\n db ap(f,3)', '04'],
  ['%define x 9\n%define f(x) 0+x+1\n db f(3)', '04'],
  ['%define f(x) f(x,1)\n%define f(x,y) 0+x+y\n db f(4)', '05'],
  ['%define mov(x,y) mov x,y\n mov(ax,1)\n mov ax,2', 'b80100b80200'],
  ["%define f(x) 'x',x\n db f(1), 'f(1)'", '780166283129'],
  // without brackets it's only a name
  ['%define f(x) x\nf: db 1', '01'],
  ['%define ret(n) ret n\n ret\n ret(2)', 'c3c20200'],
  ['%define f 7\n%define f(x) x\n db f', "2: 'f' is defined both with and without parameters"],
  ['%define f(x) x\n%xdefine f 3\n db f', "2: 'f' is defined both with and without parameters"],
  ['%define f(x) 1\n%define f(x,y) 2\n%undef f\n%define f 4\n db f', '04'],
  // %xdefine
  ['%define k 3\n%xdefine f(x) x+k\n%define k 4\n db f(1)', '04'],
  ['%define x 9\n%xdefine f(x) 0+x+1\n db f(3)', '04'],
  ['%define f(x) 0+x+1\n%xdefine v f(2)\n%xdefine g(y) f(y)*2\n%undef f\n db v,g(3)', '0305'],
  // in conditions, constants, %rep, macros
  ['%define f(x) x*2\n%if f(2) = 5\n%elif f(2) = 4\n db 1\n%endif\n%ifdef f\n db 2\n%endif\n%ifidn f(ax), ax*2\n db 3\n%endif', '010203'],
  ['%define f(x) x\n%if 0\n db f(1,2) %+ 1\n db f(\n%endif\n db 1', '01'],
  ['%define f(x) x*2\n%assign a f(4)+1\nb equ f(5)+1\n%rep f(1)\n db a,b\n%endrep\n times f(1) db 7', '090b090b0707'],
  ['%define f(x) x*2\n%macro m 1\n db 7\n%endmacro\n%macro m 2\n db %1,f(%2)\n%endmacro\n m f(2)\n m f(2),3', '070406'],
  ['%define two(x) x,2\n%macro m 2\n db %1,%2\n%endmacro\n m two(1)', '0102'],
  ['%macro d 2\n%define v_%1(x) x+%2\n%endmacro\n d a, 5\n db v_a(1)', '06'],
  // the result is a line like any other
  ['%macro m 1\n db %1\n%endmacro\n%define c(x) m x\n c(4)', '04'],
  ['%define buf(n) resb n\n db 1\na: buf(3)\n db $-a', '0100000003'],
  ['%define n(x) q_ %+ x\nn(a) equ 5\n db q_a', '05'],
  ['%assign k 3\n%define l(n) lab %+ n\nl(1): db 1\nl(k): db 2\n db l(3)-l(1)', '010201'],
];
const CASES = [...MACROS, ...DEFINES];

const run = (src, syntax) => { const r = assemble(src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };

describe('macros of one name, %define with parameters', () => {
  it('NASM: macros with different numbers of parameters', () => { for (const [src, want] of MACROS) assert.equal(run(src, 'nasm'), want, src); });
  it('NASM: %define and %xdefine with parameters', () => { for (const [src, want] of DEFINES) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => {
    for (const [src, want] of CASES) if (/^\d+: /.test(want)) assert.throws(() => reference('nasm', ['-f', 'bin', '-o'], src), undefined, src); else assert.equal(reference('nasm', ['-f', 'bin', '-o'], src), want, src);
  });
  it('NASM to FASM: a name for each macro, the values of a %define with parameters', () => {
    const src = `%macro put 1 ; v
 db %1
%endmacro
%ifdef NEVER
%macro put 2
 db 99
%endmacro
%else
%macro put 2-3 7 ; a, b, c
 put %1
 put %2+%3 ; and
%endmacro
%endif
%define arg(n) [bp+2+2*(n)] ; an argument
%define twice(x) x*2
%assign k twice(4)
x: put 1
 put 1,2
 mov ax, arg(4) ; the fourth
%rep twice(1)
 db k
%endrep
%macro load 2
 mov %1, arg(%2)
%endmacro
 load bx, 3
`, want = '010109' + '8b460a' + '0808' + '8b5e08';
    const fasm = nasmToFasm(src);
    assert.equal(fasm.split('\n').length, src.split('\n').length);
    assert.match(fasm, /^macro put_1 v \{/m);
    assert.match(fasm, /^macro put_2_3 a, b, c=7 \{.*\n put_1 a\n put_1 b\+c +; and\n\}/m);
    assert.match(fasm, /^; %define arg\(n\) \[bp\+2\+2\*\(n\)\] +; an argument$/m);
    assert.match(fasm, /^x: put_1 1\n put_2_3 1,2\n/m);
    assert.equal(run(src, 'nasm'), want);
    assert.equal(run(fasm, 'fasm'), want);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), want);
  });
  it('NASM to FASM: a macro whose number changes nothing keeps its name', () => {
    assert.match(nasmToFasm('%ifdef A\n%macro m 1\n%endmacro\n%else\n%macro m 2\n%endmacro\n%endif\n m 1,2\n'), /^macro m _p1, _p2 \{\n\}\n; %endif\n m 1,2$/m);
  });
});
