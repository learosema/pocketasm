// sse.cpp - SSE and SSE2 (Pentium III / Pentium 4): eight 128-bit registers xmm0..xmm7 and MXCSR.
//
// Floating point follows the CPU exactly, not wasm: x86's NaN rules (the first operand's NaN wins, an invalid operation
// gives the "indefinite" FFC00000h / FFF8000000000000h), all six exception flags (invalid, denormal, divide by zero,
// overflow, underflow with tininess before rounding, precision), the four rounding modes, DAZ and FTZ. Each operation
// is computed in round-to-nearest, together with the sign of its rounding error (exact - rounded: from the error-free
// sum, or from a long double, which is a 113-bit quad in wasm), which gives the precision flag and the directed roundings.
// An unmasked exception raises #XM (vector 19; #UD with CR4.OSXMMEXCPT clear) and leaves the destination unchanged.
//
// rcpps/rsqrtps compute 1/x and 1/sqrt(x) exactly rounded (a real CPU gives a 12-bit approximation, and sets no flags).
#include "cpu.h"
#include <cmath>
#include <cstring>

namespace pa {

uint64_t simdInt(uint32_t op, uint64_t a, uint64_t s);
bool simdIntKnown(uint32_t op);
uint64_t simdShift(uint64_t v, uint64_t cnt, int bits, int kind);
uint64_t simdShuffle4(uint64_t v, uint32_t imm);
uint32_t simdByteSigns(uint64_t v);

namespace {

enum : uint32_t { IE = 1, DE = 2, ZE = 4, OE = 8, UE = 16, PE = 32, DAZ = 64, FTZ = 0x8000, UM = 0x800 };
enum Op { ADD, SUB, MUL, DIV, SQRT, MIN, MAX, RCP, RSQRT };

inline float asF(uint32_t b) { float f; memcpy(&f, &b, 4); return f; }
inline uint32_t bitsF(float f) { uint32_t b; memcpy(&b, &f, 4); return b; }
inline double asD(uint64_t b) { double f; memcpy(&f, &b, 8); return f; }
inline uint64_t bitsD(double f) { uint64_t b; memcpy(&b, &f, 8); return b; }

// a format: single or double
struct Fmt { bool dbl; uint64_t sign, expMask, mantMask, quiet; double minNormal; };
const Fmt F32 = {false, 0x80000000u, 0x7f800000u, 0x7fffffu, 0x400000u, 1.17549435082228750797e-38};
const Fmt F64 = {true, 1ull << 63, 0x7ff0000000000000ull, 0xfffffffffffffull, 1ull << 51, 2.2250738585072013831e-308};
inline bool isNan(const Fmt &F, uint64_t v) { return (v & F.expMask) == F.expMask && (v & F.mantMask); }
inline bool isSnan(const Fmt &F, uint64_t v) { return isNan(F, v) && !(v & F.quiet); }
inline bool isDenorm(const Fmt &F, uint64_t v) { return !(v & F.expMask) && (v & F.mantMask); }
inline bool isInf(const Fmt &F, uint64_t v) { return (v & ~F.sign) == F.expMask; }
inline bool isZero(const Fmt &F, uint64_t v) { return !(v & ~F.sign); }
inline uint64_t indefinite(const Fmt &F) { return F.sign | F.expMask | F.quiet; }
inline double val(const Fmt &F, uint64_t v) { return F.dbl ? asD(v) : double(asF(uint32_t(v))); }
inline int sgn(long double x) { return x > 0 ? 1 : x < 0 ? -1 : 0; }

/** DAZ: a denormal operand counts as a zero of its sign; otherwise it sets DE. */
inline uint64_t operand(const Fmt &F, uint64_t v, uint32_t mx, uint32_t &f) {
  if (!isDenorm(F, v)) return v;
  if (mx & DAZ) return v & F.sign;
  f |= DE;
  return v;
}

/**
 * The result in F of an operation whose round-to-nearest value (as a double) is r, where dir is the sign of
 * (exact - r) in double precision (0: r is exact). Applies the rounding mode, FTZ, and sets OE, UE, PE.
 * `finite`: the operands were finite (an infinite r is an overflow then).
 */
uint64_t finish(const Fmt &F, double r, int dir, bool finite, uint32_t mx, uint32_t &f) {
  double v = r;
  if (!F.dbl) {
    const float rf = float(r); // (double rounding can't go wrong for + - * / sqrt: a double has more than 2 * 24 + 2 bits)
    if (double(rf) != r) dir = r > double(rf) ? 1 : -1;
    v = rf;
  }
  if (std::isinf(v) && finite) dir = v > 0 ? -1 : 1; // an overflow: the exact value is finite
  const double a = std::fabs(v);
  const bool tiny = !std::isinf(v) && (dir || v != 0) && (a < F.minNormal || (a == F.minNormal && dir * (v > 0 ? 1 : -1) < 0));
  bool overflow = std::isinf(v) && finite;
  const int rc = (mx >> 13) & 3;
  if (dir && rc) { // round down / up / toward zero instead of to nearest
    const double inf = INFINITY;
    bool step = false; double to = 0;
    if (rc == 1 && dir < 0) { step = true; to = -inf; }
    else if (rc == 2 && dir > 0) { step = true; to = inf; }
    else if (rc == 3 && ((dir < 0 && v > 0) || (dir > 0 && v < 0))) { step = true; to = 0; }
    if (step) v = F.dbl ? std::nextafter(v, to) : double(std::nextafterf(float(v), float(to)));
    if (std::isinf(v) && finite) overflow = true; // (rounded up past the largest number)
  }
  if (tiny) {
    if (!(mx & UM)) f |= UE;
    else if (mx & FTZ) { v = std::signbit(v) ? -0.0 : 0.0; f |= UE | PE; }
    else if (dir) f |= UE;
  }
  if (overflow) f |= OE | PE;
  if (dir) f |= PE;
  return F.dbl ? bitsD(v) : bitsF(float(v));
}

/** One lane of an arithmetic operation: a op b (sqrt, rcp, rsqrt: of b). */
uint64_t arith(const Fmt &F, Op op, uint64_t a, uint64_t b, uint32_t mx, uint32_t &f) {
  const uint64_t qa = a | F.quiet, qb = b | F.quiet;
  if (op == RCP || op == RSQRT) { // no flags (a real CPU's approximation sets none either)
    if (isNan(F, b)) return qb;
    uint32_t nf = 0;
    const double x = val(F, operand(F, b, mx, nf));
    if (op == RSQRT && x < 0) return indefinite(F);
    if (x == 0) return (b & F.sign) | F.expMask; // (an exact infinity, not an overflow)
    const double res = op == RCP ? 1.0 / x : 1.0 / std::sqrt(x);
    return finish(F, res, 0, true, mx | 0x1f80, nf);
  }
  if (op == MIN || op == MAX) { // any NaN, or both zero: the second operand, as it is
    if (isNan(F, a) || isNan(F, b)) { f |= IE; return b; }
    const double x = val(F, operand(F, a, mx, f)), y = val(F, operand(F, b, mx, f));
    return (op == MIN ? x < y : x > y) ? a : b;
  }
  if (op == SQRT) {
    if (isNan(F, b)) { if (isSnan(F, b)) f |= IE; return qb; }
    b = operand(F, b, mx, f);
    const double y = val(F, b);
    if (y < 0) { f |= IE; return indefinite(F); }
    if (y == 0 || std::isinf(y)) return b;
    const double r = std::sqrt(y);
    const long double e = (long double)y - (long double)r * r;
    return finish(F, r, sgn(e), true, mx, f);
  }
  if (isNan(F, a) || isNan(F, b)) {
    if (isSnan(F, a) || isSnan(F, b)) f |= IE;
    return isNan(F, a) ? qa : qb;
  }
  a = operand(F, a, mx, f); b = operand(F, b, mx, f);
  const double x = val(F, a), y = op == SUB ? -val(F, b) : val(F, b);
  const bool ia = isInf(F, a), ib = isInf(F, b);
  switch (op) {
    case ADD: case SUB: {
      if (ia && ib && std::signbit(x) != std::signbit(y)) { f |= IE; return indefinite(F); }
      const double r = x + y;
      if (ia || ib) return finish(F, r, 0, false, mx, f);
      // the error-free sum: r + e = x + y exactly (halved if an intermediate step overflows near the largest double)
      double bb = r - x, e = (x - (r - bb)) + (y - bb);
      if (!std::isfinite(e) && !std::isinf(r)) { const double hx = x * 0.5, hy = y * 0.5, hr = hx + hy; bb = hr - hx; e = (hx - (hr - bb)) + (hy - bb); }
      const int dir = std::isinf(r) ? 0 : (e > 0 ? 1 : e < 0 ? -1 : 0);
      // an exact zero: two zeros of one sign keep it; otherwise +0 (-0 when rounding down)
      if (r == 0 && dir == 0) return finish(F, std::signbit(x) == std::signbit(y) ? x : ((mx >> 13) & 3) == 1 ? -0.0 : 0.0, 0, true, mx, f);
      return finish(F, r, dir, true, mx, f);
    }
    case MUL: {
      if ((ia && isZero(F, b)) || (ib && isZero(F, a))) { f |= IE; return indefinite(F); }
      const double r = x * y;
      if (ia || ib) return finish(F, r, 0, false, mx, f);
      return finish(F, r, std::isinf(r) ? 0 : sgn((long double)x * y - r), true, mx, f);
    }
    case DIV: {
      if ((ia && ib) || (isZero(F, a) && isZero(F, b))) { f |= IE; return indefinite(F); }
      if (isZero(F, b) && !ia) { f |= ZE; return ((a ^ b) & F.sign) | F.expMask; }
      const double r = x / y;
      if (ia || ib) return finish(F, r, 0, false, mx, f);
      if (std::isinf(r)) return finish(F, r, 0, true, mx, f);
      return finish(F, r, sgn((long double)x - (long double)r * y) * (y > 0 ? 1 : -1), true, mx, f);
    }
    default: return a;
  }
}

/** cmpps predicates 0-7 (eq lt le unord neq nlt nle ord); lt/le/nlt/nle signal on any NaN, the others on an SNaN. */
uint64_t compare(const Fmt &F, int pred, uint64_t a, uint64_t b, uint32_t mx, uint32_t &f) {
  const bool un = isNan(F, a) || isNan(F, b);
  if (un && ((pred & 3) == 1 || (pred & 3) == 2 || isSnan(F, a) || isSnan(F, b))) f |= IE;
  bool res;
  if (un) res = pred == 3 || pred == 4 || pred == 5 || pred == 6;
  else {
    const double x = val(F, operand(F, a, mx, f)), y = val(F, operand(F, b, mx, f));
    switch (pred) {
      case 0: res = x == y; break;
      case 1: res = x < y; break;
      case 2: res = x <= y; break;
      case 4: res = x != y; break;
      case 5: res = !(x < y); break;
      case 6: res = !(x <= y); break;
      case 7: res = true; break;
      default: res = false; break;
    }
  }
  return res ? (F.dbl ? ~0ull : 0xffffffffull) : 0;
}

/** Float to int32 (cvtss2si, cvtps2dq ...): rounded by MXCSR (trunc: toward zero); NaN or too big: 80000000h and IE. */
uint32_t toInt(const Fmt &F, uint64_t v, bool trunc, uint32_t mx, uint32_t &f) {
  if (isNan(F, v)) { f |= IE; return 0x80000000u; }
  if ((mx & DAZ) && isDenorm(F, v)) v &= F.sign;
  const double x = val(F, v);
  const int rc = trunc ? 3 : (mx >> 13) & 3;
  const double r = rc == 0 ? std::nearbyint(x) : rc == 1 ? std::floor(x) : rc == 2 ? std::ceil(x) : std::trunc(x);
  if (!(r >= -2147483648.0 && r <= 2147483647.0)) { f |= IE; return 0x80000000u; }
  if (r != x) f |= PE;
  return uint32_t(int32_t(r));
}

/** An exact double (an int32, or a double being narrowed) to F, rounded by MXCSR. */
uint64_t fromExact(const Fmt &F, double x, uint32_t mx, uint32_t &f) { return finish(F, x, 0, !std::isinf(x), mx, f); }

/** cvtps2pd / cvtss2sd: exact; an SNaN becomes quiet (IE). */
uint64_t widen(uint32_t v, uint32_t mx, uint32_t &f) {
  if (isNan(F32, v)) { if (isSnan(F32, v)) f |= IE; return (uint64_t(v & 0x80000000u) << 32) | 0x7ff8000000000000ull | (uint64_t(v & 0x3fffff) << 29); }
  v = uint32_t(operand(F32, v, mx, f));
  return bitsD(double(asF(v)));
}

/** cvtpd2ps / cvtsd2ss: rounded by MXCSR; a NaN keeps its sign and top mantissa bits. */
uint32_t narrow(uint64_t v, uint32_t mx, uint32_t &f) {
  if (isNan(F64, v)) { if (isSnan(F64, v)) f |= IE; return uint32_t(v >> 32 & 0x80000000u) | 0x7fc00000u | uint32_t((v >> 29) & 0x3fffff); }
  v = operand(F64, v, mx, f);
  return uint32_t(fromExact(F32, asD(v), mx, f));
}

inline uint32_t d32(const uint64_t *x, int i) { return uint32_t(x[i >> 1] >> (32 * (i & 1))); }
inline void s32(uint64_t *x, int i, uint32_t v) { const int sh = 32 * (i & 1); x[i >> 1] = (x[i >> 1] & ~(0xffffffffull << sh)) | (uint64_t(v) << sh); }

} // namespace

/** Usable at all? CR0.EM or CR4.OSFXSR clear: #UD; CR0.TS: #NM. */
bool CPU::sseUsable() {
  if (__builtin_expect((cr[0] & 0xc) == 0 && (cr[4] & 0x200), 1)) { sseUsed = 1; return true; }
  if ((cr[0] & 4) || !(cr[4] & 0x200)) ud((cr[0] & 4) ? "SSE instruction with CR0.EM set" : "SSE instruction with CR4.OSFXSR clear (the OS hasn't enabled SSE)");
  else nm();
  return false;
}

/** A 16-byte memory operand of an instruction that wants it aligned: #GP(0) if it isn't. */
bool CPU::aligned16() {
  if (!((segBase(eaSeg) + (eaOff & offMask[eaSeg])) & 15)) return true;
  raise(13, 0, "General protection: a 16-byte SSE memory operand that isn't aligned to 16 bytes");
  return false;
}

/** The r/m operand as 128 bits: a register, or `n` bytes of memory (the rest zero); align: 16 bytes must be aligned. */
bool CPU::xmmRM(uint64_t *v, int n, bool align) {
  if (mod == 3) { v[0] = xmm[rmf][0]; v[1] = xmm[rmf][1]; return true; }
  if (n == 16 && align && !aligned16()) return false;
  v[1] = 0;
  if (n == 4) v[0] = rd(eaSeg, eaOff);
  else if (n == 2) v[0] = rw(eaSeg, eaOff);
  else { v[0] = rq(eaSeg, eaOff); if (n == 16) v[1] = rq(eaSeg, eaOff + 8); }
  return !exc;
}

/** Store 4, 8 or 16 bytes to the r/m operand (memory). */
void CPU::xmmStore(const uint64_t *v, int n, bool align) {
  if (n == 16 && align && !aligned16()) return;
  if (n == 4) wd(eaSeg, eaOff, uint32_t(v[0]));
  else { wq(eaSeg, eaOff, v[0]); if (n == 16) wq(eaSeg, eaOff + 8, v[1]); }
}

/** MXCSR gets the new flags; an unmasked one raises #XM (or #UD without CR4.OSXMMEXCPT). Returns false then. */
bool CPU::sseFlags(uint32_t f) {
  mxcsr |= f;
  if (!(f & ~(mxcsr >> 7) & 0x3f)) return true;
  if (cr[4] & 0x400) raise(19, -1, "SIMD floating-point exception (unmasked in MXCSR)");
  else raise(6, -1, "SIMD floating-point exception (unmasked in MXCSR, and CR4.OSXMMEXCPT is clear)");
  return false;
}

/** fxsave: the FPU, MXCSR and the xmm registers into 512 bytes (only the defined fields are written). */
void CPU::fxsave() {
  const uint32_t o = eaOff;
  ww(eaSeg, o, fcw); ww(eaSeg, o + 2, fsw);
  uint32_t tags = 0;
  for (int p = 0; p < 8; p++) if (((ftw >> (p * 2)) & 3) != 3) tags |= 1u << p;
  wb(eaSeg, o + 4, tags); ww(eaSeg, o + 6, fop & 0x7ff);
  wd(eaSeg, o + 8, fip); ww(eaSeg, o + 12, 0); wd(eaSeg, o + 16, fdp); ww(eaSeg, o + 20, 0);
  wd(eaSeg, o + 24, mxcsr); wd(eaSeg, o + 28, 0xffff);
  for (int i = 0; i < 8; i++) {
    uint64_t m; uint16_t se;
    const int p = fphys(i);
    if (mmRaw[p]) { m = mm[p]; se = mmE[p]; } else doubleToF80(fst[p], m, se);
    wq(eaSeg, o + 32 + 16 * i, m); ww(eaSeg, o + 40 + 16 * i, se);
  }
  for (int i = 0; i < 8; i++) { wq(eaSeg, o + 160 + 16 * i, xmm[i][0]); wq(eaSeg, o + 168 + 16 * i, xmm[i][1]); }
}

/** fxrstor: back from 512 bytes; reserved MXCSR bits set: #GP(0). */
void CPU::fxrstor() {
  const uint32_t o = eaOff;
  const uint32_t mx = rd(eaSeg, o + 24);
  if (exc) return;
  if (mx & ~0xffffu) { raise(13, 0, "General protection: fxrstor with reserved MXCSR bits set"); return; }
  const uint16_t cw = uint16_t(rw(eaSeg, o)), sw = uint16_t(rw(eaSeg, o + 2));
  const uint32_t tags = rb(eaSeg, o + 4), op = rw(eaSeg, o + 6), ip2 = rd(eaSeg, o + 8), dp = rd(eaSeg, o + 16);
  uint64_t m[8], x[8][2]; uint16_t se[8];
  for (int i = 0; i < 8; i++) { m[i] = rq(eaSeg, o + 32 + 16 * i); se[i] = uint16_t(rw(eaSeg, o + 40 + 16 * i)); }
  for (int i = 0; i < 8; i++) { x[i][0] = rq(eaSeg, o + 160 + 16 * i); x[i][1] = rq(eaSeg, o + 168 + 16 * i); }
  if (exc) return;
  fcw = cw; fsw = sw; fop = uint16_t(op & 0x7ff); fip = ip2; fdp = dp; mxcsr = mx;
  for (int i = 0; i < 8; i++) {
    const int p = fphys(i);
    mm[p] = m[i]; mmE[p] = se[i]; mmRaw[p] = 1;
    fst[p] = f80ToDouble(m[i], se[i]);
  }
  ftw = 0;
  for (int p = 0; p < 8; p++) {
    const double v = fst[p];
    fsetTag(p, !((tags >> p) & 1) ? 3 : v == 0 ? 1 : std::isfinite(v) ? 0 : 2);
  }
  for (int i = 0; i < 8; i++) { xmm[i][0] = x[i][0]; xmm[i][1] = x[i][1]; }
  fpuUsed = 1;
}

/** 0F AE: fxsave, fxrstor, ldmxcsr, stmxcsr, clflush (memory), lfence, mfence, sfence (registers). */
void CPU::sseAE() {
  modrm();
  if (mod == 3) {
    if (regf < 5) ud("Invalid opcode 0F AE");
    return; // lfence, mfence, sfence: nothing to wait for
  }
  switch (regf) {
    case 0: case 1:
      if (!simdUsable()) return;
      if ((segBase(eaSeg) + (eaOff & offMask[eaSeg])) & 15) { raise(13, 0, regf ? "General protection: fxrstor of an area not aligned to 16 bytes" : "General protection: fxsave to an area not aligned to 16 bytes"); return; }
      if (regf) fxrstor(); else fxsave();
      return;
    case 2: {
      if (!sseUsable()) return;
      const uint32_t v = rd(eaSeg, eaOff);
      if (exc) return;
      if (v & ~0xffffu) { raise(13, 0, "General protection: ldmxcsr with reserved bits set"); return; }
      mxcsr = v;
      return;
    }
    case 3: if (!sseUsable()) return; wd(eaSeg, eaOff, mxcsr); return;
    case 7: return; // clflush
    default: ud("Invalid opcode 0F AE");
  }
}

/** The SSE/SSE2 instructions (0F op with the mandatory prefix pfx: 0, 66h, F2h, F3h). Returns false if it isn't one. */
bool CPU::sse(uint32_t op, int pfx) {
  if (op == 0xae && pfx == 0) { sseAE(); return true; }
  if (op == 0x18 && pfx == 0) { modrm(); return true; }                                   // prefetch: a hint
  if (op == 0xc3 && pfx == 0) { modrm(); if (mod == 3) ud("movnti needs a memory operand"); else wd(eaSeg, eaOff, r[regf]); return true; }
  // the instructions on MMX registers (cvt*pi, movq2dq, movdq2q do MMX's FPU transition too)
  const bool mmxForm = pfx == 0 && (op == 0x2a || op == 0x2c || op == 0x2d);
  if (pfx == 0 && !mmxForm && op >= 0x60 && op != 0xc2 && op != 0xc6) return mmx(op);
  const bool fpScalar = pfx == 0xf3 || pfx == 0xf2;
  const bool dbl = pfx == 0x66 || pfx == 0xf2;
  const Fmt &F = dbl ? F64 : F32;
  const int lanes = dbl ? 2 : 4;
  // known? (so an unknown opcode gives #UD before anything is read)
  bool known;
  switch (op) {
    case 0x10: case 0x11: case 0x51: case 0x58: case 0x59: case 0x5a: case 0x5c: case 0x5d: case 0x5e: case 0x5f: case 0xc2: known = true; break;
    case 0x12: case 0x13: case 0x16: case 0x17: known = pfx == 0 || pfx == 0x66; break;
    case 0x14: case 0x15: case 0x28: case 0x29: case 0x2b: case 0x2e: case 0x2f: case 0x50: case 0x54: case 0x55: case 0x56: case 0x57: case 0xc6: known = pfx == 0 || pfx == 0x66; break;
    case 0x2a: case 0x2c: case 0x2d: known = true; break;
    case 0x52: case 0x53: known = pfx == 0 || pfx == 0xf3; break;
    case 0x5b: known = pfx != 0xf2; break;
    case 0x6c: case 0x6d: case 0x6e: case 0x71: case 0x72: case 0x73: case 0xc4: case 0xc5: case 0xd7: case 0xe7: case 0xf7: known = pfx == 0x66; break;
    case 0x6f: case 0x7f: known = pfx == 0x66 || pfx == 0xf3; break;
    case 0x70: case 0xd6: known = true; break;
    case 0x7e: known = pfx == 0x66 || pfx == 0xf3; break;
    case 0xe6: known = pfx != 0; break;
    default: known = pfx == 0x66 && simdIntKnown(op); break;
  }
  if (!known) return false;
  if (!sseUsable()) return true;
  modrm();
  uint64_t *d = xmm[regf];
  uint64_t s[2], t[2];
  const uint32_t mx = mxcsr;
  uint32_t f = 0;
  const int msz = fpScalar ? (dbl ? 8 : 4) : 16;

  switch (op) {
    case 0x10: case 0x11: { // movups movupd movss movsd
      if (op == 0x10) {
        if (!xmmRM(s, msz, false)) return true;
        if (mod == 3 && fpScalar) { if (dbl) d[0] = s[0]; else s32(d, 0, uint32_t(s[0])); }
        else { d[0] = s[0]; d[1] = s[1]; }
      } else if (mod == 3) {
        uint64_t *x = xmm[rmf];
        if (!fpScalar) { x[0] = d[0]; x[1] = d[1]; } else if (dbl) x[0] = d[0]; else s32(x, 0, uint32_t(d[0]));
      } else xmmStore(d, msz, false);
      return true;
    }
    case 0x12: case 0x16: // movlps/movlpd/movhps/movhpd xmm, m64; movhlps/movlhps xmm, xmm
      if (mod == 3) {
        if (pfx) { ud("Invalid operand"); return true; }
        if (op == 0x12) d[0] = xmm[rmf][1]; else d[1] = xmm[rmf][0];
      } else { const uint64_t v = rq(eaSeg, eaOff); if (exc) return true; d[op == 0x12 ? 0 : 1] = v; }
      return true;
    case 0x13: case 0x17: if (mod == 3) { ud("Invalid operand"); return true; } wq(eaSeg, eaOff, d[op == 0x13 ? 0 : 1]); return true;
    case 0x14: case 0x15: { // unpcklps/pd, unpckhps/pd
      if (!xmmRM(s, 16, true)) return true;
      const uint64_t a0 = d[0], a1 = d[1];
      if (dbl) { if (op == 0x14) d[1] = s[0]; else { d[0] = a1; d[1] = s[1]; } }
      else {
        const uint64_t a = op == 0x14 ? a0 : a1, b = op == 0x14 ? s[0] : s[1];
        d[0] = (a & 0xffffffffull) | (b << 32); d[1] = (a >> 32) | (b & 0xffffffff00000000ull);
      }
      return true;
    }
    case 0x28: if (!xmmRM(s, 16, true)) return true; d[0] = s[0]; d[1] = s[1]; return true;   // movaps movapd
    case 0x29: if (mod == 3) { xmm[rmf][0] = d[0]; xmm[rmf][1] = d[1]; } else xmmStore(d, 16, true); return true;
    case 0x2b: if (mod == 3) { ud("movntps needs a memory operand"); return true; } xmmStore(d, 16, true); return true;
    case 0x2a: { // cvtpi2ps cvtpi2pd (mm/m64), cvtsi2ss cvtsi2sd (r/m32)
      if (fpScalar) {
        const uint32_t v = mod == 3 ? r[rmf] : rd(eaSeg, eaOff);
        if (exc) return true;
        const uint64_t res = fromExact(F, double(int32_t(v)), mx, f);
        if (!sseFlags(f)) return true;
        if (dbl) d[0] = res; else s32(d, 0, uint32_t(res));
        return true;
      }
      uint64_t v;
      if (mod == 3) { mmxTouch(); mmSync(rmf); v = mm[rmf]; } else { v = rq(eaSeg, eaOff); if (exc) return true; }
      const uint64_t lo = fromExact(F, double(int32_t(uint32_t(v))), mx, f), hi = fromExact(F, double(int32_t(uint32_t(v >> 32))), mx, f);
      if (!sseFlags(f)) return true;
      if (dbl) { d[0] = lo; d[1] = hi; } else d[0] = (lo & 0xffffffffull) | (hi << 32);
      return true;
    }
    case 0x2c: case 0x2d: { // cvt(t)ps2pi cvt(t)pd2pi (mm), cvt(t)ss2si cvt(t)sd2si (r32)
      const bool tr = op == 0x2c;
      if (fpScalar) {
        if (!xmmRM(s, msz, false)) return true;
        const uint32_t v = toInt(F, dbl ? s[0] : uint32_t(s[0]), tr, mx, f);
        if (!sseFlags(f)) return true;
        r[regf] = v;
        return true;
      }
      if (!xmmRM(s, dbl ? 16 : 8, true)) return true;
      const uint32_t lo = toInt(F, dbl ? s[0] : uint32_t(s[0]), tr, mx, f), hi = toInt(F, dbl ? s[1] : s[0] >> 32, tr, mx, f);
      if (!sseFlags(f)) return true;
      mmxTouch(); mmSync(regf);
      mm[regf] = lo | (uint64_t(hi) << 32); mmWrote(regf);
      return true;
    }
    case 0x2e: case 0x2f: { // ucomiss ucomisd comiss comisd
      if (!xmmRM(s, dbl ? 8 : 4, false)) return true;
      const uint64_t a = dbl ? d[0] : uint32_t(d[0]), b = dbl ? s[0] : uint32_t(s[0]);
      uint32_t res;
      if (isNan(F, a) || isNan(F, b)) { if (op == 0x2f || isSnan(F, a) || isSnan(F, b)) f |= IE; res = ZF | PF | CF; }
      else { const double x = val(F, operand(F, a, mx, f)), y = val(F, operand(F, b, mx, f)); res = x < y ? CF : x == y ? ZF : 0; }
      if (!sseFlags(f)) return true;
      fl = (fl & ~(ZF | PF | CF | OF | SF | AF)) | res;
      return true;
    }
    case 0x50: { // movmskps movmskpd
      if (mod != 3) { ud("movmskps needs a register"); return true; }
      const uint64_t *x = xmm[rmf];
      r[regf] = dbl ? uint32_t((x[0] >> 63) | ((x[1] >> 63) << 1)) : uint32_t(((x[0] >> 31) & 1) | ((x[0] >> 62) & 2) | (((x[1] >> 31) & 1) << 2) | ((x[1] >> 63) << 3));
      return true;
    }
    case 0x54: case 0x55: case 0x56: case 0x57: // andps andnps orps xorps (and pd)
      if (!xmmRM(s, 16, true)) return true;
      for (int i = 0; i < 2; i++) d[i] = op == 0x54 ? d[i] & s[i] : op == 0x55 ? ~d[i] & s[i] : op == 0x56 ? d[i] | s[i] : d[i] ^ s[i];
      return true;
    case 0x51: case 0x52: case 0x53: case 0x58: case 0x59: case 0x5c: case 0x5d: case 0x5e: case 0x5f: { // arithmetic
      if (!xmmRM(s, msz, true)) return true;
      const Op o = op == 0x51 ? SQRT : op == 0x52 ? RSQRT : op == 0x53 ? RCP : op == 0x58 ? ADD : op == 0x59 ? MUL : op == 0x5c ? SUB : op == 0x5d ? MIN : op == 0x5e ? DIV : MAX;
      t[0] = d[0]; t[1] = d[1];
      const int n = fpScalar ? 1 : lanes;
      for (int i = 0; i < n; i++) {
        if (dbl) t[i] = arith(F, o, d[i], s[i], mx, f);
        else s32(t, i, uint32_t(arith(F, o, d32(d, i), d32(s, i), mx, f)));
      }
      if (!sseFlags(f)) return true;
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0xc2: { // cmpps cmppd cmpss cmpsd
      if (!xmmRM(s, msz, true)) return true;
      const int pred = int(fetch8() & 7);
      t[0] = d[0]; t[1] = d[1];
      const int n = fpScalar ? 1 : lanes;
      for (int i = 0; i < n; i++) {
        if (dbl) t[i] = compare(F, pred, d[i], s[i], mx, f);
        else s32(t, i, uint32_t(compare(F, pred, d32(d, i), d32(s, i), mx, f)));
      }
      if (!sseFlags(f)) return true;
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0x5a: { // cvtps2pd cvtpd2ps cvtss2sd cvtsd2ss
      const bool fromSingle = pfx == 0 || pfx == 0xf3;
      if (!xmmRM(s, pfx == 0 ? 8 : msz, pfx == 0x66)) return true;
      t[0] = d[0]; t[1] = d[1];
      if (pfx == 0) { t[0] = widen(uint32_t(s[0]), mx, f); t[1] = widen(uint32_t(s[0] >> 32), mx, f); }
      else if (pfx == 0x66) { t[0] = narrow(s[0], mx, f) | (uint64_t(narrow(s[1], mx, f)) << 32); t[1] = 0; }
      else if (fromSingle) t[0] = widen(uint32_t(s[0]), mx, f);
      else s32(t, 0, narrow(s[0], mx, f));
      if (!sseFlags(f)) return true;
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0x5b: { // cvtdq2ps cvtps2dq cvttps2dq
      if (!xmmRM(s, 16, true)) return true;
      for (int i = 0; i < 4; i++) s32(t, i, pfx == 0 ? uint32_t(fromExact(F32, double(int32_t(d32(s, i))), mx, f)) : toInt(F32, d32(s, i), pfx == 0xf3, mx, f));
      if (!sseFlags(f)) return true;
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0xe6: { // cvttpd2dq cvtdq2pd cvtpd2dq
      if (!xmmRM(s, pfx == 0xf3 ? 8 : 16, pfx != 0xf3)) return true;
      if (pfx == 0xf3) { t[0] = bitsD(double(int32_t(uint32_t(s[0])))); t[1] = bitsD(double(int32_t(uint32_t(s[0] >> 32)))); }
      else { t[0] = toInt(F64, s[0], pfx == 0x66, mx, f) | (uint64_t(toInt(F64, s[1], pfx == 0x66, mx, f)) << 32); t[1] = 0; }
      if (!sseFlags(f)) return true;
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0xc6: { // shufps shufpd
      if (!xmmRM(s, 16, true)) return true;
      const uint32_t imm = fetch8();
      if (dbl) { t[0] = d[imm & 1]; t[1] = s[(imm >> 1) & 1]; }
      else { s32(t, 0, d32(d, imm & 3)); s32(t, 1, d32(d, (imm >> 2) & 3)); s32(t, 2, d32(s, (imm >> 4) & 3)); s32(t, 3, d32(s, (imm >> 6) & 3)); }
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    // ---- 128-bit integers (66h) and the moves between the register files
    case 0x6e: { const uint32_t v = mod == 3 ? r[rmf] : rd(eaSeg, eaOff); if (exc) return true; d[0] = v; d[1] = 0; return true; } // movd xmm, r/m32
    case 0x7e:
      if (pfx == 0xf3) { if (!xmmRM(s, 8, false)) return true; d[0] = s[0]; d[1] = 0; return true; }       // movq xmm, xmm/m64
      if (mod == 3) r[rmf] = uint32_t(d[0]); else wd(eaSeg, eaOff, uint32_t(d[0]));                         // movd r/m32, xmm
      return true;
    case 0xd6:
      if (pfx == 0x66) { if (mod == 3) { xmm[rmf][0] = d[0]; xmm[rmf][1] = 0; } else wq(eaSeg, eaOff, d[0]); return true; } // movq xmm/m64, xmm
      if (mod != 3) { ud("Invalid operand"); return true; }
      mmxTouch();
      if (pfx == 0xf3) { mmSync(rmf); d[0] = mm[rmf]; d[1] = 0; }                // movq2dq xmm, mm
      else if (pfx == 0xf2) { mmSync(regf); mm[regf] = xmm[rmf][0]; mmWrote(regf); } // movdq2q mm, xmm
      else { ud("Invalid opcode 0F D6"); }
      return true;
    case 0x6f: if (!xmmRM(s, 16, pfx == 0x66)) return true; d[0] = s[0]; d[1] = s[1]; return true;               // movdqa movdqu
    case 0x7f: if (mod == 3) { xmm[rmf][0] = d[0]; xmm[rmf][1] = d[1]; } else xmmStore(d, 16, pfx == 0x66); return true;
    case 0xe7: if (mod == 3) { ud("movntdq needs a memory operand"); return true; } xmmStore(d, 16, true); return true;
    case 0x70: { // pshufd pshufhw pshuflw
      if (!xmmRM(s, 16, true)) return true;
      const uint32_t imm = fetch8();
      if (pfx == 0x66) for (int i = 0; i < 4; i++) s32(t, i, d32(s, (imm >> (2 * i)) & 3));
      else if (pfx == 0xf3) { t[0] = s[0]; t[1] = simdShuffle4(s[1], imm); }
      else if (pfx == 0xf2) { t[0] = simdShuffle4(s[0], imm); t[1] = s[1]; }
      else { ud("Invalid opcode 0F 70"); return true; }
      d[0] = t[0]; d[1] = t[1];
      return true;
    }
    case 0x71: case 0x72: case 0x73: { // shifts by an immediate; psrldq, pslldq (bytes)
      const uint32_t cnt = fetch8();
      if (mod != 3) { ud("Invalid operand for a shift"); return true; }
      uint64_t *x = xmm[rmf];
      if (op == 0x73 && (regf == 3 || regf == 7)) {
        uint8_t b[16], o[16] = {};
        memcpy(b, x, 16);
        for (int i = 0; i < 16; i++) {
          const int from = regf == 3 ? i + int(cnt) : i - int(cnt);
          if (cnt < 16 && from >= 0 && from < 16) o[i] = b[from];
        }
        memcpy(x, o, 16);
        return true;
      }
      const int bits = op == 0x71 ? 16 : op == 0x72 ? 32 : 64;
      if ((regf != 2 && regf != 4 && regf != 6) || (bits == 64 && regf == 4)) { ud("Invalid shift"); return true; }
      for (int i = 0; i < 2; i++) x[i] = simdShift(x[i], cnt, bits, regf == 2 ? 0 : regf == 4 ? 1 : 2);
      return true;
    }
    case 0x6c: case 0x6d: if (!xmmRM(s, 16, true)) return true; if (op == 0x6c) d[1] = s[0]; else { d[0] = d[1]; d[1] = s[1]; } return true; // punpcklqdq punpckhqdq
    case 0xc4: { // pinsrw xmm, r32/m16, imm8
      const uint32_t v = mod == 3 ? r[rmf] & 0xffff : rw(eaSeg, eaOff), n = fetch8() & 7;
      if (exc) return true;
      d[n >> 2] = (d[n >> 2] & ~(0xffffull << (16 * (n & 3)))) | (uint64_t(v) << (16 * (n & 3)));
      return true;
    }
    case 0xc5: { const uint32_t n = fetch8() & 7; if (mod != 3) { ud("pextrw needs a register"); return true; } r[regf] = uint32_t(xmm[rmf][n >> 2] >> (16 * (n & 3))) & 0xffff; return true; }
    case 0xd7: if (mod != 3) { ud("pmovmskb needs a register"); return true; } r[regf] = simdByteSigns(xmm[rmf][0]) | (simdByteSigns(xmm[rmf][1]) << 8); return true;
    case 0xf7: { // maskmovdqu
      if (mod != 3) { ud("maskmovdqu needs registers"); return true; }
      const int seg = segOv >= 0 ? segOv : DS; const uint32_t di = a32 ? r[7] : r[7] & 0xffff;
      for (int i = 0; i < 16 && !exc; i++) if ((xmm[rmf][i >> 3] >> (8 * (i & 7) + 7)) & 1) wb(seg, di + i, uint32_t(d[i >> 3] >> (8 * (i & 7))) & 0xff);
      return true;
    }
    default: { // the packed integer operations, on both halves
      if (!xmmRM(s, 16, true)) return true;
      if ((op >= 0x60 && op <= 0x62) || (op >= 0x68 && op <= 0x6a)) { // unpack: the low (high) halves interleaved
        const bool hi = op >= 0x68; const uint32_t lo = hi ? op - 8 : op;
        const uint64_t a = d[hi], b = s[hi];
        d[0] = simdInt(lo, a, b); d[1] = simdInt(lo + 8, a, b);
      } else if (op == 0x63 || op == 0x67 || op == 0x6b) { // pack: d's lanes, then s's
        t[0] = simdInt(op, d[0], d[1]); t[1] = simdInt(op, s[0], s[1]);
        d[0] = t[0]; d[1] = t[1];
      } else if ((op >= 0xd1 && op <= 0xd3) || op == 0xe1 || op == 0xe2 || (op >= 0xf1 && op <= 0xf3)) { // shifts: the count is the low quadword
        const uint64_t c = s[0];
        d[0] = simdInt(op, d[0], c); d[1] = simdInt(op, d[1], c);
      } else { d[0] = simdInt(op, d[0], s[0]); d[1] = simdInt(op, d[1], s[1]); }
      return true;
    }
  }
}

} // namespace pa
