// Unpacking packed programs (js/unpack.js). The packed files are made here, by a small packer of our own that works like
// the known ones: its unpacker copies itself up in memory, writes the program where it belongs, relocates it, jumps to it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { unpack } from '../js/unpack.js';
import { packerOf, unpackedName } from '../js/packers.js';
import { Machine } from '../js/core/machine.js';

const asm = (src, format) => { const r = assemble(src, { syntax: 'nasm', format }); assert.deepEqual(r.errors, []); return r.bytes; };
const word = (b, at) => b[at] | (b[at + 1] << 8);
const words = (...list) => list.flatMap((v) => [v & 0xff, (v >> 8) & 0xff]);

/** Runs of a byte: 80h + count, byte; others: count, bytes; 0 ends it. */
function squeeze(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length;) {
    let n = 1;
    while (n < 127 && bytes[i + n] === bytes[i]) n++;
    if (n > 2) { out.push(0x80 + n, bytes[i]); i += n; continue; }
    const from = i;
    while (i < bytes.length && i - from < 15 && !(bytes[i] === bytes[i + 1] && bytes[i] === bytes[i + 2])) i++;
    out.push(i - from, ...bytes.subarray(from, i));
  }
  return [...out, 0];
}
const LOOP = `.next: lodsb
 mov cl, al
 xor ch, ch
 test al, al
 jz .done
 js .run
 rep movsb
 jmp .next
.run: and cl, 7Fh
 lodsb
 rep stosb
 jmp .next
.done:`;

/** `lzexe`: with LZEXE's marker in the header, or without it and with LZEXE's first instructions (as after another tool), or 'none' of both. */
function packExe(exe, lzexe = 'marker') {
  const header = word(exe, 8) * 16, image = exe.subarray(header), relocs = Array.from({ length: word(exe, 6) }, (_, i) => word(exe, word(exe, 0x18) + i * 4) + word(exe, word(exe, 0x18) + i * 4 + 2) * 16);
  const data = [...squeeze(image), ...words(relocs.length, ...relocs, word(exe, 0x0e), word(exe, 0x10), word(exe, 0x16), word(exe, 0x14))];
  while (data.length % 16) data.push(0);
  const up = Math.ceil(image.length / 16) + 64, stub = asm(`%define UP ${up}
${lzexe === 'code' ? ' db 6, 0Eh, 1Fh, 8Bh, 0Eh, 0Ch, 0, 8Bh, 0F1h, 4Eh, 89h, 0F7h, 8Ch, 0DBh, 3, 1Eh, 0Ah, 0, 8Eh, 0C3h\n pop es' : ''}
 mov bp, es
 add bp, 10h
 mov ds, bp
 mov ax, bp
 add ax, UP
 mov es, ax
 xor si, si
 xor di, di
 mov cx, ${data.length}+end_
 cld
 rep movsb
 add ax, ${data.length / 16}
 push ax
 mov ax, high_
 push ax
 retf
high_: mov ax, bp
 add ax, UP
 mov ds, ax
 mov es, bp
 xor si, si
 xor di, di
${LOOP} lodsw
 mov cx, ax
 jcxz .go
.reloc: lodsw
 mov di, ax
 add [es:di], bp
 loop .reloc
.go: lodsw
 add ax, bp
 mov dx, ax
 lodsw
 mov bx, ax
 lodsw
 add ax, bp
 mov cx, ax
 lodsw
 mov ss, dx
 mov sp, bx
 push cx
 push ax
 sub bp, 10h
 mov ds, bp
 mov es, bp
 retf
end_:`);
  const body = [...data, ...stub], size = 32 + body.length, top = up + Math.ceil(body.length / 16);
  return Uint8Array.from([...words(0x5a4d, size % 512, Math.ceil(size / 512), 0, 2, top + 64, 0xffff, top + 16, 0x200, 0, 0, data.length / 16, 0x1c, 0), ...(lzexe !== 'marker' ? [0, 0, 0, 0] : [0x4c, 0x5a, 0x39, 0x31]), ...body]);
}
function packCom(com) {
  const data = squeeze(com), src = (n) => `org 100h
 jmp start
 db 'PKLITE'
start: mov si, 100h
 mov di, 9000h
 mov cx, end_-100h+${data.length}
 cld
 rep movsb
 mov ax, high_-100h+9000h
 jmp ax
high_: mov si, end_-100h+9000h
 mov di, 100h
${LOOP} mov ax, 100h
 push ax
 ret
end_:`;
  return Uint8Array.from([...asm(src()), ...data]);
}

const TEXT = Array.from({ length: 60 }, (_, i) => ` db 'line ${i % 7}', ${i}, 0, 0, 0, 0, 0`).join('\n');
const EXE = asm(`segment code
..start:
 push ds
 mov ax, data
 mov ds, ax
 mov dx, msg
 mov ah, 9
 int 21h
 call far [ptr_]
 pop ds
 mov ax, 4C03h
 int 21h
segment more
far_: mov ax, seg tab
 mov ds, ax
 mov dx, tab
 mov ah, 9
 int 21h
 retf
 times 300 nop
segment data
ptr_ dw far_, more
${TEXT}
msg db 'one $'
segment tabs
tab db 'two$'
${TEXT}
 db 1
segment stack stack
 resb 256
`, 'mz');
const COM = asm(`org 100h
 mov dx, msg
 mov ah, 9
 int 21h
 mov ax, 4C00h
 int 21h
${TEXT}
msg db 'three$'
`);
const output = (bytes, exe) => { const m = new Machine(); m.load(bytes, exe ? 0 : 0x100, { exe }); assert.equal(m.run(1e6), 'exit'); return m.output; };

