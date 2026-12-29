// Collecting the programs inside a program (js/collect.js). The demo here is made like the real ones: its parts lie
// scrambled in its own file, and it loads them itself: header, image, relocations, a PSP (INT 21h/55h and 50h), a jump.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { collectPrograms } from '../js/collect.js';
import { Machine } from '../js/core/machine.js';
import { Drive } from '../js/core/dosfs.js';

const asm = (src, format) => { const r = assemble(src, { syntax: 'nasm', format }); assert.deepEqual(r.errors, []); return r.bytes; };
const word = (b, at) => b[at] | (b[at + 1] << 8);
const db = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 16) s += ` db ${[...bytes.subarray(i, i + 16)].join(', ')}\n`; return s; };
const KEY = 0x5a;

const part = (text) => asm(`segment code
..start:
 mov ax, data
 mov ds, ax
 mov dx, msg
 mov ah, 9
 int 21h
 push es
 pop ds
 call far [cs:ptr_]
 mov ax, 4C00h
 int 21h
ptr_ dw far_, more
segment more
 nop
far_: retf
segment data
 times 40 db 7
msg db '${text} $'
segment stack stack
 resb 256
`, 'mz');

/**
 * A demo with one .exe inside that it starts `times` times. header: 'kept' in memory, 'twice' (its first 32 bytes also
 * lie somewhere else, before it) or 'wiped' after loading. from: 'file' reads the image from C:\DATA.BIN, else it's
 * in the demo, scrambled.
 */
function demo(exe, { times = 1, header = 'kept', from = 'memory' } = {}) {
  const size = word(exe, 8) * 16, image = exe.subarray(size), relocs = word(exe, 6);
  const mix = (b) => b.map((v) => v ^ KEY);
  return asm(`org 100h
 mov sp, stack_
 mov bx, 1000h
 mov ah, 4Ah
 int 21h
 mov word [left], ${times}
again:
 mov si, head
 mov di, hdr
 mov cx, ${size}
 cld
.h: lodsb
 xor al, ${KEY}
 stosb
 loop .h
${header === 'twice' ? ' mov si, hdr\n mov di, first\n mov cx, 32\n rep movsb' : ''}
 mov bx, 800h
 mov ah, 48h
 int 21h
 mov [psp_], ax
 add ax, 10h
 mov [base], ax
 mov es, ax
 xor di, di
${from === 'file' ? ` mov ax, 3D00h
 mov dx, name_
 int 21h
 mov bx, ax
 push ds
 push es
 pop ds
 xor dx, dx
 mov cx, 20
 mov ah, 3Fh
 int 21h
 mov dx, 20
 mov cx, 4000h
 mov ah, 3Fh
 int 21h
 pop ds
 mov ah, 3Eh
 int 21h` : ` mov si, img
 mov cx, ${image.length}
.i: lodsb
 xor al, ${KEY}
 stosb
 loop .i`}
 mov si, hdr+${word(exe, 0x18)}
 mov cx, ${relocs}
.r: lodsw
 mov di, ax
 lodsw
 add ax, [base]
 mov es, ax
 mov ax, [base]
 add [es:di], ax
 loop .r
 push ds
 pop es
${header === 'wiped' ? ` mov di, hdr\n mov cx, ${size}\n xor al, al\n rep stosb` : ''}
 mov dx, [psp_]
 lea si, [edx+800h]
 mov ah, 55h
 int 21h
 mov es, dx
 mov word [es:0Ah], back
 mov [es:0Ch], cs
 mov bx, dx
 mov ah, 50h
 int 21h
 mov ax, [base]
 add ax, ${word(exe, 0x16)}
 mov [cs:to+3], ax
 mov ax, [base]
 add ax, ${word(exe, 0x0e)}
 mov ss, ax
 mov sp, ${word(exe, 0x10)}
 xor ax, ax
 push ax
 mov ds, dx
 mov es, dx
to: db 0EAh
 dw ${word(exe, 0x14)}, 0
back: mov ax, cs
 mov ds, ax
 mov bx, ax
 mov ah, 50h
 int 21h
 dec word [left]
 jz .end
 mov es, [psp_]
 mov ah, 49h
 int 21h
 push ds
 pop es
 jmp again
.end: mov ax, 4C00h
 int 21h
left dw 0
psp_ dw 0
base dw 0
name_ db 'C:\\DATA.BIN', 0
head:
${db(mix(exe.subarray(0, size)))}img:
${from === 'file' ? '' : db(mix(image))}
 align 16
first: times 64 db 0
hdr: times ${size} db 0
 times 512 db 0
stack_:
`);
}

