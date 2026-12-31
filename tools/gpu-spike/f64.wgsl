// IEEE 754 binary64 in 32-bit integers, for WGSL (which has no f64): add, sub, mul, div, sqrt, conversions, and atan2
// and cos as the core computes them. Results are bit for bit what the interpreter gives (round to nearest even),
// except that a NaN is always the same one.
//
// A value is a vec2u: x the low word, y the high word. `F64(number)` is replaced by the loader (f64.js) with the
// constant's two words.
//
// THIRD-PARTY CODE: the functions atanf64, atan2f64, kcos, ksin and cosf64 below are ported to WGSL from musl
// (https://musl.libc.org, as shipped with Emscripten 7.0.5), the C library in PocketASM's core:
//
//   atanf64   src/math/atan.c                       origin: FreeBSD /usr/src/lib/msun/src/s_atan.c
//   atan2f64  src/math/atan2.c                      origin: FreeBSD /usr/src/lib/msun/src/e_atan2.c
//   kcos      src/math/__cos.c                      origin: FreeBSD /usr/src/lib/msun/src/k_cos.c
//   ksin      src/math/__sin.c                      origin: FreeBSD /usr/src/lib/msun/src/k_sin.c
//   cosf64    src/math/cos.c, src/math/__rem_pio2.c origin: FreeBSD /usr/src/lib/msun/src/s_cos.c, e_rem_pio2.c
//                                                   (__rem_pio2.c optimized by Bruce D. Evans)
//
// musl is MIT licensed, Copyright (c) 2005-2020 Rich Felker, et al.: LICENSE-musl in this folder.
// The FreeBSD originals carry this notice:
//
//   ====================================================
//   Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
//   Developed at SunSoft, a Sun Microsystems, Inc. business.
//   (atan.c and cos.c: Developed at SunPro, a Sun Microsystems, Inc. business.)
//   Permission to use, copy, modify, and distribute this
//   software is freely granted, provided that this notice
//   is preserved.
//   ====================================================

alias F = vec2u;

const F_NAN = vec2u(0u, 0x7ff80000u);

/* ------------------------------------------------------------ 64-bit integers */

fn add64(a: F, b: F) -> F { let lo = a.x + b.x; return F(lo, a.y + b.y + u32(lo < a.x)); }
fn sub64(a: F, b: F) -> F { return F(a.x - b.x, a.y - b.y - u32(a.x < b.x)); }
fn lt64(a: F, b: F) -> bool { return a.y < b.y || (a.y == b.y && a.x < b.x); }
fn zero64(a: F) -> bool { return (a.x | a.y) == 0u; }
fn shl64(a: F, n: u32) -> F {
  if (n == 0u) { return a; }
  if (n < 32u) { return F(a.x << n, (a.y << n) | (a.x >> (32u - n))); }
  if (n < 64u) { return F(0u, a.x << (n - 32u)); }
  return F(0u, 0u);
}
fn shr64(a: F, n: u32) -> F {
  if (n == 0u) { return a; }
  if (n < 32u) { return F((a.x >> n) | (a.y << (32u - n)), a.y >> n); }
  if (n < 64u) { return F(a.y >> (n - 32u), 0u); }
  return F(0u, 0u);
}
/** Shifted right; the lowest bit says whether anything was lost. */
fn shrSticky(a: F, n: u32) -> F {
  if (n == 0u) { return a; }
  if (n >= 64u) { return F(u32(!zero64(a)), 0u); }
  var r = shr64(a, n);
  if (!zero64(shl64(a, 64u - n))) { r.x |= 1u; }
  return r;
}
fn clz64(a: F) -> u32 { if (a.y != 0u) { return countLeadingZeros(a.y); } return 32u + countLeadingZeros(a.x); }
fn mul32(a: u32, b: u32) -> F {
  let al = a & 0xffffu; let ah = a >> 16u; let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl; let lh = al * bh; let hl = ah * bl;
  let mid = (ll >> 16u) + (lh & 0xffffu) + (hl & 0xffffu);
  return F((ll & 0xffffu) | (mid << 16u), ah * bh + (lh >> 16u) + (hl >> 16u) + (mid >> 16u));
}

