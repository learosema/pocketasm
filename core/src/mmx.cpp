// mmx.cpp - MMX (Pentium MMX): eight 64-bit registers mm0..mm7 with packed byte/word/dword/qword arithmetic, and the
// instructions SSE and SSE2 added for them (pavgb, pminub, psadbw, pshufw, pinsrw, paddq, ...).
// They are the FPU's registers, as on a real CPU: mmN is the mantissa of physical register N. An MMX instruction sets
// the FPU's TOP to 0 and all tags to valid; what it writes gets the exponent FFFFh (so the FPU sees NaN or infinity);
// EMMS empties the tags. FSAVE/FRSTOR (and 80-bit loads and stores) keep an MMX value exactly.
//
// The packed integer operations work on one 64-bit half (simdInt): the MMX form runs it once, the SSE2 form on xmm
// registers (sse.cpp) on both halves.
#include "cpu.h"
#include <cstring>

namespace pa {

namespace {
// saturation
inline int32_t sat(int64_t v, int64_t lo, int64_t hi) { return int32_t(v < lo ? lo : v > hi ? hi : v); }
// a lane of `bits` bits (8, 16, 32) of a 64-bit value, and setting it
inline uint64_t lane(uint64_t v, int i, int bits) { return (v >> (i * bits)) & ((bits == 64 ? 0 : 1ull << bits) - 1); }
inline int64_t slane(uint64_t v, int i, int bits) { const uint64_t x = lane(v, i, bits); return int64_t(x << (64 - bits)) >> (64 - bits); }
inline uint64_t put(uint64_t v, int i, int bits, uint64_t x) {
  const uint64_t m = ((1ull << bits) - 1) << (i * bits);
  return (v & ~m) | ((x << (i * bits)) & m);
}
// lane-wise operations: f(a, b, i) on lanes of `bits`
template <class F> uint64_t lanes(uint64_t a, uint64_t b, int bits, F f) {
  uint64_t r = 0;
  for (int i = 0; i < 64 / bits; i++) r = put(r, i, bits, uint64_t(f(a, b, i)));
  return r;
}
uint64_t unpack(uint64_t a, uint64_t b, int bits, bool high) {
  uint64_t r = 0; const int n = 32 / bits;
  for (int i = 0; i < n; i++) {
    r = put(r, 2 * i, bits, lane(a, i + (high ? n : 0), bits));
    r = put(r, 2 * i + 1, bits, lane(b, i + (high ? n : 0), bits));
  }
  return r;
}
} // namespace

/** kind 0 = logical right, 1 = arithmetic right, 2 = left; lanes of `bits`; counts beyond the lane width clear it (or fill with the sign). */
uint64_t simdShift(uint64_t v, uint64_t cnt, int bits, int kind) {
  uint64_t r = 0;
  for (int i = 0; i < 64 / bits; i++) {
    uint64_t x;
    if (kind == 1) { const int64_t sv = slane(v, i, bits); x = uint64_t(cnt >= uint64_t(bits) ? (sv < 0 ? -1 : 0) : sv >> cnt); }
    else if (cnt >= uint64_t(bits)) x = 0;
    else x = kind == 0 ? lane(v, i, bits) >> cnt : lane(v, i, bits) << cnt;
    r = bits == 64 ? x : put(r, i, bits, x);
  }
  return r;
}

/** Is `op` (0F op) a packed integer operation `op mm, mm/m64` that simdInt() computes? */
bool simdIntKnown(uint32_t op) {
  return (op >= 0x60 && op <= 0x6b) || (op >= 0x74 && op <= 0x76) || (op >= 0xd1 && op <= 0xd5) || (op >= 0xd8 && op <= 0xdf)
    || (op >= 0xe0 && op <= 0xe5) || (op >= 0xe8 && op <= 0xef) || (op >= 0xf1 && op <= 0xf6) || (op >= 0xf8 && op <= 0xfe);
}

/** A packed integer operation on one 64-bit half: a is the destination's value, s the source's (a shift's count). */
uint64_t simdInt(uint32_t op, uint64_t a, uint64_t s) {
  switch (op) {
    case 0x60: return unpack(a, s, 8, false);
    case 0x61: return unpack(a, s, 16, false);
    case 0x62: return unpack(a, s, 32, false);
    case 0x68: return unpack(a, s, 8, true);
    case 0x69: return unpack(a, s, 16, true);
    case 0x6a: return unpack(a, s, 32, true);
    case 0x63: case 0x6b: case 0x67: { // packsswb, packssdw, packuswb: a's lanes, then s's, narrowed with saturation
      const int from = op == 0x6b ? 32 : 16, to = from / 2, n = 64 / from;
      uint64_t r = 0;
      for (int i = 0; i < 2 * n; i++) {
        const int64_t v = slane(i < n ? a : s, i % n, from);
        const int32_t x = op == 0x67 ? sat(v, 0, 255) : to == 8 ? sat(v, -128, 127) : sat(v, -32768, 32767);
        r = put(r, i, to, uint64_t(uint32_t(x)));
      }
      return r;
    }
    case 0x64: case 0x65: case 0x66: { const int b = 8 << (op - 0x64); return lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return slane(x, i, b) > slane(y, i, b) ? -1 : 0; }); }
    case 0x74: case 0x75: case 0x76: { const int b = 8 << (op - 0x74); return lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return lane(x, i, b) == lane(y, i, b) ? -1 : 0; }); }
    case 0xfc: case 0xfd: case 0xfe: { const int b = 8 << (op - 0xfc); return lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, b) + lane(y, i, b)); }); }
    case 0xf8: case 0xf9: case 0xfa: { const int b = 8 << (op - 0xf8); return lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, b) - lane(y, i, b)); }); }
    case 0xd4: return a + s;                                  // paddq
    case 0xfb: return a - s;                                  // psubq
    case 0xf4: return uint64_t(uint32_t(a)) * uint32_t(s);    // pmuludq
    case 0xec: case 0xed: { const int b = op == 0xec ? 8 : 16; const int64_t hi = (1 << (b - 1)) - 1;
      return lanes(a, s, b, [b, hi](uint64_t x, uint64_t y, int i) { return int64_t(sat(slane(x, i, b) + slane(y, i, b), -hi - 1, hi)); }); }
    case 0xe8: case 0xe9: { const int b = op == 0xe8 ? 8 : 16; const int64_t hi = (1 << (b - 1)) - 1;
      return lanes(a, s, b, [b, hi](uint64_t x, uint64_t y, int i) { return int64_t(sat(slane(x, i, b) - slane(y, i, b), -hi - 1, hi)); }); }
    case 0xdc: case 0xdd: { const int b = op == 0xdc ? 8 : 16; const int64_t mx = (1 << b) - 1;
      return lanes(a, s, b, [b, mx](uint64_t x, uint64_t y, int i) { return int64_t(sat(int64_t(lane(x, i, b) + lane(y, i, b)), 0, mx)); }); }
    case 0xd8: case 0xd9: { const int b = op == 0xd8 ? 8 : 16; const int64_t mx = (1 << b) - 1;
      return lanes(a, s, b, [b, mx](uint64_t x, uint64_t y, int i) { return int64_t(sat(int64_t(lane(x, i, b)) - int64_t(lane(y, i, b)), 0, mx)); }); }
    case 0xd5: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return slane(x, i, 16) * slane(y, i, 16); });          // pmullw
    case 0xe5: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return (slane(x, i, 16) * slane(y, i, 16)) >> 16; });   // pmulhw
    case 0xe4: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return int64_t((lane(x, i, 16) * lane(y, i, 16)) >> 16); }); // pmulhuw
    case 0xf5: return lanes(a, s, 32, [](uint64_t x, uint64_t y, int i) {                                                        // pmaddwd
      return slane(x, 2 * i, 16) * slane(y, 2 * i, 16) + slane(x, 2 * i + 1, 16) * slane(y, 2 * i + 1, 16); });
    case 0xda: return lanes(a, s, 8, [](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, 8) < lane(y, i, 8) ? lane(x, i, 8) : lane(y, i, 8)); });   // pminub
    case 0xde: return lanes(a, s, 8, [](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, 8) > lane(y, i, 8) ? lane(x, i, 8) : lane(y, i, 8)); });   // pmaxub
    case 0xea: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return slane(x, i, 16) < slane(y, i, 16) ? slane(x, i, 16) : slane(y, i, 16); }); // pminsw
    case 0xee: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return slane(x, i, 16) > slane(y, i, 16) ? slane(x, i, 16) : slane(y, i, 16); }); // pmaxsw
    case 0xe0: return lanes(a, s, 8, [](uint64_t x, uint64_t y, int i) { return int64_t((lane(x, i, 8) + lane(y, i, 8) + 1) >> 1); });   // pavgb
    case 0xe3: return lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return int64_t((lane(x, i, 16) + lane(y, i, 16) + 1) >> 1); }); // pavgw
    case 0xf6: { // psadbw: the sum of the absolute byte differences, in the low word
      uint64_t sum = 0;
      for (int i = 0; i < 8; i++) { const int64_t d = int64_t(lane(a, i, 8)) - int64_t(lane(s, i, 8)); sum += uint64_t(d < 0 ? -d : d); }
      return sum;
    }
    case 0xdb: return a & s;
    case 0xdf: return ~a & s;
    case 0xeb: return a | s;
    case 0xef: return a ^ s;
    case 0xd1: case 0xd2: case 0xd3: return simdShift(a, s, 16 << (op - 0xd1), 0);   // psrlw/d/q
    case 0xe1: case 0xe2: return simdShift(a, s, 16 << (op - 0xe1), 1);              // psraw/d
    case 0xf1: case 0xf2: case 0xf3: return simdShift(a, s, 16 << (op - 0xf1), 2);   // psllw/d/q
  }
  return a;
}

