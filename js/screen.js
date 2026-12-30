// screen.js - draws the VGA text modes pixel-exact from the emulated character generator RAM (the BIOS fonts or
// whatever the program loaded with INT 10h AH=11h). 400 lines like a real VGA; 80 or 40 columns of 9-dot cells
// (720 or 360 wide; 8-dot cells if the sequencer says so): the 9th column is blank, except for the line-drawing
// characters C0h-DFh, which repeat their 8th column so boxes join up. Colours go through the attribute controller.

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

/** RGBA (as one little-endian uint32) of the 16 text colours, from the 6-bit DAC palette and the attribute palette. */
export function textPalette(pal, attrDac = ATTR_DAC) {
  const e = (v) => (v << 2) | (v >> 4);
  return attrDac.map((k) => (255 << 24) | (e(pal[k * 3 + 2]) << 16) | (e(pal[k * 3 + 1]) << 8) | e(pal[k * 3]));
}
// the text mode as after a mode set to 03h (when the caller has no video state)
const TEXT_DEFAULT = { cols: 80, cell: 9, blink: true, mono: false, base: 0xb8000, start: 0, underline: 31, attrDac: ATTR_DAC };

const highColours = {}; // bits -> the RGBA colours of all 65,536 pixel values
/** Pixels without a palette (bits 15: 5:5:5, 16: 5:6:5 in a Uint16Array, 32: x:8:8:8 in a Uint32Array; red on top) as RGBA into `d` (Uint32Array). */
export function drawHighColour(d, pixels, bits) {
  if (bits === 32) {
    for (let i = 0, n = Math.min(pixels.length, d.length); i < n; i++) { const v = pixels[i]; d[i] = 0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | ((v >> 16) & 0xff); }
    return;
  }
  const t = highColours[bits] ??= Uint32Array.from({ length: 0x10000 }, (_, v) => {
    const b = v & 31, g = bits === 15 ? (v >> 5) & 31 : (v >> 5) & 63, r = (bits === 15 ? v >> 10 : v >> 11) & 31;
    const e5 = (c) => (c << 3) | (c >> 2);
    return (255 << 24) | (e5(b) << 16) | ((bits === 15 ? e5(g) : (g << 2) | (g >> 4)) << 8) | e5(r);
  });
  const n = Math.min(pixels.length, d.length);
  for (let i = 0; i < n; i++) d[i] = t[pixels[i]];
}

/**
 * The mouse driver's graphics cursor on a 256-colour picture: 16 x 16, AND mask then XOR mask (with colour 15) on the
 * colour index under it. `img` holds the picture as RGBA; `pixels` its colour indices (width x height); `pal32` the
 * RGBA colours (null: a high-colour picture, the masks work on its RGB colours); m: the driver state (x in 640-wide coordinates when the picture is 320 wide).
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
      if (!pal32) { d[p] = (((m.masks[row] & bit) ? d[p] : 0) ^ ((m.masks[16 + row] & bit) ? 0xffffff : 0)) | 0xff000000; continue; }
      const idx = ((m.masks[row] & bit) ? pixels[p] : 0) ^ ((m.masks[16 + row] & bit) ? 15 : 0);
      d[p] = pal32[idx];
    }
  }
}

/** Pixel panning (attribute register 13h) in pixels: 9-dot cells shift 0 for 8, 1-8 for 0-7; 8-dot cells 0-7. */
const panShift = (p, cw) => (cw === 9 ? (p >= 8 ? 0 : p + 1) : p & 7);

export class TextRenderer {
  constructor() { this.cache = new Int32Array(160 * 64).fill(-1); this.state = ''; }

