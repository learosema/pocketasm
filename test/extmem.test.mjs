// Memory above 1 MB: the XMS driver (INT 2Fh 4300h/4310h, far calls), the EMS driver (INT 67h, page frame at E000h)
// and INT 15h AH=87h/88h. The pasm.json "memory" setting sizes them (0 = no driver).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok } from './helpers.mjs';

/** Assembles and runs a .COM program until it ends; returns accessors for its variables. */
function run(src, { memory } = {}) {
  const r = ok(src);
  const m = new Machine();
  m.load(r.bytes, r.org, { memory });
  const res = m.run(5_000_000);
  const at = (name) => (m.loadSeg << 4) + r.symbols.get(name).v;
  const word = (name, i = 0) => m.mem[at(name) + 2 * i] | (m.mem[at(name) + 2 * i + 1] << 8);
  const dword = (name) => (word(name) | (word(name, 1) << 16)) >>> 0;
  const text = (name, n) => String.fromCharCode(...m.mem.slice(at(name), at(name) + n));
  return { m, res, word, dword, text, byte: (name) => m.mem[at(name)] };
}

// finds the driver: xms = its entry point (far pointer)
const XMS_FIND = `org 100h
  mov ax, 4300h
  int 2Fh
  mov [installed], al
  mov ax, 4310h
  int 2Fh
  mov word [xms], bx
  mov word [xms + 2], es
  push cs
  pop es
`;
const XMS_DATA = `
xms dd 0
installed db 0`;

