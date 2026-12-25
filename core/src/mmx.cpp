// mmx.cpp - MMX (Pentium MMX): eight 64-bit registers mm0..mm7 with packed byte/word/dword/qword arithmetic.
// They are the FPU's registers, as on a real CPU: mmN is the mantissa of physical register N. An MMX instruction sets
// the FPU's TOP to 0 and all tags to valid; what it writes gets the exponent FFFFh (so the FPU sees NaN or infinity);
// EMMS empties the tags. FSAVE/FRSTOR (and 80-bit loads and stores) keep an MMX value exactly.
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
} // namespace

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

/** Opcodes 0F 60-7F and D0-FF (the MMX ones). Returns false if `op` isn't one. */
bool CPU::mmx(uint32_t op) {
  auto unpack = [](uint64_t a, uint64_t b, int bits, bool high) {
    uint64_t r = 0; const int n = 32 / bits;
    for (int i = 0; i < n; i++) {
      r = put(r, 2 * i, bits, lane(a, i + (high ? n : 0), bits));
      r = put(r, 2 * i + 1, bits, lane(b, i + (high ? n : 0), bits));
    }
    return r;
  };
  // lane-wise operations: f(a, b) on lanes of `bits`
  auto lanes = [](uint64_t a, uint64_t b, int bits, auto f) {
    uint64_t r = 0;
    for (int i = 0; i < 64 / bits; i++) r = put(r, i, bits, uint64_t(f(a, b, i)));
    return r;
  };
  if (op == 0x77) { ftw = 0xffff; return true; } // emms
  const bool shiftImm = op >= 0x71 && op <= 0x73;
  const bool known = (op >= 0x60 && op <= 0x6b) || op == 0x6e || op == 0x6f || shiftImm || (op >= 0x74 && op <= 0x76) || op == 0x7e || op == 0x7f
    || op == 0xd1 || op == 0xd2 || op == 0xd3 || op == 0xd5 || op == 0xd8 || op == 0xd9 || op == 0xdb || op == 0xdc || op == 0xdd || op == 0xdf
    || op == 0xe1 || op == 0xe2 || op == 0xe5 || op == 0xe8 || op == 0xe9 || op == 0xeb || op == 0xec || op == 0xed || op == 0xef
    || op == 0xf1 || op == 0xf2 || op == 0xf3 || op == 0xf5 || op == 0xf8 || op == 0xf9 || op == 0xfa || op == 0xfc || op == 0xfd || op == 0xfe;
  if (!known) return false;
  modrm();
  mmxTouch();
  mmSync(regf);
  if (mod == 3) mmSync(rmf);
  uint64_t &d = mm[regf];
  if (shiftImm) { // 0F 71/72/73 /2 /4 /6 ib: shift mm (r/m) by an immediate
    const uint32_t cnt = fetch8();
    uint64_t &t = mm[rmf];
    const int bits = op == 0x71 ? 16 : op == 0x72 ? 32 : 64;
    if (mod != 3 || (regf != 2 && regf != 4 && regf != 6) || (bits == 64 && regf == 4)) { fault("Invalid MMX shift"); return true; }
    t = mmxShift(t, cnt, bits, regf == 2 ? 0 : regf == 4 ? 1 : 2);
    mmWrote(rmf);
    return true;
  }
  switch (op) {
    case 0x6e: d = mod == 3 ? r[rmf] : rd(eaSeg, eaOff); mmWrote(regf); return true;          // movd mm, r/m32
    case 0x7e: if (mod == 3) r[rmf] = uint32_t(mm[regf]); else wd(eaSeg, eaOff, uint32_t(mm[regf])); return true; // movd r/m32, mm
    case 0x6f: d = mmxRM(); mmWrote(regf); return true;                                       // movq mm, mm/m64
    case 0x7f: if (mod == 3) { mm[rmf] = mm[regf]; mmWrote(rmf); } else wq(eaSeg, eaOff, mm[regf]); return true; // movq mm/m64, mm
  }
  const uint64_t s = mmxRM(), a = d;
  switch (op) {
    case 0x60: d = unpack(a, s, 8, false); break;
    case 0x61: d = unpack(a, s, 16, false); break;
    case 0x62: d = unpack(a, s, 32, false); break;
    case 0x68: d = unpack(a, s, 8, true); break;
    case 0x69: d = unpack(a, s, 16, true); break;
    case 0x6a: d = unpack(a, s, 32, true); break;
    case 0x63: case 0x6b: case 0x67: { // packsswb, packssdw, packuswb: a's lanes, then s's, narrowed with saturation
      const int from = op == 0x6b ? 32 : 16, to = from / 2, n = 64 / from;
      uint64_t r2 = 0;
      for (int i = 0; i < 2 * n; i++) {
        const int64_t v = slane(i < n ? a : s, i % n, from);
        const int32_t x = op == 0x67 ? sat(v, 0, 255) : to == 8 ? sat(v, -128, 127) : sat(v, -32768, 32767);
        r2 = put(r2, i, to, uint64_t(uint32_t(x)));
      }
      d = r2;
      break;
    }
    case 0x64: case 0x65: case 0x66: { const int b = 8 << (op - 0x64); d = lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return slane(x, i, b) > slane(y, i, b) ? -1 : 0; }); break; }
    case 0x74: case 0x75: case 0x76: { const int b = 8 << (op - 0x74); d = lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return lane(x, i, b) == lane(y, i, b) ? -1 : 0; }); break; }
    case 0xfc: case 0xfd: case 0xfe: { const int b = 8 << (op - 0xfc); d = lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, b) + lane(y, i, b)); }); break; }
    case 0xf8: case 0xf9: case 0xfa: { const int b = 8 << (op - 0xf8); d = lanes(a, s, b, [b](uint64_t x, uint64_t y, int i) { return int64_t(lane(x, i, b) - lane(y, i, b)); }); break; }
    case 0xec: case 0xed: { const int b = op == 0xec ? 8 : 16; const int64_t hi = (1 << (b - 1)) - 1;
      d = lanes(a, s, b, [b, hi](uint64_t x, uint64_t y, int i) { return int64_t(sat(slane(x, i, b) + slane(y, i, b), -hi - 1, hi)); }); break; }
    case 0xe8: case 0xe9: { const int b = op == 0xe8 ? 8 : 16; const int64_t hi = (1 << (b - 1)) - 1;
      d = lanes(a, s, b, [b, hi](uint64_t x, uint64_t y, int i) { return int64_t(sat(slane(x, i, b) - slane(y, i, b), -hi - 1, hi)); }); break; }
    case 0xdc: case 0xdd: { const int b = op == 0xdc ? 8 : 16; const int64_t mx = (1 << b) - 1;
      d = lanes(a, s, b, [b, mx](uint64_t x, uint64_t y, int i) { return int64_t(sat(int64_t(lane(x, i, b) + lane(y, i, b)), 0, mx)); }); break; }
    case 0xd8: case 0xd9: { const int b = op == 0xd8 ? 8 : 16; const int64_t mx = (1 << b) - 1;
      d = lanes(a, s, b, [b, mx](uint64_t x, uint64_t y, int i) { return int64_t(sat(int64_t(lane(x, i, b)) - int64_t(lane(y, i, b)), 0, mx)); }); break; }
    case 0xd5: d = lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return slane(x, i, 16) * slane(y, i, 16); }); break;        // pmullw
    case 0xe5: d = lanes(a, s, 16, [](uint64_t x, uint64_t y, int i) { return (slane(x, i, 16) * slane(y, i, 16)) >> 16; }); break; // pmulhw
    case 0xf5: d = lanes(a, s, 32, [](uint64_t x, uint64_t y, int i) {                                                            // pmaddwd
      return slane(x, 2 * i, 16) * slane(y, 2 * i, 16) + slane(x, 2 * i + 1, 16) * slane(y, 2 * i + 1, 16); }); break;
    case 0xdb: d = a & s; break;
    case 0xdf: d = ~a & s; break;
    case 0xeb: d = a | s; break;
    case 0xef: d = a ^ s; break;
    case 0xd1: case 0xd2: case 0xd3: d = mmxShift(a, s, 16 << (op - 0xd1), 0); break;   // psrlw/d/q
    case 0xe1: case 0xe2: d = mmxShift(a, s, 16 << (op - 0xe1), 1); break;              // psraw/d
    case 0xf1: case 0xf2: case 0xf3: d = mmxShift(a, s, 16 << (op - 0xf1), 2); break;   // psllw/d/q
  }
  mmWrote(regf);
  return true;
}

/** kind 0 = logical right, 1 = arithmetic right, 2 = left; lanes of `bits`; counts beyond the lane width clear it (or fill with the sign). */
uint64_t CPU::mmxShift(uint64_t v, uint64_t cnt, int bits, int kind) {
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

} // namespace pa
