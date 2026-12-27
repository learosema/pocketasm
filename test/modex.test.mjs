// Unchained VGA (Mode X/Y): planes, sequencer, graphics controller, CRTC, page flipping, and the rendered picture.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';

const WAIT = '  xor ax, ax\n  int 16h\n';
// the classic Mode X setup (Michael Abrash): mode 13h, chain-4 off, byte addressing, 480 scan lines -> 320x240
const MODEX = `org 100h
  mov ax, 13h
  int 10h
  mov dx, 3C4h
  mov ax, 0604h      ; chain-4 off
  out dx, ax
  mov dx, 3D4h
  mov ax, 0E317h     ; byte mode
  out dx, ax
  mov ax, 0014h      ; doubleword mode off
  out dx, ax
  mov dx, 3C2h
  mov al, 0E3h
  out dx, al
  mov dx, 3D4h
  mov ax, 2C11h      ; unprotect CRTC 0-7
  out dx, ax
  mov ax, 0D06h
  out dx, ax
  mov ax, 3E07h
  out dx, ax
  mov ax, 4109h
  out dx, ax
  mov ax, 0EA10h
  out dx, ax
  mov ax, 0AC11h
  out dx, ax
  mov ax, 0DF12h
  out dx, ax
  mov ax, 0E715h
  out dx, ax
  mov ax, 0616h
  out dx, ax
  push 0A000h
  pop es
`;
// put pixel: x in cx, y in bx, colour in al (plane = x & 3 via the map mask, offset = y * 80 + x / 4)
const PUTPIXEL = `putpixel:
  push ax
  mov dx, 3C4h
  mov al, 2
  out dx, al
  inc dx
  mov al, 1
  and cl, 3
  shl al, cl
  out dx, al
  pop ax
  ret
`;
const pixel = (f, x, y) => f.pixels[y * f.width + x];

