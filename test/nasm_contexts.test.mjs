// NASM's preprocessor: constants from texts, condition codes as parameters, contexts (%push).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are nasm's, which also refuses what's an error here
const NASM = [
  ["%strlen n 'abc'\n db n", "03"],
  ["%define s 'hello'\n%strlen n s\n db n", "05"],
  ["%strlen n 'ab' 'cd'\n db n", "02"],
  ["%substr c 'xyzw' 2\n db c", "79"],
  ["%substr c 'xyzw' 2,2\n db c", "797a"],
  ["%substr c 'xyzw' 2,-1\n db c", "797a77"],
  ["%substr c 'xyzw' 2,-2\n db c", "797a"],
  ["%substr c 'xyzw' 9\n db c,1", "01"],
  ["%strcat s 'ab','cd', \"e'f\"\n db s", "61626364652766"],
  ["%define a 'x'\n%strcat s a,'y'\n db s", "7879"],
  ["%define q 5\n%defstr s a b q\n db s", "6120622035"],
  ["%macro m 1\n%defstr s %1\n db s\n%endmacro\n m hello", "68656c6c6f"],
  ["%deftok t 'ax'\n mov t, 1", "b80100"],
  ["%deftok t '1+2'\n db t", "03"],
  ["%macro sp 1\n%strlen n %1\n%assign i 1\n%rep n\n%substr c %1 i\n db c, 0\n%assign i i+1\n%endrep\n%endmacro\n sp 'abc'", "610062006300"],
  ["%macro ifj 1\n j%-1 %%x\n nop\n%%x:\n%endmacro\n ifj z", "750190"],
  ["%macro ifj 1\n j%+1 %%x\n nop\n%%x:\n%endmacro\n ifj nc", "730190"],
  ["%macro ifj 1\n j%-1 %%x\n%%x:\n%endmacro\n ifj q", "5: %-1: 'q' is no condition code (like z or nc)"],
  ["%macro k 1\n set%-1 al\n%endmacro\n k a\n k ae\n k pe\n k o\n k ge\n k nle", "0f96c00f92c00f9bc00f91c00f9cc00f9ec0"],
  ["%push a\n%$l: db 1\n db %$l\n%pop", "0100"],
  ["%push a\n%$l: db 1\n%push b\n%$l: db 2\n db %$l, %$$l\n%pop\n db %$l\n%pop", "0102010000"],
  ["%macro if 1\n%push if\n j%-1 %$no\n%endmacro\n%macro else 0\n%ifctx if\n%repl else\n jmp %$end\n%$no:\n%else\n%error \"no if\"\n%endif\n%endmacro\n%macro endif 0\n%ifctx if\n%$no:\n%elifctx else\n%$end:\n%endif\n%pop\n%endmacro\n if z\n nop\n else\n inc ax\n endif\n if c\n nop\n endif", "750390eb0140730190"],
  ["%push a\n%define %$x 5\n%assign %$y 3\n db %$x, %$y\n%push b\n%$x: db %$$x\n%pop\n%pop", "050305"],
  ["%pop", "1: '%pop' without '%push'"],
  ["%$l: db 1", "1: '%$l' needs a '%push'"],
  ["%push a\n db 1", "01"],
  ["%push a\n%pop b", "2: '%pop b', but the last one is '%push a'"],
  ["%ifctx a\n db 1\n%else\n db 2\n%endif\n%push a\n%ifctx a\n db 3\n%endif\n%ifnctx b\n db 4\n%endif", "020304"],
  ["%push\n%$l: db %$l\n%pop", "00"],
  ["%macro proc 1\n%push proc\n%1:\n push bp\n mov bp,sp\n%assign %$arg 4\n%endmacro\n%macro arg 1\n%xdefine %1 [bp+%$arg]\n%assign %$arg %$arg+2\n%endmacro\n%macro endproc 0\n pop bp\n ret\n%pop\n%endmacro\n proc f\n arg x\n arg y\n mov ax,x\n add ax,y\n endproc", "5589e58b46040346065dc3"],
  ["%macro in 0\n db %$l-$$\n%endmacro\n%push a\n db 7\n%$l:\n in\n%pop", "0701"],
  ["main:\n%push a\n%$l: db 1\n.x: db 2\n db main.x-$$\n%pop", "010201"],
  ["%push a\n db '%$l'\n%pop", "25246c"],
  ["%push a\n%define %$x 5\n%push b\n%ifdef %$x\n db 1\n%endif\n%ifdef %$$x\n db 2\n%endif\n%pop\n%pop", "02"],
  ["%push a\n%$l: db 1\n%repl b\n db %$l\n%pop", "0100"],
  ["%push a\n%assign i 3\n%$l%+i: db 1\n db %$l3\n%pop", "0100"],
  ["%push a\n%ifctx\n db 1\n%endif\n%pop", ""],
  ["%push Foo\n%ifctx foo\n db 1\n%endif\n db 2\n%pop", "0102"],
  ["%push a\n db %$$l\n%pop", "2: '%$$l' needs 2 open '%push'"],
  ["%substr c 'xyzw' 0\n db 'q',c", "7178"],
  ["%assign i 1\n%substr c 'xyzw' i+1,1+1\n db c", "797a"],
  ["%strlen n ''\n db n", "00"],
  ["%strcat s \"it's\", '\"'\n db s", "6974277322"],
  ["%defstr s it \"x\"\n db s", "697420227822"],
  ["%strlen n abc\n db 1", "1: '%strlen' needs a text in quotes"],
  ["%idefstr S ab\n db s", "6162"],
  ["%macro k 2\n j%-2 $\n j%+2 $\n%endmacro\n k 1,ne", "74fe75fe"],
  ["%macro k 1\n j%+1 $\n%endmacro\n k cxz", "e3fe"],
  ["%macro k 1\n j%{-1} $\n%endmacro\n k z", "75fe"],
  ["%macro m 0-1\n%defstr s %1\n%strlen n s\n db n\n%endmacro\n m", "00"],
  ["%substr c 'xyzw' 1,0\n%strlen n c\n db n", "00"],
  ["main:\n..@x: db 1\n.a: db 2\n db main.a-$$, ..@x-$$", "01020100"],
  ["%assign i 3\nlab%+i: db 1\n db lab3-$$", "0100"],
];

const run = (src, syntax) => { const r = assemble(src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };

describe('NASM: texts, condition codes, contexts', () => {
  it('gives the bytes', () => { for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => {
    for (const [src, want] of NASM) if (/^\d+: /.test(want)) assert.throws(() => reference('nasm', ['-f', 'bin', '-o'], src), undefined, src); else assert.equal(reference('nasm', ['-f', 'bin', '-o'], src), want, src);
  });
  it("FASM: ..name isn't local, and no .name belongs to it", () => {
    const src = 'main:\n..x: db 1\n.a: db 2\n db main.a, ..x';
    assert.equal(run(src, 'fasm'), '01020100');
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], src), '01020100');
  });
  it('NASM to FASM: outside of macros, texts and context names are written out', () => {
    const src = "%define s 'hello'\n%strlen n s\n%substr c s 2,2\n db n, c\n%push a\n%$l: db 1\n db %$l\n%pop\n", fasm = nasmToFasm(src);
    assert.equal(run(src, 'nasm'), '05656c0103');
    assert.equal(run(fasm, 'fasm'), '05656c0103', fasm);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), '05656c0103', fasm);
  });
});
