// The video modes (round 6): text 00h-03h and 07h, CGA 04h-06h, EGA/VGA 0Dh-12h, 13h: setting them (INT 10h AH=00h),
// the BIOS drawing in them (pixels, characters, scrolling, the CGA palette, pages) and the rendered picture.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './helpers.mjs';

const WAIT = '  xor ax, ax\n  int 16h\n'; // keeps the program alive, so the state can be inspected
const mode = (n) => `org 100h\n  mov ax, 0${n}h\n  int 10h\n`;

/** RGB (6 bits each) of the EGA colour with index i (bits 5 r, 4 g, 3 b at a third, 2 R, 1 G, 0 B at two thirds). */
const ega = (i) => [((i >> 2) & 1) * 42 + ((i >> 5) & 1) * 21, ((i >> 1) & 1) * 42 + ((i >> 4) & 1) * 21, (i & 1) * 42 + ((i >> 3) & 1) * 21];
/** The rendered picture: size, a pixel's colour number, and that colour's RGB. */
function picture(m) {
  const f = m.renderFrame(true);
  const at = (x, y) => f.pixels[y * f.width + x];
  return { w: f.width, h: f.height, at, rgb: (x, y) => [...f.pal.subarray(at(x, y) * 3, at(x, y) * 3 + 3)] };
}

describe('video modes: geometry', () => {
  for (const [n, w, h, cols, rows] of [[4, 320, 200, 40, 25], [6, 640, 200, 80, 25], [0x0d, 320, 200, 40, 25], [0x0e, 640, 200, 80, 25],
    [0x10, 640, 350, 80, 25], [0x11, 640, 480, 80, 30], [0x12, 640, 480, 80, 30], [0x13, 320, 200, 40, 25]]) {
    it(`mode ${n.toString(16).padStart(2, '0')}h: ${w}×${h}, ${cols}×${rows} characters`, () => {
      const { m } = run(mode(n.toString(16)) + WAIT);
      assert.equal(m.mode, n);
      assert.equal(m.video.graphics, true);
      const p = picture(m);
      assert.deepEqual([p.w, p.h], [w, h]);
      assert.equal(m.mem[0x449], n, 'BIOS data area: mode');
      assert.equal(m.mem[0x44a], cols, 'columns');
      assert.equal(m.mem[0x484] + 1, rows, 'rows');
    });
  }

  it('text modes: 40 columns (01h), 80 (03h), monochrome at B000h (07h)', () => {
    const { m: m1 } = run(mode('1') + WAIT);
    assert.deepEqual([m1.video.graphics, m1.video.cols, m1.video.base, m1.mem[0x44a]], [false, 40, 0xb8000, 40]);
    const { m: m7 } = run(`${mode('7')}  mov ah, 0Eh\n  mov al, 'M'\n  int 10h\n${WAIT}`);
    assert.deepEqual([m7.video.graphics, m7.video.cols, m7.video.base, m7.video.mono], [false, 80, 0xb0000, true]);
    assert.equal(m7.mem[0xb0000], 'M'.charCodeAt(0), 'the BIOS writes to B000:0000');
    assert.equal(m7.mem[0x463] | (m7.mem[0x464] << 8), 0x3b4, 'CRTC at 3B4h');
    assert.equal((m7.mem[0x410] >> 4) & 3, 3, 'equipment: monochrome');
  });

  it('ignores a mode the VGA doesn\'t have', () => {
    const { m } = run(`${mode('13')}  mov ax, 14h\n  int 10h\n${WAIT}`);
    assert.equal(m.mode, 0x13);
  });
});

