// screen.js - draws the VGA text mode pixel-exact from the emulated character generator RAM (the BIOS fonts or
// whatever the program loaded with INT 10h AH=11h). 9-dot character cells, 720x400 like a real VGA: the 9th column is
// blank, except for the line-drawing characters C0h-DFh, which repeat their 8th column so boxes join up.

export const TEXT_W = 720, TEXT_H = 400;
// font block n in plane 2, as on a real VGA (blocks 4-7 sit between 0-3)
export const FONT_BLOCK = [0x0000, 0x4000, 0x8000, 0xc000, 0x2000, 0x6000, 0xa000, 0xe000];

// attribute colour -> DAC entry (the default EGA palette registers of the attribute controller)
const ATTR_DAC = [0, 1, 2, 3, 4, 5, 20, 7, 56, 57, 58, 59, 60, 61, 62, 63];

/** Character map select (sequencer register 3): the font block for attribute bit 3 = 1 (map A) and = 0 (map B). */
export function fontBlocks(sel) {
  const a = ((sel >> 2) & 3) | ((sel >> 3) & 4);
  const b = (sel & 3) | ((sel >> 2) & 4);
  return { a, b };
}

/** RGBA (as one little-endian uint32) of the 16 text colours, from the 6-bit DAC palette. */
export function textPalette(pal) {
  const e = (v) => (v << 2) | (v >> 4);
  return ATTR_DAC.map((k) => (255 << 24) | (e(pal[k * 3 + 2]) << 16) | (e(pal[k * 3 + 1]) << 8) | e(pal[k * 3]));
}

/**
 * The mouse driver's graphics cursor on a 256-colour picture: 16 x 16, AND mask then XOR mask (with colour 15) on the
 * colour index under it. `img` holds the picture as RGBA; `pixels` its colour indices (width x height); `pal32` the
 * RGBA colours; m: the driver state (x in 640-wide coordinates when the picture is 320 wide).
 */
export function drawGraphicsCursor(img, pixels, width, height, pal32, m) {
  const d = new Uint32Array(img.data.buffer);
  const x0 = (m.width === 640 && width === 320 ? m.x >> 1 : m.x) - m.hotX, y0 = m.y - m.hotY;
  for (let row = 0; row < 16; row++) {
    const y = y0 + row;
    if (y < 0 || y >= height) continue;
    for (let col = 0; col < 16; col++) {
      const x = x0 + col;
      if (x < 0 || x >= width) continue;
      const bit = 0x8000 >> col, p = y * width + x;
      const idx = ((m.masks[row] & bit) ? pixels[p] : 0) ^ ((m.masks[16 + row] & bit) ? 15 : 0);
      d[p] = pal32[idx];
    }
  }
}

export class TextRenderer {
  constructor() { this.cache = new Int32Array(80 * 50).fill(-1); this.state = ''; }

  /**
   * Draws the changed cells into `img` (ImageData, 720x400). `s`: { mem, pal, fontRam, rows, charHeight, charMapSel,
   * cursorX, cursorY, cursorOn, fontVersion, paletteVersion, mouse? }. mouse = { i: cell index, and, xor }: the mouse
   * cursor (the cell's character and attribute word ANDed and XORed, like the mouse driver's text cursor).
   * Returns true if anything was drawn.
   */
  render(img, s) {
    const d = new Uint32Array(img.data.buffer);
    const h = Math.min(32, Math.max(1, s.charHeight | 0)), rows = Math.min(50, Math.max(1, s.rows | 0));
    const state = `${s.fontVersion}/${s.paletteVersion}/${h}/${rows}/${s.charMapSel}/${s.cursorShape}`;
    const cache = this.cache;
    if (state !== this.state) {
      // geometry, font or palette changed: redraw everything (and clear below the last row)
      this.state = state; cache.fill(-1);
      d.fill(0xff000000);
    }
    const colours = textPalette(s.pal);
    const { a: mapA, b: mapB } = fontBlocks(s.charMapSel);
    const font = s.fontRam, m = s.mem;
    // the cursor's scan lines (CRTC 0Ah/0Bh; bit 5 of 0Ah hides it)
    const shape = s.cursorShape ?? ((h - (h > 8 ? 3 : 2)) << 8 | (h - (h > 8 ? 2 : 1)));
    const curOff = (shape >> 8) & 0x20, curTop = (shape >> 8) & 0x1f, curEnd = shape & 0x1f;
    let drawn = false;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < 80; col++) {
        const i = row * 80 + col;
        let ch = m[0xb8000 + i * 2], at = m[0xb8000 + i * 2 + 1];
        if (s.mouse && s.mouse.i === i) { const w = (((at << 8) | ch) & s.mouse.and) ^ s.mouse.xor; ch = w & 0xff; at = (w >> 8) & 0xff; }
        const cur = s.cursorOn && !curOff && col === s.cursorX && row === s.cursorY ? 1 : 0;
        const key = ch | (at << 8) | (cur << 16);
        if (cache[i] === key) continue;
        cache[i] = key; drawn = true;
        const fg = colours[at & 15], bg = colours[(at >> 4) & 7];
        const glyph = FONT_BLOCK[(at & 8) ? mapA : mapB] + ch * 32;
        const line9 = ch >= 0xc0 && ch <= 0xdf;
        let p = row * h * TEXT_W + col * 9;
        for (let y = 0; y < h; y++, p += TEXT_W) {
          const bits = cur && y >= curTop && y <= curEnd ? 0xff : font[glyph + y];
          for (let x = 0; x < 8; x++) d[p + x] = bits & (0x80 >> x) ? fg : bg;
          d[p + 8] = line9 && (bits & 1) ? fg : bg;
        }
      }
    }
    return drawn;
  }
}
