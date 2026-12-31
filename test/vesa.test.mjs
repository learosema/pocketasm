// VESA BIOS extensions (round 6, phase 3): INT 10h AX=4F00h-4F09h, modes with 256 colours and 15, 16 and 32 bits
// per pixel, 4 MB of video memory through a 64 KB window at A000:0000 (bank switching) and as a linear frame buffer,
// logical line length, display start, the 8-bit DAC and saving and restoring the state.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';
import { drawHighColour, drawGraphicsCursor } from '../js/screen.js';

const WAIT = '  xor ax, ax\n  int 16h\n'; // keeps the program alive, so the state can be inspected
const sym = (m, r, name) => (m.loadSeg << 4) + r.symbols.get(name).v;
const word = (m, a) => m.mem[a] | (m.mem[a + 1] << 8);
const str = (m, seg, off) => { let s = ''; for (let a = (seg << 4) + off; m.mem[a]; a++) s += String.fromCharCode(m.mem[a]); return s; };

describe('VESA (VBE 2.0)', () => {
  it('AX=4F00h: "VESA", version 2.0, 4 MB, the modes and the strings', () => {
    const { m, r } = run(`org 100h
  push cs
  pop es
  mov di, info
  mov ax, 4F00h
  int 10h
  mov [res], ax
${WAIT}res dw 0
info db 'VBE2'
  db 508 dup (0)`);
    const a = sym(m, r, 'info');
    assert.equal(word(m, sym(m, r, 'res')), 0x004f);
    assert.equal(String.fromCharCode(...m.mem.subarray(a, a + 4)), 'VESA');
    assert.equal(word(m, a + 4), 0x0200);
    assert.equal(word(m, a + 18), 64, '64 × 64 KB');
    const modes = [];
    for (let p = (word(m, a + 16) << 4) + word(m, a + 14); word(m, p) !== 0xffff; p += 2) modes.push(word(m, p));
    assert.deepEqual(modes, [0x100, 0x101, 0x103, 0x105, 0x107, 0x10d, 0x10e, 0x10f, 0x110, 0x111, 0x112, 0x113, 0x114, 0x115, 0x116, 0x117, 0x118, 0x119, 0x11a]);
    assert.match(str(m, word(m, a + 8), word(m, a + 6)), /VGA/, 'OEM string');
    assert.ok(str(m, word(m, a + 24), word(m, a + 22)).length > 0, 'vendor (VBE 2.0 part)');
  });

  it('AX=4F01h: mode 101h is 640×480, 8 bits, packed, a 64 KB window at A000h with a bank switch function', () => {
    const { m, r } = run(`org 100h
  push cs
  pop es
  mov di, info
  mov ax, 4F01h
  mov cx, 101h
  int 10h
  mov [res], ax
  mov di, info2
  mov ax, 4F01h
  mov cx, 102h           ; (16 colours: not here)
  int 10h
  mov [res2], ax
${WAIT}res dw 0
res2 dw 0
info db 256 dup (0)
info2 db 256 dup (0)`);
    const a = sym(m, r, 'info');
    assert.equal(word(m, sym(m, r, 'res')), 0x004f);
    assert.equal(word(m, sym(m, r, 'res2')), 0x014f);
    assert.equal(word(m, a) & 0x99, 0x99, 'supported, colour, graphics, a linear frame buffer (bit 7)');
    assert.deepEqual([word(m, a + 4), word(m, a + 6), word(m, a + 8)], [64, 64, 0xa000]);
    assert.deepEqual([word(m, a + 16), word(m, a + 18), word(m, a + 20), m.mem[a + 25], m.mem[a + 27]], [640, 640, 480, 8, 4]);
    assert.ok(word(m, a + 14), 'WinFuncPtr');
    assert.deepEqual([word(m, a + 40), word(m, a + 42)], [0, 0xe000], 'PhysBasePtr');
  });

  it('AX=4F02h sets 101h: pixels through the window, with AX=4F05h and the far bank switch function', () => {
    // pixel (639, 479) is byte 307199 of the video memory: bank 4, offset AFFFh; (0, 103) is byte 65920: bank 1
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 101h
  int 10h
  mov [res], ax
  mov ax, 4F03h
  int 10h
  mov [cur], bx
  mov ax, 0A000h
  mov es, ax
  mov ax, 4F05h          ; bank 4
  xor bx, bx
  mov dx, 4
  int 10h
  mov byte [es:0AFFFh], 9
  push cs
  pop es
  mov di, info
  mov ax, 4F01h
  mov cx, 101h
  int 10h
  mov ax, word [info + 12] ; WinFuncPtr
  mov word [fn], ax
  mov ax, word [info + 14]
  mov word [fn + 2], ax
  xor bx, bx             ; bank 1 through the far function
  mov dx, 1
  call far [fn]
  mov ax, 0A000h
  mov es, ax
  mov byte [es:65920 - 65536], 7
  mov byte [es:0], 5     ; byte 65536 = pixel (256, 102)
${WAIT}res dw 0
cur dw 0
fn dd 0
info db 256 dup (0)`);
    assert.equal(word(m, sym(m, r, 'res')), 0x004f);
    assert.equal(word(m, sym(m, r, 'cur')), 0x101);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height], [640, 480]);
    assert.equal(f.pixels[479 * 640 + 639], 9, 'bank 4');
    assert.equal(f.pixels[103 * 640], 7, 'bank 1');
    assert.equal(f.pixels[102 * 640 + 256], 5);
  });

  it('AX=4F06h/4F07h: a 1024-pixel logical line and the display start move the picture', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 101h
  int 10h
  mov ax, 4F06h          ; 1024 pixels per line
  xor bl, bl
  mov cx, 1024
  int 10h
  mov [pitch], bx
  mov ax, 0C0Ch          ; BIOS pixel (700, 20): beyond the visible 640, colour 12
  mov cx, 700
  mov dx, 20
  int 10h
  mov ax, 4F07h          ; display start (100, 10)
  xor bx, bx
  mov cx, 100
  mov dx, 10
  int 10h
  mov ax, 4F07h
  mov bl, 1
  int 10h
  mov [sx], cx
  mov [sy], dx
${WAIT}pitch dw 0
sx dw 0
sy dw 0`);
    assert.equal(word(m, sym(m, r, 'pitch')), 1024);
    assert.deepEqual([word(m, sym(m, r, 'sx')), word(m, sym(m, r, 'sy'))], [100, 10]);
    const f = m.renderFrame(true);
    assert.equal(f.pixels[(20 - 10) * 640 + (700 - 100)], 12, 'shown at (600, 10)');
  });

  it('AX=4F09h sets and reads palette entries (blue, green, red, 0); teletype text works; mode 3 returns to text', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 103h
  int 10h
  push cs
  pop es
  mov di, col
  mov ax, 4F09h
  xor bl, bl
  mov cx, 1
  mov dx, 200
  int 10h
  mov di, back
  mov ax, 4F09h
  mov bl, 1
  mov cx, 1
  mov dx, 200
  int 10h
  mov ax, 0E41h          ; 'A' in colour 200 at (0, 0), 8x16 font
  mov bx, 200
  int 10h
${WAIT}col db 10, 20, 30, 0
back db 4 dup (0FFh)`);
    assert.deepEqual([...m.pal.subarray(600, 603)], [30, 20, 10]);
    assert.deepEqual([...m.mem.subarray(sym(m, r, 'back'), sym(m, r, 'back') + 4)], [10, 20, 30, 0]);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height], [800, 600]);
    assert.equal(f.pixels[7 * 800 + 0], 200, "row 7 of 'A' in the 8x16 font starts with a pixel");
    const { m: t } = run(`org 100h\n  mov ax, 4F02h\n  mov bx, 105h\n  int 10h\n  mov ax, 3\n  int 10h\n${WAIT}`);
    assert.equal(t.video.graphics, false);
    assert.equal(t.vesaMode ?? 0, 0);
  });

  it('107h: 1280×1024 in 256 colours, up to the last pixel (bank 19)', () => {
    const { m } = run(`org 100h
  mov ax, 4F02h
  mov bx, 107h
  int 10h
  mov ax, 0C09h
  mov cx, 1279
  mov dx, 1023
  int 10h
  mov ax, 4F05h
  xor bx, bx
  mov dx, 19
  int 10h
  push 0A000h
  pop es
  mov byte [es:0FFFEh], 7
${WAIT}`);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height, f.bits], [1280, 1024, 8]);
    assert.deepEqual([...f.pixels.subarray(-3)], [0, 7, 9]);
  });

  it('high colour: AX=4F01h describes direct colour with 5:5:5 (10Dh, 119h), 5:6:5 (10Eh, 114h, 117h) and 8:8:8 (10Fh, 118h) bits', () => {
    for (const [mode, w, h, bits, masks] of [[0x10d, 320, 200, 15, [5, 10, 5, 5, 5, 0, 1, 15]], [0x10e, 320, 200, 16, [5, 11, 6, 5, 5, 0, 0, 0]], [0x114, 800, 600, 16, [5, 11, 6, 5, 5, 0, 0, 0]],
      [0x117, 1024, 768, 16, [5, 11, 6, 5, 5, 0, 0, 0]], [0x119, 1280, 1024, 15, [5, 10, 5, 5, 5, 0, 1, 15]], [0x10f, 320, 200, 32, [8, 16, 8, 8, 8, 0, 8, 24]], [0x118, 1024, 768, 32, [8, 16, 8, 8, 8, 0, 8, 24]]]) {
      const { m, r } = run(`org 100h\n  mov di, info\n  mov ax, 4F01h\n  mov cx, ${mode}\n  int 10h\n${WAIT}info db 256 dup (0)`);
      const a = sym(m, r, 'info');
      assert.deepEqual([word(m, a + 16), word(m, a + 18), word(m, a + 20), m.mem[a + 25], m.mem[a + 27]], [w * (bits === 32 ? 4 : 2), w, h, bits, 6]);
      assert.deepEqual([...m.mem.subarray(a + 31, a + 39)], masks);
    }
  });

  it('10Eh: 16-bit pixels through both banks, BIOS pixels and text in the palette colours, a longer line and the start', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 10Eh
  int 10h
  push 0A000h
  pop es
  mov word [es:0], 0F800h  ; (0, 0) red
  mov ax, 4F05h            ; bank 1: (319, 199) is at byte 127998
  xor bx, bx
  mov dx, 1
  int 10h
  mov word [es:127998 - 65536], 07E0h
  mov ax, 0C0Fh            ; BIOS pixels in white: (2, 1) in bank 0, (318, 199) in the window's bank
  mov cx, 2
  mov dx, 1
  int 10h
  mov cx, 318
  mov dx, 199
  int 10h
  mov ah, 0Dh              ; (reads the low byte)
  int 10h
  mov [got], al
  mov ah, 2                ; 'A' at column 1, row 1 in the 8x8 font
  xor bx, bx
  mov dx, 0101h
  int 10h
  mov ax, 0E41h
  mov bl, 15
  int 10h
${WAIT}  mov ax, 4F06h            ; 400 pixels per line
  xor bl, bl
  mov cx, 400
  int 10h
  mov [bytes], bx
  mov [pixels], cx
  mov ax, 4F07h            ; from pixel (80, 1): byte 960, so (2, 1) of before (byte 644) is gone
  xor bx, bx
  mov cx, 80
  mov dx, 1
  int 10h
${WAIT}got db 0
bytes dw 0
pixels dw 0`);
    const f = m.renderFrame(true), at = (x, y) => f.pixels[y * 320 + x];
    assert.deepEqual([f.width, f.height, f.bits, f.pixels.length], [320, 200, 16, 64000]);
    assert.deepEqual([at(0, 0), at(319, 199), at(2, 1), at(318, 199)], [0xf800, 0x07e0, 0xffff, 0xffff]);
    assert.equal(m.mem[sym(m, r, 'got')], 0xff);
    assert.deepEqual([...f.pixels.subarray(8 * 320 + 8, 8 * 320 + 16)].map((p) => (p ? '#' : '.')).join(''), '..##....');
    const byte = 960 + 2 * 4, before = at((byte / 2) % 320, Math.floor(byte / 640));
    m.keyRaw(0x1c, 13, true); m.run(100000);
    assert.deepEqual([word(m, sym(m, r, 'bytes')), word(m, sym(m, r, 'pixels'))], [800, 400]);
    const g = m.renderFrame(true);
    assert.equal(g.pixels[4], before);
    assert.equal(g.pixels[(127998 - 960) / 2 % 400 + 320 * Math.floor((127998 - 960) / 800)], 0x07e0);
  });

  it('high colour: scrolling moves the text and fills with the palette colour', () => {
    const { m } = run(`org 100h
  mov ax, 4F02h
  mov bx, 111h
  int 10h
  mov ax, 0C0Fh
  mov cx, 100
  mov dx, 20
  int 10h
  mov ax, 0601h            ; everything up by a row of 16 lines, blank lines in blue (1)
  mov bh, 1
  xor cx, cx
  mov dx, 1D4Fh
  int 10h
${WAIT}`);
    const f = m.renderFrame(true);
    assert.equal(f.pixels[4 * 640 + 100], 0xffff);
    assert.equal(f.pixels[20 * 640 + 100], 0);
    assert.equal(f.pixels[463 * 640 + 639], 0);
    assert.deepEqual([f.pixels[464 * 640], f.pixels[479 * 640 + 639]], [0x0015, 0x0015]);
  });

  it('high-colour pixels become RGBA; the mouse cursor inverts them', () => {
    const d = new Uint32Array(4);
    drawHighColour(d, Uint16Array.of(0xf800, 0x07e0, 0x001f, 0x8410), 16);
    assert.deepEqual([...d], [0xff0000ff, 0xff00ff00, 0xffff0000, 0xff848284]);
    drawHighColour(d, Uint16Array.of(0x7c00, 0x03e0, 0x001f, 0xffff), 15);
    assert.deepEqual([...d], [0xff0000ff, 0xff00ff00, 0xffff0000, 0xffffffff]);
    drawHighColour(d, Uint32Array.of(0xff0000, 0x00ff00, 0xff0000ff, 0x123456), 32);
    assert.deepEqual([...d], [0xff0000ff, 0xff00ff00, 0xffff0000, 0xff563412]);
    drawHighColour(d, Uint16Array.of(0x7c00, 0x03e0, 0x001f, 0xffff), 15);
    const masks = new Array(32).fill(0); masks[0] = 0xc000; masks[16] = 0x6000; // kept, inverted, white, black
    drawGraphicsCursor({ data: { buffer: d.buffer } }, null, 4, 1, null, { x: 0, y: 0, hotX: 0, hotY: 0, width: 640, masks });
    assert.deepEqual([...d], [0xff0000ff, 0xffff00ff, 0xffffffff, 0xff000000]);
  });

  it('32 bits per pixel: BIOS pixels, text and scrolling in the palette colours, through the window', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 112h
  int 10h
  mov ax, 0C04h            ; red in the last corner (bank 18)
  mov cx, 639
  mov dx, 479
  int 10h
  mov ah, 0Dh
  int 10h
  mov [got], al
  mov ax, 0E41h            ; 'A' in white
  mov bx, 15
  int 10h
  mov ax, 0601h            ; everything up by a row of 16 lines, blank lines in blue (1)
  mov bh, 1
  xor cx, cx
  mov dx, 1D4Fh
  int 10h
  push 0A000h
  pop es
  mov dword [es:4], 0FF123456h ; pixel 1; the top byte doesn't matter
${WAIT}got db 0`);
    const f = m.renderFrame(true), at = (x, y) => f.pixels[y * 640 + x] & 0xffffff;
    assert.deepEqual([f.width, f.height, f.bits, f.pixels.length], [640, 480, 32, 640 * 480]);
    assert.equal(m.mem[sym(m, r, 'got')], 0, 'the low byte (blue) of red');
    assert.deepEqual([at(1, 0), at(639, 463), at(0, 464), at(639, 479)], [0x123456, 0xaa0000, 0x0000aa, 0x0000aa]);
    const { m: t } = run(`org 100h\n  mov ax, 4F02h\n  mov bx, 115h\n  int 10h\n  mov ax, 0E41h\n  mov bx, 15\n  int 10h\n${WAIT}`);
    const g = t.renderFrame(true);
    assert.equal([...g.pixels.subarray(7 * 800, 7 * 800 + 8)].map((p) => (p === 0xffffff ? '#' : p === 0 ? '.' : '?')).join(''), '#######.', "the crossbar of 'A'");
  });

  it('the biggest pictures: 118h (32 bits) and 11Ah (16 bits), up to the last pixel', () => {
    for (const [mode, w, h, white] of [[0x118, 1024, 768, 0xffffff], [0x11a, 1280, 1024, 0xffff]]) {
      const { m } = run(`org 100h\n  mov ax, 4F02h\n  mov bx, ${mode}\n  int 10h\n  mov ax, 0C0Fh\n  mov cx, ${w - 1}\n  mov dx, ${h - 1}\n  int 10h\n${WAIT}`);
      const f = m.renderFrame(true);
      assert.deepEqual([f.width, f.height, f.pixels.length], [w, h, w * h]);
      assert.deepEqual([...f.pixels.subarray(-2)], [0, white]);
    }
  });

  // unreal mode: ES and DS keep a 4 GB limit
  const UNREAL = `  cli
  xor eax, eax
  mov ax, cs
  shl eax, 4
  add eax, gdt
  mov dword [gdtr + 2], eax
  lgdt [gdtr]
  mov eax, cr0
  or al, 1
  mov cr0, eax
  mov bx, 8
  mov es, bx
  and al, 0FEh
  mov cr0, eax
  xor ax, ax
  mov es, ax
  sti
`;
  const GDT = `gdt dq 0
  dw 0FFFFh, 0, 9200h, 0CFh
gdtr dw 15
  dd 0
`;
  const A20 = '  in al, 92h\n  or al, 2\n  out 92h, al\n';

  it('the linear frame buffer (bit 14) at E0000000h in unreal mode: the same memory as the window', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 4118h
  int 10h
  mov [res], ax
  mov ax, 4F03h
  int 10h
  mov [cur], bx
${A20}${UNREAL}  mov edi, 0E0000000h
  mov dword [es:edi + (767 * 1024 + 1023) * 4], 112233h ; the last pixel
  mov dword [es:edi], 445566h        ; in the window's bank (0)
  mov dword [es:edi + 65534], 0AABBCCDDh ; across the end of the bank
  mov eax, [es:edi + 65534]
  mov [back], eax
  push 0A000h
  pop fs
  mov eax, [fs:0]
  mov [win], eax
  mov dword [fs:8], 778899h          ; written through the window, read from the frame buffer
  mov eax, [es:edi + 8]
  mov [lin], eax
  mov ax, 4F05h                      ; bank 1 in the window
  xor bx, bx
  mov dx, 1
  int 10h
  mov ax, [fs:0]
  mov [win1], ax
  mov dword [fs:16], 123456h
  mov eax, [es:edi + 65536 + 16]
  mov [lin1], eax
  mov byte [es:edi + 400000h], 1     ; behind the video memory: not in it
${WAIT}res dw 0
cur dw 0
back dd 0
win dd 0
lin dd 0
win1 dw 0
lin1 dd 0
${GDT}`);
    const dw = (name) => new DataView(m.mem.buffer, m.mem.byteOffset).getUint32(sym(m, r, name), true);
    assert.equal(m.cpu.error, null);
    assert.deepEqual([word(m, sym(m, r, 'res')), word(m, sym(m, r, 'cur'))], [0x004f, 0x4118]);
    assert.deepEqual([dw('back'), dw('win'), dw('lin'), word(m, sym(m, r, 'win1')), dw('lin1')], [0xaabbccdd, 0x445566, 0x778899, 0xaabb, 0x123456]);
    const f = m.renderFrame(true);
    assert.deepEqual([f.pixels[0], f.pixels[2], f.pixels[16384 + 4], f.pixels[1024 * 768 - 1]], [0x445566, 0x778899, 0x123456, 0x112233]);
    assert.deepEqual([...m.peekLinear(0xe0000000, 3).bytes], [0x66, 0x55, 0x44], "the debugger's memory view");
  });

  it('the linear frame buffer with A20 off: address line 20 stays 0', () => {
    const { m } = run(`org 100h
  mov ax, 4F02h
  mov bx, 4107h
  int 10h
${UNREAL}  mov edi, 0E0000000h
  mov byte [es:edi + 5], 1
  mov byte [es:edi + 100006h], 2
${WAIT}${GDT}`);
    assert.deepEqual([...m.renderFrame(true).pixels.subarray(4, 8)], [0, 1, 2, 0]);
  });

  it('the linear frame buffer in protected mode: rep stosd and movsd, a based segment with 16-bit strings, and through paging', () => {
    const { m } = run(`org 100h
  mov ax, 4F02h
  mov bx, 4112h
  int 10h
  cli
${A20}  lgdt [gdtr]
  mov eax, cr0
  or al, 1
  mov cr0, eax
  jmp pword 08h:10000h + pm32
bits 32
pm32: mov ax, 10h
  mov ds, ax
  mov es, ax
  mov ss, ax
  mov esp, 90000h
  mov edi, 0E0000000h            ; the whole picture
  mov ecx, 640 * 480
  mov eax, 102030h
  rep stosd
  mov dword [0E0000000h + 640 * 4 * 200], 0ABCDEFh
  mov esi, 0E0000000h + 640 * 4 * 200 ; line 200 to line 300
  mov edi, 0E0000000h + 640 * 4 * 300
  mov ecx, 640
  rep movsd
  mov ax, 18h                    ; a segment at E0000000h, 16-bit addresses
  mov es, ax
  xor edi, edi
  mov ecx, 8
  mov eax, 0FFFFFFh
  db 67h                         ; (a16)
  rep stosd
  mov ax, 10h
  mov es, ax
  mov edi, 200000h               ; a page directory at 2 MB, tables at 2 MB + 4 KB (the first 4 MB as they are)
  mov ecx, 3 * 1024              ; and + 8 KB (C0000000h: the frame buffer)
  xor eax, eax
  rep stosd
  mov dword [200000h], 201003h
  mov dword [200C00h], 202003h
  mov edi, 201000h
  mov eax, 3
  mov ecx, 1024
idm: stosd
  add eax, 1000h
  loop idm
  mov edi, 202000h
  mov eax, 0E0000003h
  mov ecx, 1024
fbm: stosd
  add eax, 1000h
  loop fbm
  mov eax, 200000h
  mov cr3, eax
  mov eax, cr0
  or eax, 80000000h
  mov cr0, eax
  jmp paged
paged: mov dword [0C0000000h + (479 * 640 + 638) * 4], 11h ; the first access walks the tables,
  mov dword [0C0000000h + (479 * 640 + 639) * 4], 22h      ; the second one uses the TLB
stop: jmp stop
gdt: dq 0
  dw 0FFFFh, 0, 9A00h, 0CFh      ; 08h: code, base 0, 4 GB, 32-bit
  dw 0FFFFh, 0, 9200h, 0CFh      ; 10h: data, base 0, 4 GB
  dw 0FFFFh, 0, 9200h, 0E000h    ; 18h: data, base E0000000h, 64 KB
gdtr: dw 31
  dd 10000h + gdt`, { load: { segment: 0x1000 } });
    assert.equal(m.cpu.error, null);
    const f = m.renderFrame(true), at = (x, y) => f.pixels[y * 640 + x];
    assert.deepEqual([at(0, 0), at(7, 0), at(8, 0), at(0, 300), at(1, 300), at(0, 479)], [0xffffff, 0xffffff, 0x102030, 0xabcdef, 0x102030, 0x102030]);
    assert.deepEqual([at(638, 479), at(639, 479)], [0x11, 0x22]);
  });

  it('AX=4F08h: 8 bits per colour in the 256-colour modes, through 4F09h, INT 10h/10h and the ports', () => {
    const { m, r } = run(`org 100h
  mov di, info
  mov ax, 4F00h
  int 10h
  mov ax, 13h
  int 10h
  mov ax, 4F08h            ; mode 13h: stays at 6 bits
  mov bx, 0800h
  int 10h
  mov [vga], bh
  mov ax, 4F02h
  mov bx, 101h
  int 10h
  mov dx, 3C8h             ; entry 1 with 6 bits
  mov al, 1
  out dx, al
  inc dx
  mov al, 0FFh
  out dx, al
  mov al, 20h
  out dx, al
  xor al, al
  out dx, al
  mov ax, 4F08h
  mov bx, 0800h
  int 10h
  mov [res], ax
  mov [now], bh
  mov di, cols             ; entry 2: 4F09h
  mov ax, 4F09h
  xor bl, bl
  mov cx, 1
  mov dx, 2
  int 10h
  mov ax, 1010h            ; entry 3: INT 10h AX=1010h
  mov bx, 3
  mov dh, 0C1h
  mov cx, 0C2C3h
  int 10h
  mov dx, 3C8h             ; entry 4: the ports
  mov al, 4
  out dx, al
  inc dx
  mov al, 0D1h
  out dx, al
  mov al, 0D2h
  out dx, al
  mov al, 0D3h
  out dx, al
${WAIT}  mov ax, 4F08h            ; back to 6 bits
  mov bx, 0600h
  int 10h
  mov [six], bh
  mov dx, 3C7h
  mov al, 2
  out dx, al
  mov dx, 3C9h
  in al, dx
  mov [red], al
  mov ax, 4F08h
  mov bx, 0800h
  int 10h
  mov ax, 4F02h            ; a new mode: 6 bits again
  mov bx, 103h
  int 10h
  mov ax, 4F08h
  mov bl, 1
  int 10h
  mov [new], bh
  mov ax, 4F02h            ; no palette, no DAC width
  mov bx, 111h
  int 10h
  mov ax, 4F08h
  mov bx, 0800h
  int 10h
  mov [high], ax
${WAIT}res dw 0
high dw 0
vga db 0
now db 0
six db 0
red db 0
new db 0
cols db 0A3h, 0A2h, 0A1h, 0
info db 256 dup (0)`);
    const b = (name) => m.mem[sym(m, r, name)];
    assert.equal(word(m, sym(m, r, 'info') + 10) & 1, 1, 'the DAC can switch');
    assert.deepEqual([b('vga'), word(m, sym(m, r, 'res')), b('now')], [6, 0x004f, 8]);
    const f = m.renderFrame(true);
    assert.equal(f.palBits, 8);
    assert.deepEqual([...f.pal.subarray(3, 15)], [0xff, 0x82, 0, 0xa1, 0xa2, 0xa3, 0xc1, 0xc2, 0xc3, 0xd1, 0xd2, 0xd3], 'entry 1 keeps its colour');
    m.keyRaw(0x1c, 13, true); m.run(200000);
    assert.deepEqual([b('six'), b('red'), b('new'), word(m, sym(m, r, 'high'))], [6, 0xa1 >> 2, 6, 0x034f]);
    assert.equal(m.renderFrame(true).palBits, 6);
  });

  it('AX=4F04h saves and restores the state: a VESA picture comes back after text mode, and the text screen with its font', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F04h            ; the size of all parts
  xor dl, dl
  mov cx, 15
  int 10h
  mov [size], bx
  mov ax, 1100h            ; the text screen: an own glyph for 'A', the cursor at (5, 3)
  mov bx, 1000h
  mov cx, 1
  mov dx, 'A'
  mov bp, glyph
  int 10h
  mov ah, 2
  xor bh, bh
  mov dx, 0305h
  int 10h
  mov bx, txt
  mov dl, 1
  call state
  mov ax, 4F02h            ; a VESA mode with everything changed
  mov bx, 4101h
  int 10h
  mov ax, 4F06h
  xor bl, bl
  mov cx, 1024
  int 10h
  mov ax, 4F07h
  xor bx, bx
  mov cx, 100
  mov dx, 10
  int 10h
  mov ax, 4F08h
  mov bx, 0800h
  int 10h
  mov ax, 1010h
  mov bx, 9
  mov dh, 0F1h
  mov cx, 0F2F3h
  int 10h
  mov ax, 0C09h
  mov cx, 300
  mov dx, 200              ; byte 205100: bank 3
  int 10h
  mov ax, 4F05h
  xor bx, bx
  mov dx, 3
  int 10h
  push 0A000h
  pop fs
  mov byte [fs:205101 - 3 * 65536], 9
  mov bx, svga
  mov dl, 1
  call state
${WAIT}  mov bx, txt              ; the debugger's screen
  mov dl, 2
  call state
  mov ax, 4F03h
  int 10h
  mov [mode1], bx
${WAIT}  mov ax, 13h              ; another graphics mode
  int 10h
  mov byte [fs:205101 - 3 * 65536], 77h
  mov bx, svga             ; the program's screen
  mov dl, 2
  call state
  mov [res], ax
  mov ax, 4F03h
  int 10h
  mov [mode2], bx
  mov ax, 4F05h
  mov bx, 0100h
  int 10h
  mov [bank], dx
  mov al, [fs:205101 - 3 * 65536]
  mov [pix], al
${WAIT}  int 20h
state: mov ax, 4F04h
  mov cx, 15
  int 10h
  ret
size dw 0
res dw 0
mode1 dw 0
mode2 dw 0
bank dw 0
pix db 0
glyph db 16 dup (0A5h)
txt db 1088 dup (0)
svga db 1088 dup (0)`);
    const w = (name) => word(m, sym(m, r, name)), key = () => { m.keyRaw(0x1c, 13, true); m.keyRaw(0x1c, 13, false); m.run(300000); };
    const picture = () => { const f = m.renderFrame(true); return { w: f.width, h: f.height, bits: f.palBits, pal: [...f.pal], px: Buffer.from(f.pixels).toString('latin1') }; };
    assert.equal(w('size'), 17);
    const before = picture();
    assert.deepEqual([before.w, before.h, before.bits, before.pal.slice(27, 30)], [640, 480, 8, [0xf1, 0xf2, 0xf3]]);
    assert.equal(before.px.charCodeAt((200 - 10) * 640 + 200), 9);
    key();
    assert.deepEqual([m.video.graphics, w('mode1'), m.cursorX, m.cursorY], [false, 3, 5, 3]);
    assert.deepEqual([...m.fontRam.subarray(65 * 32, 65 * 32 + 16)], new Array(16).fill(0xa5), 'the glyph is still there');
    assert.deepEqual([...m.pal.subarray(9, 12)], [0, 42, 42], 'the text palette, 6 bits again');
    key();
    assert.deepEqual([w('res'), w('mode2'), w('bank'), m.mem[sym(m, r, 'pix')]], [0x004f, 0x4101, 3, 9]);
    assert.ok(JSON.stringify(picture()) === JSON.stringify(before), 'the same picture, colours, line length and start');
  });

  it('AX=4F04h: single parts and their sizes, Mode X, bad input, and a buffer full of garbage', () => {
    const { m, r } = run(`org 100h
  mov si, sizes
  mov cx, 1
next: mov ax, 4F04h
  xor dl, dl
  int 10h
  mov [si], bx
  add si, 2
  shl cx, 1
  cmp cx, 16
  jb next
  mov ax, 4F04h            ; no such subfunction
  mov dl, 3
  mov cx, 15
  int 10h
  mov [bad1], ax
  mov ax, 4F04h            ; no parts
  xor dx, dx
  xor cx, cx
  int 10h
  mov [bad2], ax
  mov ax, 13h              ; Mode X: chain-4 off
  int 10h
  mov dx, 3C4h
  mov ax, 0604h
  out dx, ax
  push 0A000h
  pop fs
  mov ax, 0F02h
  out dx, ax
  mov byte [fs:7], 5       ; pixels 28-31
  mov ax, 4F04h
  mov dl, 1
  mov cx, 1
  mov bx, buf
  int 10h
  mov ax, 93h              ; mode 13h, the memory kept
  int 10h
  mov ax, 4F04h
  mov dl, 2
  mov cx, 1
  mov bx, buf
  int 10h
  mov al, [fs:7]
  mov [pix], al
${WAIT}  mov di, buf
  mov cx, 1088
  mov al, 0FFh
  rep stosb
  mov ax, 4F04h
  mov dl, 2
  mov cx, 15
  mov bx, buf
  int 10h
  mov ax, 3                ; and still alive
  int 10h
  mov ax, 0E42h
  int 10h
  mov byte [alive], 1
${WAIT}sizes dw 4 dup (0)
bad1 dw 0
bad2 dw 0
pix db 0
alive db 0
buf db 1088 dup (0)`);
    const s = sym(m, r, 'sizes');
    assert.deepEqual([0, 2, 4, 6].map((o) => word(m, s + o)), [2, 1, 13, 1]);
    assert.deepEqual([word(m, sym(m, r, 'bad1')), word(m, sym(m, r, 'bad2'))], [0x014f, 0x014f]);
    assert.equal(m.mem[sym(m, r, 'pix')], 5, "Mode X's pixels are in the planes again");
    m.renderFrame(true);
    m.keyRaw(0x1c, 13, true); m.run(300000);
    m.renderFrame(true);
    assert.equal(m.cpu.error, null);
    assert.deepEqual([m.mem[sym(m, r, 'alive')], m.video.graphics, m.mem[0xb8000]], [1, false, 0x42]);
  });

  it('refuses a linear frame buffer for VGA modes, and unknown modes; AX=4F0Ah is not supported', () => {
    const { m, r } = run(`org 100h
  mov ax, 4F02h
  mov bx, 4013h
  int 10h
  mov [lfb], ax
  mov ax, 4F02h
  mov bx, 1FFh
  int 10h
  mov [bad], ax
  mov ax, 4F0Ah
  int 10h
  mov [pm], ax
${WAIT}lfb dw 0
bad dw 0
pm dw 0`);
    assert.equal(word(m, sym(m, r, 'lfb')), 0x014f);
    assert.equal(word(m, sym(m, r, 'bad')), 0x014f);
    assert.equal(word(m, sym(m, r, 'pm')), 0x014f);
    assert.equal(m.video.graphics, false, 'still in text mode');
  });
});