describe('video modes: pixels', () => {
  it('CGA 04h: 2 bits per pixel, odd lines at B800:2000, the palette through the attribute controller', () => {
    const { m } = run(`${mode('4')}  mov ax, 0B800h
  mov es, ax
  mov byte [es:0], 0E4h      ; pixels 0-3 of line 0: 3 2 1 0
  mov byte [es:2000h], 40h   ; pixel 0 of line 1: 1
  mov ax, 0C02h              ; BIOS: pixel (10, 5) colour 2
  mov cx, 10
  mov dx, 5
  int 10h
  mov ah, 0Dh
  int 10h
  mov [got], al
${WAIT}got db 0`);
    const p = picture(m);
    assert.deepEqual([p.at(0, 0), p.at(1, 0), p.at(2, 0), p.at(3, 0), p.at(0, 1)], [3, 2, 1, 0, 1]);
    assert.equal(p.at(10, 5), 2);
    assert.deepEqual(p.rgb(0, 0), [63, 63, 63], 'colour 3 of palette 1 (bright): white, from the CGA colours');
    assert.deepEqual([p.rgb(1, 0), p.rgb(2, 0)], [[63, 21, 63], [21, 63, 63]], 'colours 2 and 1: light magenta, light cyan');
  });

  it('CGA 06h: 1 bit per pixel, 640 wide', () => {
    const { m } = run(`${mode('6')}  mov ax, 0B800h
  mov es, ax
  mov byte [es:2000h + 80], 81h   ; line 3: pixels 0 and 7
  mov ax, 0C01h
  mov cx, 639
  mov dx, 199
  int 10h
${WAIT}`);
    const p = picture(m);
    assert.deepEqual([p.at(0, 3), p.at(1, 3), p.at(7, 3), p.at(639, 199)], [1, 0, 1, 1]);
  });

  it('EGA 0Dh / VGA 12h: 16 colours in the planes, written by the BIOS and through the map mask', () => {
    for (const n of ['0D', '12']) {
      const { m, r } = run(`${mode(n)}  mov ax, 0C09h          ; BIOS: pixel (5, 5) colour 9
  mov cx, 5
  mov dx, 5
  int 10h
  mov ah, 0Dh
  int 10h
  mov [got], al
  mov ax, 0C8Fh          ; XOR colour 15 on top: 9 ^ 15 = 6
  mov cx, 5
  int 10h
  mov dx, 3C4h
  mov ax, 0402h          ; map mask: plane 2 only
  out dx, ax
  mov ax, 0A000h
  mov es, ax
  mov byte [es:0], 0F0h  ; pixels 0-3 of line 0: colour 4
${WAIT}got db 0`);
      const p = picture(m);
      assert.equal(m.mem[(m.loadSeg << 4) + r.symbols.get('got').v], 9, `${n}: read back`);
      assert.equal(p.at(5, 5), 6, `${n}: XOR`);
      assert.deepEqual([p.at(0, 0), p.at(3, 0), p.at(4, 0)], [4, 4, 0], `${n}: plane 2`);
      assert.deepEqual(p.rgb(0, 0), ega(0x04), `${n}: red`);
    }
  });

  it('VGA 11h: 2 colours, colour 1 is white', () => {
    const { m } = run(`${mode('11')}  mov ax, 0C01h\n  mov cx, 100\n  mov dx, 400\n  int 10h\n${WAIT}`);
    const p = picture(m);
    assert.equal(p.at(100, 400), 1);
    assert.deepEqual(p.rgb(100, 400), [63, 63, 63]);
  });

  it('16-colour modes: the attribute palette (INT 10h AX=1000h) changes the picture', () => {
    const { m } = run(`${mode('12')}  mov ax, 0C03h
  xor cx, cx
  xor dx, dx
  int 10h
  mov ax, 1000h          ; attribute register 3 -> EGA colour 3Fh (white)
  mov bx, 3F03h
  int 10h
${WAIT}`);
    assert.deepEqual(picture(m).rgb(0, 0), [63, 63, 63]);
  });
});