function run(com, { files = {}, collect = true, jit = false } = {}) {
  const m = new Machine(), d = new Drive(), found = [];
  for (const [name, bytes] of Object.entries(files)) d.put(name, bytes);
  m.dos.mount('C', d);
  m.jitEnabled = jit;
  m.load(com, 0x100);
  const stop = collect ? collectPrograms(m, (p) => found.push(p)) : null;
  assert.equal(m.run(3e6), 'exit', m.cpu.error);
  stop?.();
  return { found, output: m.output };
}

describe('collecting the programs inside a program', () => {
  const PART = part('one'), IMAGE = PART.subarray(word(PART, 8) * 16);

  it('a part with relocations is the same file again, also with the JIT', () => {
    assert.ok(word(PART, 6) > 1);
    for (const jit of [false, true]) {
      const { found, output } = run(demo(PART), { jit });
      assert.equal(output, 'one ');
      assert.equal(found.length, 1);
      assert.deepEqual(found[0].bytes, PART);
      assert.ok(found[0].exe);
      assert.equal(found[0].placed, null);
    }
  });

  it('without the signature (demos hide it), and with an incomplete copy of the header before the real one', () => {
    const hidden = PART.slice(); hidden[0] = 0xeb; hidden[1] = 0xfa;
    assert.deepEqual(run(demo(hidden, { header: 'twice' })).found.map((p) => p.bytes), [PART]);
  });

  it('a part that starts more than once is one file', () => {
    const { found, output } = run(demo(PART, { times: 3 }));
    assert.equal(output, 'one one one ');
    assert.equal(found.length, 1);
  });

  it('no header in memory: the image as it was read from the file, for its place in memory', () => {
    const { found, output } = run(demo(PART, { header: 'wiped', from: 'file' }), { files: { 'DATA.BIN': IMAGE } });
    assert.equal(output, 'one ');
    const [{ bytes, image, placed }] = found;
    assert.equal(bytes.length - image, IMAGE.length);
    for (const at of [0x0e, 0x14, 0x16]) assert.equal(word(bytes, at), word(PART, at));
    const at = word(PART, word(PART, 0x18)) + word(PART, word(PART, 0x18) + 2) * 16;
    assert.equal(word(bytes, image + at) - placed, word(IMAGE, at));
  });

  it('no header, and not read from a file: up to the stack', () => {
    const [{ bytes, image, placed }] = run(demo(PART, { header: 'wiped' })).found;
    assert.ok(placed);
    assert.ok(bytes.length - image >= IMAGE.length - 16 && bytes.length - image < IMAGE.length + 512);
  });

  it('a program started with INT 21h/4Bh is a file already; nothing is collected unless asked for', () => {
    const start = asm(`org 100h
 mov bx, 1000h
 mov ah, 4Ah
 int 21h
 mov [pb+4], cs
 mov dx, name_
 mov bx, pb
 mov ax, 4B00h
 int 21h
 mov ax, 4C00h
 int 21h
name_ db 'C:\\PART.EXE', 0
pb dw 0, 80h, 0, 5Ch, 0, 6Ch, 0
`);
    const { found, output } = run(start, { files: { 'PART.EXE': PART } });
    assert.equal(output, 'one ');
    assert.deepEqual(found, []);
    assert.equal(run(demo(PART), { collect: false }).output, 'one ');
  });

  it('stepping over the start collects too', () => {
    const m = new Machine(), found = [];
    m.load(demo(PART), 0x100);
    collectPrograms(m, (p) => found.push(p));
    for (let i = 0; i < 20000 && !found.length; i++) m.stepOne();
    assert.deepEqual(found.map((p) => p.bytes), [PART]);
  });
});