/** pshufw/pshuflw: the four words of v picked by the 2-bit fields of imm. */
uint64_t simdShuffle4(uint64_t v, uint32_t imm) {
  uint64_t r = 0;
  for (int i = 0; i < 4; i++) r = put(r, i, 16, lane(v, (imm >> (2 * i)) & 3, 16));
  return r;
}

/** The sign bits of v's bytes (pmovmskb). */
uint32_t simdByteSigns(uint64_t v) {
  uint32_t m = 0;
  for (int i = 0; i < 8; i++) m |= uint32_t((v >> (8 * i + 7)) & 1) << i;
  return m;
}

/** An MMX operand from the ModRM r/m: a register or 64 bits of memory. */
uint64_t CPU::mmxRM() { return mod == 3 ? mm[rmf] : rq(eaSeg, eaOff); }

void CPU::mmxTouch() { fsetTop(0); ftw = 0; fpuUsed = 1; }

/** Physical register p as 80 bits in mm[p]/mmE[p] (from the FPU's double if the FPU wrote it last). */
void CPU::mmSync(int p) {
  if (mmRaw[p]) return;
  doubleToF80(fst[p], mm[p], mmE[p]);
  mmRaw[p] = 1;
}
/** An MMX instruction wrote mm[p]: the exponent becomes FFFFh, and the FPU sees that value. */
void CPU::mmWrote(int p) {
  mmE[p] = 0xffff; mmRaw[p] = 1;
  fst[p] = f80ToDouble(mm[p], 0xffff);
}