describe('video modes: text in graphics modes', () => {
  it('mode 12h: teletype output with the 8x16 font in colour BL, read back with AH=08h, scrolling at row 30', () => {
    const { m, r } = run(`${mode('12')}  mov ax, 0E41h          ; 'A' in colour 14
  mov bx, 0Eh
  int 10h
  mov ah, 2              ; back to (0, 0)
  xor bh, bh
  xor dx, dx
  int 10h
  mov ah, 8
  int 10h
  mov [got], al
  mov cx, 30             ; 30 line feeds: the cursor passes row 29, the screen scrolls up one row
@@: mov ax, 0E0Ah
  int 10h
  loop @b
${WAIT}got db 0`);
    assert.equal(m.mem[(m.loadSeg << 4) + r.symbols.get('got').v], 'A'.charCodeAt(0));
    const p = picture(m);
    // the 'A' was in row 0: one scroll moves it off the top
    let lit = 0;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 8; x++) if (p.at(x, y)) lit++;
    assert.equal(lit, 0, 'scrolled off');
  });

  it('CGA 04h: a character in colour 3 at cell (1, 0); DOS output works too', () => {
    const { m } = run(`${mode('4')}  mov ah, 2
  xor bh, bh
  mov dx, 0001h
  int 10h
  mov ax, 0948h          ; 'H' colour 3, once
  mov bx, 3
  mov cx, 1
  int 10h
${WAIT}`);
    const p = picture(m);
    let lit = 0;
    for (let y = 0; y < 8; y++) for (let x = 8; x < 16; x++) if (p.at(x, y) === 3) lit++;
    assert.ok(lit > 10, `${lit} pixels`);
  });
});

describe('video modes: palette and pages', () => {
  it('CGA palette (AH=0Bh): BH=1 picks palette 0, BH=0 the background colour', () => {
    const { m } = run(`${mode('4')}  mov ah, 0Bh
  mov bx, 0100h          ; palette 0: green, red, brown (bright)
  int 10h
  mov ah, 0Bh
  mov bx, 0001h          ; background: blue
  int 10h
${WAIT}`);
    // (BL bit 4 of BH=0 is the intensity: off now)
    assert.deepEqual([0, 1, 2, 3].map((i) => m.vgaReg('attr', i)), [0x01, 0x02, 0x04, 0x06]);
    assert.deepEqual(picture(m).rgb(0, 0), ega(0x01), 'the background');
  });

  it('the 200-line modes show the CGA\'s 16 colours: 6 is brown, not dark yellow', () => {
    // the DAC took colour 6 from the EGA's entry 6 (dark yellow); brown is entry 14h, as in text mode and 10h/12h
    const rgbi = [0, 1, 2, 3, 4, 5, 0x14, 7, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f].map(ega);
    assert.deepEqual(rgbi[6], [42, 21, 0], 'brown: #aa5500');
    for (const n of ['0D', '0E', '10', '12']) {
      const { m } = run(`${mode(n)}  mov ax, 0C00h          ; pixel (i, 0) in colour i
  xor cx, cx
  xor dx, dx
next: int 10h
  inc ax
  inc cx
  cmp cx, 16
  jb next
${WAIT}`);
      const p = picture(m);
      assert.deepEqual(rgbi.map((_, i) => p.rgb(i, 0)), rgbi, `mode ${n}h`);
    }
    // CGA palette 0 without and with the intensity bit
    for (const [bg, want] of [['00', [0, 2, 0x04, 0x14]], ['10', [0, 0x3a, 0x3c, 0x3e]]]) {
      const { m } = run(`${mode('4')}  mov ah, 0Bh
  mov bx, 0100h
  int 10h
  mov ah, 0Bh
  mov bx, 00${bg}h
  int 10h
  mov ax, 0B800h
  mov es, ax
  mov byte [es:0], 1Bh   ; pixels 0-3: colours 0, 1, 2, 3
${WAIT}`);
      const p = picture(m);
      assert.deepEqual([0, 1, 2, 3].map((x) => p.rgb(x, 0)), want.map(ega), `mode 04h, palette 0, BL=${bg}h`);
    }
  });

  it('text pages (AH=05h): the start address, 0040:0062 and the renderer\'s start', () => {
    const { m } = run(`${mode('3')}  mov ax, 0501h\n  int 10h\n${WAIT}`);
    assert.equal(m.mem[0x462], 1);
    assert.equal(m.video.start, 0x1000);
  });

  it('the mouse driver\'s virtual screen: 640 × 480 in mode 12h, 640 × 200 in 40-column text (AX=26h)', () => {
    const { m, r } = run(`${mode('12')}  xor ax, ax
  int 33h
  mov ax, 26h
  int 33h
  mov [x12], cx
  mov [y12], dx
  mov ax, 1
  int 10h
  xor ax, ax
  int 33h
  mov ax, 26h
  int 33h
  mov [x1], cx
  mov [y1], dx
${WAIT}x12 dw 0
y12 dw 0
x1 dw 0
y1 dw 0`);
    const w = (n) => { const a = (m.loadSeg << 4) + r.symbols.get(n).v; return m.mem[a] | (m.mem[a + 1] << 8); };
    assert.deepEqual([w('x12'), w('y12')], [639, 479]);
    assert.deepEqual([w('x1'), w('y1')], [639, 199]);
  });
});