describe('unpacking', () => {
  it('an .exe: the same image, relocations, entry point and stack', () => {
    const packed = packExe(EXE);
    assert.ok(packed.length < EXE.length);
    assert.equal(output(packed, true), 'one two'); // (our packer works)
    assert.equal(packerOf(packed), 'LZEXE');
    const { bytes, exe, relocs } = unpack(packed);
    assert.ok(exe);
    assert.equal(relocs, word(EXE, 6));
    for (const at of [0x0e, 0x10, 0x14, 0x16]) assert.equal(word(bytes, at), word(EXE, at), at.toString(16));
    const list = (b) => Array.from({ length: word(b, 6) }, (_, i) => word(b, word(b, 0x18) + i * 4) + word(b, word(b, 0x18) + i * 4 + 2) * 16).sort((x, y) => x - y);
    assert.deepEqual(list(bytes), list(EXE));
    const image = EXE.subarray(word(EXE, 8) * 16), got = bytes.subarray(word(bytes, 8) * 16);
    assert.deepEqual(got.subarray(0, image.length), image);
    assert.equal(output(bytes, true), 'one two');
    assert.equal(packerOf(bytes), null);
  });
  it('data after the program is kept, at the end of the new file', () => {
    const packed = packExe(EXE), data = Uint8Array.from({ length: 5000 }, (_, i) => i * 7);
    const plain = unpack(packed), { bytes, extra } = unpack(Uint8Array.of(...packed, ...data));
    assert.equal(plain.extra, 0);
    assert.equal(extra, 5000);
    assert.deepEqual(bytes, Uint8Array.of(...plain.bytes, ...data)); // (the header doesn't count it: DOS doesn't load it)
  });
  it('a program that was packed twice: both layers', () => {
    const inner = packExe(EXE, 'code');
    assert.equal(output(inner, true), 'one two');
    assert.equal(packerOf(inner), 'LZEXE'); // (by its code)
    const { bytes, relocs, still } = unpack(packExe(inner));
    assert.equal(still, null);
    assert.equal(relocs, word(EXE, 6));
    const image = EXE.subarray(word(EXE, 8) * 16), at = word(bytes, 8) * 16;
    assert.deepEqual(bytes.slice(at, at + image.length), image.slice());
    assert.equal(output(bytes, true), 'one two');
  });
  it('a second layer without a name (Second Reality): the program behind it, not the layer', () => {
    const inner = packExe(EXE, 'none');
    assert.equal(packerOf(inner), null);
    assert.equal(output(inner, true), 'one two');
    const { bytes, relocs, still } = unpack(packExe(inner));
    assert.equal(still, null);
    assert.equal(relocs, word(EXE, 6));
    const image = EXE.subarray(word(EXE, 8) * 16), at = word(bytes, 8) * 16;
    assert.deepEqual(bytes.slice(at, at + image.length), image.slice());
    assert.equal(output(bytes, true), 'one two');
  });
  it('a program that jumps to another segment of its own at its start is not taken for a layer', () => {
    const exe = asm(`segment code
..start: jmp far other:go
 times 60 db 0
segment other
go: mov ah, 2
 mov dl, 'x'
 int 21h
 mov ax, 4C00h
 int 21h
 times 60 db 1
segment stack stack
 resb 256`, 'mz');
    const { bytes } = unpack(packExe(exe));
    for (const at of [0x14, 0x16]) assert.equal(word(bytes, at), word(exe, at));
    assert.equal(output(bytes, true), 'x');
  });
  it('a second layer that fails: the first one is off, and it says what is left', () => {
    // starts like LZEXE's unpacker, but ends right away
    const inner = asm(`segment code
..start: db 6, 0Eh, 1Fh, 8Bh, 0Eh, 0Ch, 0, 8Bh, 0F1h, 4Eh, 89h, 0F7h, 8Ch, 0DBh, 3, 1Eh, 0Ah, 0, 8Eh, 0C3h
 mov ax, 4C00h
 int 21h
 times 200 db 1
segment stack stack
 resb 256`, 'mz');
    const { bytes, still } = unpack(packExe(inner));
    assert.equal(still, 'LZEXE');
    assert.equal(packerOf(bytes), 'LZEXE');
  });
  it('a .com', () => {
    const packed = packCom(COM);
    assert.equal(output(packed, false), 'three');
    assert.equal(packerOf(packed), 'PKLITE');
    const { bytes, exe } = unpack(packed);
    assert.equal(exe, false);
    assert.deepEqual(bytes.subarray(0, COM.length), COM);
    assert.equal(output(bytes, false), 'three');
  });
  it("says why when it doesn't work", () => {
    assert.throws(() => unpack(EXE), /ended before it was unpacked/);
    assert.throws(() => unpack(COM), /ended before it was unpacked/);
    assert.throws(() => unpack(asm('org 100h\n xor ah, ah\n int 16h\n int 20h')), /the unpacker stopped/);
  });
  it('names the new file, at most 8 characters', () => {
    for (const [from, to] of [['GAME.EXE', 'GAME_U.EXE'], ['LONGNAME.EXE', 'LONGNA_U.EXE'], ['hi.com', 'hi_u.com'], ['A.B.COM', 'A.B_U.COM']]) assert.equal(unpackedName(from), to);
  });
  it('recognises only known packers', () => { for (const f of [EXE, COM, new Uint8Array(0), Uint8Array.of(0x4d, 0x5a)]) assert.equal(packerOf(f), null); });
});
