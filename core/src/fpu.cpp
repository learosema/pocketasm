// fpu.cpp - the x87 FPU (387, plus the P6's fcomi/fcmov): eight registers as a stack, the status, control and tag
// words. Values are kept as doubles; loads and stores of the 80-bit format convert exactly (a double fits into it).
// Exceptions are always handled as masked (the result is the "indefinite" value, the flag is set in the status word).
#include "cpu.h"
#include <cmath>
#include <cstring>

namespace pa {

namespace {
enum : uint16_t { IE = 1, DE = 2, ZE = 4, OE = 8, UE = 16, PE = 32, SF_ = 64, ES_ = 128, C0 = 0x100, C1 = 0x200, C2 = 0x400, C3 = 0x4000, B_ = 0x8000 };
constexpr uint16_t CCMASK = C0 | C1 | C2 | C3;
inline double indefinite() { uint64_t b = 0xfff8000000000000ull; double d; std::memcpy(&d, &b, 8); return d; }
inline uint64_t bitsOf(double d) { uint64_t b; std::memcpy(&b, &d, 8); return b; }
const double TWO63 = 9223372036854775808.0;
} // namespace

void CPU::fpuReset() {
  fcw = 0x037f; fsw = 0; ftw = 0xffff; fdp = 0; fip = 0; fop = 0;
  for (auto &v : fst) v = 0;
}

/* ------------------------------------------------------------ the register stack */

int CPU::ftop() const { return (fsw >> 11) & 7; }
void CPU::fsetTop(int t) { fsw = uint16_t((fsw & ~0x3800) | ((t & 7) << 11)); }
int CPU::fphys(int i) const { return (ftop() + i) & 7; }
bool CPU::fempty(int i) const { return ((ftw >> (fphys(i) * 2)) & 3) == 3; }
/** The tag word (ftw) only keeps empty (3) or not (0); a program sees the class of a value from fullTags(). */
static uint16_t tagOf(double v) { return v == 0 ? 1 : std::isfinite(v) ? 0 : 2; }
void CPU::fsetTag(int phys, uint16_t t) { ftw = uint16_t((ftw & ~(3 << (phys * 2))) | (t << (phys * 2))); }

/** ST(i); an empty register is a stack underflow (IE, SF; C1 = 0) and reads as the indefinite value. */
double CPU::fget(int i) {
  if (fempty(i)) { fsw = uint16_t((fsw | IE | SF_) & ~C1); return indefinite(); }
  return fst[fphys(i)];
}
void CPU::fput(int i, double v) { const int p = fphys(i); fst[p] = v; mmRaw[p] = 0; fsetTag(p, 0); }
/** Pushes v; if ST(7) wasn't empty, a stack overflow (IE, SF, C1 = 1) pushes the indefinite value instead. */
void CPU::fpush(double v) {
  const int t = (ftop() - 1) & 7;
  if (((ftw >> (t * 2)) & 3) != 3) { fsw |= IE | SF_ | C1; v = indefinite(); }
  fsetTop(t);
  fst[t] = v; mmRaw[t] = 0; fsetTag(t, 0);
}
void CPU::fpop() { fsetTag(ftop(), 3); fsetTop(ftop() + 1); }

/** An arithmetic result: invalid operations (0/0, inf - inf, ...) give the indefinite value with IE. */
double CPU::fresult(double r, double a, double b) {
  if (std::isnan(r) && !std::isnan(a) && !std::isnan(b)) { fsw |= IE; return indefinite(); }
  return r;
}

/* ------------------------------------------------------------ memory formats */

uint64_t CPU::rq(int seg, uint32_t off) const { return uint64_t(rd(seg, off)) | (uint64_t(rd(seg, off + 4)) << 32); }
void CPU::wq(int seg, uint32_t off, uint64_t v) { wd(seg, off, uint32_t(v)); wd(seg, off + 4, uint32_t(v >> 32)); }

double CPU::rdReal(int sz) {
  if (sz == 4) { uint32_t b = rd(eaSeg, eaOff); float f; std::memcpy(&f, &b, 4); return f; }
  if (sz == 8) { uint64_t b = rq(eaSeg, eaOff); double d; std::memcpy(&d, &b, 8); return d; }
  return f80ToDouble(rq(eaSeg, eaOff), rw(eaSeg, eaOff + 8));
}

void CPU::wrReal(int sz, double v) {
  if (sz == 4) {
    const float f = float(v);
    if (std::isinf(f) && std::isfinite(v)) fsw |= OE;
    uint32_t b; std::memcpy(&b, &f, 4); wd(eaSeg, eaOff, b);
  } else if (sz == 8) wq(eaSeg, eaOff, bitsOf(v));
  else { uint64_t m; uint16_t se; doubleToF80(v, m, se); wq(eaSeg, eaOff, m); ww(eaSeg, eaOff + 8, se); }
}

double CPU::f80ToDouble(uint64_t m, uint16_t se) {
  const bool neg = se & 0x8000;
  const int e = se & 0x7fff;
  double v;
  if (e == 0 && m == 0) v = 0;
  else if (e == 0x7fff) v = (m << 1) == 0 ? INFINITY : indefinite();
  else v = std::ldexp(double(m), e - 16383 - 63); // (64 -> 53 bits: rounded to nearest)
  return neg && !std::isnan(v) ? -v : v;
}

void CPU::doubleToF80(double v, uint64_t &m, uint16_t &se) {
  const uint16_t sign = std::signbit(v) ? 0x8000 : 0;
  if (v == 0) { m = 0; se = sign; return; }
  if (std::isinf(v)) { m = 1ull << 63; se = sign | 0x7fff; return; }
  if (std::isnan(v)) { m = 0xc000000000000000ull | ((bitsOf(v) & 0x7ffffffffffffull) << 11); se = sign | 0x7fff; return; }
  int e;
  const double f = std::frexp(std::fabs(v), &e); // [0.5, 1)
  m = uint64_t(std::ldexp(f, 64));
  se = uint16_t(sign | (e - 1 + 16383));
}

/** Rounds by the control word's rounding control (nearest even, down, up, toward zero). */
double CPU::fround(double v) const {
  switch ((fcw >> 10) & 3) {
    case 0: return std::nearbyint(v);
    case 1: return std::floor(v);
    case 2: return std::ceil(v);
    default: return std::trunc(v);
  }
}

/** Stores ST(0) as a `bytes`-byte integer (rounded); out of range or NaN: the integer indefinite value, IE. */
void CPU::fistore(int bytes, double v) {
  const double r = fround(v);
  const double lim = bytes == 2 ? 32768.0 : bytes == 4 ? 2147483648.0 : TWO63;
  int64_t n;
  if (std::isnan(r) || r >= lim || r < -lim) { fsw |= IE; n = bytes == 2 ? -32768 : bytes == 4 ? int64_t(INT32_MIN) : INT64_MIN; }
  else n = int64_t(r);
  if (bytes == 2) ww(eaSeg, eaOff, uint32_t(n) & 0xffff);
  else if (bytes == 4) wd(eaSeg, eaOff, uint32_t(n));
  else wq(eaSeg, eaOff, uint64_t(n));
}

/* ------------------------------------------------------------ comparisons */

/** C3 C2 C0 for a < b etc.: greater 000, less 001, equal 100, unordered 111 (IE unless `quiet`). */
void CPU::fcompare(double a, double b, bool quiet) {
  fsw &= ~CCMASK;
  if (std::isnan(a) || std::isnan(b)) { fsw |= C3 | C2 | C0; if (!quiet) fsw |= IE; }
  else if (a < b) fsw |= C0;
  else if (a == b) fsw |= C3;
}
/** fcomi/fucomi: the result in ZF, PF, CF. */
void CPU::fcomparei(double a, double b, bool quiet) {
  fl &= ~(ZF | PF | CF);
  fsw &= ~C1;
  if (std::isnan(a) || std::isnan(b)) { fl |= ZF | PF | CF; if (!quiet) fsw |= IE; }
  else if (a < b) fl |= CF;
  else if (a == b) fl |= ZF;
}

/* ------------------------------------------------------------ environment */

/** The tag word as stored by fstenv/fsave: valid 00, zero 01, special 10, empty 11 (from the values). */
uint16_t CPU::fullTags() const {
  uint16_t t = 0;
  for (int p = 0; p < 8; p++) t |= uint16_t((((ftw >> (p * 2)) & 3) == 3 ? 3 : tagOf(fst[p])) << (p * 2));
  return t;
}

/** fstenv (real-mode layout: 14 bytes, or 28 with a 32-bit operand size). Returns its size. */
uint32_t CPU::fstoreEnv(int osz) {
  const uint32_t o = eaOff;
  if (osz == 4) {
    wd(eaSeg, o, fcw | 0xffff0000u); wd(eaSeg, o + 4, fsw | 0xffff0000u); wd(eaSeg, o + 8, fullTags() | 0xffff0000u);
    wd(eaSeg, o + 12, fip & 0xffff); wd(eaSeg, o + 16, ((fip >> 16) << 12) | (fop & 0x7ff));
    wd(eaSeg, o + 20, fdp & 0xffff); wd(eaSeg, o + 24, (fdp >> 16) << 12);
    return 28;
  }
  ww(eaSeg, o, fcw); ww(eaSeg, o + 2, fsw); ww(eaSeg, o + 4, fullTags());
  ww(eaSeg, o + 6, fip & 0xffff); ww(eaSeg, o + 8, (((fip >> 16) & 15) << 12) | (fop & 0x7ff));
  ww(eaSeg, o + 10, fdp & 0xffff); ww(eaSeg, o + 12, ((fdp >> 16) & 15) << 12);
  return 14;
}

uint32_t CPU::floadEnv(int osz) {
  const uint32_t o = eaOff;
  const uint32_t step = osz == 4 ? 4 : 2;
  fcw = uint16_t(rw(eaSeg, o)); fsw = uint16_t(rw(eaSeg, o + step));
  const uint16_t t = uint16_t(rw(eaSeg, o + 2 * step));
  ftw = 0;
  for (int p = 0; p < 8; p++) fsetTag(p, ((t >> (p * 2)) & 3) == 3 ? 3 : 0);
  return osz == 4 ? 28 : 14;
}

/* ------------------------------------------------------------ the instructions */

void CPU::fpu(uint32_t op, int osz) {
  if (__builtin_expect(cr[0] & 0xc, 0)) { nm(); return; } // CR0.TS or EM: #NM (an OS switches the FPU's state lazily)
  fpuUsed = 1;
  spoil();
  modrm();
  const int n = regf;
  // the last instruction's address, opcode and operand (for fstenv/fsave); not the control instructions'
  const bool control = (mod != 3 && ((op == 0xd9 && n >= 4) || (op == 0xdd && (n == 4 || n >= 6))))
    || (op == 0xdb && mod == 3 && n == 4) || (op == 0xdf && mod == 3 && n == 4);
  if (!control) {
    fip = ((uint32_t(s[CS]) << 4) + ipStart) & 0xfffff;
    fop = uint16_t(((op & 7) << 8) | (mod << 6) | (regf << 3) | rmf);
    if (mod != 3) fdp = ((uint32_t(s[eaSeg]) << 4) + (eaOff & 0xffff)) & 0xfffff;
  }
  auto arith = [&](int k, double a, double b) -> double { // ST(0) op b, with the reversed forms
    switch (k) {
      case 0: return fresult(a + b, a, b);
      case 1: return fresult(a * b, a, b);
      case 4: return fresult(a - b, a, b);
      case 5: return fresult(b - a, a, b);
      case 6: if (b == 0 && !std::isnan(a) && a != 0) fsw |= ZE; return fresult(a / b, a, b);
      default: if (a == 0 && !std::isnan(b) && b != 0) fsw |= ZE; return fresult(b / a, a, b);
    }
  };
  if (mod != 3) {
    switch (op) {
      case 0xd8: case 0xdc: case 0xda: case 0xde: {
        double b;
        if (op == 0xd8) b = rdReal(4);
        else if (op == 0xdc) b = rdReal(8);
        else if (op == 0xda) b = double(int32_t(rd(eaSeg, eaOff)));
        else b = double(int16_t(rw(eaSeg, eaOff)));
        const double a = fget(0);
        fsw &= ~C1;
        if (n == 2 || n == 3) { fcompare(a, b, false); if (n == 3) fpop(); }
        else fput(0, arith(n, a, b));
        return;
      }
      case 0xd9:
        switch (n) {
          case 0: { const double v = rdReal(4); fsw &= ~C1; fpush(v); return; }
          case 2: case 3: wrReal(4, fget(0)); if (n == 3) fpop(); return;
          case 4: floadEnv(osz); return;
          case 5: fcw = uint16_t(rw(eaSeg, eaOff)); return;
          case 6: fstoreEnv(osz); fcw |= 0x3f; return; // fnstenv masks all exceptions
          case 7: ww(eaSeg, eaOff, fcw); return;
        }
        break;
      case 0xdb:
        switch (n) {
          case 0: { const double v = double(int32_t(rd(eaSeg, eaOff))); fpush(v); return; }
          case 1: { const double v = fget(0); const uint16_t c = fcw; fcw |= 0xc00; fistore(4, v); fcw = c; fpop(); return; } // fisttp
          case 2: case 3: fistore(4, fget(0)); if (n == 3) fpop(); return;
          case 5: { // fld tword: kept exactly as well
            const uint64_t m = rq(eaSeg, eaOff); const uint16_t se = uint16_t(rw(eaSeg, eaOff + 8));
            const bool full = ((ftw >> (((ftop() - 1) & 7) * 2)) & 3) != 3; // a stack overflow pushes the indefinite value
            fpush(rdReal(10));
            if (!full) { const int p = fphys(0); mm[p] = m; mmE[p] = se; mmRaw[p] = 1; }
            return;
          }
          case 7: { const int p = fphys(0); if (mmRaw[p] && !fempty(0)) { wq(eaSeg, eaOff, mm[p]); ww(eaSeg, eaOff + 8, mmE[p]); } else wrReal(10, fget(0)); fpop(); return; }
        }
        break;
      case 0xdd:
        switch (n) {
          case 0: { const double v = rdReal(8); fpush(v); return; }
          case 1: { const double v = fget(0); const uint16_t c = fcw; fcw |= 0xc00; fistore(8, v); fcw = c; fpop(); return; }
          case 2: case 3: wrReal(8, fget(0)); if (n == 3) fpop(); return;
          case 4: { // frstor: the environment, then ST(0)..ST(7)
            const uint32_t at = eaOff + floadEnv(osz);
            for (int i = 0; i < 8; i++) {
              const uint32_t a = at + 10 * i;
              const int p = fphys(i);
              mm[p] = rq(eaSeg, a); mmE[p] = uint16_t(rw(eaSeg, a + 8)); mmRaw[p] = 1; // exactly (an MMX value too)
              fst[p] = f80ToDouble(mm[p], mmE[p]);
              if (((ftw >> (p * 2)) & 3) != 3) fsetTag(p, 0);
            }
            return;
          }
          case 6: { // fnsave, then fninit
            const uint32_t at = eaOff + fstoreEnv(osz);
            const uint32_t off0 = eaOff;
            for (int i = 0; i < 8; i++) {
              uint64_t m; uint16_t se;
              const int p = fphys(i);
              if (mmRaw[p]) { m = mm[p]; se = mmE[p]; } else doubleToF80(fst[p], m, se);
              eaOff = at + 10 * i;
              wq(eaSeg, eaOff, m); ww(eaSeg, eaOff + 8, se);
            }
            eaOff = off0;
            fpuReset();
            return;
          }
          case 7: ww(eaSeg, eaOff, fsw); return;
        }
        break;
      case 0xdf:
        switch (n) {
          case 0: { const double v = double(int16_t(rw(eaSeg, eaOff))); fpush(v); return; }
          case 1: { const double v = fget(0); const uint16_t c = fcw; fcw |= 0xc00; fistore(2, v); fcw = c; fpop(); return; }
          case 2: case 3: fistore(2, fget(0)); if (n == 3) fpop(); return;
          case 4: { // fbld: 18 packed BCD digits and a sign byte
            double v = 0;
            for (int i = 8; i >= 0; i--) { const uint32_t b = rb(eaSeg, eaOff + i); v = v * 100 + (b >> 4) * 10 + (b & 15); }
            if (rb(eaSeg, eaOff + 9) & 0x80) v = -v;
            fpush(v);
            return;
          }
          case 5: { const double v = double(int64_t(rq(eaSeg, eaOff))); fpush(v); return; }
          case 6: { // fbstp
            const double v = fround(fget(0));
            if (std::isnan(v) || std::fabs(v) >= 1e18) {
              fsw |= IE;
              for (int i = 0; i < 7; i++) wb(eaSeg, eaOff + i, 0);
              wb(eaSeg, eaOff + 7, 0xc0); wb(eaSeg, eaOff + 8, 0xff); wb(eaSeg, eaOff + 9, 0xff);
            } else {
              uint64_t a = uint64_t(std::fabs(v));
              for (int i = 0; i < 9; i++) { const uint32_t lo = uint32_t(a % 10); a /= 10; const uint32_t hi = uint32_t(a % 10); a /= 10; wb(eaSeg, eaOff + i, (hi << 4) | lo); }
              wb(eaSeg, eaOff + 9, std::signbit(v) ? 0x80 : 0);
            }
            fpop();
            return;
          }
          case 7: fistore(8, fget(0)); fpop(); return;
        }
        break;
    }
    ud("Invalid FPU instruction");
    return;
  }

  // register forms: i = ST(i)
  const int i = rmf;
  switch (op) {
    case 0xd8: {
      const double a = fget(0), b = fget(i);
      fsw &= ~C1;
      if (n == 2 || n == 3) { fcompare(a, b, false); if (n == 3) fpop(); }
      else fput(0, arith(n, a, b));
      return;
    }
    case 0xdc: case 0xde: { // ST(i) = ST(i) op ST(0) (DE: then pop); the sub/div forms are reversed
      if (op == 0xde && n == 3) { if (i != 1) break; fcompare(fget(0), fget(1), false); fpop(); fpop(); return; } // fcompp
      if (n == 2 || n == 3) { fcompare(fget(0), fget(i), false); if (n == 3 || op == 0xde) fpop(); return; } // (aliases)
      const double a = fget(i), b = fget(0);
      fsw &= ~C1;
      const int k = n >= 4 ? n ^ 1 : n;
      fput(i, arith(k, a, b));
      if (op == 0xde) fpop();
      return;
    }
    case 0xd9:
      switch (n) {
        case 0: { const double v = fget(i); fpush(v); return; }
        case 1: { const double a = fget(0), b = fget(i); fput(0, b); fput(i, a); fsw &= ~C1; return; }
        case 2: if (i == 0) return; break; // fnop
        case 3: { const double v = fget(0); fput(i, v); fpop(); return; } // (fstp1)
        case 4:
          switch (i) {
            case 0: fput(0, -fget(0)); fsw &= ~C1; return;
            case 1: fput(0, std::fabs(fget(0))); fsw &= ~C1; return;
            case 4: fcompare(fget(0), 0.0, false); return;
            case 5: { // fxam
              fsw &= ~CCMASK;
              const double v = fst[fphys(0)];
              if (std::signbit(v)) fsw |= C1;
              if (fempty(0)) fsw |= C3 | C0;
              else if (std::isnan(v)) fsw |= C0;
              else if (std::isinf(v)) fsw |= C2 | C0;
              else if (v == 0) fsw |= C3;
              else fsw |= C2;
              return;
            }
          }
          break;
        case 5: {
          static const double K[] = { 1.0, 3.321928094887362347870, 1.442695040888963407360, 3.141592653589793238463,
            0.301029995663981195214, 0.693147180559945309417, 0.0 };
          if (i == 7) break;
          fsw &= ~C1;
          fpush(K[i]);
          return;
        }
        case 6: {
          if (i == 6) { fsetTop(ftop() - 1); fsw &= ~C1; return; } // fdecstp
          if (i == 7) { fsetTop(ftop() + 1); fsw &= ~C1; return; } // fincstp
          const double x = fget(0);
          switch (i) {
            case 0: fput(0, std::expm1(x * 0.693147180559945309417)); return;                   // f2xm1
            case 1: { const double y = fget(1); fpop(); if (x == 0 && y != 0 && !std::isnan(y)) fsw |= ZE; fput(0, fresult(y * std::log2(x), x, y)); return; } // fyl2x
            case 2: // fptan
              if (std::fabs(x) >= TWO63) { fsw |= C2; return; }
              fsw &= ~C2; fput(0, std::tan(x)); fpush(1.0); return;
            case 3: { const double y = fget(1); fpop(); fput(0, std::atan2(y, x)); return; }   // fpatan
            case 4: { // fxtract
              if (x == 0) { fsw |= ZE; fput(0, -INFINITY); fpush(x); return; }
              if (std::isinf(x)) { fput(0, INFINITY); fpush(x); return; }
              int e; const double f = std::frexp(x, &e);
              fput(0, double(e - 1)); fpush(f * 2);
              return;
            }
            case 5: fprem(x, fget(1), true); return; // fprem1 (the quotient rounded to nearest)
          }
          break;
        }
        case 7: {
          const double x = fget(0);
          switch (i) {
            case 0: fprem(x, fget(1), false); return; // fprem (the quotient truncated)
            case 1: { const double y = fget(1); fpop(); fput(0, fresult(y * std::log1p(x) / 0.693147180559945309417, x, y)); return; } // fyl2xp1
            case 2: if (x < 0) { fsw |= IE; fput(0, indefinite()); } else fput(0, std::sqrt(x)); return;
            case 3: // fsincos
              if (std::fabs(x) >= TWO63) { fsw |= C2; return; }
              fsw &= ~C2; fput(0, std::sin(x)); fpush(std::cos(x)); return;
            case 4: fput(0, fround(x)); return; // frndint
            case 5: { // fscale
              const double y = std::trunc(fget(1));
              const int e = y > 20000 ? 20000 : y < -20000 ? -20000 : int(y);
              fput(0, std::isnan(y) ? y : std::ldexp(x, e));
              return;
            }
            case 6: case 7: // fsin, fcos
              if (std::fabs(x) >= TWO63) { fsw |= C2; return; }
              fsw &= ~C2; fput(0, i == 6 ? std::sin(x) : std::cos(x)); return;
          }
          break;
        }
      }
      break;
    case 0xda:
      if (n < 4) { // fcmovb, fcmove, fcmovbe, fcmovu
        const bool c = n == 0 ? (fl & CF) : n == 1 ? (fl & ZF) : n == 2 ? (fl & (CF | ZF)) : (fl & PF);
        if (c) fput(0, fget(i));
        return;
      }
      if (n == 5 && i == 1) { fcompare(fget(0), fget(1), true); fpop(); fpop(); return; } // fucompp
      break;
    case 0xdb:
      if (n < 4) { // fcmovnb, fcmovne, fcmovnbe, fcmovnu
        const bool c = n == 0 ? (fl & CF) : n == 1 ? (fl & ZF) : n == 2 ? (fl & (CF | ZF)) : (fl & PF);
        if (!c) fput(0, fget(i));
        return;
      }
      if (n == 4) {
        if (i == 2) { fsw &= uint16_t(~(0xff | B_)); return; } // fnclex
        if (i == 3) { fpuReset(); return; }                    // fninit
        if (i <= 4) return;                                    // feni, fdisi, fsetpm (do nothing on a 387)
        break;
      }
      if (n == 5 || n == 6) { fcomparei(fget(0), fget(i), n == 5); return; } // fucomi, fcomi
      break;
    case 0xdd:
      switch (n) {
        case 0: fsetTag(fphys(i), 3); return; // ffree
        case 2: fput(i, fget(0)); return;     // fst st(i)
        case 3: { const double v = fget(0); fput(i, v); fpop(); return; }
        case 4: case 5: fcompare(fget(0), fget(i), true); if (n == 5) fpop(); return; // fucom, fucomp
      }
      break;
    case 0xdf:
      if (n == 0) { fsetTag(fphys(i), 3); fpop(); return; } // ffreep
      if (n == 4 && i == 0) { setReg(0, 2, fsw); return; } // fnstsw ax
      if (n == 5 || n == 6) { fcomparei(fget(0), fget(i), n == 5); fpop(); return; } // fucomip, fcomip
      break;
  }
  ud("Invalid FPU instruction");
}

/**
 * fprem/fprem1: like the 387, a big exponent difference (64 or more) is reduced in steps: a partial remainder with
 * C2 = 1 (the program calls it again); N = 32 + difference % 32 bits per step (as AMD documents). Otherwise the
 * exact remainder, C2 = 0, and C0, C3, C1 = the quotient's bits 2, 1, 0.
 */
void CPU::fprem(double x, double y, bool nearest) {
  if (std::isnan(x) || std::isnan(y) || std::isinf(x) || y == 0) {
    fsw &= ~CCMASK;
    if (!std::isnan(x) && !std::isnan(y)) fsw |= IE;
    fput(0, std::isnan(x) ? x : std::isnan(y) ? y : indefinite());
    return;
  }
  if (x != 0 && !std::isinf(y)) {
    const int d = std::ilogb(x) - std::ilogb(y);
    if (d >= 64) {
      const int n = 32 + d % 32;
      const double ys = std::ldexp(y, d - n); // (scaled first: x / y itself may overflow)
      const double q = std::trunc(x / ys);
      fsw = uint16_t((fsw & ~C2) | C2);
      fput(0, std::fma(-ys, q, x));
      return;
    }
  }
  const double r = nearest ? std::remainder(x, y) : std::fmod(x, y);
  fpremFlags(x, y, r);
  fput(0, r);
}

void CPU::fpremFlags(double x, double y, double r) {
  fsw &= ~CCMASK;
  if (std::isnan(r) || y == 0) return;
  const double q = std::fabs(std::fmod(std::fabs(x) - std::fabs(r) * (std::signbit(r) == std::signbit(x) ? 1 : -1), 8 * std::fabs(y)) / std::fabs(y));
  const int qi = int(std::nearbyint(q)) & 7;
  if (qi & 4) fsw |= C0;
  if (qi & 2) fsw |= C3;
  if (qi & 1) fsw |= C1;
}

} // namespace pa