describe('text mode through the registers (YO!)', () => {
  it('loads a glyph into plane 2 through B800h with odd/even off (the font-loading way), the text stays', () => {
    const { m } = run(`${mode('3')}  mov ax, 0B800h
  mov es, ax
  mov word [es:0], 0741h     ; 'A' on the screen
  mov dx, 3C4h
  mov ax, 0402h              ; map mask: plane 2
  out dx, ax
  mov ax, 0604h              ; sequential (odd/even off)
  out dx, ax
  mov dx, 3CEh
  mov ax, 0005h              ; no odd/even
  out dx, ax
  mov ax, 0C06h              ; map B8000h, text
  out dx, ax
  mov di, 41h * 32           ; glyph 'A'
  mov cx, 16
  mov al, 0AAh
  rep stosb
  mov ax, 1005h              ; back to text: odd/even, map B8000h with chain odd/even
  out dx, ax
  mov ax, 0E06h
  out dx, ax
  mov dx, 3C4h
  mov ax, 0302h
  out dx, ax
  mov ax, 0204h
  out dx, ax
  mov word [es:2], 0742h     ; 'B' after it, through the text memory again
${WAIT}`);
    const p2 = m.vgaPlane(2);
    assert.deepEqual([...p2.subarray(0x41 * 32, 0x41 * 32 + 16)], Array(16).fill(0xaa), 'the glyph in the font RAM');
    assert.deepEqual([m.mem[0xb8000], m.mem[0xb8002]], [0x41, 0x42], 'the text memory');
  });

  it('exposes the CRTC text state: a virtual line of 82 characters, the split screen, panning, 8-line cells', () => {
    const { m } = run(`${mode('3')}  mov ax, 1112h          ; 80x50 (8x8 font)
  xor bl, bl
  int 10h
  mov dx, 3D4h
  mov ax, 2913h          ; offset 29h: 82 characters per row
  out dx, ax
  mov ax, 7F18h          ; line compare 127
  out dx, ax
  mov ax, 0F07h          ; overflow: line compare bit 8 off (like YO!)
  out dx, ax
  mov ax, 0709h          ; 8 scan lines, line compare bit 9 off
  out dx, ax
  mov dx, 3DAh
  in al, dx
  mov dx, 3C0h
  mov al, 33h            ; attribute 13h (panning), screen on
  out dx, al
  mov al, 3
  out dx, al
${WAIT}`);
    const v = m.video;
    assert.deepEqual([v.stride, v.lineCompare, v.pan, v.scanLines, v.lines], [164, 127, 3, 8, 400]);
  });
});