/* ------------------------------------------------------------ the format */

fn isNan(a: F) -> bool { let h = a.y & 0x7fffffffu; return h > 0x7ff00000u || (h == 0x7ff00000u && a.x != 0u); }
fn isInf(a: F) -> bool { return (a.y & 0x7fffffffu) == 0x7ff00000u && a.x == 0u; }
fn isZero(a: F) -> bool { return ((a.y & 0x7fffffffu) | a.x) == 0u; }
fn fneg(a: F) -> F { return F(a.x, a.y ^ 0x80000000u); }
fn fabsf(a: F) -> F { return F(a.x, a.y & 0x7fffffffu); }
fn inf(s: u32) -> F { return F(0u, (s << 31u) | 0x7ff00000u); }
fn zeroOf(s: u32) -> F { return F(0u, s << 31u); }

struct Parts { e: i32, m: F }
/** A finite value that isn't zero: mantissa with its leading 1 at bit 52, and the biased exponent that goes with it. */
fn unpack(a: F) -> Parts {
  var e = i32((a.y >> 20u) & 0x7ffu);
  var m = F(a.x, a.y & 0xfffffu);
  if (e == 0) {
    let n = clz64(m) - 11u;
    m = shl64(m, n);
    e = 1 - i32(n);
  } else { m.y |= 0x100000u; }
  return Parts(e, m);
}
/** m has its leading 1 at bit 55 (the mantissa, then guard, round and sticky); e is its biased exponent. Rounds. */
fn roundPack(s: u32, e0: i32, m0: F) -> F {
  var e = e0;
  var m = m0;
  if (e <= 0) { m = shrSticky(m, u32(min(1 - e, 64))); e = 1; } // (subnormal)
  if (e >= 2047) { return inf(s); }
  let grs = m.x & 7u;
  m = shr64(m, 3u);
  if (grs > 4u || (grs == 4u && (m.x & 1u) == 1u)) { m = add64(m, F(1u, 0u)); }
  var r = add64(F(0u, u32(e - 1) << 20u), m); // (the leading 1, and a carry, go into the exponent)
  if (r.y >= 0x7ff00000u) { return inf(s); }
  r.y |= s << 31u;
  return r;
}

/* ------------------------------------------------------------ arithmetic */

fn fadd(a: F, b: F) -> F {
  if (isNan(a) || isNan(b)) { return F_NAN; }
  if (isInf(a)) { if (isInf(b) && (a.y >> 31u) != (b.y >> 31u)) { return F_NAN; } return a; }
  if (isInf(b)) { return b; }
  if (isZero(a)) { if (isZero(b)) { return zeroOf((a.y & b.y) >> 31u); } return b; }
  if (isZero(b)) { return a; }
  var x = a; var y = b;
  if (lt64(fabsf(a), fabsf(b))) { x = b; y = a; }
  let px = unpack(x);
  let py = unpack(y);
  var mx = shl64(px.m, 3u);
  let my = shrSticky(shl64(py.m, 3u), u32(min(px.e - py.e, 64)));
  var e = px.e;
  if ((x.y >> 31u) == (y.y >> 31u)) {
    mx = add64(mx, my);
    if (mx.y >= 0x1000000u) { mx = shrSticky(mx, 1u); e += 1; }
  } else {
    mx = sub64(mx, my);
    if (zero64(mx)) { return zeroOf(0u); }
    let n = clz64(mx) - 8u;
    mx = shl64(mx, n);
    e -= i32(n);
  }
  return roundPack(x.y >> 31u, e, mx);
}
fn fsub(a: F, b: F) -> F { return fadd(a, fneg(b)); }

