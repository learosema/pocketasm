// video.cpp - the video modes: the BIOS mode table (text, CGA, EGA and VGA), setting a mode, the renderer (any mode,
// from the VGA registers and memory) and the BIOS's drawing in graphics modes (pixels, characters, scrolling).
//
// Memory: text and the CGA modes live in plain memory at B800:0000 (B000:0000 for mode 07h); mode 13h's pixels at
// A000:0000 (chain-4); the 16-colour modes in the VGA's four planes (CPU accesses go through Vga::read/write).
#include "machine.h"
#include "font_data.h"
#include <cstring>

namespace pa {

namespace {

enum Font : uint8_t { F8 = 0, F14 = 1, F16 = 2 };
enum Dac : uint8_t { DAC_EGA = 0, DAC_MONO = 1, DAC_256 = 2, DAC_CGA = 3 };

struct ModeInfo {
  uint8_t mode, kind, cols, rows, charH, font, dac, misc;
  uint16_t w, h, pageSize;
  uint8_t seq[4], crtc[25], attr[20], gc[9];
};

// the IBM VGA BIOS's register values for each mode (sequencer 1-4, CRTC 00h-18h, attribute 00h-13h, GC 00h-08h)
#define CRTC_TEXT40 {0x2d, 0x27, 0x28, 0x90, 0x2b, 0xa0, 0xbf, 0x1f, 0x00, 0x4f, 0x0d, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x14, 0x1f, 0x96, 0xb9, 0xa3, 0xff}
#define CRTC_TEXT80 {0x5f, 0x4f, 0x50, 0x82, 0x55, 0x81, 0xbf, 0x1f, 0x00, 0x4f, 0x0d, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x28, 0x1f, 0x96, 0xb9, 0xa3, 0xff}
#define CRTC_MONO {0x5f, 0x4f, 0x50, 0x82, 0x55, 0x81, 0xbf, 0x1f, 0x00, 0x4f, 0x0d, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x28, 0x0f, 0x96, 0xb9, 0xa3, 0xff}
#define CRTC_CGA40 {0x2d, 0x27, 0x28, 0x90, 0x2b, 0x80, 0xbf, 0x1f, 0x00, 0xc1, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x14, 0x00, 0x96, 0xb9, 0xa2, 0xff}
#define CRTC_CGA80 {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0xbf, 0x1f, 0x00, 0xc1, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x28, 0x00, 0x96, 0xb9, 0xc2, 0xff}
#define CRTC_EGA40 {0x2d, 0x27, 0x28, 0x90, 0x2b, 0x80, 0xbf, 0x1f, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x14, 0x00, 0x96, 0xb9, 0xe3, 0xff}
#define CRTC_EGA80 {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0xbf, 0x1f, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x28, 0x00, 0x96, 0xb9, 0xe3, 0xff}
#define CRTC_350 {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0xbf, 0x1f, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x83, 0x05, 0x5d, 0x28, 0x0f, 0x63, 0xba, 0xe3, 0xff}
#define CRTC_480 {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0x0b, 0x3e, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xea, 0x0c, 0xdf, 0x28, 0x00, 0xe7, 0x04, 0xe3, 0xff}
#define CRTC_13 {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0xbf, 0x1f, 0x00, 0x41, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9c, 0x0e, 0x8f, 0x28, 0x40, 0x96, 0xb9, 0xa3, 0xff}
#define ATTR_TEXT {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x14, 0x07, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x0c, 0x00, 0x0f, 0x08}
#define ATTR_16 {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x14, 0x07, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x01, 0x00, 0x0f, 0x00}
#define ATTR_EGA200 {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x01, 0x00, 0x0f, 0x00}
#define GC_TEXT {0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x0e, 0x0f, 0xff}
#define GC_PLANAR {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x0f, 0xff}

const ModeInfo MODES[] = {
  {0x00, Machine::V_TEXT, 40, 25, 16, F16, DAC_EGA, 0x67, 360, 400, 0x0800, {0x08, 0x03, 0x00, 0x02}, CRTC_TEXT40, ATTR_TEXT, GC_TEXT},
  {0x01, Machine::V_TEXT, 40, 25, 16, F16, DAC_EGA, 0x67, 360, 400, 0x0800, {0x08, 0x03, 0x00, 0x02}, CRTC_TEXT40, ATTR_TEXT, GC_TEXT},
  {0x02, Machine::V_TEXT, 80, 25, 16, F16, DAC_EGA, 0x67, 720, 400, 0x1000, {0x00, 0x03, 0x00, 0x02}, CRTC_TEXT80, ATTR_TEXT, GC_TEXT},
  {0x03, Machine::V_TEXT, 80, 25, 16, F16, DAC_EGA, 0x67, 720, 400, 0x1000, {0x00, 0x03, 0x00, 0x02}, CRTC_TEXT80, ATTR_TEXT, GC_TEXT},
  {0x04, Machine::V_CGA4, 40, 25, 8, F8, DAC_CGA, 0x63, 320, 200, 0x4000, {0x09, 0x03, 0x00, 0x02}, CRTC_CGA40,
    {0x00, 0x13, 0x15, 0x17, 0x02, 0x04, 0x06, 0x07, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x01, 0x00, 0x03, 0x00},
    {0x00, 0x00, 0x00, 0x00, 0x00, 0x30, 0x0f, 0x0f, 0xff}},
  {0x05, Machine::V_CGA4, 40, 25, 8, F8, DAC_CGA, 0x63, 320, 200, 0x4000, {0x09, 0x03, 0x00, 0x02}, CRTC_CGA40,
    {0x00, 0x13, 0x15, 0x17, 0x02, 0x04, 0x06, 0x07, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x01, 0x00, 0x03, 0x00},
    {0x00, 0x00, 0x00, 0x00, 0x00, 0x30, 0x0f, 0x0f, 0xff}},
  {0x06, Machine::V_CGA2, 80, 25, 8, F8, DAC_CGA, 0x63, 640, 200, 0x4000, {0x01, 0x01, 0x00, 0x06}, CRTC_CGA80,
    {0x00, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x17, 0x01, 0x00, 0x01, 0x00},
    {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0d, 0x0f, 0xff}},
  {0x07, Machine::V_TEXT, 80, 25, 16, F16, DAC_MONO, 0x66, 720, 400, 0x1000, {0x00, 0x03, 0x00, 0x02}, CRTC_MONO,
    {0x00, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x10, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x0e, 0x00, 0x0f, 0x08},
    {0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x0a, 0x0f, 0xff}},
  {0x0d, Machine::V_PLANAR, 40, 25, 8, F8, DAC_CGA, 0x63, 320, 200, 0x2000, {0x09, 0x0f, 0x00, 0x06}, CRTC_EGA40, ATTR_EGA200, GC_PLANAR},
  {0x0e, Machine::V_PLANAR, 80, 25, 8, F8, DAC_CGA, 0x63, 640, 200, 0x4000, {0x01, 0x0f, 0x00, 0x06}, CRTC_EGA80, ATTR_EGA200, GC_PLANAR},
  {0x0f, Machine::V_PLANAR, 80, 25, 14, F14, DAC_MONO, 0xa2, 640, 350, 0x8000, {0x01, 0x0f, 0x00, 0x06}, CRTC_350,
    {0x00, 0x08, 0x00, 0x00, 0x18, 0x18, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x18, 0x00, 0x00, 0x0b, 0x00, 0x05, 0x00}, GC_PLANAR},
  {0x10, Machine::V_PLANAR, 80, 25, 14, F14, DAC_EGA, 0xa3, 640, 350, 0x8000, {0x01, 0x0f, 0x00, 0x06}, CRTC_350, ATTR_16, GC_PLANAR},
  {0x11, Machine::V_PLANAR, 80, 30, 16, F16, DAC_EGA, 0xe3, 640, 480, 0xa000, {0x01, 0x0f, 0x00, 0x06}, CRTC_480,
    {0x00, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x01, 0x00, 0x0f, 0x00}, GC_PLANAR},
  {0x12, Machine::V_PLANAR, 80, 30, 16, F16, DAC_EGA, 0xe3, 640, 480, 0xa000, {0x01, 0x0f, 0x00, 0x06}, CRTC_480, ATTR_16, GC_PLANAR},
  {0x13, Machine::V_256, 40, 25, 8, F8, DAC_256, 0x63, 320, 200, 0xfa00, {0x01, 0x0f, 0x00, 0x0e}, CRTC_13,
    {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x41, 0x00, 0x0f, 0x00},
    {0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x05, 0x0f, 0xff}},
};

const ModeInfo *modeInfo(uint32_t m) {
  for (const auto &i : MODES) if (i.mode == m) return &i;
  return nullptr;
}

// CGA mode select register (3D8h) values the BIOS keeps at 0040:0065
uint8_t cgaModeSelect(uint32_t m) {
  static const uint8_t V[8] = {0x2c, 0x28, 0x2d, 0x29, 0x2a, 0x2e, 0x1e, 0x29};
  return m < 8 ? V[m] : 0x29;
}

} // namespace

/* ------------------------------------------------------------ mode geometry */

uint32_t Machine::videoKind() const {
  const ModeInfo *i = modeInfo(mode);
  return i ? i->kind : V_TEXT;
}
uint32_t Machine::gfxWidth() const { const ModeInfo *i = modeInfo(mode); return i ? i->w : 0; }
uint32_t Machine::gfxHeight() const { const ModeInfo *i = modeInfo(mode); return i ? i->h : 0; }
uint32_t Machine::textBase() const { return (mode == 7 ? 0xb0000 : TEXT_BASE) + (rd16(0x44e) & 0x7fff); }

/** The DAC index of colour `c` (0-15) through the attribute controller's palette and colour select registers. */
uint32_t Machine::attrDac(uint32_t c) const {
  const uint8_t *a = vga.attr;
  uint32_t v = a[c & 15] & 0x3f;
  if (a[0x10] & 0x80) v = (v & 0x0f) | ((a[0x14] & 3) << 4);
  return (v | ((a[0x14] & 0x0c) << 4)) & pelMask;
}

/* ------------------------------------------------------------ setting a mode (INT 10h AH=00h) */

void Machine::setMode(uint32_t m) {
  const bool keep = m & 0x80; // bit 7: don't clear the screen
  m &= 0x7f;
  const ModeInfo *info = modeInfo(m);
  if (!info) return; // not a mode this VGA has: nothing changes (like a real BIOS)
  if (info->kind == V_256 && keep && vga.planar()) vgaChain4(true); // coming from Mode X: the pixels move back to A000:0000
  mode = m;
  // the registers
  vga.misc = info->misc;
  std::memset(vga.seq, 0, sizeof vga.seq); vga.seq[0] = 0x03; std::memcpy(vga.seq + 1, info->seq, 4);
  std::memset(vga.crtc, 0, sizeof vga.crtc); std::memcpy(vga.crtc, info->crtc, 25);
  std::memset(vga.attr, 0, sizeof vga.attr); std::memcpy(vga.attr, info->attr, 20);
  std::memset(vga.gc, 0, sizeof vga.gc); std::memcpy(vga.gc, info->gc, 9);
  vga.seqIdx = vga.gcIdx = vga.crtcIdx = vga.attrIdx = 0; vga.attrFlip = false;
  // the BIOS data area
  mem[0x449] = uint8_t(m);
  wr16(0x44a, info->cols);
  wr16(0x44c, info->pageSize);
  wr16(0x44e, 0);
  for (uint32_t p = 0; p < 16; p++) mem[0x450 + p] = 0; // the cursors of the 8 pages
  mem[0x462] = 0;
  wr16(0x463, m == 7 || m == 0x0f ? 0x3b4 : 0x3d4);
  mem[0x465] = cgaModeSelect(m);
  mem[0x466] = m == 6 ? 0x3f : 0x30;
  mem[0x484] = uint8_t(info->rows - 1);
  mem[0x485] = info->charH;
  wr16(0x410, (rd16(0x410) & ~0x30u) | (m == 7 || m == 0x0f ? 0x30 : 0x20)); // equipment: monochrome or 80x25 colour
  // the fonts: text modes load the 8x16 font into the character generator; graphics modes point INT 43h at theirs
  if (info->kind == V_TEXT) loadFont(0, FONT_8X16, 16, 0, 256);
  setVector(0x43, VBIOS_SEG, info->font == F8 ? F8_OFF : info->font == F14 ? F14_OFF : F16_OFF);
  // clearing
  if (!keep) {
    switch (info->kind) {
      case V_TEXT: { const uint32_t base = textBase(); for (uint32_t i = 0; i < 0x8000; i += 2) { mem[base + i] = 0x20; mem[base + i + 1] = 0x07; } break; }
      case V_CGA4: case V_CGA2: std::memset(mem + TEXT_BASE, 0, 0x8000); break;
      case V_PLANAR: for (int p = 0; p < 4; p++) std::memset(vga.planes[p], 0, 0x10000); break;
      default: std::memset(mem + VGA_BASE, 0, 0x10000); break;
    }
  }
  cursorX = 0; cursorY = 0;
  cpu.vgaPlanar = vga.planar();
  startLatched = vga.startAddress();
  defaultPalette(pal);
  if (info->dac == DAC_EGA) egaPalette(pal); // the 16 colours through the attribute controller
  else if (info->dac == DAC_CGA) { // the 200-line modes: the CGA's 16 colours (bit 4 = bright), repeated
    egaPalette(pal);
    uint8_t c16[16 * 3];
    for (int i = 0; i < 16; i++) { const int e = (i & 7) | ((i & 8) ? 0x38 : 0); std::memcpy(c16 + i * 3, pal + e * 3, 3); }
    for (int i = 0; i < 64; i++) std::memcpy(pal + i * 3, c16 + ((i & 7) | ((i & 0x10) >> 1)) * 3, 3);
  }
  else if (info->dac == DAC_MONO) {
    std::memset(pal, 0, 64 * 3);
    for (int i = 0x08; i < 0x10; i++) pal[i * 3] = pal[i * 3 + 1] = pal[i * 3 + 2] = 42;  // normal
    for (int i = 0x10; i < 0x20; i++) pal[i * 3] = pal[i * 3 + 1] = pal[i * 3 + 2] = 63;  // bright
  }
  paletteVersion++;
  fontVersion++;
}

/* ------------------------------------------------------------ text output */

void Machine::clearText() {
  const uint32_t n = rows() * cols() * 2, base = textBase();
  for (uint32_t i = 0; i < n; i += 2) { mem[base + i] = 0x20; mem[base + i + 1] = 0x07; }
  cursorX = 0; cursorY = 0;
}

/** Teletype output (INT 10h AH=0Eh, DOS console output). In graphics modes the character is drawn in colour textAttr. */
void Machine::putChar(uint32_t ch) {
  ch &= 0xff;
  const uint32_t nc = cols(), nr = rows();
  if (ch == 7) return;
  if (ch == 8) { if (cursorX > 0) cursorX--; return; }
  if (ch == 13) { cursorX = 0; return; }
  if (ch == 10) { cursorY++; }
  else {
    if (videoKind() != V_TEXT) drawGlyph(ch, cursorX, cursorY, textAttr);
    else {
      const uint32_t o = textBase() + (cursorY * nc + cursorX) * 2;
      if (o + 1 < MEM_SIZE) { mem[o] = uint8_t(ch); mem[o + 1] = uint8_t(textAttr); }
    }
    if (++cursorX >= nc) { cursorX = 0; cursorY++; }
  }
  if (cursorY >= nr) {
    scrollWindow(true, 1, videoKind() != V_TEXT ? 0 : textAttr, 0, 0, int(nr) - 1, int(nc) - 1);
    cursorY = nr - 1;
  }
}

/* ------------------------------------------------------------ graphics modes: pixels */

/** The byte holding pixel (x, y) of a CGA mode (even lines at B800:0000, odd ones at B800:2000). */
static inline uint32_t cgaAddr(uint32_t x, uint32_t y, uint32_t pixPerByte) {
  return TEXT_BASE + (y & 1) * 0x2000 + (y >> 1) * 80 + x / pixPerByte;
}

/** Pixel (x, y) of the current graphics mode: colour c; bit 7 of c XORs it (not in mode 13h). */
void Machine::putPixel(uint32_t x, uint32_t y, uint32_t c) {
  if (x >= gfxWidth() || y >= gfxHeight()) return;
  const bool xr = c & 0x80;
  switch (videoKind()) {
    case V_CGA4: {
      const uint32_t a = cgaAddr(x, y, 4), sh = 6 - 2 * (x & 3), v = (c & 3) << sh;
      mem[a] = uint8_t(xr ? mem[a] ^ v : (mem[a] & ~(3u << sh)) | v);
      break;
    }
    case V_CGA2: {
      const uint32_t a = cgaAddr(x, y, 8), bit = 0x80 >> (x & 7);
      if (xr) { if (c & 1) mem[a] ^= uint8_t(bit); } else mem[a] = uint8_t((c & 1) ? mem[a] | bit : mem[a] & ~bit);
      break;
    }
    case V_PLANAR: {
      const uint32_t a = y * (gfxWidth() / 8) + x / 8, bit = 0x80 >> (x & 7);
      for (int p = 0; p < 4; p++) {
        const bool on = (c >> p) & 1;
        if (xr) { if (on) vga.planes[p][a] ^= uint8_t(bit); }
        else vga.planes[p][a] = uint8_t(on ? vga.planes[p][a] | bit : vga.planes[p][a] & ~bit);
      }
      break;
    }
    case V_256: mem[VGA_BASE + y * 320 + x] = uint8_t(c); break;
    default: break;
  }
}

uint32_t Machine::getPixel(uint32_t x, uint32_t y) const {
  if (x >= gfxWidth() || y >= gfxHeight()) return 0;
  switch (videoKind()) {
    case V_CGA4: return (mem[cgaAddr(x, y, 4)] >> (6 - 2 * (x & 3))) & 3;
    case V_CGA2: return (mem[cgaAddr(x, y, 8)] >> (7 - (x & 7))) & 1;
    case V_PLANAR: {
      const uint32_t a = y * (gfxWidth() / 8) + x / 8, sh = 7 - (x & 7);
      uint32_t v = 0;
      for (int p = 0; p < 4; p++) v |= ((vga.planes[p][a] >> sh) & 1) << p;
      return v;
    }
    case V_256: return mem[VGA_BASE + y * 320 + x];
    default: return 0;
  }
}

/* ------------------------------------------------------------ graphics modes: characters and scrolling */

/** Graphics modes: a character cell drawn with the graphics font (INT 43h), foreground `color` on 0 (bit 7: XOR). */
void Machine::drawGlyph(uint32_t ch, uint32_t col, uint32_t row, uint32_t color) {
  const uint32_t h = charHeight();
  if (col >= cols() || !h || (row + 1) * h > gfxHeight()) return;
  const bool xr = (color & 0x80) && videoKind() != V_256;
  for (uint32_t y = 0; y < h; y++) {
    const uint8_t bits = vecByte(0x43, (ch & 0xff) * h + y);
    for (uint32_t x = 0; x < 8; x++) {
      const bool on = bits & (0x80 >> x);
      if (xr) { if (on) putPixel(col * 8 + x, row * h + y, color); }
      else putPixel(col * 8 + x, row * h + y, on ? color & 0x7f : 0);
    }
  }
}

/** Graphics modes: which character is drawn in a cell (non-zero pixels = foreground), like INT 10h AH=08h. 0 if none. */
uint32_t Machine::readGlyph(uint32_t col, uint32_t row) {
  const uint32_t h = charHeight();
  if (col >= cols() || !h || h > 32 || (row + 1) * h > gfxHeight()) return 0;
  uint8_t cell[32];
  for (uint32_t y = 0; y < h; y++) {
    uint8_t bits = 0;
    for (uint32_t x = 0; x < 8; x++) if (getPixel(col * 8 + x, row * h + y)) bits |= uint8_t(0x80 >> x);
    cell[y] = bits;
  }
  for (uint32_t c = 0; c < 256; c++) {
    uint32_t y = 0;
    while (y < h && vecByte(0x43, c * h + y) == cell[y]) y++;
    if (y == h) return c;
  }
  return 0;
}

/**
 * INT 10h AH=06h/07h and the teletype's scrolling. Rows and columns are character cells; fill is the attribute (text)
 * or the colour (graphics modes). In graphics modes whole bytes move: a cell is 8 pixels wide, so its bytes line up.
 */
void Machine::scrollWindow(bool up, int lines, uint32_t fill, int top, int left, int bottom, int right) {
  const int nc = int(cols()), nr = int(rows());
  if (bottom >= nr) bottom = nr - 1;
  if (right >= nc) right = nc - 1;
  if (top < 0 || left < 0 || top > bottom || left > right) return;
  const int height = bottom - top + 1;
  if (lines <= 0 || lines > height) lines = height;
  const uint32_t kind = videoKind();
  const int width = right - left + 1;
  if (kind == V_TEXT) {
    const uint32_t base = textBase();
    auto row = [&](int r) { return mem + base + (r * nc + left) * 2; };
    auto clear = [&](int r) { uint8_t *d = row(r); for (int x = 0; x < width; x++) { d[x * 2] = 0x20; d[x * 2 + 1] = uint8_t(fill); } };
    if (up) { for (int y = top; y <= bottom - lines; y++) std::memmove(row(y), row(y + lines), size_t(width * 2)); for (int y = bottom - lines + 1; y <= bottom; y++) clear(y); }
    else { for (int y = bottom; y >= top + lines; y--) std::memmove(row(y), row(y - lines), size_t(width * 2)); for (int y = top; y < top + lines; y++) clear(y); }
    return;
  }
  const int ch = int(charHeight()), gh = int(gfxHeight());
  // the bytes of pixel line y inside the window, for plane p (planar) or the one memory (others)
  const int cellBytes = kind == V_CGA4 ? 2 : kind == V_256 ? 8 : 1, bytes = width * cellBytes;
  auto line = [&](int y, int p) -> uint8_t * {
    switch (kind) {
      case V_CGA4: case V_CGA2: return mem + TEXT_BASE + (y & 1) * 0x2000 + (y >> 1) * 80 + left * cellBytes;
      case V_PLANAR: return vga.planes[p] + y * int(gfxWidth() / 8) + left;
      default: return mem + VGA_BASE + y * 320 + left * 8;
    }
  };
  const int planes = kind == V_PLANAR ? 4 : 1;
  auto copyRow = [&](int dst, int src) {
    for (int s = 0; s < ch; s++) {
      const int yd = dst * ch + s, ys = src * ch + s;
      if (yd >= gh || ys >= gh) continue;
      for (int p = 0; p < planes; p++) std::memmove(line(yd, p), line(ys, p), size_t(bytes));
    }
  };
  auto clearRow = [&](int r) {
    for (int s = 0; s < ch; s++) {
      const int y = r * ch + s;
      if (y >= gh) continue;
      for (int p = 0; p < planes; p++) {
        int v;
        switch (kind) {
          case V_CGA4: v = int((fill & 3) * 0x55); break;
          case V_CGA2: v = fill & 1 ? 0xff : 0; break;
          case V_PLANAR: v = (fill >> p) & 1 ? 0xff : 0; break;
          default: v = int(fill & 0xff); break;
        }
        std::memset(line(y, p), v, size_t(bytes));
      }
    }
  };
  if (up) {
    for (int y = top; y <= bottom - lines; y++) copyRow(y, y + lines);
    for (int y = bottom - lines + 1; y <= bottom; y++) clearRow(y);
  } else {
    for (int y = bottom; y >= top + lines; y--) copyRow(y, y - lines);
    for (int y = top; y < top + lines; y++) clearRow(y);
  }
}

/* ------------------------------------------------------------ fonts, text rows, chain-4, the start address */

/** Copies glyphs (`height` bytes each) into a block of the character generator RAM. */
void Machine::loadFont(uint32_t block, const uint8_t *src, uint32_t height, uint32_t first, uint32_t count) {
  uint8_t *dst = vga.planes[2] + Vga::FONT_BLOCK[block & 7];
  if (height > 32) height = 32;
  for (uint32_t c = 0; c < count && first + c < 256; c++) std::memcpy(dst + (first + c) * 32, src + c * height, height);
  fontVersion++;
}

/** Text mode: a font with `height` scan lines per character was activated (AX=111xh): 400 / height rows. */
void Machine::setTextRows(uint32_t height) {
  if (videoKind() != V_TEXT || height < 1 || height > 32) return;
  uint32_t nr = 400 / height;
  if (nr > 50) nr = 50; // the text page (B800:0000, 32 KB) holds 80x50 comfortably; more rows aren't useful
  mem[0x485] = uint8_t(height);
  mem[0x484] = uint8_t(nr - 1);
  wr16(0x44c, nr * cols() * 2);
  vga.crtc[0x09] = uint8_t((vga.crtc[0x09] & 0xe0) | (height - 1));
  vga.crtc[0x0a] = uint8_t(height <= 8 ? height - 2 : height - 3); // the BIOS cursor: two lines near the bottom
  vga.crtc[0x0b] = uint8_t(height <= 8 ? height - 1 : height - 2);
  if (cursorY >= nr) cursorY = nr - 1;
  fontVersion++;
}

/** Chain-4 switched: the pixels move between A000:0000 (chained, one byte per pixel) and the planes. */
void Machine::vgaChain4(bool on) {
  uint8_t *lin = mem + VGA_BASE;
  if (on) for (uint32_t n = 0; n < 0x10000; n++) lin[n] = vga.planes[n & 3][n & ~3u];
  else for (uint32_t n = 0; n < 0x10000; n++) vga.planes[n & 3][n & ~3u] = lin[n];
}

/** The CRTC takes the start address at the vertical retrace: a page flip shows from the next frame on. */
void Machine::latchStart() {
  const double f = __builtin_floor((cpu.icount - ipf_ * 0.9) / ipf_); // the last frame whose retrace has begun
  if (f > latchFrame) { latchFrame = f; startLatched = vga.startAddress(); }
}

/* ------------------------------------------------------------ the renderer */

/**
 * Renders the graphics picture from the VGA memory and registers into `frame` (one byte per pixel) and its colours
 * into `framePal` (256 RGB entries, 6 bits each, the PEL mask applied). Width from the horizontal display end (8 dots
 * per character clock, halved in 256-colour modes), lines from the vertical display end (halved with double scan;
 * 256-colour modes: one line per character row), the start address (latched at the retrace unless `live`), the
 * offset register, byte/word/doubleword addressing, panning and the line compare (split screen).
 * - 256 colours (attribute mode bit 6): a byte per pixel, chained (A000:0000) or from the planes (Mode X/Y).
 * - 16 colours: 4 bits from the planes, through the colour plane enable and the attribute palette.
 * - CGA (memory at B8000): 2 bits per pixel (shift interleave) or 1, even and odd lines in two banks.
 */
void Machine::renderFrame(bool live) {
  const uint8_t *c = vga.crtc, *at = vga.attr;
  const bool c256 = at[0x10] & 0x40;
  const bool cga = ((vga.gc[6] >> 2) & 3) == 3;
  uint32_t w = (uint32_t(c[0x01]) + 1) * 8 / (c256 ? 2 : 1);
  const bool dbl = c[0x09] & 0x80;
  const uint32_t lines = vga.verticalDisplayEnd() + 1;
  const uint32_t rowScan = (uint32_t(c[0x09] & 0x1f) + 1) * (dbl ? 2 : 1);
  uint32_t h = c256 ? lines / rowScan : lines / (dbl ? 2 : 1);
  if (w > FRAME_W_MAX) w = FRAME_W_MAX;
  if (h > FRAME_H_MAX) h = FRAME_H_MAX;
  if (!w || !h) { frameW = 320; frameH = 200; std::memset(frame, 0, 64000); return; }
  frameW = w; frameH = h;
  // the colours
  if (c256) for (uint32_t i = 0; i < 256; i++) std::memcpy(framePal + i * 3, pal + (i & pelMask) * 3, 3);
  else { std::memset(framePal, 0, sizeof framePal); for (uint32_t i = 0; i < 16; i++) std::memcpy(framePal + i * 3, pal + attrDac(i) * 3, 3); }
  latchStart();
  const uint32_t start = live ? vga.startAddress() : startLatched;
  const uint32_t lineMA = uint32_t(c[0x13]) * 2;                       // memory address units per line
  const uint32_t shift = (c[0x14] & 0x40) ? 2 : (c[0x17] & 0x40) ? 0 : 1; // doubleword, byte or word addressing
  const uint32_t lc = vga.lineCompare();
  const bool panAll = !(at[0x10] & 0x20);                                // bit 5: the split screen doesn't pan
  if (c256) {
    const uint32_t pan = (at[0x13] >> 1) & 3;                           // 256-colour modes pan in 2-dot steps
    const uint32_t lcRow = lc / rowScan;
    const bool chained = vga.chain4();
    const uint8_t *lin = mem + VGA_BASE;
    for (uint32_t y = 0; y < h; y++) {
      const bool top = y <= lcRow;
      const uint32_t rowMA = top ? start + y * lineMA : (y - lcRow - 1) * lineMA;
      uint8_t *out = frame + y * w;
      for (uint32_t x = 0; x < w; x++) {
        const uint32_t px = x + (top || panAll ? pan : 0);
        const uint32_t addr = ((rowMA + (px >> 2)) << shift) & 0xffff, plane = px & 3;
        out[x] = chained ? lin[(addr & ~3u) | plane] : vga.planes[plane][addr];
      }
    }
    return;
  }
  const uint32_t lcLine = lc / (dbl ? 2 : 1);
  if (cga) { // CGA: memory at B8000; character rows of 2 lines, the second in the bank at 2000h
    const bool twoBits = vga.gc[5] & 0x20;
    for (uint32_t y = 0; y < h; y++) {
      const bool top = y <= lcLine;
      const uint32_t ln = top ? y : y - lcLine - 1;
      const uint32_t rowBase = (((top ? start : 0) + (ln >> 1) * lineMA) << shift) + (ln & 1) * 0x2000;
      uint8_t *out = frame + y * w;
      for (uint32_t x = 0; x < w; x++) {
        const uint8_t b = mem[TEXT_BASE + ((rowBase + x / (twoBits ? 4 : 8)) & 0x7fff)];
        out[x] = uint8_t(twoBits ? (b >> (6 - 2 * (x & 3))) & 3 : (b >> (7 - (x & 7))) & 1);
      }
    }
    return;
  }
  // 16 colours from the planes
  const uint32_t pan = at[0x13] & 7, enable = at[0x12] & 15;
  for (uint32_t y = 0; y < h; y++) {
    const bool top = y <= lcLine;
    const uint32_t rowMA = top ? start + y * lineMA : (y - lcLine - 1) * lineMA;
    const uint32_t p = top || panAll ? pan : 0;
    uint8_t *out = frame + y * w;
    for (uint32_t x = 0; x < w; x++) {
      const uint32_t px = x + p, addr = ((rowMA << shift) + (px >> 3)) & 0xffff, sh = 7 - (px & 7);
      const uint32_t v = ((vga.planes[0][addr] >> sh) & 1) | (((vga.planes[1][addr] >> sh) & 1) << 1) |
                         (((vga.planes[2][addr] >> sh) & 1) << 2) | (((vga.planes[3][addr] >> sh) & 1) << 3);
      out[x] = uint8_t(v & enable);
    }
  }
}

/**
 * What the text renderer needs (INT 10h modes 00h-03h, 07h, or text set up through the registers): flags (bit 0
 * graphics, bit 1 8-dot cells, bit 2 blinking (else bright backgrounds), bit 3 monochrome underline), columns, the
 * start (bytes from B000:0000/B800:0000), the memory base, the underline scan line, and the 16 colours' DAC indices.
 */
void Machine::videoInfo(uint8_t *o) const {
  const uint8_t *at = vga.attr;
  o[0] = uint8_t((at[0x10] & 1) | ((vga.seq[1] & 1) << 1) | ((at[0x10] & 8) >> 1) | ((at[0x10] & 2) << 2));
  o[1] = uint8_t(vga.crtc[0x01] + 1);
  const uint32_t start = (vga.startAddress() * 2) & 0x7fff;
  o[2] = uint8_t(start); o[3] = uint8_t(start >> 8);
  o[4] = ((vga.gc[6] >> 2) & 3) == 2 ? 0xb0 : 0xb8;
  o[5] = vga.crtc[0x14] & 0x1f;
  o[6] = uint8_t(mode); o[7] = 0;
  for (uint32_t i = 0; i < 16; i++) o[8 + i] = uint8_t(attrDac(i));
}

} // namespace pa
