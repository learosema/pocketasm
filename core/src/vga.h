// vga.h - the VGA's memory and registers: 4 planes of 64 KB, sequencer (3C4h/3C5h), graphics controller
// (3CEh/3CFh), CRTC (3D4h/3D5h), attribute controller (3C0h/3C1h) and misc output (3C2h/3CCh).
//
// Mode 13h (chain-4) keeps its pixels as plain bytes at A000:0000 in the machine's memory (the fast path); switching
// chain-4 off moves them into the planes (pixel n -> plane n & 3, offset n & ~3, like the CRTC's doubleword addressing)
// and back. With chain-4 off (Mode X/Y), CPU accesses to A0000-AFFFF go through read() and write(): map mask, write
// modes 0-3, set/reset, logical operations, bit mask, latches, read modes 0-1.
// Plane 2 is also the character generator RAM of the text mode (the fonts, 8 blocks of 256 glyphs × 32 bytes).
#pragma once
#include <cstdint>
#include <cstring>

namespace pa {

class Vga {
public:
  uint8_t planes[4][0x10000];
  uint8_t latch[4] = {};
  uint8_t seq[8] = {}, gc[16] = {}, crtc[0x20] = {}, attr[0x20] = {};
  uint8_t seqIdx = 0, gcIdx = 0, crtcIdx = 0, attrIdx = 0, misc = 0;
  bool attrFlip = false;      // 3C0h: false = the next write is an index
  uint32_t plane2Writes = 0;  // counts CPU writes to plane 2 (the fonts), so the UI knows when to fetch them again

  static constexpr uint32_t FONT_BLOCK[8] = {0x0000, 0x4000, 0x8000, 0xc000, 0x2000, 0x6000, 0xa000, 0xe000};

  bool chain4() const { return seq[4] & 8; }
  /** CPU accesses to A0000-AFFFF go to the planes (chain-4 off, and the memory map includes A0000). */
  bool planar() const { return !chain4() && ((gc[6] >> 2) & 3) <= 1; }
  /**
   * The memory CPU accesses reach the planes through, by the graphics controller's memory map: A0000h (128 or 64 KB),
   * or B0000h/B8000h (32 KB) with odd/even off in a text mode (programs load fonts into plane 2 that way). Otherwise
   * B0000h and B8000h are the text screen or the CGA modes' memory, kept in plain memory; with chain-4, A0000h is mode
   * 13h's plain memory.
   */
  bool planarWindow(uint32_t &lo, uint32_t &len) const {
    if (chain4()) return false;
    const uint32_t map = (gc[6] >> 2) & 3;
    if (map <= 1) { lo = 0xa0000; len = map == 0 ? 0x20000 : 0x10000; return true; }
    if (!(seq[4] & 4) || (gc[5] & 0x10) || (gc[6] & 1)) return false; // odd/even (text), or mode 06h's linear plane 0
    lo = map == 2 ? 0xb0000 : 0xb8000; len = 0x8000;
    return true;
  }

  void reset() { std::memset(planes, 0, sizeof planes); std::memset(latch, 0, sizeof latch); setText(); }

  uint8_t read(uint32_t a) {
    a &= 0xffff;
    for (int p = 0; p < 4; p++) latch[p] = planes[p][a];
    if (gc[5] & 8) { // read mode 1: colour compare (bits where all "care" planes match the colour)
      uint8_t diff = 0;
      for (int p = 0; p < 4; p++) if (gc[7] & (1 << p)) diff |= latch[p] ^ ((gc[2] & (1 << p)) ? 0xff : 0);
      return uint8_t(~diff);
    }
    return latch[gc[4] & 3];
  }

  void write(uint32_t a, uint8_t v) {
    a &= 0xffff;
    const int mode = gc[5] & 3, rot = gc[3] & 7, func = (gc[3] >> 3) & 3;
    const uint8_t mask = seq[2] & 15;
    const uint8_t r = uint8_t((v >> rot) | (v << ((8 - rot) & 7)));
    uint8_t bm = gc[8];
    if (mode == 3) bm &= r;
    if (mask & 4) plane2Writes++;
    for (int p = 0; p < 4; p++) {
      if (!(mask & (1 << p))) continue;
      if (mode == 1) { planes[p][a] = latch[p]; continue; } // write mode 1: the latches (fast copies within video memory)
      uint8_t d;
      if (mode == 0) d = (gc[1] & (1 << p)) ? ((gc[0] & (1 << p)) ? 0xff : 0) : r;
      else if (mode == 2) d = (v & (1 << p)) ? 0xff : 0;
      else d = (gc[0] & (1 << p)) ? 0xff : 0;
      switch (func) { case 1: d &= latch[p]; break; case 2: d |= latch[p]; break; case 3: d ^= latch[p]; break; default: break; }
      planes[p][a] = uint8_t((d & bm) | (latch[p] & ~bm));
    }
  }

  /** The debugger edits a byte: into all four planes, past the write mode, map mask and latches. */
  void poke(uint32_t a, uint8_t v) {
    for (int p = 0; p < 4; p++) planes[p][a & 0xffff] = v;
    plane2Writes++;
  }

  /** CRTC values with their overflow bits. */
  uint32_t startAddress() const { return (uint32_t(crtc[0x0c]) << 8) | crtc[0x0d]; }
  uint32_t verticalDisplayEnd() const { return crtc[0x12] | ((crtc[0x07] & 0x02) << 7) | ((crtc[0x07] & 0x40) << 3); }
  uint32_t lineCompare() const { return crtc[0x18] | ((crtc[0x07] & 0x10) << 4) | ((crtc[0x09] & 0x40) << 3); }

  void setMode13() {
    static const uint8_t S[5] = {0x03, 0x01, 0x0f, 0x00, 0x0e};
    static const uint8_t C[25] = {0x5f, 0x4f, 0x50, 0x82, 0x54, 0x80, 0xbf, 0x1f, 0x00, 0x41, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                                  0x9c, 0x0e, 0x8f, 0x28, 0x40, 0x96, 0xb9, 0xa3, 0xff};
    static const uint8_t G[9] = {0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x05, 0x0f, 0xff};
    static const uint8_t A[21] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 0x41, 0x00, 0x0f, 0x00, 0x00};
    load(0x63, S, C, G, A);
  }
  void setText() {
    static const uint8_t S[5] = {0x03, 0x00, 0x03, 0x00, 0x02};
    static const uint8_t C[25] = {0x5f, 0x4f, 0x50, 0x82, 0x55, 0x81, 0xbf, 0x1f, 0x00, 0x4f, 0x0d, 0x0e, 0x00, 0x00, 0x00, 0x00,
                                  0x9c, 0x0e, 0x8f, 0x28, 0x1f, 0x96, 0xb9, 0xa3, 0xff};
    static const uint8_t G[9] = {0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x0e, 0x00, 0xff};
    static const uint8_t A[21] = {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x14, 0x07, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f,
                                  0x0c, 0x00, 0x0f, 0x08, 0x00};
    load(0x67, S, C, G, A);
  }

private:
  void load(uint8_t m, const uint8_t *s, const uint8_t *c, const uint8_t *g, const uint8_t *a) {
    misc = m;
    std::memset(seq, 0, sizeof seq); std::memcpy(seq, s, 5);
    std::memset(crtc, 0, sizeof crtc); std::memcpy(crtc, c, 25);
    std::memset(gc, 0, sizeof gc); std::memcpy(gc, g, 9);
    std::memset(attr, 0, sizeof attr); std::memcpy(attr, a, 21);
    seqIdx = gcIdx = crtcIdx = attrIdx = 0; attrFlip = false;
  }
};

} // namespace pa