describe('XMS', () => {
  it('is found with INT 2Fh, has the hookable entry, and reports version 3.0 and 11,200 KB free', () => {
    const { res, byte, word, m, dword } = run(XMS_FIND + `
  mov ah, 0
  call far [xms]
  mov [ver], ax
  mov ah, 8
  call far [xms]
  mov [largest], ax
  mov [total], dx
  mov ah, 88h
  call far [xms]
  mov [largest32], eax
  ret
ver dw 0
largest dw 0
total dw 0
largest32 dd 0` + XMS_DATA);
    assert.equal(res, 'exit');
    assert.equal(byte('installed'), 0x80);
    assert.equal(word('ver'), 0x0300);
    assert.equal(word('largest'), 11200);
    assert.equal(word('total'), 11200);
    assert.equal(dword('largest32'), 11200);
    const entry = (word('xms', 1) << 4) + word('xms');
    assert.deepEqual([...m.mem.slice(entry, entry + 5)], [0xeb, 0x03, 0x90, 0x90, 0x90], 'jmp short +3, nop × 3');
  });

  it('allocates a block, moves data in and out (0Bh), locks it at its physical address, frees it', () => {
    const { res, word, text, m } = run(XMS_FIND + `
  mov ah, 9
  mov dx, 64
  call far [xms]
  mov [handle], dx
  ; conventional memory -> the block (offset 10)
  mov word [mv_src_h], 0
  mov word [mv_src_off + 2], cs
  mov word [mv_src_off], hello
  mov ax, [handle]
  mov [mv_dst_h], ax
  mov dword [mv_dst_off], 10
  mov ah, 0Bh
  mov si, move
  call far [xms]
  mov [ok1], ax
  ; and back into buf
  mov ax, [handle]
  mov [mv_src_h], ax
  mov dword [mv_src_off], 10
  mov word [mv_dst_h], 0
  mov word [mv_dst_off + 2], cs
  mov word [mv_dst_off], buf
  mov ah, 0Bh
  mov si, move
  call far [xms]
  ; lock: DX:BX = physical address
  mov ah, 0Ch
  mov dx, [handle]
  call far [xms]
  mov word [phys], bx
  mov word [phys + 2], dx
  ; locked blocks can't be freed
  mov ah, 0Ah
  mov dx, [handle]
  call far [xms]
  mov [err_locked], bl
  mov ah, 0Dh
  mov dx, [handle]
  call far [xms]
  mov ah, 0Ah
  mov dx, [handle]
  call far [xms]
  mov [ok2], ax
  mov ah, 0Ah                ; freed already: invalid handle
  mov dx, [handle]
  call far [xms]
  mov [err_handle], bl
  ret
move:
mv_len dd 16
mv_src_h dw 0
mv_src_off dd 0
mv_dst_h dw 0
mv_dst_off dd 0
hello db 'Hello, XMS world'
buf: times 16 db 0
handle dw 0
ok1 dw 0
ok2 dw 0
phys dd 0
err_locked db 0
err_handle db 0` + XMS_DATA);
    assert.equal(res, 'exit');
    assert.ok(word('handle') > 0);
    assert.equal(word('ok1'), 1);
    assert.equal(text('buf', 16), 'Hello, XMS world');
    const phys = word('phys') | (word('phys', 1) << 16);
    assert.equal(phys, 0x110000, 'the first block starts right after the HMA');
    assert.equal(String.fromCharCode(...m.physMem.slice(phys + 10, phys + 26)), 'Hello, XMS world');
    assert.equal(word('err_locked') & 0xff, 0xab, 'block is locked');
    assert.equal(word('ok2'), 1);
    assert.equal(word('err_handle') & 0xff, 0xa2, 'invalid handle');
  });

  it('grows a block (0Fh), keeping its data, and refuses odd lengths and too much', () => {
    const { res, word, text } = run(XMS_FIND + `
  mov ah, 9
  mov dx, 4
  call far [xms]
  mov [h1], dx
  mov ah, 9
  mov dx, 4
  call far [xms]                ; right after it: h1 must move to grow
  mov ax, [h1]
  mov [mv_dst_h], ax
  mov word [mv_src_off + 2], cs
  mov word [mv_src_off], data
  mov ah, 0Bh
  mov si, move
  call far [xms]
  mov ah, 0Fh
  mov dx, [h1]
  mov bx, 100
  call far [xms]
  mov [grew], ax
  mov ax, [h1]                  ; read it back from the new place
  mov [mv_src_h], ax
  mov dword [mv_src_off], 0
  mov word [mv_dst_h], 0
  mov word [mv_dst_off + 2], cs
  mov word [mv_dst_off], buf
  mov ah, 0Bh
  mov si, move
  call far [xms]
  mov dword [mv_len], 3         ; odd length
  mov ah, 0Bh
  mov si, move
  call far [xms]
  mov [err_odd], bl
  mov ah, 9
  mov dx, 0F000h                ; 60 MB
  call far [xms]
  mov [err_big], bl
  ret
move:
mv_len dd 8
mv_src_h dw 0
mv_src_off dd 0
mv_dst_h dw 0
mv_dst_off dd 0
data db 'grow me!'
buf: times 8 db 0
h1 dw 0
grew dw 0
err_odd db 0
err_big db 0` + XMS_DATA);
    assert.equal(res, 'exit');
    assert.equal(word('grew'), 1);
    assert.equal(text('buf', 8), 'grow me!');
    assert.equal(word('err_odd') & 0xff, 0xa7);
    assert.equal(word('err_big') & 0xff, 0xa0);
  });

  it('is not there with "memory": { "xms": 0 }; INT 15h/88h then reports the extended memory', () => {
    const { byte, word } = run(XMS_FIND + `
  mov ah, 88h
  int 15h
  mov [ext], ax
  ret
ext dw 0` + XMS_DATA, { memory: { xms: 0, ems: 0 } });
    assert.equal(byte('installed'), 0);
    assert.equal(word('ext'), 15360, 'all of it (15 MB), the HMA included');
  });
});

describe('INT 15h', () => {
  it('87h copies words between physical addresses (GDT descriptors); 88h says 0 KB while drivers own it', () => {
    const { res, text, word, m } = run(`org 100h
  mov ax, cs                 ; source: hello (physical), destination: 2 MB
  movzx eax, ax
  shl eax, 4
  add eax, hello
  mov [src + 2], ax
  shr eax, 16
  mov [src + 4], al
  mov dword [dst + 2], 200000h
  mov ah, 87h
  mov cx, 4
  mov si, gdt
  int 15h
  setc [cf]
  mov ah, 88h
  int 15h
  mov [ext], ax
  ret
gdt: times 16 db 0
src: dw 0FFFFh, 0, 0, 0
dst: dw 0FFFFh, 0, 0, 0
     times 16 db 0
hello db 'INT15h87'
cf db 1
ext dw 1`);
    assert.equal(res, 'exit');
    assert.equal(word('cf') & 0xff, 0);
    assert.equal(String.fromCharCode(...m.physMem.slice(0x200000, 0x200008)), 'INT15h87');
    assert.equal(word('ext'), 0);
    assert.equal(text('hello', 8), 'INT15h87');
  });
});