fn fmul(a: F, b: F) -> F {
  let s = (a.y ^ b.y) >> 31u;
  if (isNan(a) || isNan(b)) { return F_NAN; }
  if (isInf(a) || isInf(b)) { if (isZero(a) || isZero(b)) { return F_NAN; } return inf(s); }
  if (isZero(a) || isZero(b)) { return zeroOf(s); }
  let pa = unpack(a);
  let pb = unpack(b);
  // the 106-bit product in four words
  let ll = mul32(pa.m.x, pb.m.x);
  let lh = mul32(pa.m.x, pb.m.y);
  let hl = mul32(pa.m.y, pb.m.x);
  let hh = mul32(pa.m.y, pb.m.y);
  var w1 = ll.y + lh.x; var c = u32(w1 < ll.y);
  w1 += hl.x; c += u32(w1 < hl.x);
  var w2 = lh.y + hl.y; var c2 = u32(w2 < lh.y);
  w2 += hh.x; c2 += u32(w2 < hh.x);
  w2 += c; c2 += u32(w2 < c);
  let w3 = hh.y + c2;
  var m = F((w1 >> 17u) | (w2 << 15u), (w2 >> 17u) | (w3 << 15u)); // bits 49.. of the product
  if (ll.x != 0u || (w1 & 0x1ffffu) != 0u) { m.x |= 1u; }
  var e = pa.e + pb.e - 1023;
  if (m.y >= 0x1000000u) { m = shrSticky(m, 1u); e += 1; }
  return roundPack(s, e, m);
}

fn fdiv(a: F, b: F) -> F {
  let s = (a.y ^ b.y) >> 31u;
  if (isNan(a) || isNan(b)) { return F_NAN; }
  if (isInf(a)) { if (isInf(b)) { return F_NAN; } return inf(s); }
  if (isInf(b)) { return zeroOf(s); }
  if (isZero(b)) { if (isZero(a)) { return F_NAN; } return inf(s); }
  if (isZero(a)) { return zeroOf(s); }
  let pa = unpack(a);
  let pb = unpack(b);
  var r = pa.m;
  var e = pa.e - pb.e + 1023;
  if (lt64(r, pb.m)) { r = shl64(r, 1u); e -= 1; }
  var q = F(0u, 0u);
  for (var i = 0u; i < 56u; i++) { // long division, one bit at a time
    q = shl64(q, 1u);
    if (!lt64(r, pb.m)) { r = sub64(r, pb.m); q.x |= 1u; }
    r = shl64(r, 1u);
  }
  if (!zero64(r)) { q.x |= 1u; }
  return roundPack(s, e, q);
}

fn fsqrt(a: F) -> F {
  if (isNan(a)) { return F_NAN; }
  if (isZero(a)) { return a; }
  if ((a.y >> 31u) != 0u) { return F_NAN; }
  if (isInf(a)) { return a; }
  let p = unpack(a);
  var m = p.m;
  var d = p.e - 1023;
  if ((d & 1) != 0) { m = shl64(m, 1u); d -= 1; }
  // the root of m * 2^58, digit by digit: two bits of the radicand give one bit of the root
  var x = shl64(m, 10u);
  var r = F(0u, 0u);
  var q = F(0u, 0u);
  for (var i = 0u; i < 56u; i++) {
    r = add64(shl64(r, 2u), F(x.y >> 30u, 0u));
    x = shl64(x, 2u);
    var t = shl64(q, 2u); t.x |= 1u;
    q = shl64(q, 1u);
    if (!lt64(r, t)) { r = sub64(r, t); q.x |= 1u; }
  }
  if (!zero64(r)) { q.x |= 1u; }
  return roundPack(0u, d / 2 + 1023, q);
}

/** a < b (false if either is a NaN) */
fn flt(a: F, b: F) -> bool {
  if (isNan(a) || isNan(b) || (isZero(a) && isZero(b))) { return false; }
  let sa = a.y >> 31u; let sb = b.y >> 31u;
  if (sa != sb) { return sa == 1u; }
  if (sa == 1u) { return lt64(fabsf(b), fabsf(a)); }
  return lt64(a, b);
}