describe('Mode X (unchained VGA)', () => {
  it('sets up 320x240 and draws pixels through the map mask into the planes', () => {
    const { m } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0402h      ; map mask: plane 2
  out dx, ax
  mov byte [es:80*10+3], 7   ; x = 3*4+2 = 14, y = 10
  mov ax, 0F02h      ; all planes
  out dx, ax
  mov byte [es:80*239+79], 9 ; x = 316..319, y = 239
${WAIT}`);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height], [320, 240]);
    assert.equal(pixel(f, 14, 10), 7);
    assert.equal(pixel(f, 13, 10), 0);
    assert.equal(pixel(f, 15, 10), 0);
    for (const x of [316, 317, 318, 319]) assert.equal(pixel(f, x, 239), 9);
    assert.equal(m.vgaPlane(2)[80 * 10 + 3], 7);
    assert.equal(m.mem[0xa0000 + 80 * 10 + 3], 0, 'unchained writes don\'t land in plain memory');
  });

  it('reads back through the read map (and reading loads the latches)', () => {
    const { m, r } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0202h
  out dx, ax
  mov byte [es:5], 33h       ; plane 1
  mov dx, 3CEh
  mov ax, 0104h              ; read map: plane 1
  out dx, ax
  mov al, [es:5]
  mov [got], al
${WAIT}
got db 0`);
    assert.equal(m.mem[m.loadBase - 0x100 + r.symbols.get('got').v], 0x33);
  });

  it('copies 4 pixels at once with write mode 1 (latches)', () => {
    const { m } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0F02h
  out dx, ax
  mov dx, 3C4h
  mov ax, 0102h
  out dx, ax
  mov byte [es:0], 1
  mov ax, 0202h
  out dx, ax
  mov byte [es:0], 2
  mov ax, 0402h
  out dx, ax
  mov byte [es:0], 3
  mov ax, 0802h
  out dx, ax
  mov byte [es:0], 4
  mov ax, 0F02h
  out dx, ax
  mov dx, 3CEh
  mov ax, 4105h              ; write mode 1
  out dx, ax
  mov al, [es:0]             ; latch the 4 pixels
  mov [es:80*100+10], al     ; write them elsewhere (the value written doesn't matter)
${WAIT}`);
    const f = m.renderFrame(true);
    assert.deepEqual([0, 1, 2, 3].map((i) => pixel(f, 40 + i, 100)), [1, 2, 3, 4]);
  });

  it('applies set/reset, the logical operation and the bit mask (write mode 0), and write mode 2', () => {
    const { m } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0F02h
  out dx, ax
  mov dx, 3CEh
  mov ax, 0F01h              ; enable set/reset on all planes
  out dx, ax
  mov ax, 0500h              ; set/reset value 0101b
  out dx, ax
  mov byte [es:0], 0         ; -> planes 0 and 2 get FFh
  mov ax, 0001h              ; set/reset off
  out dx, ax
  mov ax, 0F008h             ; bit mask: the upper 4 bits
  out dx, ax
  mov al, [es:0]             ; latch
  mov byte [es:0], 0AAh      ; only bits 7-4 change
  mov ax, 0FF08h
  out dx, ax
  mov ax, 1803h              ; XOR with the latches
  out dx, ax
  mov al, [es:1]
  mov byte [es:1], 0FFh      ; plane bytes 0 xor FF = FF
  mov ax, 0003h
  out dx, ax
  mov ax, 4205h              ; write mode 2: data bits 0-3 = colour per plane
  out dx, ax
  mov al, [es:2]
  mov byte [es:2], 6         ; planes 1 and 2 = FFh
${WAIT}`);
    const p = [0, 1, 2, 3].map((i) => m.vgaPlane(i));
    assert.deepEqual(p.map((q) => q[0]), [0xaf, 0xa0, 0xaf, 0xa0]);
    assert.deepEqual(p.map((q) => q[1]), [0xff, 0xff, 0xff, 0xff]);
    assert.deepEqual(p.map((q) => q[2]), [0x00, 0xff, 0xff, 0x00]);
  });

  it('flips pages at the vertical retrace (the start address is latched then)', () => {
    const { m } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0F02h
  out dx, ax
  mov di, 80*240             ; page 2 starts after 240 lines
  mov al, 5
  mov cx, 80*240
  rep stosb
  mov dx, 3D4h
  mov ax, 4B0Ch              ; start address 4B00h = 19200
  out dx, ax
  mov ax, 000Dh
  out dx, ax
  mov dx, 3DAh               ; wait until the retrace starts
.r1: in al, dx
  test al, 8
  jnz .r1
.r2: in al, dx
  test al, 8
  jz .r2
${WAIT}`);
    assert.equal(pixel(m.renderFrame(false), 100, 100), 5, 'after the retrace the new page shows');
    // before the retrace: the old page still shows (latched), the live registers already point to the new one
    const { m: m2 } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0F02h
  out dx, ax
  mov dx, 3DAh               ; just after a retrace has ended
.r1: in al, dx
  test al, 8
  jz .r1
.r2: in al, dx
  test al, 8
  jnz .r2
  mov di, 80*240
  mov al, 5
  mov cx, 100
  rep stosb
  mov dx, 3D4h
  mov ax, 4B0Ch
  out dx, ax
  mov ax, 000Dh
  out dx, ax
  ret                        ; ends long before the next retrace
`);
    assert.equal(pixel(m2.renderFrame(false), 0, 0), 0, 'not yet');
    assert.equal(pixel(m2.renderFrame(true), 0, 0), 5, 'live');
  });

  it('splits the screen at the line compare: the rows below show memory from address 0', () => {
    const { m } = run(`${MODEX}
  mov dx, 3C4h
  mov ax, 0F02h
  out dx, ax
  mov al, 3
  xor di, di
  mov cx, 80
  rep stosb                  ; line 0 of memory: colour 3
  mov dx, 3D4h
  mov ax, 2C0Ch              ; start address 2C00h: somewhere empty
  out dx, ax
  mov ax, 0C718h             ; line compare = 199 scan lines: bits 0-7 here,
  out dx, ax
  mov ax, 2E07h              ; bit 8 (07h bit 4) = 0 (writable even while 0-7 are protected),
  out dx, ax
  mov ax, 0109h              ; bit 9 (09h bit 6) = 0
  out dx, ax
${WAIT}`);
    const f = m.renderFrame(true);
    const lc = m.vgaReg('crtc', 0x18) | ((m.vgaReg('crtc', 7) & 0x10) << 4) | ((m.vgaReg('crtc', 9) & 0x40) << 3);
    const row = Math.floor(lc / 2) + 1; // 2 scan lines per row
    assert.equal(pixel(f, 10, row - 1), 0, 'above: the start address');
    assert.equal(pixel(f, 10, row), 3, 'below: address 0');
  });

  it('runs Mode Y as in qbmikehawk\'s article: 320x200, 4 pages, latch copy with bit mask 0, page flip', () => {
    // https://qbmikehawk.neocities.org/articles/mode-y/: the registers are read, changed bit by bit and written back
    const { m } = run(`org 100h
  mov ax, 13h
  int 10h
  mov dx, 3C4h
  mov al, 4
  out dx, al
  inc dx
  in al, dx
  and al, 0F7h               ; chain-4 off
  or al, 4                   ; odd/even off
  out dx, al                 ; -> 06h
  mov dx, 3CEh
  mov al, 5
  out dx, al
  inc dx
  in al, dx
  and al, 0ECh               ; write mode 0, host odd/even off -> 40h
  out dx, al
  dec dx
  mov al, 6
  out dx, al
  inc dx
  in al, dx
  and al, 0FDh               ; chain odd/even off -> 05h
  out dx, al
  mov dx, 3D4h
  mov al, 14h
  out dx, al
  inc dx
  in al, dx
  and al, 0BFh               ; no doubleword addressing -> 00h
  out dx, al
  dec dx
  mov al, 17h
  out dx, al
  inc dx
  in al, dx
  or al, 40h                 ; byte mode -> E3h
  out dx, al
  push 0A000h
  pop es
  ; yPSET on page 1 (offset 16000): x = 6 -> plane 2, y = 3
  mov dx, 3C4h
  mov ax, 0402h
  out dx, ax
  mov byte [es:16000 + 3*80 + 1], 11
  ; yPAGECOPY page 1 -> page 2: all planes, bit mask 0, write mode 0: every write stores the latches
  mov ax, 0F02h
  out dx, ax
  mov dx, 3CEh
  mov ax, 0008h
  out dx, ax
  push ds
  push es
  pop ds
  mov si, 16000
  mov di, 32000
  mov cx, 16000
  rep movsb
  pop ds
  mov ax, 0FF08h
  out dx, ax
  ; yPAGEFLIP to page 2 (start address = 2 * 16000 = 7D00h)
  mov dx, 3D4h
  mov ax, 7D0Ch
  out dx, ax
  mov ax, 000Dh
  out dx, ax
${WAIT}`);
    assert.deepEqual([1, 2, 3, 4, 5].map((i) => m.vgaReg(['', 'seq', 'gc', 'gc', 'crtc', 'crtc'][i], [0, 4, 5, 6, 0x14, 0x17][i])), [0x06, 0x40, 0x05, 0x00, 0xe3]);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height], [320, 200]);
    assert.equal(pixel(f, 6, 3), 11, 'the copied pixel on the shown page 2');
    assert.equal(m.vgaPlane(2)[32000 + 3 * 80 + 1], 11);
  });

  it('gives 320x400 with one scan line per row (Mode Y without the doubling)', () => {
    const { m } = run(`org 100h
  mov ax, 13h
  int 10h
  mov dx, 3C4h
  mov ax, 0604h
  out dx, ax
  mov dx, 3D4h
  mov ax, 4009h              ; max scan line 0
  out dx, ax
${WAIT}`);
    const f = m.renderFrame(true);
    assert.deepEqual([f.width, f.height], [320, 400]);
  });

  it('moves mode 13h pixels into the planes when chain-4 goes off, and back', () => {
    const { m } = run(`org 100h
  mov ax, 13h
  int 10h
  push 0A000h
  pop es
  mov byte [es:5], 9         ; pixel 5 -> plane 1, offset 4
  mov dx, 3C4h
  mov ax, 0604h
  out dx, ax
${WAIT}`);
    assert.equal(m.vgaPlane(1)[4], 9);
    const { m: back } = run(`org 100h
  mov ax, 13h
  int 10h
  mov dx, 3C4h
  mov ax, 0604h
  out dx, ax
  push 0A000h
  pop es
  mov ax, 0802h              ; plane 3
  out dx, ax
  mov byte [es:8], 4         ; plane 3, offset 8 = chained pixel 11
  mov ax, 0E04h              ; chain-4 on again
  out dx, ax
${WAIT}`);
    assert.equal(back.mem[0xa0000 + 11], 4);
    assert.equal(back.renderFrame(true).pixels[11], 4);
  });

  it('scrolls mode 13h with the start address', () => {
    const { m } = run(`org 100h
  mov ax, 13h
  int 10h
  push 0A000h
  pop es
  mov byte [es:320*10], 12
  mov dx, 3D4h
  mov ax, 500Dh              ; start address 80 (doubleword addressing: x4 = 320 bytes, one line down)
  out dx, ax
${WAIT}`);
    const f = m.renderFrame(true);
    assert.equal(f.pixels[320 * 9], 12, 'line 10 of memory shows on line 9');
  });

  it('loads glyphs by writing to plane 2 in text mode (the direct way)', () => {
    const { m: before } = run(`org 100h\n${WAIT}`);
    const { m } = run(`org 100h
  mov dx, 3C4h
  mov ax, 0402h              ; plane 2
  out dx, ax
  mov ax, 0704h              ; sequential, no odd/even
  out dx, ax
  mov dx, 3CEh
  mov ax, 0204h              ; read plane 2
  out dx, ax
  mov ax, 0005h
  out dx, ax
  mov ax, 0406h              ; A0000, 64 KB
  out dx, ax
  push 0A000h
  pop es
  mov di, 'A' * 32
  mov al, 0FFh
  mov cx, 16
  rep stosb
  mov dx, 3C4h               ; back to text mode access
  mov ax, 0302h
  out dx, ax
  mov ax, 0304h
  out dx, ax
  mov dx, 3CEh
  mov ax, 0004h
  out dx, ax
  mov ax, 1005h
  out dx, ax
  mov ax, 0E06h
  out dx, ax
${WAIT}`);
    assert.deepEqual([...m.fontRam.subarray(0x41 * 32, 0x41 * 32 + 16)], Array(16).fill(0xff));
    assert.ok(m.fontVersion > before.fontVersion, 'the UI fetches the fonts again');
    assert.equal(m.mem[0xa0000 + 0x41 * 32], 0, 'not plain memory');
  });

  it('copies overlapping words with rep movsw element by element (the fast path keeps x86 order)', () => {
    const { m, r } = run(`org 100h
  mov si, buf
  lea di, [si+1]
  mov cx, 2
  cld
  rep movsw
${WAIT}
buf db 1, 2, 3, 4, 5`);
    const b = m.loadBase - 0x100 + r.symbols.get('buf').v;
    assert.deepEqual([...m.mem.subarray(b, b + 5)], [1, 1, 2, 2, 4]);
  });

  it('sets the text cursor shape and hides it with INT 10h AH=01h', () => {
    const { m } = run(`org 100h
  mov ah, 1
  mov cx, 2000h
  int 10h
${WAIT}`);
    assert.ok(m.cursorShape & 0x2000);
    const { m: m2 } = run(`org 100h
  mov ah, 1
  mov cx, 000Fh              ; a block cursor
  int 10h
  mov ah, 3
  int 10h
  mov [shape], cx
${WAIT}
shape dw 0`);
    assert.equal(m2.cursorShape, 0x000f);
  });
});