describe('EMS', () => {
  it('is found by its device name (at INT 67h\'s segment:000Ah, and as a file), with a frame at E000h and 4 MB', () => {
    const { res, word, text, byte } = run(`org 100h
  mov ax, 3567h
  int 21h
  mov si, 0Ah
  mov di, name
  mov cx, 8
.copy:
  mov al, [es:si]
  mov [di], al
  inc si
  inc di
  loop .copy
  push cs
  pop es
  mov ax, 3D00h
  mov dx, dev
  int 21h
  setc [cf]
  mov ah, 40h
  int 67h
  mov [status], ah
  mov ah, 41h
  int 67h
  mov [frame], bx
  mov ah, 42h
  int 67h
  mov [free], bx
  mov [total], dx
  mov ah, 46h
  int 67h
  mov [ver], al
  ret
dev db 'EMMXXXX0', 0
name: times 8 db 0
cf db 1
status db 1
ver db 0
frame dw 0
free dw 0
total dw 0`);
    assert.equal(res, 'exit');
    assert.equal(text('name', 8), 'EMMXXXX0');
    assert.equal(byte('cf'), 0, 'the device opens');
    assert.equal(byte('status'), 0);
    assert.equal(word('frame'), 0xe000);
    assert.equal(word('total'), 256);
    assert.equal(word('free'), 256);
    assert.equal(byte('ver'), 0x40);
  });

  it('allocates pages and maps them: each logical page keeps its contents', () => {
    const { res, byte, word } = run(`org 100h
  mov ah, 43h
  mov bx, 4
  int 67h
  mov [handle], dx
  push 0E000h
  pop es
  mov ax, 4400h             ; logical 0 -> physical 0
  xor bx, bx
  mov dx, [handle]
  int 67h
  mov byte [es:0], 'A'
  mov ax, 4400h             ; logical 1 -> physical 0
  mov bx, 1
  int 67h
  mov byte [es:0], 'B'
  mov ax, 4400h             ; logical 0 again
  xor bx, bx
  int 67h
  mov al, [es:0]
  mov [first], al
  mov ax, 4401h             ; logical 1 -> physical 1 (E400h)
  mov bx, 1
  int 67h
  mov al, [es:4000h]
  mov [second], al
  mov ax, 4400h             ; a page it doesn't have
  mov bx, 9
  int 67h
  mov [err_page], ah
  mov ah, 4Ch
  mov dx, [handle]
  int 67h
  mov [pages], bx
  mov ah, 42h
  int 67h
  mov [free], bx
  mov ah, 45h
  mov dx, [handle]
  int 67h
  mov ah, 45h               ; again: invalid handle
  int 67h
  mov [err_handle], ah
  mov ah, 42h
  int 67h
  mov [free2], bx
  ret
handle dw 0
first db 0
second db 0
err_page db 0
err_handle db 0
pages dw 0
free dw 0
free2 dw 0`);
    assert.equal(res, 'exit');
    assert.equal(String.fromCharCode(byte('first')), 'A');
    assert.equal(String.fromCharCode(byte('second')), 'B');
    assert.equal(byte('err_page'), 0x8a);
    assert.equal(word('pages'), 4);
    assert.equal(word('free'), 252);
    assert.equal(byte('err_handle'), 0x83);
    assert.equal(word('free2'), 256);
  });

  it('moves and exchanges regions between conventional memory and EMS (57h), across page boundaries', () => {
    const { res, text } = run(`org 100h
  mov ah, 43h
  mov bx, 2
  int 67h
  mov [handle], dx
  mov [m_dst_h], dx
  mov [m_src_seg], cs
  mov ax, 5700h             ; 20 bytes into logical page 0 at 16370: they cross into page 1
  mov si, region
  int 67h
  mov [status], ah
  mov ax, 4400h             ; map page 0 at E000h and page 1 at E400h: the bytes are contiguous there
  xor bx, bx
  mov dx, [handle]
  int 67h
  mov ax, 4401h
  mov bx, 1
  int 67h
  push ds
  push 0E000h
  pop ds
  mov si, 16370
  push cs
  pop es
  mov di, back
  mov cx, 20
  rep movsb
  pop ds
  ; exchange 6 bytes: 'SWAPME' <-> 'across' (the mapped frame shows the change)
  mov dword [m_len], 6
  mov word [m_src_off], swap
  mov ax, 5701h
  mov si, region
  int 67h
  push ds
  push 0E000h
  pop ds
  mov si, 16370
  mov di, frame6
  mov cx, 6
  rep movsb
  pop ds
  ret
swap db 'SWAPME'
frame6: times 6 db 0
region:
m_len dd 20
m_src_type db 0
m_src_h dw 0
m_src_off dw text20
m_src_seg dw 0
m_dst_type db 1
m_dst_h dw 0
m_dst_off dw 16370
m_dst_page dw 0
text20 db 'across the page edge'
back: times 20 db 0
handle dw 0
status db 1`);
    assert.equal(res, 'exit');
    assert.equal(text('back', 20), 'across the page edge');
    assert.equal(text('swap', 6), 'across');
    assert.equal(text('frame6', 6), 'SWAPME');
  });

  it('names handles (53h) and finds them by name (54h); 51h resizes', () => {
    const { res, word, byte } = run(`org 100h
  mov ah, 43h
  mov bx, 1
  int 67h
  mov [handle], dx
  mov ax, 5301h
  mov si, hname
  int 67h
  mov ax, 5401h
  mov si, hname
  int 67h
  mov [found], dx
  mov ah, 51h
  mov dx, [handle]
  mov bx, 10
  int 67h
  mov [pages], bx
  mov [status], ah
  ret
hname db 'MYGAME', 0, 0
handle dw 0
found dw 0
pages dw 0
status db 1`);
    assert.equal(res, 'exit');
    assert.equal(word('found'), word('handle'));
    assert.equal(word('pages'), 10);
    assert.equal(byte('status'), 0);
  });

  it('is not there with "memory": { "ems": 0 }: no device, INT 67h does nothing', () => {
    const { byte, word } = run(`org 100h
  mov ax, 3D00h
  mov dx, dev
  int 21h
  setc [cf]
  mov ax, 4000h
  int 67h
  mov [ax_after], ax
  ret
dev db 'EMMXXXX0', 0
cf db 0
ax_after dw 0`, { memory: { ems: 0 } });
    assert.equal(byte('cf'), 1);
    assert.equal(word('ax_after'), 0x4000);
  });
});