/* ------------------------------------------------------------ conversions */

fn fromI32(v: i32) -> F {
  if (v == 0) { return F(0u, 0u); }
  let s = u32(v < 0);
  var mag = bitcast<u32>(v);
  if (v < 0) { mag = 0u - mag; }
  let n = countLeadingZeros(mag);
  var r = shl64(F(mag, 0u), n + 21u); // leading 1 to bit 52
  r.y = (r.y & 0xfffffu) | ((1023u + 31u - n) << 20u) | (s << 31u);
  return r;
}
/** The bits of an f32 as an f64 (FLD dword). */
fn fromF32(b: u32) -> F {
  let s = b >> 31u;
  let e = (b >> 23u) & 0xffu;
  var m = b & 0x7fffffu;
  if (e == 0xffu) { if (m != 0u) { return F_NAN; } return inf(s); }
  var ee = i32(e);
  if (e == 0u) {
    if (m == 0u) { return zeroOf(s); }
    let n = countLeadingZeros(m) - 8u;
    m = (m << n) & 0x7fffffu;
    ee = 1 - i32(n);
  }
  return F(m << 29u, (s << 31u) | (u32(ee + 896) << 20u) | (m >> 3u));
}
/** FIST dword: round to nearest even; out of range or NaN: the integer indefinite value. */
fn fist32(a: F) -> i32 {
  let indefinite = bitcast<i32>(0x80000000u);
  if (isZero(a)) { return 0; }
  if (isNan(a) || isInf(a)) { return indefinite; }
  let p = unpack(a);
  let d = p.e - 1023;
  if (d < -1) { return 0; }
  if (d >= 32) { return indefinite; }
  let n = u32(52 - d); // bits of the fraction
  var r = shr64(p.m, n);
  let half = shl64(F(1u, 0u), n - 1u);
  let rest = sub64(p.m, shl64(r, n));
  if (lt64(half, rest) || (all(rest == half) && (r.x & 1u) == 1u)) { r = add64(r, F(1u, 0u)); }
  let s = a.y >> 31u;
  if (r.y != 0u || r.x > 0x80000000u || (r.x == 0x80000000u && s == 0u)) { return indefinite; }
  if (s == 1u) { return bitcast<i32>(0u - r.x); }
  return bitcast<i32>(r.x);
}
/** FIST word */
fn fist16(a: F) -> i32 { let v = fist32(a); if (v < -32768 || v > 32767) { return -32768; } return v; }

/* ------------------------------------------------------------ atan, atan2, cos (musl) */

