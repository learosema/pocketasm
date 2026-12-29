// A demo made like the real ones, for the tests of collecting (collect.test.mjs, e2e): its part lies scrambled in its own
// file, and it loads it itself: header, image, relocations, a PSP (INT 21h/55h and 50h), a jump.
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';

export const asm = (src, format) => { const r = assemble(src, { syntax: 'nasm', format }); assert.deepEqual(r.errors, []); return r.bytes; };
export const word = (b, at) => b[at] | (b[at + 1] << 8);
const db = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 16) s += ` db ${[...bytes.subarray(i, i + 16)].join(', ')}\n`; return s; };
const KEY = 0x5a;

export const part = (text) => asm(`segment code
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
 * in the demo, scrambled. wait: it waits for a key before it ends.
 */
export function demo(exe, { times = 1, header = 'kept', from = 'memory', wait = false } = {}) {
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
.end:${wait ? ' mov ah, 0\n int 16h' : ''}
 mov ax, 4C00h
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

/** The demo (a .com) as an .exe that starts the same way, with `behind` bytes of data after the program. */
export function demoExe(com, behind = 0) {
  const size = 32 + com.length, out = new Uint8Array(size + behind).fill(0x99, size);
  [0x5a4d, size % 512, Math.ceil(size / 512), 0, 2, 0x100, 0xffff, 0xfff0, 0xfffe, 0, 0x100, 0xfff0, 0x1c, 0].forEach((v, i) => { out[i * 2] = v & 0xff; out[i * 2 + 1] = v >> 8; });
  out.set(com, 32);
  return out;
}
