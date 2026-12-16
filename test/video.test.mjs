// Fonts and text output: the VGA ROM fonts, INT 10h AH=11h, text in mode 13h, and the pixel-exact text renderer.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from './helpers.mjs';
import { TextRenderer, TEXT_W, TEXT_H, fontBlocks, textPalette } from '../js/screen.js';

const font = (n) => readFileSync(new URL(`../core/third_party/vga-fonts/8X${n}.BIN`, import.meta.url));
const F8 = font(8), F14 = font(14), F16 = font(16);
const glyph = (f, h, ch) => [...f.subarray(ch * h, ch * h + h)];

/** The 8x8 cell at (col, row) of the mode 13h screen as bit patterns (pixel = colour), plus the colours used. */
function cell13(m, col, row, h = 8) {
  const bits = [], colours = new Set();
  for (let y = 0; y < h; y++) {
    let b = 0;
    for (let x = 0; x < 8; x++) {
      const c = m.mem[0xa0000 + (row * h + y) * 320 + col * 8 + x];
      if (c) { b |= 0x80 >> x; colours.add(c); }
    }
    bits.push(b);
  }
  return { bits, colours: [...colours] };
}

const MODE13 = 'org 100h\n  mov ax, 13h\n  int 10h\n';
const WAIT = '  xor ax, ax\n  int 16h\n'; // keeps the program alive, so the state can be inspected

describe('VGA fonts', () => {
  it('has the IBM VGA ROM fonts in the video BIOS (and the first half of 8x8 at F000:FA6E)', () => {
    const { m } = run(`org 100h\n${WAIT}`);
    assert.deepEqual([...m.mem.subarray(0xc0100, 0xc0100 + 4096)], [...F16]);
    assert.deepEqual([...m.mem.subarray(0xc1100, 0xc1100 + 3584)], [...F14]);
    assert.deepEqual([...m.mem.subarray(0xc1f00, 0xc1f00 + 2048)], [...F8]);
    assert.deepEqual([...m.mem.subarray(0xffa6e, 0xffa6e + 1024)], [...F8.subarray(0, 1024)]);
    const vec = (n) => (m.mem[n * 4 + 2] | (m.mem[n * 4 + 3] << 8)) * 16 + (m.mem[n * 4] | (m.mem[n * 4 + 1] << 8));
    assert.equal(vec(0x43), 0xc1f00, 'INT 43h -> 8x8');
    assert.equal(vec(0x1f), 0xc2300, 'INT 1Fh -> 8x8 characters 128-255');
  });

  it('returns font pointers, height and rows from AX=1130h', () => {
    const { m, r } = run(`org 100h
  mov ax, 1130h
  mov bh, 6
  int 10h
  mov [res], bp
  mov [res+2], es
  mov [res+4], cx
  mov byte [res+6], dl
${WAIT}
res dw 0, 0, 0, 0`);
    const b = m.loadBase - 0x100 + r.symbols.get('res').v, w = (i) => m.mem[b + i * 2] | (m.mem[b + i * 2 + 1] << 8);
    assert.equal(w(0), 0x0100, 'BP');
    assert.equal(w(1), 0xc000, 'ES');
    assert.equal(w(2), 16, 'CX = scan lines per character');
    assert.equal(w(3), 24, 'DL = rows - 1');
  });

  it('starts text mode with the 8x16 font in block 0 of the character generator RAM', () => {
    const { m } = run(`org 100h\n${WAIT}`);
    assert.deepEqual([...m.fontRam.subarray(0x41 * 32, 0x41 * 32 + 16)], glyph(F16, 16, 0x41));
    assert.equal(m.textRows, 25);
    assert.equal(m.charHeight, 16);
  });

  it('loads a user-defined glyph with AX=1100h without changing the geometry', () => {
    const { m: before } = run(`org 100h\n${WAIT}`);
    const { m } = run(`org 100h
  mov ax, 1100h
  mov bp, smiley
  mov cx, 1
  mov dx, 'A'
  mov bx, 1000h      ; BH = 16 bytes per character, BL = block 0
  int 10h
${WAIT}
smiley db 0,0,7Eh,81h,0A5h,81h,81h,0BDh,99h,81h,81h,7Eh,0,0,0,0`);
    assert.deepEqual([...m.fontRam.subarray(0x41 * 32, 0x41 * 32 + 16)], [0, 0, 0x7e, 0x81, 0xa5, 0x81, 0x81, 0xbd, 0x99, 0x81, 0x81, 0x7e, 0, 0, 0, 0]);
    assert.deepEqual([...m.fontRam.subarray(0x42 * 32, 0x42 * 32 + 16)], glyph(F16, 16, 0x42), 'B is unchanged');
    assert.equal(m.textRows, 25);
    assert.ok(m.fontVersion > before.fontVersion, 'the font version changes, so the UI gets the new font RAM');
  });

  it('switches to 80x50 with AX=1112h and scrolls at row 50', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `L${i}`);
    const { m } = run(`org 100h
  mov ax, 1112h
  xor bl, bl
  int 10h
  mov si, text
.next:
  lodsb
  test al, al
  jz .done
  mov ah, 0Eh
  int 10h
  jmp .next
.done:
${WAIT}
text db ${lines.map((l) => `'${l}', 13, 10`).join(', ')}, 0`);
    assert.equal(m.textRows, 50);
    assert.equal(m.charHeight, 8);
    assert.equal(m.mem[0x484], 49);
    assert.deepEqual([...m.fontRam.subarray(0x41 * 32, 0x41 * 32 + 8)], glyph(F8, 8, 0x41));
    const rowText = (r) => String.fromCharCode(...Array.from({ length: 3 }, (_, i) => m.mem[0xb8000 + (r * 80 + i) * 2])).trim();
    assert.equal(rowText(48), 'L59', 'the last line is on row 48, the cursor on row 49');
    assert.equal(rowText(0), 'L11');
    assert.equal(m.cursorY, 49);
  });

  it('switches to 80x28 with the 8x14 font (AX=1111h) and back to 80x25 on a mode set', () => {
    const { m } = run(`org 100h
  mov ax, 1111h
  xor bl, bl
  int 10h
${WAIT}`);
    assert.equal(m.textRows, 28);
    assert.equal(m.charHeight, 14);
    const { m: m2 } = run(`org 100h
  mov ax, 1112h
  xor bl, bl
  int 10h
  mov ax, 3
  int 10h
${WAIT}`);
    assert.equal(m2.textRows, 25);
    assert.equal(m2.charHeight, 16);
  });

  it('selects font blocks with AX=1103h (512 characters)', () => {
    const { m } = run(`org 100h
  mov ax, 1102h
  mov bl, 1
  int 10h
  mov ax, 1103h
  mov bl, 4          ; attribute bit 3 = 1 -> block 1, bit 3 = 0 -> block 0
  int 10h
${WAIT}`);
    assert.equal(m.charMapSel, 4);
    assert.deepEqual(fontBlocks(4), { a: 1, b: 0 });
    assert.deepEqual([...m.fontRam.subarray(0x4000 + 0x41 * 32, 0x4000 + 0x41 * 32 + 8)], glyph(F8, 8, 0x41), 'block 1 is at 4000h of plane 2');
  });
});