/** CR0.EM: #UD; CR0.TS: #NM (an MMX or SSE instruction). Returns false if it raised one. */
bool CPU::simdUsable() {
  if (__builtin_expect(!(cr[0] & 0xc), 1)) return true;
  if (cr[0] & 4) ud("MMX/SSE instruction with CR0.EM set (no FPU)"); else nm();
  return false;
}

/** Opcodes 0F 60-7F, C4/C5, D0-FF on MMX registers (no prefix). Returns false if `op` isn't one. */
bool CPU::mmx(uint32_t op) {
  const bool shiftImm = op >= 0x71 && op <= 0x73;
  const bool known = simdIntKnown(op) || op == 0x6e || op == 0x6f || op == 0x70 || shiftImm || op == 0x77 || op == 0x7e || op == 0x7f
    || op == 0xc4 || op == 0xc5 || op == 0xd7 || op == 0xe7 || op == 0xf7;
  if (!known) return false;
  if (!simdUsable()) return true;
  if (op == 0x77) { ftw = 0xffff; return true; } // emms
  modrm();
  mmxTouch();
  mmSync(regf);
  if (mod == 3) mmSync(rmf);
  uint64_t &d = mm[regf];
  if (shiftImm) { // 0F 71/72/73 /2 /4 /6 ib: shift mm (r/m) by an immediate
    const uint32_t cnt = fetch8();
    uint64_t &t = mm[rmf];
    const int bits = op == 0x71 ? 16 : op == 0x72 ? 32 : 64;
    if (mod != 3 || (regf != 2 && regf != 4 && regf != 6) || (bits == 64 && regf == 4)) { ud("Invalid MMX shift"); return true; }
    t = simdShift(t, cnt, bits, regf == 2 ? 0 : regf == 4 ? 1 : 2);
    mmWrote(rmf);
    return true;
  }
  switch (op) {
    case 0x6e: { const uint32_t v = mod == 3 ? r[rmf] : rd(eaSeg, eaOff); if (exc) return true; d = v; mmWrote(regf); return true; } // movd mm, r/m32
    case 0x7e: if (mod == 3) r[rmf] = uint32_t(mm[regf]); else wd(eaSeg, eaOff, uint32_t(mm[regf])); return true; // movd r/m32, mm
    case 0x6f: { const uint64_t v = mmxRM(); if (exc) return true; d = v; mmWrote(regf); return true; }    // movq mm, mm/m64
    case 0x7f: if (mod == 3) { mm[rmf] = mm[regf]; mmWrote(rmf); } else wq(eaSeg, eaOff, mm[regf]); return true; // movq mm/m64, mm
    case 0x70: { const uint64_t v = mmxRM(); const uint32_t imm = fetch8(); if (exc) return true; d = simdShuffle4(v, imm); mmWrote(regf); return true; } // pshufw
    case 0xc4: { // pinsrw mm, r32/m16, imm8
      const uint32_t v = mod == 3 ? r[rmf] & 0xffff : rw(eaSeg, eaOff), n = fetch8() & 3;
      if (exc) return true;
      d = (d & ~(0xffffull << (16 * n))) | (uint64_t(v) << (16 * n)); mmWrote(regf); return true;
    }
    case 0xc5: { const uint32_t n = fetch8() & 3; if (mod != 3) { ud("pextrw needs a register"); return true; } r[regf] = uint32_t(mm[rmf] >> (16 * n)) & 0xffff; return true; }
    case 0xd7: if (mod != 3) { ud("pmovmskb needs a register"); return true; } r[regf] = simdByteSigns(mm[rmf]); return true;
    case 0xe7: if (mod == 3) { ud("movntq needs a memory operand"); return true; } wq(eaSeg, eaOff, mm[regf]); return true;
    case 0xf7: { // maskmovq mm, mm: the bytes whose mask byte has its top bit set, to DS:(E)DI
      if (mod != 3) { ud("maskmovq needs registers"); return true; }
      const int seg = segOv >= 0 ? segOv : DS; const uint32_t di = a32 ? r[7] : r[7] & 0xffff;
      for (int i = 0; i < 8 && !exc; i++) if ((mm[rmf] >> (8 * i + 7)) & 1) wb(seg, di + i, uint32_t(mm[regf] >> (8 * i)) & 0xff);
      return true;
    }
  }
  const uint64_t s = mmxRM();
  if (exc) return true;
  d = simdInt(op, d, s);
  mmWrote(regf);
  return true;
}

} // namespace pa