  /**
   * Draws the changed cells into `img` (ImageData, columns × cell width by 400). `s`: { mem, pal, fontRam, rows,
   * charHeight, charMapSel, cursorX, cursorY, cursorOn, blinkOn, fontVersion, paletteVersion, video?, mouse? }.
   * video: Machine.video (columns, cell width, blinking, monochrome underline, base + start, the colours); mode 03h
   * if missing. mouse = { i: cell index, and, xor }: the mouse cursor (the cell's character and attribute word ANDed
   * and XORed, like the mouse driver's text cursor). Returns true if anything was drawn.
   */
  render(img, s) {
    const d = new Uint32Array(img.data.buffer);
    const v = s.video || TEXT_DEFAULT;
    const cols = Math.min(160, Math.max(1, v.cols | 0)), cw = v.cell === 8 ? 8 : 9, W = img.width || cols * cw;
    if (v.stride !== undefined && this.tweaked(v, cols, s, cw)) return this.renderScan(img, s, v, cols, cw, W);
    const h = Math.min(32, Math.max(1, s.charHeight | 0)), rows = Math.min(64, Math.max(1, s.rows | 0));
    const state = `${s.fontVersion}/${s.paletteVersion}/${h}/${rows}/${s.charMapSel}/${s.cursorShape}/${cols}/${cw}/${v.blink}/${v.mono}/${v.underline}/${v.attrDac}`;
    const cache = this.cache;
    if (state !== this.state) {
      // geometry, font or palette changed: redraw everything (and clear below the last row)
      this.state = state; cache.fill(-1);
      d.fill(0xff000000);
    }
    const colours = textPalette(s.pal, v.attrDac);
    const blinkOff = v.blink && s.blinkOn === false; // blinking characters: hidden in this half of the blink cycle
    const { a: mapA, b: mapB } = fontBlocks(s.charMapSel);
    const font = s.fontRam, m = s.mem;
    // the cursor's scan lines (CRTC 0Ah/0Bh; bit 5 of 0Ah hides it)
    const shape = s.cursorShape ?? ((h - (h > 8 ? 3 : 2)) << 8 | (h - (h > 8 ? 2 : 1)));
    const curOff = (shape >> 8) & 0x20, curTop = (shape >> 8) & 0x1f, curEnd = shape & 0x1f;
    let drawn = false;
    const base = v.base, start = v.start;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const i = row * cols + col, a = base + ((start + i * 2) & 0x7fff);
        let ch = m[a], at = m[a + 1];
        if (s.mouse && s.mouse.i === i) { const w = (((at << 8) | ch) & s.mouse.and) ^ s.mouse.xor; ch = w & 0xff; at = (w >> 8) & 0xff; }
        const cur = s.cursorOn && !curOff && col === s.cursorX && row === s.cursorY ? 1 : 0;
        const hide = blinkOff && (at & 0x80) ? 1 : 0;
        const key = ch | (at << 8) | (cur << 16) | (hide << 17);
        if (cache[i] === key) continue;
        cache[i] = key; drawn = true;
        const bg = colours[v.blink ? (at >> 4) & 7 : (at >> 4) & 15], fg = hide ? bg : colours[at & 15];
        const glyph = FONT_BLOCK[(at & 8) ? mapA : mapB] + ch * 32;
        const line9 = cw === 9 && ch >= 0xc0 && ch <= 0xdf;
        const ul = v.mono && (at & 7) === 1 ? v.underline : -1; // monochrome: attribute x1h is underlined
        let p = row * h * W + col * cw;
        for (let y = 0; y < h; y++, p += W) {
          const bits = (cur && y >= curTop && y <= curEnd) || y === ul ? 0xff : font[glyph + y];
          for (let x = 0; x < 8; x++) d[p + x] = bits & (0x80 >> x) ? fg : bg;
          if (cw === 9) d[p + 8] = line9 && (bits & 1) ? fg : bg;
        }
      }
    }
    return drawn;
  }

  /** Does the program drive the text mode through the CRTC (virtual width, split screen, smooth scrolling, own cell height)? */
  tweaked(v, cols, s, cw) {
    return v.stride !== cols * 2 || panShift(v.pan, cw) !== 0 || v.presetRow !== 0 || v.lineCompare < v.lines - 1 || v.scanLines !== (s.charHeight | 0);
  }

  /**
   * Text the way the CRTC fetches it, scan line by scan line: the start address, the offset register (bytes per
   * character row), the cell height (maximum scan line), the preset row scan (vertical smooth scrolling), pixel
   * panning, and the line compare (from there on rows start at address 0: a split screen). Draws everything (no cell
   * cache); the text cursor isn't drawn here (programs doing this hide it). Returns true.
   */
  renderScan(img, s, v, cols, cw, W) {
    this.state = ''; this.cache.fill(-1); // the cell cache doesn't know this picture
    const d = new Uint32Array(img.data.buffer), H = img.height || 400;
    const colours = textPalette(s.pal, v.attrDac);
    const { a: mapA, b: mapB } = fontBlocks(s.charMapSel);
    const font = s.fontRam, m = s.mem, base = v.base, ch = Math.max(1, v.scanLines);
    const blinkOff = v.blink && s.blinkOn === false;
    for (let sl = 0; sl < H; sl++) {
      const split = sl > v.lineCompare;
      const y = v.doubleScan ? (split ? (sl - v.lineCompare - 1) >> 1 : sl >> 1) : split ? sl - v.lineCompare - 1 : sl;
      const rel = split ? y : y + v.presetRow;
      const row = Math.floor(rel / ch), line = rel % ch;
      const rowAddr = (split ? 0 : v.start) + row * v.stride;
      const pan = split && !v.panSplit ? 0 : panShift(v.pan, cw);
      const out = sl * W;
      let col = 0, bit = pan; // the first cell, from its pixel `pan` on
      for (let x = 0; x < W; ) {
        const a = base + ((rowAddr + col * 2) & 0x7fff);
        const c = m[a], at = m[a + 1];
        const hide = blinkOff && (at & 0x80);
        const bg = colours[v.blink ? (at >> 4) & 7 : (at >> 4) & 15], fg = hide ? bg : colours[at & 15];
        const ul = v.mono && (at & 7) === 1 && line === v.underline;
        const bits = ul ? 0xff : font[FONT_BLOCK[(at & 8) ? mapA : mapB] + c * 32 + line];
        const line9 = cw === 9 && c >= 0xc0 && c <= 0xdf && (bits & 1);
        for (; bit < cw && x < W; bit++, x++) d[out + x] = (bit < 8 ? bits & (0x80 >> bit) : line9) ? fg : bg;
        bit = 0; col++;
      }
    }
    return true;
  }
}
