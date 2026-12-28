// NASM -> FASM: macros that FASM can't express (%0, %rotate, condition codes, contexts, ...) become comments, and so does each
// use, followed by the instructions it makes. The bytes stay the same: compared with the NASM source, and with nasm and fasm.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { makeTool } from './differential.mjs';
import { hasCommand } from './helpers.mjs';

const SAVE = `%macro save 1-*
%rep %0
  push %1
%rotate 1
%endrep
%endmacro
%macro restore 1-*
%rep %0
%rotate -1
  pop %1
%endrep
%endmacro
`;
const CASES = {
  'the number of parameters, and rotating them': `${SAVE}save ax, bx, cx\n  nop\nrestore ax, bx, cx\n`,
  'condition codes, and a new name for each use\'s labels': `%macro unless 2+
  j%1 %%skip
  %2
%%skip:
%endmacro
%macro when 2
  j%-1 %%skip
  mov ax, %2
%%skip:
%endmacro
  unless e, mov al, 1
start:
.loop: when nc, 5
  when z, 6
  unless e, mov al, 1
  loop .loop
  jmp start.loop`,
  'a macro that uses one of these, also one that comes later': `%macro outer 1
  mov dx, %1
  inner ax, dx
  easy 3
%endmacro
%macro easy 1
  mov cx, %1
%endmacro
%macro inner 1-*
  db %0
%rep %0
  push %1
%rotate 1
%endrep
%endmacro
  outer 5
  easy 7
  outer 6 << 1 | 1`,
  'in %rep': `${SAVE}%assign i 0\n%rep 3\n  save ax, bx\n  mov cx, i\n%assign i i+1\n%endrep\n  dw i\n`,
  '%rep in %rep, with %exitrep': `%macro list 1-*
%rep %0
%if %1 = 9
%exitrep
%endif
%rep %1
  db %1
%endrep
%rotate 1
%endrep
%endmacro
  list 1, 2, 9, 3
  list 9
  list 3`,
  'one that uses itself': `%rmacro down 1
%if %1 > 0
  db %1
%assign n %1 - 1
  down n
%endif
%endmacro
  down 4`,
  'different numbers of parameters, only one of them hard': `%macro put 1
  db %1
%endmacro
%macro put 2-*
  db %0, %1
%endmacro
  put 1
  put 1, 2, 3`,
  'default values, a list, and the last parameter with commas': `%macro d 1-3 7, 8
  db %0, %1, %2, %3
%endmacro
%macro all 1-*
  db %{1:-1}
  db %{-1:1}
%endmacro
%macro text 2+
  db %1, %0, %2
%endmacro
  d 1
  d 1, 2
  all 1, 2, 3
  text 1, 'a;b, c', 0
  text 2, {3, 4}`,
  'a macro that defines macros': `%macro make 2
%macro %1 1
  db %1, 9
%endmacro
%endmacro
  make one, 1
  make two, 2
  one 5
  two 6
  one 7`,
  'contexts in macros': `%macro begin 0
%push loop
%$top:
%endmacro
%macro again 1
  j%1 %$top
%pop
%endmacro
  begin
  begin
  dec cx
  again nz
  dec dx
  again nz`,
  'constants, also in the conditions': `%define SIZE 4
%assign total 0
%macro add_up 1-*
%rep %0
%assign total total + %1
%rotate 1
%endrep
%if total > SIZE
  db total
%endif
%endmacro
  add_up 1, 2
  add_up 3, SIZE
  dw total`,
  'only where %if lets it': `${SAVE}%ifdef NOT_THERE\n  save ax\n%else\n  save bx\n%endif\n`,
  'a macro named like the instruction in it': `%macro push 2-*
%rep %0
  push %1
%rotate 1
%endrep
%endmacro
  push ax
  push ax, bx`,
  'a macro named like an instruction that is used too': `%macro push 2\n  push %1\n  push %2\n%endmacro\n  push ax, bx\n  push cx\n`,
  'upper and lower case, in names and conditions': `%imacro Foo 1
%ifidni %1, abc
  db 1
%else
  db 2
%endif
%endmacro
  FOO ABC
  foo x`,
  'more than nine parameters': `%macro ten 10\n  db %10, %1\n%endmacro\n  ten 1, 2, 3, 4, 5, 6, 7, 8, 9, 0Ah\n`,
  'conditions on macros': `%macro q 1-2\n  db %1\n%endmacro\n%ifmacro q 2\n  q 1\n%endif\n%ifnmacro q 3\n  db 3\n%endif\n`,
  'a parameter over nine in braces': `%macro m 1-*\n  db %{11}\n%endmacro\n  m 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11\n`,
  'a group for the parameter with commas': `%macro m 1+\n  db %1\n%endmacro\n  m 1, 2, 3\n  m {1, 2}, 3\n`,
  'defined in %rep': `%rep 2\n%macro m 0\n  db 4\n%endmacro\n  m\n%endrep\n  m\n`,
  'proc, arg and endproc: %xdefine takes the value at that moment': `%macro proc 1
%push proc
%1:
  push bp
  mov bp, sp
%assign %$arg 4
%endmacro
%macro arg 1
%xdefine %1 [bp+%$arg]
%assign %$arg %$arg+2
%endmacro
%macro endproc 0
  pop bp
  ret
%pop
%endmacro
  proc f
  arg x
  arg y
  mov ax, x
  add ax, y
  endproc`,
  'removed again': `%macro m 1-*\n  db %0\n%endmacro\n  m 1, 2\n%unmacro m 1-*\n%macro m 1-*\n  dw %0\n%endmacro\n  m 1, 2\n`,
  'labels in front, joined names, structures': `%macro var 2-*
var_%1:
%rep %0 - 1
%rotate 1
  dw %1
%endrep
%endmacro
struc P
.x: resw 1
.y: resw 1
endstruc
here: var a, 1, 2
  dw var_a, here
%macro point 2-*
istruc P
at P.x, dw %1
at P.y, dw %0
iend
%endmacro
  point 5, 6, 7`,
  'operators, which FASM takes in another order': `%macro w 1-*\n%rep %0\n  dw %1 + 1 << 2\n%rotate 1\n%endrep\n%endmacro\n  w 1, 2 | 4`,
};