fn atanf64(x0: F) -> F {
  var x = x0;
  let s = x.y >> 31u;
  let ix = x.y & 0x7fffffffu;
  if (ix >= 0x44100000u) { // |x| >= 2^66
    if (isNan(x)) { return x; }
    let z = F64(1.57079632679489655800e+00);
    if (s == 1u) { return fneg(z); }
    return z;
  }
  var id = 0u;
  var small = false;
  if (ix < 0x3fdc0000u) { // |x| < 0.4375
    if (ix < 0x3e400000u) { return x; }
    small = true;
  } else {
    x = fabsf(x);
    if (ix < 0x3ff30000u) {
      if (ix < 0x3fe60000u) { id = 0u; x = fdiv(fsub(fmul(F64(2), x), F64(1)), fadd(F64(2), x)); }
      else { id = 1u; x = fdiv(fsub(x, F64(1)), fadd(x, F64(1))); }
    } else {
      if (ix < 0x40038000u) { id = 2u; x = fdiv(fsub(x, F64(1.5)), fadd(F64(1), fmul(F64(1.5), x))); }
      else { id = 3u; x = fdiv(F64(-1), x); }
    }
  }
  let z = fmul(x, x);
  let w = fmul(z, z);
  var s1 = fadd(F64(4.97687799461593236017e-02), fmul(w, F64(1.62858201153657823623e-02)));
  s1 = fadd(F64(6.66107313738753120669e-02), fmul(w, s1));
  s1 = fadd(F64(9.09088713343650656196e-02), fmul(w, s1));
  s1 = fadd(F64(1.42857142725034663711e-01), fmul(w, s1));
  s1 = fadd(F64(3.33333333333329318027e-01), fmul(w, s1));
  s1 = fmul(z, s1);
  var s2 = fadd(F64(-5.83357013379057348645e-02), fmul(w, F64(-3.65315727442169155270e-02)));
  s2 = fadd(F64(-7.69187620504482999495e-02), fmul(w, s2));
  s2 = fadd(F64(-1.11111104054623557880e-01), fmul(w, s2));
  s2 = fadd(F64(-1.99999999998764832476e-01), fmul(w, s2));
  s2 = fmul(w, s2);
  if (small) { return fsub(x, fmul(x, fadd(s1, s2))); }
  var hi = F64(4.63647609000806093515e-01);
  var lo = F64(2.26987774529616870924e-17);
  if (id == 1u) { hi = F64(7.85398163397448278999e-01); lo = F64(3.06161699786838301793e-17); }
  if (id == 2u) { hi = F64(9.82793723247329054082e-01); lo = F64(1.39033110312309984516e-17); }
  if (id == 3u) { hi = F64(1.57079632679489655800e+00); lo = F64(6.12323399573676603587e-17); }
  let r = fsub(hi, fsub(fsub(fmul(x, fadd(s1, s2)), lo), x));
  if (s == 1u) { return fneg(r); }
  return r;
}

fn atan2f64(y: F, x: F) -> F {
  if (isNan(x) || isNan(y)) { return F_NAN; }
  if (all(x == F64(1))) { return atanf64(y); }
  let m = (y.y >> 31u) | ((x.y >> 30u) & 2u);
  let ix = x.y & 0x7fffffffu;
  let iy = y.y & 0x7fffffffu;
  let pi = F64(3.1415926535897931160e+00);
  let half = F64(1.5707963267948965580e+00);
  if ((iy | y.x) == 0u) {
    if (m < 2u) { return y; }
    if (m == 2u) { return pi; }
    return fneg(pi);
  }
  var side = half;
  if ((m & 1u) == 1u) { side = fneg(half); }
  if ((ix | x.x) == 0u) { return side; }
  if (ix == 0x7ff00000u) {
    var r: F;
    if (iy == 0x7ff00000u) { r = F64(0.78539816339744827900); if (m >= 2u) { r = F64(2.35619449019234483700); } }
    else { r = F64(0); if (m >= 2u) { r = pi; } }
    if ((m & 1u) == 1u) { return fneg(r); }
    return r;
  }
  if (ix + (64u << 20u) < iy || iy == 0x7ff00000u) { return side; }
  var z = F64(0);
  if (!((m & 2u) == 2u && iy + (64u << 20u) < ix)) { z = atanf64(fabsf(fdiv(y, x))); }
  let pi_lo = F64(1.2246467991473531772e-16);
  if (m == 0u) { return z; }
  if (m == 1u) { return fneg(z); }
  if (m == 2u) { return fsub(pi, fsub(z, pi_lo)); }
  return fsub(fsub(z, pi_lo), pi);
}

fn kcos(x: F, y: F) -> F {
  let z = fmul(x, x);
  var w = fmul(z, z);
  let a = fmul(z, fadd(F64(4.16666666666666019037e-02), fmul(z, fadd(F64(-1.38888888888741095749e-03), fmul(z, F64(2.48015872894767294178e-05))))));
  let b = fadd(F64(-2.75573143513906633035e-07), fmul(z, fadd(F64(2.08757232129817482790e-09), fmul(z, F64(-1.13596475577881948265e-11)))));
  let r = fadd(a, fmul(fmul(w, w), b));
  let hz = fmul(F64(0.5), z);
  w = fsub(F64(1), hz);
  return fadd(w, fadd(fsub(fsub(F64(1), w), hz), fsub(fmul(z, r), fmul(x, y))));
}