describe('XMS: the HMA and upper memory blocks (round 7)', () => {
  it('the HMA can be requested once and released; 00h says it exists', () => {
    const { word } = run(XMS_FIND + `
  mov ah, 0
  call far [xms]
  mov [hma], dx
  mov ah, 1
  mov dx, 0FFFFh
  call far [xms]
  mov [r1], ax
  mov ah, 1
  call far [xms]
  mov [r2], ax
  mov [e2], bl
  mov ah, 2
  call far [xms]
  mov [r3], ax
  ret
hma dw 0
r1 dw 0
r2 dw 0
e2 db 0
r3 dw 0` + XMS_DATA);
    assert.equal(word('hma'), 1);
    assert.equal(word('r1'), 1);
    assert.equal(word('r2'), 0, 'in use');
    assert.equal(word('e2') & 0xff, 0x91);
    assert.equal(word('r3'), 1);
  });

  it('upper memory blocks: allocated from C800h, released, resized; too big: BL=B0h and the largest in DX', () => {
    const { word } = run(XMS_FIND + `
  mov ah, 10h
  mov dx, 100h
  call far [xms]
  mov [s1], bx
  mov ah, 10h
  mov dx, 200h
  call far [xms]
  mov [s2], bx
  mov ah, 10h
  mov dx, 0FFFFh
  call far [xms]
  mov [big], ax
  mov [bigbl], bl
  mov [largest], dx
  mov ah, 11h
  mov dx, [s1]
  call far [xms]
  mov ah, 12h
  mov dx, [s2]
  mov bx, 80h
  call far [xms]
  mov [rs], ax
  mov ah, 10h
  mov dx, 180h
  call far [xms]
  mov [s3], bx
  ; it's memory: write and read back
  push ds
  mov ds, [s3]
  mov word [0], 1234h
  mov ax, [0]
  pop ds
  mov [val], ax
  ret
s1 dw 0
s2 dw 0
s3 dw 0
big dw 0
bigbl db 0, 0
largest dw 0
rs dw 0
val dw 0` + XMS_DATA);
    assert.equal(word('s1'), 0xc800);
    assert.equal(word('s2'), 0xc900);
    assert.equal(word('big'), 0);
    assert.equal(word('bigbl') & 0xff, 0xb0);
    assert.equal(word('largest'), 0xe000 - 0xcb00);
    assert.equal(word('rs'), 1);
    assert.equal(word('s3'), 0xc980, 'after the shrunk block (C900h + 80h); C800h only had 100h');
    assert.equal(word('val'), 0x1234);
  });
});