const bytes = (src, syntax) => { const r = assemble(src, { syntax }); assert.deepEqual(r.errors, [], src); return [...r.bytes]; };

describe('NASM -> FASM: macros that FASM can\'t express', () => {
  const nasm = makeTool({ name: 'nasm', cmd: 'nasm', args: (f, o) => ['-f', 'bin', '-w-all', '-o', o, f] });
  const fasm = makeTool({ name: 'fasm', cmd: 'fasm', args: (f, o) => [f, o] });
  for (const [name, body] of Object.entries(CASES)) {
    const src = 'org 100h\n' + body;
    it(name, () => assert.deepEqual(bytes(nasmToFasm(src), 'fasm'), bytes(src, 'nasm'), nasmToFasm(src)));
    it(name + ' (nasm and fasm)', { skip: hasCommand('nasm', ['-v']) && hasCommand('fasm', []) ? false : 'nasm or fasm is not installed' }, () => {
      const want = nasm.build(src + '\n');
      assert.ok(want, 'nasm has errors');
      assert.deepEqual(fasm.build(nasmToFasm(src) + '\n'), want, nasmToFasm(src));
    });
  }

  it('keeps the macro and its uses as comments, with their own comments', () => {
    assert.equal(nasmToFasm(`%macro cc 1 ; condition
  j%-1 %%s
%%s: ; here

%endmacro
start:
  cc e   ; not equal?
  mov ax, 1 << 2`), `; %macro cc 1 ; condition
; j%-1 %%s
; %%s: ; here

; %endmacro
start:
; cc e ; not equal?
  jne ..@1.s
..@1.s:
  mov ax, 1 shl 2`);
  });

  it('other macros stay macros', () => {
    assert.match(nasmToFasm(`${SAVE}%macro set 2\n  mov %1, %2\n%endmacro\n  save ax\n  set bx, 1\n`), /^macro set _p1, _p2 \{\n  mov _p1, _p2\n\}\n; save ax\n  push ax\n  set bx, 1\n$/m);
  });

  it('a macro that never stops using itself is an error', () => {
    assert.throws(() => nasmToFasm('%rmacro m 1\n  db %1\n  m %1\n%endmacro\n  m 1'), /macro nesting too deep/);
  });
});