fn ksin(x: F, y: F) -> F {
  let z = fmul(x, x);
  let w = fmul(z, z);
  let r = fadd(fadd(F64(8.33333333332248946124e-03), fmul(z, fadd(F64(-1.98412698298579493134e-04), fmul(z, F64(2.75573137070700676789e-06))))),
    fmul(fmul(z, w), fadd(F64(-2.50507602534068634195e-08), fmul(z, F64(1.58969099521155010221e-10)))));
  let v = fmul(z, x);
  return fsub(x, fsub(fsub(fmul(z, fsub(fmul(F64(0.5), y), fmul(v, r))), y), fmul(v, F64(-1.66666666666666324348e-01))));
}

/** cos(x). For |x| above 5 pi / 4, and infinity, `ok` is false: rare paths belong to the CPU. */
struct Cos { v: F, ok: bool }
fn cosf64(x: F) -> Cos {
  let ix = x.y & 0x7fffffffu;
  if (ix <= 0x3fe921fbu) {
    if (ix < 0x3e46a09eu) { return Cos(F64(1), true); }
    return Cos(kcos(x, F64(0)), true);
  }
  if (ix >= 0x7ff00000u || ix > 0x400f6a7au) { return Cos(F_NAN, isNan(x)); }
  let s = x.y >> 31u;
  var n: i32;
  var y0: F;
  var y1: F;
  let p1 = F64(1.57079632673412561417e+00);
  let p1t = F64(6.07710050650619224932e-11);
  if ((ix & 0xfffffu) != 0x921fbu) {
    var k = F64(1);
    n = 1;
    if (ix > 0x4002d97cu) { k = F64(2); n = 2; }
    var a = fmul(k, p1);
    var at = fmul(k, p1t);
    if (s == 1u) { a = fneg(a); at = fneg(at); n = -n; }
    let z = fsub(x, a);
    y0 = fsub(z, at);
    y1 = fsub(fsub(z, y0), at);
  } else { // cancellation: the medium case
    let toint = F64(6755399441055744.0); // 1.5 / DBL_EPSILON
    var fk = fsub(fadd(fmul(x, F64(6.36619772367581382433e-01)), toint), toint);
    n = fist32(fk);
    var r = fsub(x, fmul(fk, p1));
    var w = fmul(fk, p1t);
    let pio4 = F64(0.7853981633974483);
    if (flt(fsub(r, w), fneg(pio4))) { n -= 1; fk = fsub(fk, F64(1)); r = fsub(x, fmul(fk, p1)); w = fmul(fk, p1t); }
    else if (flt(pio4, fsub(r, w))) { n += 1; fk = fadd(fk, F64(1)); r = fsub(x, fmul(fk, p1)); w = fmul(fk, p1t); }
    y0 = fsub(r, w);
    let ex = i32(ix >> 20u);
    if (ex - i32((y0.y >> 20u) & 0x7ffu) > 16) {
      var t = r;
      w = fmul(fk, F64(6.07710050630396597660e-11));
      r = fsub(t, w);
      w = fsub(fmul(fk, F64(2.02226624879595063154e-21)), fsub(fsub(t, r), w));
      y0 = fsub(r, w);
      if (ex - i32((y0.y >> 20u) & 0x7ffu) > 49) {
        t = r;
        w = fmul(fk, F64(2.02226624871116645580e-21));
        r = fsub(t, w);
        w = fsub(fmul(fk, F64(8.47842766036889956997e-32)), fsub(fsub(t, r), w));
        y0 = fsub(r, w);
      }
    }
    y1 = fsub(fsub(r, y0), w);
  }
  switch (n & 3) {
    case 0: { return Cos(kcos(y0, y1), true); }
    case 1: { return Cos(fneg(ksin(y0, y1)), true); }
    case 2: { return Cos(fneg(kcos(y0, y1)), true); }
    default: { return Cos(ksin(y0, y1), true); }
  }
}
