// Macro names: macros named like an instruction, removing macros, upper and lower case.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are the same as nasm's and fasm's, which also refuse what's an error here
const NASM = [
  ['%macro push 1\n push %1\n nop\n%endmacro\n push ax', '5090'],
  ['%macro push 1-*\n%rep %0\n push %1\n%rotate 1\n%endrep\n%endmacro\n push ax,bx', '5053'],
  ['%macro push 1\n pop %1\n%endmacro\n%macro pop 1\n push %1\n%endmacro\n push ax', '50'],
  ['%macro db 1+\n db 0,%1\n%endmacro\n db 1,2', '000102'],
  ['%macro m 1\n m %1\n%endmacro\n m 1', "4: unknown instruction 'm'"],
  ['%macro m 1\n db %1\n%endmacro\n%macro n 1\n m %1\n m %1\n%endmacro\n n 1', '0101'],
  ['%rmacro m 1\n%if %1 > 0\n db %1\n m %1-1\n%endif\n%endmacro\n m 3', '030201'],
  ['%rmacro m 1-*\n db %1\n%if %0 > 1\n%rotate 1\n m %{1:%0}\n%endif\n%endmacro\n m 1', '01'],
  ['%macro inc 1\n nop\n%endmacro\n inc ax\n%unmacro inc 1\n inc ax', '9040'],
  ['%macro m 1-2\n db 1\n%endmacro\n%unmacro m 1\n m 1', '01'],
  ['%macro m 1\n db 1\n%endmacro\n%macro m 2\n db 2\n%endmacro\n%unmacro m 1\n%ifmacro m 1\n db 9\n%endif\n m 1,2', '02'],
  ['%unmacro q 1\n db 1', '01'],
  ['%imacro Foo 1\n db %1\n%endmacro\n FOO 1\n foo 2\n%unimacro foo 1\n%ifnmacro Foo\n db 3\n%endif', '010203'],
  ['%macro Foo 1\n db %1\n%endmacro\n%macro foo 1\n db 9\n%endmacro\n Foo 1\n foo 1', '0109'],
  ['%macro Foo 1\n db %1\n%endmacro\n foo 1', "4: unknown instruction 'foo'"],
  ["%idefine Foo 5\n db FOO, 'foo'\n%undef foo\n%ifndef Foo\n db 1\n%endif", '05666f6f01'],
  ['%idefine Foo(x) x\n db FOO(3)', '03'],
  ['%iassign Foo 3\n%iassign foo Foo+1\n db FOO\n%if fOO = 4\n db 1\n%endif', '0401'],
  ['%define a 1\n%ixdefine Foo a\n%define a 2\n db foo, a', '0102'],
  ['%if 0\n%idefine Foo 5\n%endif\nfoo equ 1\nFoo equ 2\n db foo', '01'],
];
const FASM_SYNTAX = [
  ['macro push a { push a\n nop }\n push ax', '5090'],
  ['macro push [a] { push a }\n push ax,bx', '5053'],
  ['macro push a { pop a }\nmacro pop a { push a }\n push ax', '50'],
  ['macro m a { m a }\n m 1', "2: unknown instruction 'm'"],
  ['macro m a { db a }\nmacro m a { m a\n db 9 }\n m 1', '0109'],
  ['macro inc a { nop }\n inc ax\npurge inc\n inc ax', '9040'],
  ['macro m a { db 1 }\nmacro m a { db 2 }\n m 0\npurge m\n m 0', '0201'],
  ['purge q\n db 1', '01'],
  ['macro a x { db x }\nmacro b x { db x }\npurge a, b\na: db 1', '01'],
  ['struc t { db 1 }\nstruc t { db 2 }\na t\nrestruc t\nb t', '0201'],
  ['macro Foo a { db a }\nmacro foo a { db 9 }\n Foo 1\n foo 1', '0109'],
];

const run = (src, syntax) => { const r = assemble(src + '\n', { syntax }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
const compare = (list, cmd, args) => { for (const [src, want] of list) if (/^\d+: /.test(want)) assert.throws(() => reference(cmd, args, src), undefined, src); else assert.equal(reference(cmd, args, src), want, src); };

describe('macro names', () => {
  it('NASM: named like an instruction, %rmacro, %unmacro, %imacro, %idefine', () => { for (const [src, want] of NASM) assert.equal(run(src, 'nasm'), want, src); });
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => compare(NASM, 'nasm', ['-f', 'bin', '-o']));
  it('NASM: a %%label does not end the reach of the .labels around the macro, also in the converted source', () => {
    const src = '%macro skip 1\n jz %%over\n %1\n%%over:\n%endmacro\nmain:\n.loop: skip nop\n skip cld\n loop .loop\n jmp main.loop\n', want = '74019074 01fce2f8ebf6'.replace(' ', '');
    assert.equal(run(src, 'nasm'), want);
    assert.equal(run(nasmToFasm(src), 'fasm'), want, nasmToFasm(src));
    if (!skipUnless('nasm', ['-v'])) assert.equal(reference('nasm', ['-f', 'bin', '-o'], src), want);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], nasmToFasm(src)), want);
  });
  it('FASM: named like an instruction, purge, restruc', () => { for (const [src, want] of FASM_SYNTAX) assert.equal(run(src, 'fasm'), want, src); });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => compare(FASM_SYNTAX, FASM, []));
  it('NASM to FASM: %unmacro becomes purge, %idefine a constant with one spelling', () => {
    const src = '%macro inc 1\n nop\n%endmacro\n inc ax\n%unmacro inc 1\n inc ax\n%macro m 1\n db %1\n%endmacro\n%macro m 2\n db %2\n%endmacro\n%idefine Foo 5\n m foo\n m 1,FOO\n%unmacro m 2\n%macro push 1\n push %1\n%endmacro\n push ax\n';
    const fasm = nasmToFasm(src);
    assert.match(fasm, /^purge inc$/m);
    assert.match(fasm, /^purge m_2$/m);
    assert.equal(run(src, 'nasm'), '9040050550');
    assert.equal(run(fasm, 'fasm'), '9040050550', fasm);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), '9040050550', fasm);
  });
});