describe('the debugger edits planar video memory', () => {
  // the edit went to the plain memory under A0000h only: the planes, and so the picture, didn't change
  const REGS = [['seq', 5], ['gc', 9], ['crtc', 25], ['attr', 21]];
  const regs = (m) => REGS.map(([g, n]) => Array.from({ length: n }, (_, i) => m.vgaReg(g, i)));
  const setMode = (n) => `org 100h\n  mov ax, ${n}h\n  int 10h\n`;
  // a VGA state that would change what a CPU write does: map mask plane 1, write mode 2, bit mask 0Fh
  const STATE = `  mov dx, 3C4h
  mov ax, 0202h
  out dx, ax
  mov dx, 3CEh
  mov ax, 0205h
  out dx, ax
  mov ax, 0F08h
  out dx, ax
`;
  for (const [name, setup, at] of [
    ['mode 0Dh', setMode('0D'), (f) => Array.from({ length: 8 }, (_, x) => pixel(f, 16 + x, 1))],
    ['mode 12h', setMode('12'), (f) => Array.from({ length: 8 }, (_, x) => pixel(f, 336 + x, 0))],
    ['mode X', MODEX, (f) => Array.from({ length: 4 }, (_, x) => pixel(f, 168 + x, 0))]]) {
    for (const linear of [false, true]) {
      it(`${name}: all four planes get the byte${linear ? ' (a linear address)' : ''}, the VGA's registers stay`, () => {
        const { m } = run(setup + STATE + WAIT);
        const before = regs(m);
        m.edit({ poke: { lin: 0xa002a, bytes: [0xa5], linear } });
        assert.deepEqual([0, 1, 2, 3].map((p) => m.vgaPlane(p)[42]), [0xa5, 0xa5, 0xa5, 0xa5], 'the planes');
        assert.equal(m.mem[0xa002a], 0xa5, 'the memory view shows it');
        assert.deepEqual(at(m.renderFrame(true)), name === 'mode X' ? [0xa5, 0xa5, 0xa5, 0xa5] : [15, 0, 15, 0, 0, 15, 0, 15], 'the picture');
        assert.deepEqual(regs(m), before);
      });
    }
  }

  it('leaves the planes alone outside the window and in mode 13h (plain memory)', () => {
    const { m } = run(MODEX + WAIT);
    const before = [0, 1, 2, 3].map((p) => m.vgaPlane(p)[42]);
    m.edit({ poke: { lin: 0x9002a, bytes: [0xa5] } });
    assert.equal(m.mem[0x9002a], 0xa5);
    assert.deepEqual([0, 1, 2, 3].map((p) => m.vgaPlane(p)[42]), before);
    const { m: m13 } = run(setMode('13') + WAIT);
    const planes = [0, 1, 2, 3].map((p) => m13.vgaPlane(p)[42]);
    m13.edit({ poke: { lin: 0xa002a, bytes: [0xa5] } });
    assert.equal(pixel(m13.renderFrame(true), 42, 0), 0xa5);
    assert.deepEqual([0, 1, 2, 3].map((p) => m13.vgaPlane(p)[42]), planes);
  });
});