describe('text in mode 13h', () => {
  it('draws INT 10h teletype output with the 8x8 font in colour BL', () => {
    const { m } = run(`${MODE13}  mov ax, 0E41h
  mov bl, 15
  int 10h
  mov ax, 0E42h
  mov bl, 40
  int 10h
${WAIT}`);
    assert.deepEqual(cell13(m, 0, 0), { bits: glyph(F8, 8, 0x41), colours: [15] });
    assert.deepEqual(cell13(m, 1, 0), { bits: glyph(F8, 8, 0x42), colours: [40] });
    assert.equal(m.cursorX, 2);
    assert.equal(m.mem[0xb8000], 0x20, 'nothing is written to the (invisible) text buffer');
  });

  it('draws INT 21h output (AH=09h) in colour 7, wraps at 40 columns', () => {
    const { m } = run(`${MODE13}  mov ah, 9
  mov dx, msg
  int 21h
${WAIT}
msg db '${'x'.repeat(40)}Hi$'`);
    assert.deepEqual(cell13(m, 39, 0), { bits: glyph(F8, 8, 0x78), colours: [7] });
    assert.deepEqual(cell13(m, 0, 1), { bits: glyph(F8, 8, 0x48), colours: [7] });
    assert.deepEqual(cell13(m, 1, 1).bits, glyph(F8, 8, 0x69));
    assert.equal(m.output, 'x'.repeat(40) + 'Hi');
  });

  it('scrolls the graphics screen up 8 lines at the bottom', () => {
    const lines = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
    const { m } = run(`${MODE13}  mov ah, 9
  mov dx, msg
  int 21h
${WAIT}
msg db ${lines.map((l) => `'${l}', 13, 10`).join(', ')}, '$'`);
    // 26 lines + the final newline: rows 0..23 hold C..Z, row 24 is the (empty) cursor line
    assert.deepEqual(cell13(m, 0, 0).bits, glyph(F8, 8, 0x43));
    assert.deepEqual(cell13(m, 0, 23).bits, glyph(F8, 8, 0x5a));
    assert.deepEqual(cell13(m, 0, 24).bits, [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(m.cursorY, 24);
  });

  it('writes a character CX times with AH=09h without moving the cursor, and reads it back with AH=08h', () => {
    const { m, r } = run(`${MODE13}  mov ah, 2
  xor bh, bh
  mov dx, 0326h      ; row 3, column 38
  int 10h
  mov ax, 0923h
  mov bx, 12
  mov cx, 3
  int 10h
  mov ah, 8
  int 10h
  mov [got], al
${WAIT}
got db 0`);
    for (const [c, r] of [[38, 3], [39, 3], [0, 4]]) assert.deepEqual(cell13(m, c, r), { bits: glyph(F8, 8, 0x23), colours: [12] });
    assert.equal(m.cursorX, 38);
    assert.equal(m.mem[m.loadBase - 0x100 + r.symbols.get('got').v], 0x23, 'AH=08h recognises the glyph');
  });

  it('reports 40 columns via AH=0Fh and supports AH=13h write string', () => {
    const { m, r } = run(`${MODE13}  mov ah, 0Fh
  int 10h
  mov [cols], ah
  mov ax, 1301h
  mov bx, 9
  mov cx, 2
  mov dx, 0A05h
  push cs
  pop es
  mov bp, s
  int 10h
${WAIT}
cols db 0
s db 'OK'`);
    assert.deepEqual(cell13(m, 5, 10), { bits: glyph(F8, 8, 0x4f), colours: [9] });
    assert.deepEqual(cell13(m, 6, 10).bits, glyph(F8, 8, 0x4b));
    assert.equal(m.mem[m.loadBase - 0x100 + r.symbols.get('cols').v], 40);
  });

  it('draws with a user font set via INT 10h AX=1121h (INT 43h)', () => {
    const { m } = run(`${MODE13}  mov ax, 1121h
  push cs
  pop es
  mov bp, myfont - 65 * 8   ; the table starts at character 0; only 'A' is used
  mov cx, 8
  mov bl, 2
  int 10h
  mov ax, 0E41h
  mov bl, 3
  int 10h
${WAIT}
myfont db 0FFh, 81h, 81h, 81h, 81h, 81h, 81h, 0FFh`);
    assert.deepEqual(cell13(m, 0, 0), { bits: [0xff, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0xff], colours: [3] });
  });

  it('uses the 8x16 font for 12 rows after AX=1124h', () => {
    const { m } = run(`${MODE13}  mov ax, 1124h
  mov bl, 0
  mov dl, 12
  int 10h
  mov ax, 0E51h
  mov bl, 1
  int 10h
${WAIT}`);
    assert.deepEqual(cell13(m, 0, 0, 16).bits, glyph(F16, 16, 0x51));
    assert.equal(m.mem[0x484], 11);
  });
});

describe('text renderer', () => {
  const img = () => ({ data: new Uint8ClampedArray(TEXT_W * TEXT_H * 4) });
  /** Pixel rows of a 9x(h) cell as strings ('#' = not black). */
  function cellPixels(im, col, row, h = 16) {
    const d = new Uint32Array(im.data.buffer);
    const out = [];
    for (let y = 0; y < h; y++) {
      let s = '';
      for (let x = 0; x < 9; x++) s += d[(row * h + y) * TEXT_W + col * 9 + x] === 0xff000000 ? '.' : '#';
      out.push(s);
    }
    return out;
  }
  const state = (m, extra = {}) => ({ mem: m.mem, pal: m.pal, fontRam: m.fontRam, rows: m.textRows, charHeight: m.charHeight,
    charMapSel: m.charMapSel, cursorX: 79, cursorY: 24, cursorOn: 0, fontVersion: m.fontVersion, paletteVersion: m.paletteVersion, ...extra });

  it('shows the 16 standard text colours (the DAC holds the EGA palette in text mode, like a VGA BIOS)', () => {
    // brown (6) used to come out grey and 8-15 pastel: the text colours were looked up in the 256-colour default palette
    const rgb = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff].map((c) => c.toString(16).padStart(2, '0')).join('');
    const want = ['000000', '0000aa', '00aa00', '00aaaa', 'aa0000', 'aa00aa', 'aa5500', 'aaaaaa',
      '555555', '5555ff', '55ff55', '55ffff', 'ff5555', 'ff55ff', 'ffff55', 'ffffff'];
    const { m } = run(`org 100h\n  mov ax, 13h\n  int 10h\n  mov ax, 3\n  int 10h\n${WAIT}`);
    assert.deepEqual(textPalette(m.pal).map(rgb), want, 'after a mode set');
    const { m: fresh } = run(`org 100h\n${WAIT}`);
    assert.deepEqual(textPalette(fresh.pal).map(rgb), want, 'at start');
    const { m: g } = run(`${MODE13}${WAIT}`);
    assert.deepEqual([...g.pal.subarray(20 * 3, 20 * 3 + 3)], [14, 14, 14], 'mode 13h keeps the 256-colour default palette');
  });

  it('draws text the way the CRTC fetches it: a virtual width, a split screen at the line compare, pixel panning (9-dot: 8 = none)', () => {
    // 82 characters per row, start at row 1 (164 bytes); line compare 15: from scan line 16 on, rows start at 0
    const mem = new Uint8Array(0x100000), font = new Uint8Array(0x10000);
    font.fill(0xff, 0xdb * 32, 0xdb * 32 + 16); // a full block
    const put = (row, col, at) => { const a = 0xb8000 + row * 164 + col * 2; mem[a] = 0xdb; mem[a + 1] = at; };
    put(0, 0, 0x01); put(1, 0, 0x04); put(1, 1, 0x02);
    const video = { cols: 80, cell: 9, blink: false, mono: false, base: 0xb8000, start: 164, underline: 31, attrDac: [0, 1, 2, 3, 4, 5, 20, 7, 56, 57, 58, 59, 60, 61, 62, 63],
      stride: 164, lineCompare: 15, presetRow: 0, pan: 8, panSplit: true, scanLines: 16, doubleScan: false, lines: 400 };
    const pal = new Uint8Array(768); pal.set([0, 0, 42], 3); pal.set([0, 42, 0], 6); pal.set([42, 0, 0], 12);
    const im = { width: 720, height: 400, data: new Uint8ClampedArray(720 * 400 * 4) };
    const r = new TextRenderer();
    const st = { mem, pal, fontRam: font, rows: 25, charHeight: 16, charMapSel: 0, cursorX: 0, cursorY: 0, cursorOn: 0, fontVersion: 0, paletteVersion: 0, video };
    assert.equal(r.render(im, st), true);
    const px = (x, y) => new Uint32Array(im.data.buffer)[y * 720 + x] & 0xffffff;
    assert.equal(px(0, 0), 0x0000aa, 'top: row 1 (red, colour 4)');
    assert.equal(px(9, 0), 0x00aa00, 'its second cell (green)');
    assert.equal(px(0, 16), 0xaa0000, 'after the split: row 0 from address 0 (blue)');
    video.pan = 2; // 9-dot cells: 3 pixels (8 = none)
    r.render(im, st);
    assert.equal(px(5, 0), 0x0000aa, 'panned 3 pixels: x 5 is still the first cell');
    assert.equal(px(6, 0), 0x00aa00, 'x 6 is the second cell');
    assert.equal(px(0, 16), 0xaa0000, 'the split screen pans too (attribute mode bit 5 off)');
  });

  it('draws 9-dot cells from the font RAM, repeating column 8 only for C0h-DFh', () => {
    const { m } = run(`org 100h
  push 0B800h
  pop es
  mov word [es:0], 0741h   ; 'A' grey on black
  mov word [es:2], 07C4h   ; horizontal line
${WAIT}`);
    const im = img();
    assert.equal(new TextRenderer().render(im, state(m)), true);
    const a = cellPixels(im, 0, 0), line = cellPixels(im, 1, 0);
    assert.deepEqual(a.map((r) => r.slice(0, 8)), glyph(F16, 16, 0x41).map((b) => [...Array(8)].map((_, x) => (b & (0x80 >> x) ? '#' : '.')).join('')));
    assert.ok(a.every((r) => r[8] === '.'), "'A' has a blank 9th column");
    assert.equal(line[7], '#########', 'the line continues through the 9th column');
  });

  it('redraws when the program changes a glyph', () => {
    const { m: plain } = run(`org 100h
  push 0B800h
  pop es
  mov word [es:0], 0741h
${WAIT}`);
    const { m } = run(`org 100h
  push 0B800h
  pop es
  mov word [es:0], 0741h
  push cs
  pop es
  mov ax, 1100h
  mov bp, solid
  mov cx, 1
  mov dx, 'A'
  mov bx, 1000h
  int 10h
${WAIT}
solid db 16 dup (0FFh)`);
    const im = img(), r = new TextRenderer();
    r.render(im, state(plain));
    assert.notDeepEqual(cellPixels(im, 0, 0).map((l) => l.slice(0, 8)), Array(16).fill('########'));
    assert.equal(r.render(im, state(m)), true, 'same text, new font: redrawn');
    assert.deepEqual(cellPixels(im, 0, 0).map((l) => l.slice(0, 8)), Array(16).fill('########'));
  });

  it('renders 50 rows with the 8x8 font', () => {
    const { m } = run(`org 100h
  mov ax, 1112h
  xor bl, bl
  int 10h
  push 0B800h
  pop es
  mov word [es:49*160], 0741h
${WAIT}`);
    const im = img();
    new TextRenderer().render(im, state(m, { cursorY: 0 }));
    assert.deepEqual(cellPixels(im, 0, 49, 8).map((r) => r.slice(0, 8)), glyph(F8, 8, 0x41).map((b) => [...Array(8)].map((_, x) => (b & (0x80 >> x) ? '#' : '.')).join('')));
  });

  it('skips unchanged cells', () => {
    const { m } = run(`org 100h\n${WAIT}`);
    const r = new TextRenderer(), im = img();
    assert.equal(r.render(im, state(m)), true);
    assert.equal(r.render(im, state(m)), false);
  });
});

describe('VGA detection (video BIOS)', () => {
  const sym = (m, r, name, n = 1) => {
    const a = (m.loadSeg << 4) + r.symbols.get(name).v;
    return n === 1 ? m.mem[a] : n === 2 ? m.mem[a] | (m.mem[a + 1] << 8) : [...m.mem.subarray(a, a + n)];
  };

  it('answers AX=1A00h (display combination: VGA, colour) and AH=12h BL=10h (EGA information)', () => {
    // YO! (Future Crew) asks 1A00h and refused to run ("requires an IBM VGA"); the QuickBASIC runtime asks 12h/10h
    const { m, r } = run(`org 100h
  mov ax, 1A00h
  int 10h
  mov [dcc_al], al
  mov [dcc_bx], bx
  mov ah, 12h
  mov bx, 0FF10h
  int 10h
  mov [ega_bx], bx
  mov [ega_cx], cx
${WAIT}dcc_al db 0
dcc_bx dw 0
ega_bx dw 0
ega_cx dw 0`);
    assert.equal(sym(m, r, 'dcc_al'), 0x1a, 'function supported');
    assert.equal(sym(m, r, 'dcc_bx', 2), 0x0008, 'active: VGA colour, alternate: none');
    assert.equal(sym(m, r, 'ega_bx', 2), 0x0003, 'colour, 256 KB');
    assert.equal(sym(m, r, 'ega_cx', 2) & 0xff, 0x09, 'switches');
  });

  it('fills the AH=1Bh state table and points to the static functionality table in the ROM', () => {
    const { m, r } = run(`org 100h
  mov ax, 13h
  int 10h
  push cs
  pop es
  mov di, buf
  mov ax, 1B00h
  xor bx, bx
  int 10h
  mov [res], al
${WAIT}res db 0
buf db 64 dup (0FFh)`);
    assert.equal(sym(m, r, 'res'), 0x1b);
    const t = sym(m, r, 'buf', 64);
    const ptr = ((t[2] | (t[3] << 8)) << 4) + (t[0] | (t[1] << 8));
    assert.deepEqual([...m.mem.subarray(ptr, ptr + 3)], [0xff, 0xe0, 0x0f], 'modes 00h-07h, 0Dh-13h');
    assert.equal(t[4], 0x13, 'mode');
    assert.equal(t[5] | (t[6] << 8), 40, 'columns');
    assert.equal(t[0x22], 25, 'rows');
    assert.equal(t[0x25], 0x08, 'display combination');
    assert.equal(t[0x27] | (t[0x28] << 8), 256, 'colours');
    assert.equal(t[0x31], 3, '256 KB');
    assert.equal(t[63], 0, 'the rest is cleared');
  });

  it('has a video BIOS ROM signature and an "IBM VGA" name at C000h, and the VGA bytes in the BIOS data area', () => {
    const { m } = run(`org 100h\n${WAIT}`);
    assert.deepEqual([...m.mem.subarray(0xc0000, 0xc0003)], [0x55, 0xaa, 0x40]);
    assert.ok(Buffer.from(m.mem.subarray(0xc0000, 0xc0100)).toString('latin1').includes('IBM VGA'));
    assert.equal(m.mem[0x489] & 1, 1, 'VGA active');
    assert.equal(m.mem[0x487] & 0x60, 0x60, '256 KB');
  });
});
