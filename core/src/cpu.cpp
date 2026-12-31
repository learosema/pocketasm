// cpu.cpp - 16-bit real mode x86 interpreter (8086/186 + common 386 instructions)
// A 1:1 port of the former js/cpu.js; the Unicorn differential test (test/cpu_vs_unicorn.test.mjs) checks it.
#include "cpu.h"
#include "machine.h"
#include "util.h"

namespace pa {

namespace {

struct ParityTable {
  uint8_t v[256];
  constexpr ParityTable() : v() {
    for (int i = 0; i < 256; i++) {
      int p = 0;
      for (int b = 0; b < 8; b++) p ^= (i >> b) & 1;
      v[i] = p ? 0 : PF;
    }
  }
};
constexpr ParityTable PARITY;

// instruction prefixes by opcode (0 = not a prefix)
enum : uint8_t { P_NONE = 0, P_OSZ, P_ASZ, P_REP, P_REPNE, P_LOCK, P_SEG };
struct PrefixTable {
  uint8_t v[256];
  constexpr PrefixTable() : v() {
    v[0x66] = P_OSZ; v[0x67] = P_ASZ; v[0xf3] = P_REP; v[0xf2] = P_REPNE; v[0xf0] = P_LOCK;
    v[0x26] = P_SEG + ES; v[0x2e] = P_SEG + CS; v[0x36] = P_SEG + SS; v[0x3e] = P_SEG + DS; v[0x64] = P_SEG + FS; v[0x65] = P_SEG + GS;
  }
};
constexpr PrefixTable PREFIX;

constexpr uint32_t MASK[5] = {0, 0xff, 0xffff, 0, 0xffffffffu};
constexpr uint32_t SIGN[5] = {0, 0x80, 0x8000, 0, 0x80000000u};

inline int32_t sx(uint32_t v, int sz) {
  return sz == 1 ? int32_t(int8_t(v)) : sz == 2 ? int32_t(int16_t(v)) : int32_t(v);
}

inline uint32_t setSZP(uint32_t r, int sz, uint32_t f) {
  if (r == 0) f |= ZF;
  if (r & SIGN[sz]) f |= SF;
  return f | PARITY.v[r & 0xff];
}

// floor division / modulo for the bit-test instructions (negative bit offsets address memory below the operand)
inline int64_t floorDiv(int64_t a, int64_t b) { int64_t q = a / b; if ((a % b != 0) && ((a < 0) != (b < 0))) q--; return q; }

} // namespace

void CPU::reset() {
  for (auto &x : r) x = 0;
  for (auto &x : s) x = 0;
  ip = 0; fl = 2; icount = 0;
  halted = 0; waiting = 0; hasError = 0; error[0] = 0; irqWindow = 0; shadow = 0; breakHit = 0;
  cr[0] = 0x10; cr[2] = cr[3] = 0;
  cr[4] = 0x600; // OSFXSR + OSXMMEXCPT: SSE is enabled, as an OS would (pure DOS doesn't, but programs tested in a Windows DOS box rely on it)
  for (auto &x : dr) x = 0;
  gdtBase = 0; gdtLimit = 0xffff; idtBase = 0; idtLimit = 0x3ff;
  for (int i = 0; i < 6; i++) { base[i] = 0; limit[i] = 0xffff; offMask[i] = 0xffff; }
  cached = 0; csD = 0; ssB = 0; a20 = 0;
  updateModes();
  fpuReset();
  fpuUsed = 0;
  for (auto &x : mm) x = 0;
  for (auto &x : xmm) x[0] = x[1] = 0;
  mxcsr = 0x1f80; sseUsed = 0;
}

void CPU::raise(int vec, int err, const char *msg) const {
  if (exc) return; // the first one counts
  irqWindow = 2;    // (the machine's run loop leaves its fast path and delivers it: see Machine::run)
  exc = uint8_t(vec + 1); excHasErr = err >= 0; excErr = err >= 0 ? uint32_t(err) : 0;
  Str(excMsg, sizeof excMsg).add(msg);
}

bool CPU::limitOk(int seg, uint32_t off, uint32_t n, bool write) const {
  if (exc) return false; // the instruction already faulted: nothing more happens
  if (!((cached >> seg) & 1)) return true; // still the real-mode segment (base * 16, 64 KB)
  const uint32_t t = segType[seg], o = off & offMask[seg], last = o + n - 1;
  const char *why = nullptr;
  if (!t) why = "a null selector";
  else if (write && ((t & 8) || !(t & 2))) why = (t & 8) ? "a write to a code segment" : "a write to a read-only segment";
  else if (!write && (t & 8) && !(t & 2)) why = "a read from an execute-only segment";
  else if ((t & 0xc) == 4) { // expand-down data: from limit + 1 to the top (FFFFh, or FFFFFFFFh when B is set)
    const uint32_t top = offMask[seg] == 0xffffffffu ? 0xffffffffu : 0xffff;
    if (o <= limit[seg] || last > top || last < o) why = "beyond the segment's limit (expand-down)";
  } else if (last > limit[seg] || last < o) why = "beyond the segment's limit";
  if (!why) return true;
  char m[96];
  Str(m, sizeof m).add(seg == SS ? "Stack fault: " : "General protection: ").add(why);
  raise(seg == SS ? 12 : 13, 0, m);
  return false;
}

/** step(): the instruction raised an exception: back to its start, and through the IDT (or the interrupt table). */
void CPU::deliverException() {
  int vec = exc - 1;
  int err = excHasErr ? int(excErr) : -1;
  char msg[96]; Str(msg, sizeof msg).add(excMsg);
  exc = 0;
  ip = ipStart;
  if (spIc == icount) r[4] = spStart; // the instruction changed SP: back to where it was
  if (!pe()) {
    // real mode: the program's handler if it hooked the vector (e.g. INT 6 to detect the CPU), else stop with the message
    const uint32_t a = (idtBase + vec * 4) & addrMask; // (the interrupt table: at 0 unless the program moved it with lidt)
    const uint32_t off = mem[a] | (mem[a + 1] << 8), seg = mem[a + 2] | (mem[a + 3] << 8);
    if (!(seg == BIOS_SEG && off == BIOS_BASE + uint32_t(vec))) { intr(vec); return; }
    fault(msg);
    return;
  }
  pmIntr(vec, err);
  if (!exc) return;
  // a fault while delivering it: a double fault (error code 0); one more: a triple fault (a real CPU resets)
  exc = 0; ip = ipStart;
  if (spIc == icount) r[4] = spStart;
  if (vec == 8) { char m[128]; Str(m, sizeof m).add("Triple fault (a fault while delivering the double fault): ").add(msg); fault(m); return; }
  pmIntr(8, 0);
  if (exc) { exc = 0; char m[128]; Str(m, sizeof m).add("Triple fault (no usable double fault handler): ").add(msg); fault(m); }
}

void CPU::ud(const char *msg) { raise(6, -1, msg); }
void CPU::nm() { raise(7, -1, "Device not available: an FPU instruction with CR0.TS or EM set"); }
void CPU::tooLong() { raise(13, 0, "General protection: an instruction longer than 15 bytes"); }

void CPU::fault(const char *msg) {
  Str e(error, sizeof error);
  e.add(msg).add(" at ").hex(s[CS], 4).add(":").hex(ip, csD ? 8 : 4);
  hasError = 1;
  halted = 1;
}

/* ------------------------------------------------------------ memory */

uint8_t CPU::vgaRead(uint32_t a) const { spoil(); return vga->read(a - vgaLo); } // (the latches change)
void CPU::vgaWrite(uint32_t a, uint8_t v) { spoil(); vga->write(a - vgaLo, v); }

uint32_t CPU::rw(int seg, uint32_t off) const {
  if (__builtin_expect(realFast && !vgaPlanar, 1)) {
    const uint32_t o = off & 0xffff;
    if (o < 0xffff) {
      const uint32_t a = ((uint32_t(s[seg]) << 4) + o) & 0xfffff;
      if (__builtin_expect(tracking, 0)) { trackRead(a, 1); trackRead(a + 1, 1); }
      return a < 0xfffff ? mem[a] | (mem[a + 1] << 8) : mem[a] | (mem[0] << 8);
    }
  }
  if (__builtin_expect(pmCheck, 0) && !limitOk(seg, off, 2, false)) return 0;
  const uint32_t om = offMask[seg], o = off & om;
  if (__builtin_expect(vgaPlanar | pgOn, 0)) return rb(seg, o) | (rb(seg, (o + 1) & om) << 8);
  if (o < om) {
    const uint32_t full = segBase(seg) + o, a = phys(full);
    if (__builtin_expect(inLfb(full), 0) ? (full & 0xffff) != 0xffff : a < addrMask) return mem[a] | (mem[a + 1] << 8);
  }
  return rb(seg, o) | (rb(seg, o + 1) << 8); // (wraps at the end of the segment or of memory)
}

void CPU::ww(int seg, uint32_t off, uint32_t v) {
  if (__builtin_expect(realFast && !vgaPlanar, 1)) {
    const uint32_t o = off & 0xffff, a = ((uint32_t(s[seg]) << 4) + o) & 0xfffff;
    if (o < 0xffff && a < 0xfffff) {
      if (__builtin_expect(tracking, 0)) trackWrite(a, 2);
      mem[a] = uint8_t(v); mem[a + 1] = uint8_t(v >> 8);
      if (__builtin_expect(codeAt(a, 2), 0)) smc(a, 2);
      return;
    }
  }
  if (__builtin_expect(pmCheck, 0) && !limitOk(seg, off, 2, true)) return;
  if (!realFast) spoil();
  const uint32_t om = offMask[seg], o = off & om;
  if (__builtin_expect(vgaPlanar | pgOn, 0)) {
    // byte by byte (each through paging); a fault on the second byte mustn't leave the first one written
    if (pgOn && ((segBase(seg) + o) & 0xfff) == 0xfff) { pageWalk(segBase(seg) + ((o + 1) & om), true, cpl == 3); if (exc) return; }
    wb(seg, o, v); wb(seg, (o + 1) & om, v >> 8); return;
  }
  if (o < om) {
    const uint32_t full = segBase(seg) + o, a = phys(full);
    if (__builtin_expect(inLfb(full), 0) ? (full & 0xffff) != 0xffff : a < addrMask) { mem[a] = uint8_t(v); mem[a + 1] = uint8_t(v >> 8); return; }
  }
  wb(seg, o, v); wb(seg, o + 1, v >> 8);
}

void CPU::smc(uint32_t a, uint32_t n) { bus->jitWritten(a, n); }

/* ------------------------------------------------------------ segments and modes */

/** The masks for IP, SP and addresses: from the code segment's D bit, the stack segment's B bit, PE and A20. */
void CPU::updateModes() {
  ipMask = csD ? 0xffffffffu : 0xffff;
  spMask = ssB ? 0xffffffffu : 0xffff;
  addrMask = pe() || a20 ? MEM_TOTAL - 1 : 0xfffff;
  bool wide = false;
  for (int i = 0; i < 6; i++) wide |= offMask[i] != 0xffff;
  realFast = !cached && !wide && addrMask == 0xfffff;
  if (!realFast && codeLive) bus->jitFlush(); // (only plain real mode checks writes against compiled code)
  pmCheck = pe() ? 1 : 0;
  const uint8_t pg = pe() && (cr[0] & 0x80000000u) ? 1 : 0;
  if (pg != pgOn) irqWindow = 2; // (the run loop picks step() or stepPaged() again)
  if (pg != pgOn || ((cr[0] ^ lastCr0) & 0x10000)) tlbFlush(); // paging or WP changed
  pgOn = pg; lastCr0 = cr[0];
  csLin = segBase(CS);
}

/**
 * A segment register load by an instruction (mov, pop, lds…, far jmp/call/ret, iret, interrupts). Real mode: the base
 * is the value * 16, the limit stays (so unreal mode works). Protected mode: the descriptor from the GDT.
 */
void CPU::loadSeg(int seg, uint32_t sel) {
  sel &= 0xffff;
  if (!pe()) {
    s[seg] = uint16_t(sel);
    cached &= uint8_t(~(1 << seg));
    // (like a 386: only the selector and the base change; the limit and CS's/SS's 32-bit attribute stay, so a program
    // that leaves protected mode from a 32-bit code segment runs on in "32-bit real mode")
    updateModes();
    return;
  }
  spoil(); // (loading a descriptor marks it as accessed)
  if ((sel & ~3u) == 0) {
    if (seg == CS || seg == SS) { raise(13, 0, "General protection: a null selector in CS or SS"); return; }
    s[seg] = uint16_t(sel); base[seg] = 0; limit[seg] = 0; offMask[seg] = 0xffffffffu; cached |= uint8_t(1 << seg);
    segType[seg] = 0; // using it faults
    updateModes();
    return;
  }
  const uint64_t d = descriptor(sel);
  if (exc) return;
  const uint32_t access = uint32_t(d >> 40) & 0xff, flags = uint32_t(d >> 52) & 0xf, err = sel & 0xfffc;
  if (!(access & 0x10)) { raise(13, int(err), "General protection: a system descriptor in a segment register"); return; }
  const uint32_t dpl = (access >> 5) & 3, rpl = sel & 3;
  if (seg == CS && !(access & 8)) { raise(13, int(err), "General protection: CS needs a code segment"); return; }
  if (seg == SS && ((access & 8) || !(access & 2))) { raise(13, int(err), "General protection: SS needs a writable data segment"); return; }
  if (seg == SS && (rpl != cpl || dpl != cpl)) { raise(13, int(err), "General protection: SS must have RPL = DPL = CPL"); return; }
  if (seg != CS && seg != SS && (access & 0xa) == 8) { raise(13, int(err), "General protection: an execute-only code segment in a data segment register"); return; }
  if (seg != CS && seg != SS && (access & 0xc) != 0xc && dpl < (rpl > cpl ? rpl : cpl)) { raise(13, int(err), "General protection: a segment more privileged than CPL/RPL in a data segment register"); return; }
  if (!(access & 0x80)) { raise(seg == SS ? 12 : 11, int(err), seg == SS ? "Stack fault: segment not present" : "Segment not present"); return; }
  uint32_t lim = uint32_t(d & 0xffff) | (uint32_t(d >> 32) & 0xf0000);
  if (flags & 8) lim = (lim << 12) | 0xfff; // granularity: 4 KB pages
  s[seg] = uint16_t(sel);
  base[seg] = uint32_t((d >> 16) & 0xffffff) | (uint32_t(d >> 56) << 24);
  limit[seg] = lim;
  segType[seg] = uint8_t(access & 0x1f);
  segDpl[seg] = uint8_t(dpl);
  if (seg == CS) cpl = uint8_t(rpl); // (transfers give CS the RPL of the new privilege level)
  // offsets wrap at 64 KB in 16-bit segments (big ones: 32-bit offsets; expand-down: by the B bit)
  offMask[seg] = lim > 0xffff || ((access & 0x1c) == 0x14 && (flags & 4)) ? 0xffffffffu : 0xffff;
  cached |= uint8_t(1 << seg);
  // the accessed bit
  uint32_t a;
  if (!descAddr(sel, a)) return;
  a = sysAddr(a + 5, true);
  mem[a] |= 1;
  if (seg == CS) csD = (flags & 4) ? 1 : 0;
  else if (seg == SS) ssB = (flags & 4) ? 1 : 0;
  updateModes();
}

/** A far jump: CS:IP = sel:off (the IP masked by the new code segment's size). */
void CPU::farJump(uint32_t sel, uint32_t off) {
  if (__builtin_expect(bus->startPsp != 0, 0) && s[CS] != BIOS_SEG && bus->startsAt(sel)) { bus->startPsp = 0; breakHit = 2; }
  loadSeg(CS, sel);
  ip = off & ipMask;
}

void CPU::push(uint32_t v, int sz) {
  const uint32_t nsp = (sp() - sz) & spMask;
  setSp(nsp);
  wrm(SS, nsp, sz, v);
}

uint32_t CPU::pop(int sz) {
  const uint32_t osp = sp();
  uint32_t v = rdm(SS, osp, sz);
  setSp(osp + sz);
  return v;
}

/** Modify the FLAGS image that an INT pushed on the stack (used by BIOS/DOS emulation to return flags). */
void CPU::setStackedFlags(uint32_t mask, uint32_t val) {
  uint32_t a = (sp() + 4) & 0xffff;
  uint32_t f = rw(SS, a);
  ww(SS, a, (f & ~mask) | (val & mask));
}

/* ------------------------------------------------------------ ModRM */

void CPU::modrm() {
  uint32_t m = fetch8();
  mod = m >> 6; regf = (m >> 3) & 7; rmf = m & 7;
  if (mod == 3) return;
  int seg = DS;
  uint32_t off = 0;
  if (!a32) {
    switch (rmf) {
      case 0: off = r[3] + r[6]; break;
      case 1: off = r[3] + r[7]; break;
      case 2: off = r[5] + r[6]; seg = SS; break;
      case 3: off = r[5] + r[7]; seg = SS; break;
      case 4: off = r[6]; break;
      case 5: off = r[7]; break;
      case 6: if (mod == 0) off = fetch16(); else { off = r[5]; seg = SS; } break;
      default: off = r[3];
    }
    if (mod == 1) off += uint32_t(int32_t(int8_t(fetch8())));
    else if (mod == 2) off += fetch16();
    off &= 0xffff;
  } else {
    int base = rmf, idx = -1, scale = 0;
    if (base == 4) {
      uint32_t sib = fetch8();
      scale = sib >> 6; idx = (sib >> 3) & 7; base = sib & 7;
      if (idx == 4) idx = -1;
    }
    if (mod == 0 && base == 5) off = fetch32();
    else { off = r[base]; if (base == 4 || base == 5) seg = SS; }
    if (idx >= 0) off += r[idx] << scale;
    if (mod == 1) off += uint32_t(int32_t(int8_t(fetch8())));
    else if (mod == 2) off += fetch32();
    // (real mode: the segment's offset mask wraps the offset at 64 KB; unreal and protected mode don't)
  }
  eaSeg = segOv >= 0 ? segOv : seg;
  eaOff = off;
}

/* ------------------------------------------------------------ ALU */

uint32_t CPU::alu(int op, uint32_t a, uint32_t b, int sz) {
  const uint32_t mask = MASK[sz], sign = SIGN[sz];
  uint32_t f = fl & ~(CF | PF | AF | ZF | SF | OF);
  uint32_t res;
  bool cf = false;
  switch (op) {
    case 0: { uint64_t t = uint64_t(a) + b; res = uint32_t(t) & mask; cf = t > mask; if ((a ^ res) & (b ^ res) & sign) f |= OF; if ((a ^ b ^ res) & 0x10) f |= AF; break; }
    case 2: { uint32_t c = fl & CF; uint64_t t = uint64_t(a) + b + c; res = uint32_t(t) & mask; cf = t > mask; if ((a ^ res) & (b ^ res) & sign) f |= OF; if ((a ^ b ^ res) & 0x10) f |= AF; break; }
    case 5: case 7: { res = (a - b) & mask; cf = a < b; if ((a ^ b) & (a ^ res) & sign) f |= OF; if ((a ^ b ^ res) & 0x10) f |= AF; break; }
    case 3: { uint32_t c = fl & CF; res = (a - b - c) & mask; cf = uint64_t(a) < uint64_t(b) + c; if ((a ^ b) & (a ^ res) & sign) f |= OF; if ((a ^ b ^ res) & 0x10) f |= AF; break; }
    case 1: res = a | b; break;
    case 4: res = a & b; break;
    default: res = a ^ b; break; // 6: xor
  }
  if (cf) f |= CF;
  if (res == 0) f |= ZF;
  if (res & sign) f |= SF;
  f |= PARITY.v[res & 0xff];
  fl = f;
  return res;
}

uint32_t CPU::incdec(uint32_t v, int sz, bool dec) {
  const uint32_t mask = MASK[sz], sign = SIGN[sz];
  uint32_t f = fl & ~(PF | AF | ZF | SF | OF);
  uint32_t res = (dec ? v - 1 : v + 1) & mask;
  if (dec ? v == sign : res == sign) f |= OF;
  if ((v ^ 1 ^ res) & 0x10) f |= AF;
  if (res == 0) f |= ZF;
  if (res & sign) f |= SF;
  f |= PARITY.v[res & 0xff];
  fl = f;
  return res;
}

uint32_t CPU::shift(int op, uint32_t v, uint32_t cnt, int sz) {
  const uint32_t bits = sz * 8, mask = MASK[sz], sign = SIGN[sz];
  cnt &= 31;
  if (cnt == 0) return v;
  uint32_t f = fl, res, cf, of;
  switch (op) {
    case 0: { // rol
      uint32_t c = cnt % bits;
      res = c ? (((v << c) | (v >> (bits - c))) & mask) : v;
      cf = res & 1; of = ((res >> (bits - 1)) & 1) ^ cf;
      f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
      break;
    }
    case 1: { // ror
      uint32_t c = cnt % bits;
      res = c ? (((v >> c) | (v << (bits - c))) & mask) : v;
      cf = (res >> (bits - 1)) & 1; of = ((res >> (bits - 1)) ^ (res >> (bits - 2))) & 1;
      f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
      break;
    }
    case 2: { // rcl
      res = v; cf = f & CF;
      for (uint32_t i = cnt % (bits + 1); i > 0; i--) { uint32_t n = (res >> (bits - 1)) & 1; res = ((res << 1) | cf) & mask; cf = n; }
      of = ((res >> (bits - 1)) & 1) ^ cf;
      f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
      break;
    }
    case 3: { // rcr
      res = v; cf = f & CF;
      of = ((res >> (bits - 1)) & 1) ^ cf;
      for (uint32_t i = cnt % (bits + 1); i > 0; i--) { uint32_t n = res & 1; res = (res >> 1) | (cf << (bits - 1)); cf = n; }
      f = (f & ~(CF | OF)) | (cf ? CF : 0) | (of ? OF : 0);
      break;
    }
    case 4: case 6: { // shl
      cf = cnt <= bits ? (v >> (bits - cnt)) & 1 : 0;
      res = cnt >= bits ? 0 : (v << cnt) & mask;
      of = ((res & sign) ? 1 : 0) ^ cf;
      f = setSZP(res, sz, f & ~(CF | PF | ZF | SF | OF | AF));
      if (cf) f |= CF;
      if (of) f |= OF;
      break;
    }
    case 5: { // shr
      cf = cnt <= bits ? (v >> (cnt - 1)) & 1 : 0;
      res = cnt >= bits ? 0 : v >> cnt;
      of = (v & sign) ? 1 : 0;
      f = setSZP(res, sz, f & ~(CF | PF | ZF | SF | OF | AF));
      if (cf) f |= CF;
      if (of) f |= OF;
      break;
    }
    default: { // sar
      int32_t sv = sx(v, sz);
      if (cnt >= bits) { res = sv < 0 ? mask : 0; cf = sv < 0 ? 1 : 0; }
      else { res = uint32_t(sv >> cnt) & mask; cf = (sv >> (cnt - 1)) & 1; }
      f = setSZP(res, sz, f & ~(CF | PF | ZF | SF | OF | AF));
      if (cf) f |= CF;
      break;
    }
  }
  fl = f;
  return res;
}

/* ------------------------------------------------------------ flow control */

bool CPU::cond(int cc) const {
  const uint32_t f = fl;
  bool t;
  switch (cc >> 1) {
    case 0: t = f & OF; break;
    case 1: t = f & CF; break;
    case 2: t = f & ZF; break;
    case 3: t = f & (CF | ZF); break;
    case 4: t = f & SF; break;
    case 5: t = f & PF; break;
    case 6: t = ((f & SF) != 0) != ((f & OF) != 0); break;
    default: t = (f & ZF) || (((f & SF) != 0) != ((f & OF) != 0)); break;
  }
  return (cc & 1) ? !t : t;
}

/** Software or hardware interrupt: push FLAGS/CS/IP and jump through the vector table. */
/** One instruction with the trap flag on: if TF was set when it started, a single-step trap (INT 1) follows it. */
void CPU::traceStep() {
  const bool tf = fl & TF;
  tookInt = 0;
  if (pgOn) stepPaged(); else step();
  if (tf && !exc && !tookInt && !hasError) { ipStart = ip; spStart = r[4]; spIc = icount; intr(1); }
}

void CPU::intr(int n) {
  tookInt = 1;
  if (pe()) { pmIntr(n); return; }
  softInt = 0;
  push(fl & 0xffff, 2);
  push(s[CS], 2);
  push(ip, 2);
  fl &= ~(IF | TF);
  const uint32_t a = (idtBase + uint32_t(n) * 4) & addrMask; // real mode: IDTR's base too (0 unless moved with lidt)
  if (__builtin_expect(tracking, 0)) for (int k = 0; k < 4; k++) trackRead(a + k, 1);
  ip = mem[a] | (mem[a + 1] << 8);
  loadSeg(CS, mem[a + 2] | (mem[a + 3] << 8));
}

void CPU::intrTo(uint16_t seg, uint16_t off) {
  push(fl & 0xffff, 2);
  push(s[CS], 2);
  push(ip, 2);
  fl &= ~(IF | TF);
  loadSeg(CS, seg);
  ip = off;
}

void CPU::iret(int sz) {
  if (pe()) { pmIret(sz); return; }
  const uint32_t nip = pop(sz), sel = pop(sz) & 0xffff;
  const uint32_t f = pop(sz);
  farJump(sel, nip);
  fl = (sz == 2 ? (fl & 0xffff0000u) | (f & 0xffff) : f) | 2;
}

/* ------------------------------------------------------------ one instruction */

void CPU::step() {
  waiting = 0;
  if (shadow) { shadow = 0; irqWindow = 1; }
  if (s[CS] == BIOS_SEG && ip >= FAR_BASE && !pe()) {
    icount++;
    if (ip >= BIOS_BASE) {
      // default interrupt handler stub: run the host-side handler, then IRET
      if (!bus->hle(int(ip - BIOS_BASE))) return; // blocked (waiting for input) - retry later
      iret(2); irqWindow = 1; // (the IRET may turn interrupts back on: a waiting IRQ comes next)
    } else {
      // far-call stub (the XMS driver): run the host-side handler, then RETF
      bus->hleFar(int(ip - FAR_BASE));
      const uint32_t nip = pop(2);
      loadSeg(CS, pop(2));
      ip = nip & 0xffff;
    }
    return;
  }
  exec();
}

void CPU::exec() {
  icount++;
  ipStart = ip;
  segOv = -1;
  a32 = csD;
  int osz = csD ? 4 : 2, rep = 0;
  uint32_t op;
  for (int n = 0;; n++) {
    op = fetch8();
    const uint8_t k = PREFIX.v[op];
    if (!k) break;
    switch (k) {
      case P_OSZ: osz = csD ? 2 : 4; break;
      case P_ASZ: a32 = !csD; break;
      case P_REP: rep = 1; break;
      case P_REPNE: rep = 2; break;
      case P_LOCK: break; // ignored
      default: segOv = k - P_SEG; break;
    }
    if (__builtin_expect(n > 14, 0)) { tooLong(); return; }
  }

  // ALU block 00..3F
  if (op < 0x40 && (op & 7) < 6) {
    int aop = op >> 3, k = op & 7;
    int sz = (k & 1) ? osz : 1;
    if (k < 4) {
      modrm();
      if (k < 2) {
        uint32_t res = alu(aop, readRM(sz), getReg(regf, sz), sz);
        if (aop != 7) writeRM(sz, res);
      } else {
        uint32_t res = alu(aop, getReg(regf, sz), readRM(sz), sz);
        if (aop != 7) setReg(regf, sz, res);
      }
    } else {
      uint32_t imm = fetchImm(sz);
      uint32_t res = alu(aop, getReg(0, sz), imm, sz);
      if (aop != 7) setReg(0, sz, res);
    }
    return;
  }

  switch (op) {
    case 0x06: push(s[ES], osz); return;
    case 0x07: loadSeg(ES, pop(osz)); return;
    case 0x0e: push(s[CS], osz); return;
    case 0x16: push(s[SS], osz); return;
    case 0x17: loadSeg(SS, pop(osz)); return;
    case 0x1e: push(s[DS], osz); return;
    case 0x1f: loadSeg(DS, pop(osz)); return;
    case 0x0f: exec0f(osz); return;

    case 0x27: case 0x2f: { // daa, das
      uint32_t oldAl = r[0] & 0xff, oldCf = fl & CF;
      uint32_t al = oldAl;
      bool cf = false, af = false;
      if ((al & 0x0f) > 9 || (fl & AF)) {
        if (op == 0x27) { cf = oldCf || al + 6 > 0xff; al = (al + 6) & 0xff; } else { cf = oldCf || al < 6; al = (al - 6) & 0xff; }
        af = true;
      }
      if (oldAl > 0x99 || oldCf) { al = (op == 0x27 ? al + 0x60 : al - 0x60) & 0xff; cf = true; }
      uint32_t f = fl & ~(CF | AF | ZF | SF | PF | OF);
      f = setSZP(al, 1, f);
      if (cf) f |= CF;
      if (af) f |= AF;
      fl = f; setReg(0, 1, al); return;
    }
    case 0x37: case 0x3f: { // aaa, aas
      uint32_t ax = r[0] & 0xffff, f = fl & ~(CF | AF);
      if ((ax & 0x0f) > 9 || (fl & AF)) {
        ax = op == 0x37 ? (ax + 0x106) & 0xffff : (ax - 0x106) & 0xffff;
        f |= CF | AF;
      }
      setReg(0, 2, ax & 0xff0f); fl = f; return;
    }

    case 0x40: case 0x41: case 0x42: case 0x43: case 0x44: case 0x45: case 0x46: case 0x47:
    case 0x48: case 0x49: case 0x4a: case 0x4b: case 0x4c: case 0x4d: case 0x4e: case 0x4f: {
      int n = op & 7;
      setReg(n, osz, incdec(getReg(n, osz), osz, op >= 0x48));
      return;
    }
    case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57:
      push(osz == 2 ? r[op & 7] & 0xffff : r[op & 7], osz); return;
    case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
      uint32_t v = pop(osz);
      setReg(op & 7, osz, v); return;
    }
    case 0x60: { // pusha
      uint32_t sp0 = r[4];
      for (int i = 0; i < 8; i++) push(i == 4 ? (osz == 2 ? sp0 & 0xffff : sp0) : (osz == 2 ? r[i] & 0xffff : r[i]), osz);
      return;
    }
    case 0x61: // popa
      for (int i = 7; i >= 0; i--) { uint32_t v = pop(osz); if (i != 4) setReg(i, osz, v); }
      return;
    case 0x68: push(fetchImm(osz), osz); return;
    case 0x6a: { uint32_t v = uint32_t(int32_t(int8_t(fetch8()))); push(osz == 2 ? v & 0xffff : v, osz); return; }
    case 0x69: case 0x6b: {
      modrm();
      int32_t a = sx(readRM(osz), osz);
      int32_t imm = op == 0x69 ? sx(fetchImm(osz), osz) : int32_t(int8_t(fetch8()));
      setReg(regf, osz, imul2(a, imm, osz));
      return;
    }
    case 0x6c: case 0x6d: case 0x6e: case 0x6f: ioOp(op, osz, rep); return;
    case 0xa4: case 0xa5: case 0xa6: case 0xa7:
    case 0xaa: case 0xab: case 0xac: case 0xad: case 0xae: case 0xaf:
      stringOp(op, (op & 1) ? osz : 1, rep); return;

    case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: case 0x77:
    case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
      uint32_t d = uint32_t(int32_t(int8_t(fetch8())));
      if (cond(op & 15)) ip = (ip + d) & ipMask;
      return;
    }
    case 0x80: case 0x81: case 0x82: case 0x83: {
      int sz = (op & 1) ? osz : 1;
      modrm();
      uint32_t a = readRM(sz), imm;
      if (op == 0x81) imm = fetchImm(sz);
      else if (op == 0x83) imm = uint32_t(int32_t(int8_t(fetch8()))) & MASK[sz];
      else imm = fetch8();
      uint32_t res = alu(regf, a, imm, sz);
      if (regf != 7) writeRM(sz, res);
      return;
    }
    case 0x84: case 0x85: {
      int sz = (op & 1) ? osz : 1;
      modrm();
      alu(4, readRM(sz), getReg(regf, sz), sz);
      return;
    }
    case 0x86: case 0x87: {
      int sz = (op & 1) ? osz : 1;
      modrm();
      uint32_t a = readRM(sz), b = getReg(regf, sz);
      writeRM(sz, b); setReg(regf, sz, a);
      return;
    }
    case 0x88: case 0x89: { int sz = (op & 1) ? osz : 1; modrm(); writeRM(sz, getReg(regf, sz)); return; }
    case 0x8a: case 0x8b: { int sz = (op & 1) ? osz : 1; modrm(); setReg(regf, sz, readRM(sz)); return; }
    case 0x8c: {
      modrm();
      if (regf > 5) { ud("Invalid segment register"); return; }
      if (mod == 3) setReg(rmf, osz, s[regf]); else ww(eaSeg, eaOff, s[regf]);
      return;
    }
    case 0x8d: {
      modrm();
      if (mod == 3) { ud("Invalid operand for lea"); return; }
      setReg(regf, osz, eaOff);
      return;
    }
    case 0x8e: {
      modrm();
      if (regf > 5 || regf == 1) { ud("Invalid segment register load"); return; }
      loadSeg(regf, readRM(2));
      return;
    }
    case 0x8f: { const uint32_t v = pop(osz); modrm(); writeRM(osz, v); return; } // (the address after the pop: pop [esp+4] sees the new ESP)
    case 0x90: return;
    case 0x91: case 0x92: case 0x93: case 0x94: case 0x95: case 0x96: case 0x97: {
      int n = op & 7;
      uint32_t a = getReg(0, osz), b = getReg(n, osz);
      setReg(0, osz, b); setReg(n, osz, a); return;
    }
    case 0x98: if (osz == 2) setReg(0, 2, uint32_t(int32_t(int8_t(r[0])))); else r[0] = uint32_t(int32_t(int16_t(r[0]))); return;
    case 0x99: if (osz == 2) setReg(2, 2, (r[0] & 0x8000) ? 0xffff : 0); else r[2] = (r[0] & 0x80000000u) ? 0xffffffffu : 0; return;
    case 0x63: { // arpl r/m16, r16 (protected mode): the selector's RPL raised to the register's
      if (!pe()) { ud("Invalid opcode 63 (arpl) in real mode"); return; }
      modrm();
      const uint32_t dst = readRM(2), src = getReg(regf, 2);
      if (exc) return;
      if ((dst & 3) < (src & 3)) { writeRM(2, (dst & ~3u) | (src & 3)); fl |= ZF; } else fl &= ~ZF;
      return;
    }
    case 0x9a: { const uint32_t off = fetchImm(osz), seg = fetch16(); if (pe()) { farTransfer(seg, off, true, osz); return; } push(s[CS], osz); push(ip, osz); farJump(seg, off); return; }
    case 0x9b: if (__builtin_expect((cr[0] & 0xa) == 0xa, 0)) nm(); return; // fwait: #NM with TS and MP
    case 0x9c: push(osz == 2 ? fl & 0xffff : fl & 0x00fcffffu, osz); return;
    case 0x9d: {
      uint32_t f = pop(osz);
      f = (osz == 2 ? (fl & 0xffff0000u) | (f & 0xffff) : f) | 2;
      if (pmCheck) { // outside ring 0 IOPL stays; above IOPL IF stays; VM never changes here
        uint32_t keep = VM;
        if (cpl > 0) keep |= IOPL_MASK;
        if (cpl > ((fl >> 12) & 3)) keep |= IF;
        f = (f & ~keep) | (fl & keep);
      }
      fl = f; irqWindow = 1; return;
    }
    case 0x9e: fl = (fl & ~0xd5u) | ((r[0] >> 8) & 0xd5) | 2; return;
    case 0x9f: setReg(4, 1, (fl & 0xd5) | 2); return;
    case 0xa0: case 0xa1: case 0xa2: case 0xa3: {
      uint32_t off = a32 ? fetch32() : fetch16();
      int seg = segOv >= 0 ? segOv : DS;
      int sz = (op & 1) ? osz : 1;
      if (op < 0xa2) setReg(0, sz, rdm(seg, off, sz)); else wrm(seg, off, sz, getReg(0, sz));
      return;
    }
    case 0xa8: case 0xa9: { int sz = (op & 1) ? osz : 1; alu(4, getReg(0, sz), fetchImm(sz), sz); return; }
    case 0xb0: case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6: case 0xb7:
      setReg(op & 7, 1, fetch8()); return;
    case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf:
      setReg(op & 7, osz, fetchImm(osz)); return;
    case 0xc0: case 0xc1: case 0xd0: case 0xd1: case 0xd2: case 0xd3: {
      int sz = (op & 1) ? osz : 1;
      modrm();
      uint32_t cnt = op < 0xd0 ? fetch8() : op < 0xd2 ? 1 : r[1] & 0xff;
      uint32_t v = readRM(sz);
      writeRM(sz, shift(regf, v, cnt, sz));
      return;
    }
    case 0xc2: { uint32_t n = fetch16(); ip = pop(osz) & ipMask; setSp(sp() + n); return; }
    case 0xc3: ip = pop(osz) & ipMask; return;
    case 0xc4: case 0xc5: {
      modrm();
      if (mod == 3) { ud("Invalid operand for les/lds"); return; }
      uint32_t off = rdm(eaSeg, eaOff, osz);
      uint32_t seg = rw(eaSeg, eaOff + osz);
      setReg(regf, osz, off);
      loadSeg(op == 0xc4 ? ES : DS, seg);
      return;
    }
    case 0xc6: case 0xc7: { int sz = (op & 1) ? osz : 1; modrm(); writeRM(sz, fetchImm(sz)); return; }
    case 0xc8: { // enter
      uint32_t size = fetch16(), level = fetch8() & 31;
      push(r[5], osz);
      uint32_t frame = sp();
      if (level > 0) {
        uint32_t bp = r[5] & spMask;
        for (uint32_t i = 1; i < level; i++) { bp = (bp - osz) & spMask; push(rdm(SS, bp, osz), osz); }
        push(frame, osz);
      }
      setReg(5, osz, frame);
      setSp(sp() - size);
      return;
    }
    case 0xc9: setSp(r[5]); setReg(5, osz, pop(osz)); return;
    case 0xca: { const uint32_t n = fetch16(); if (pe()) { farReturn(osz, n); return; } const uint32_t nip = pop(osz), sel = pop(osz); farJump(sel, nip); setSp(sp() + n); return; }
    case 0xcb: { if (pe()) { farReturn(osz, 0); return; } const uint32_t nip = pop(osz), sel = pop(osz); farJump(sel, nip); return; }
    case 0xcc: { // int3: a breakpoint for the debugger, unless the program installed its own INT 3 handler (a call then)
      const uint32_t a = (idtBase + 12) & addrMask;
      const bool own = !pe() && !(mem[a] == uint8_t(BIOS_BASE + 3) && mem[a + 1] == uint8_t((BIOS_BASE + 3) >> 8) && mem[a + 2] == uint8_t(BIOS_SEG) && mem[a + 3] == uint8_t(BIOS_SEG >> 8));
      softInt = 1; intr(3); if (!own) breakHit = 1; return;
    }
    case 0xcd: { const int n = int(fetch8()); softInt = 1; intr(n); return; }
    case 0xce: if (fl & OF) { softInt = 1; intr(4); } return;
    case 0xcf: iret(osz); irqWindow = 1; return;
    case 0xd4: { // aam
      uint32_t b = fetch8();
      if (b == 0) { divError(); return; }
      uint32_t al = r[0] & 0xff;
      setReg(0, 2, ((al / b) << 8) | (al % b));
      fl = setSZP(r[0] & 0xff, 1, fl & ~(SF | ZF | PF));
      return;
    }
    case 0xd5: { // aad
      uint32_t b = fetch8();
      uint32_t al = (((r[0] >> 8) & 0xff) * b + (r[0] & 0xff)) & 0xff;
      setReg(0, 2, al);
      fl = setSZP(al, 1, fl & ~(SF | ZF | PF));
      return;
    }
    case 0xd6: setReg(0, 1, (fl & CF) ? 0xff : 0); return;
    case 0xd7: setReg(0, 1, rb(segOv >= 0 ? segOv : DS, (a32 ? r[3] : r[3] & 0xffff) + (r[0] & 0xff))); return;
    case 0xe0: case 0xe1: case 0xe2: case 0xe3: {
      uint32_t d = uint32_t(int32_t(int8_t(fetch8())));
      bool take;
      if (op == 0xe3) take = a32 ? r[1] == 0 : (r[1] & 0xffff) == 0;
      else {
        if (a32) { r[1] = r[1] - 1; take = r[1] != 0; }
        else { setReg(1, 2, r[1] - 1); take = (r[1] & 0xffff) != 0; }
        if (op == 0xe1) take = take && (fl & ZF);
        else if (op == 0xe0) take = take && !(fl & ZF);
      }
      if (take) ip = (ip + d) & ipMask;
      return;
    }
    case 0xe4: case 0xe5: case 0xe6: case 0xe7: case 0xec: case 0xed: case 0xee: case 0xef: ioOp(op, osz, rep); return;
    case 0xe8: { const uint32_t d = osz == 4 ? fetch32() : uint32_t(int32_t(int16_t(fetch16()))); push(ip, osz); ip = (ip + d) & ipMask; return; }
    case 0xe9: { const uint32_t d = osz == 4 ? fetch32() : uint32_t(int32_t(int16_t(fetch16()))); ip = (ip + d) & ipMask; return; }
    case 0xea: { const uint32_t off = fetchImm(osz), seg = fetch16(); if (pe()) { farTransfer(seg, off, false, osz); return; } farJump(seg, off); return; }
    case 0xeb: { uint32_t d = uint32_t(int32_t(int8_t(fetch8()))); ip = (ip + d) & ipMask; return; }
    case 0xf4: if (pmCheck && !ring0("hlt")) return; halted = 1; return;
    case 0xf5: fl ^= CF; return;
    case 0xf6: case 0xf7: group3(op & 1 ? osz : 1); return;
    case 0xf8: fl &= ~CF; return;
    case 0xf9: fl |= CF; return;
    case 0xfa: if (pmCheck && cpl > ((fl >> 12) & 3)) { iopl("cli"); return; } fl &= ~IF; return;
    case 0xfb: if (pmCheck && cpl > ((fl >> 12) & 3)) { iopl("sti"); return; } if (!(fl & IF)) { fl |= IF; shadow = 1; } irqWindow = 1; return;
    case 0xfc: fl &= ~DF; return;
    case 0xfd: fl |= DF; return;
    case 0xfe: {
      modrm();
      if (regf > 1) { char m[32]; Str(m, sizeof m).add("Invalid opcode FE /").num(regf); ud(m); return; }
      writeRM(1, incdec(readRM(1), 1, regf == 1));
      return;
    }
    case 0xff: groupFF(osz); return;
    default: {
      if (op >= 0xd8 && op <= 0xdf) { fpu(op, osz); return; }
      char m[48];
      Str(m, sizeof m).add("Invalid or unsupported opcode ").hex(op, 2);
      ud(m);
    }
  }
}

void CPU::group3(int sz) {
  modrm();
  const uint32_t mask = MASK[sz];
  uint32_t v = readRM(sz);
  switch (regf) {
    case 0: case 1: alu(4, v, fetchImm(sz), sz); return;
    case 2: writeRM(sz, ~v & mask); return;
    case 3: writeRM(sz, alu(5, 0, v, sz)); return;
    case 4: case 5: {
      bool sgn = regf == 5;
      int64_t a = sgn ? int64_t(sx(getReg(0, sz), sz)) : int64_t(getReg(0, sz));
      int64_t b = sgn ? int64_t(sx(v, sz)) : int64_t(v);
      uint32_t lo, hi;
      bool over;
      if (sz < 4) {
        int64_t p = a * b;
        int bits = sz * 8;
        lo = uint32_t(p) & mask; hi = uint32_t(p >> bits) & mask;
        over = sgn ? p != sx(lo, sz) : hi != 0;
      } else if (sgn) {
        int64_t p = a * b;
        lo = uint32_t(p); hi = uint32_t(uint64_t(p) >> 32);
        over = p != int64_t(int32_t(lo));
      } else {
        uint64_t p = uint64_t(a) * uint64_t(b);
        lo = uint32_t(p); hi = uint32_t(p >> 32);
        over = hi != 0;
      }
      if (sz == 1) setReg(0, 2, (hi << 8) | lo);
      else { setReg(0, sz, lo); setReg(2, sz, hi); }
      fl = (fl & ~(CF | OF)) | (over ? CF | OF : 0);
      return;
    }
    default: { // div / idiv
      bool sgn = regf == 7;
      if (v == 0) { divError(); return; }
      if (sz == 1) {
        int64_t n = sgn ? int64_t(sx(r[0] & 0xffff, 2)) : int64_t(r[0] & 0xffff);
        int64_t d = sgn ? int64_t(sx(v, 1)) : int64_t(v);
        int64_t q = n / d, rem = n % d;
        if (sgn ? (q > 127 || q < -128) : q > 255) { divError(); return; }
        setReg(0, 2, ((uint32_t(rem) & 0xff) << 8) | (uint32_t(q) & 0xff));
      } else if (sz == 2) {
        uint32_t nu = ((r[2] & 0xffff) << 16) | (r[0] & 0xffff);
        int64_t n = sgn ? int64_t(int32_t(nu)) : int64_t(nu);
        int64_t d = sgn ? int64_t(sx(v, 2)) : int64_t(v);
        int64_t q = n / d, rem = n % d;
        if (sgn ? (q > 32767 || q < -32768) : q > 65535) { divError(); return; }
        setReg(0, 2, uint32_t(q)); setReg(2, 2, uint32_t(rem));
      } else if (sgn) {
        int64_t n = int64_t((uint64_t(r[2]) << 32) | r[0]);
        int64_t d = int32_t(v);
        if (n == INT64_MIN && d == -1) { divError(); return; }
        int64_t q = n / d, rem = n % d;
        if (q > 2147483647LL || q < -2147483648LL) { divError(); return; }
        r[0] = uint32_t(q); r[2] = uint32_t(rem);
      } else {
        uint64_t n = (uint64_t(r[2]) << 32) | r[0];
        uint64_t q = n / v, rem = n % v;
        if (q > 0xffffffffull) { divError(); return; }
        r[0] = uint32_t(q); r[2] = uint32_t(rem);
      }
    }
  }
}

uint32_t CPU::imul2(int64_t a, int64_t b, int sz) {
  int64_t p = a * b;
  uint32_t lo = uint32_t(p) & MASK[sz];
  bool over = p != sx(lo, sz);
  fl = (fl & ~(CF | OF)) | (over ? CF | OF : 0);
  return lo;
}

/**
 * IN, OUT, INS, OUTS (out of exec(), whose switch stays compact): in protected mode above IOPL only the ports the TSS's
 * I/O bitmap allows.
 */
void CPU::ioOp(uint32_t op, int osz, int rep) {
  if (op < 0x70) { // ins / outs
    if (pmCheck && !ioAllowed(r[2] & 0xffff, (op & 1) ? osz : 1)) return;
    stringOp(int(op), (op & 1) ? osz : 1, rep);
    return;
  }
  const int sz = (op & 1) ? osz : 1;
  const uint32_t port = op < 0xe8 ? fetch8() : r[2] & 0xffff;
  if (pmCheck && !ioAllowed(port, sz)) return;
  if (op & 2) bus->portOut(port, sz, getReg(0, sz)); else setReg(0, sz, bus->portIn(port, sz));
}

void CPU::groupFF(int osz) {
  modrm();
  switch (regf) {
    case 0: case 1: writeRM(osz, incdec(readRM(osz), osz, regf == 1)); return;
    case 2: { uint32_t t = readRM(osz) & ipMask; push(ip, osz); ip = t; return; }
    case 3: case 5: {
      if (mod == 3) { ud("Invalid far indirect operand"); return; }
      const uint32_t off = rdm(eaSeg, eaOff, osz); // (a 32-bit operand: a 32-bit offset, also in 32-bit real mode)
      uint32_t seg = rw(eaSeg, eaOff + osz);
      if (exc) return;
      if (pe()) { farTransfer(seg, off, regf == 3, osz); return; }
      if (regf == 3) { push(s[CS], osz); push(ip, osz); }
      farJump(seg, off); return;
    }
    case 4: ip = readRM(osz) & ipMask; return;
    case 6: { uint32_t v = readRM(osz); push(v, osz); return; }
    default: ud("Invalid opcode FF /7");
  }
}

void CPU::stringOp(int op, int sz, int rep) {
  enum Kind { MOVS, CMPS, STOS, LODS, SCAS, INS, OUTS };
  Kind kind;
  if (op < 0x70) kind = (op == 0x6c || op == 0x6d) ? INS : OUTS;
  else switch (op & 0xfe) {
    case 0xa4: kind = MOVS; break;
    case 0xa6: kind = CMPS; break;
    case 0xaa: kind = STOS; break;
    case 0xac: kind = LODS; break;
    default: kind = SCAS; break;
  }
  const bool w32 = a32;
  const uint32_t delta = (fl & DF) ? uint32_t(-sz) : uint32_t(sz);
  const int srcSeg = segOv >= 0 ? segOv : DS;
  auto getCx = [&]() -> uint32_t { return w32 ? r[1] : r[1] & 0xffff; };
  auto si = [&]() -> uint32_t { return w32 ? r[6] : r[6] & 0xffff; };
  auto di = [&]() -> uint32_t { return w32 ? r[7] : r[7] & 0xffff; };
  auto adv = [&](int n) { if (w32) r[n] += delta; else setReg(n, 2, r[n] + delta); };
  // fast path: rep stos / rep movs with 16-bit addressing, outside the planar VGA window (fills, copies, mode 13h)
  // (and outside the linear frame buffer)
  auto nearLfb = [&](int seg) { return segBase(seg) + 0xffff - LFB_BASE < SVGA_SIZE + 0xffff; };
  if (rep && !w32 && !vgaPlanar && !tracking && (kind == STOS || kind == MOVS) && !nearLfb(ES) && !nearLfb(srcSeg)) {
    const uint32_t cx = r[1] & 0xffff;
    if (!cx) return;
    spoil();
    uint32_t di = r[7] & 0xffff, si = r[6] & 0xffff;
    const uint32_t db = segBase(ES), sb = segBase(srcSeg), d = delta & 0xffff, v = getReg(0, sz), am = addrMask;
    uint8_t *const m = mem;
    for (uint32_t n = cx; n; n--) {
      uint8_t b[4];
      for (int k = 0; k < sz; k++) b[k] = kind == STOS ? uint8_t(v >> (8 * k)) : m[(sb + ((si + k) & 0xffff)) & am];
      for (int k = 0; k < sz; k++) m[(db + ((di + k) & 0xffff)) & am] = b[k];
      di = (di + d) & 0xffff;
      if (kind == MOVS) si = (si + d) & 0xffff;
    }
    if (__builtin_expect(codeLive, 0) && realFast) { // the JIT: compiled code among the written bytes?
      const int32_t di0 = int32_t(r[7] & 0xffff), total = int32_t(cx) * sz;
      const int32_t lo = d == uint32_t(sz) ? di0 : di0 + sz - total, hi = lo + total;
      if (lo >= 0 && hi <= 0x10000 && db + uint32_t(hi) <= 0x100000) bus->jitWritten(db + uint32_t(lo), uint32_t(total));
      else bus->jitWritten(0, 0x100000); // (wraps around the segment or memory: rare)
    }
    setReg(7, 2, di);
    if (kind == MOVS) setReg(6, 2, si);
    setReg(1, 2, 0);
    icount += cx;
    return;
  }
  for (;;) {
    if (rep && getCx() == 0) return;
    switch (kind) {
      case MOVS: wrm(ES, di(), sz, rdm(srcSeg, si(), sz)); adv(6); adv(7); break;
      case STOS: wrm(ES, di(), sz, getReg(0, sz)); adv(7); break;
      case LODS: setReg(0, sz, rdm(srcSeg, si(), sz)); adv(6); break;
      case CMPS: { uint32_t a = rdm(srcSeg, si(), sz), b = rdm(ES, di(), sz); alu(7, a, b, sz); adv(6); adv(7); break; }
      case SCAS: { uint32_t b = rdm(ES, di(), sz); alu(7, getReg(0, sz), b, sz); adv(7); break; }
      case INS: wrm(ES, di(), sz, bus->portIn(r[2] & 0xffff, sz)); adv(7); break;
      default: bus->portOut(r[2] & 0xffff, sz, rdm(srcSeg, si(), sz)); adv(6); break;
    }
    if (!rep) return;
    if (w32) r[1] = r[1] - 1; else setReg(1, 2, r[1] - 1);
    icount++;
    if ((kind == CMPS || kind == SCAS) && ((rep == 1 && !(fl & ZF)) || (rep == 2 && (fl & ZF)))) return;
  }
}

/** 0F 01: sgdt, sidt, lgdt, lidt (/0../3), smsw (/4), lmsw (/6), invlpg (/7). */
void CPU::exec0f01() {
  modrm();
  const int osz = csD ? 4 : 2; // (the operand size only matters for the base: 24 bits with 16-bit operands)
  switch (regf) {
    case 0: case 1: case 2: case 3:
      if (mod == 3) { ud("Invalid operand"); return; }
      if (regf < 2) {
        ww(eaSeg, eaOff, regf ? idtLimit : gdtLimit);
        wd(eaSeg, eaOff + 2, regf ? idtBase : gdtBase);
      } else {
        if (pmCheck && !ring0(regf == 2 ? "lgdt" : "lidt")) return;
        const uint32_t lim = rw(eaSeg, eaOff), b = rd(eaSeg, eaOff + 2) & (osz == 4 ? 0xffffffffu : 0xffffff);
        if (exc) return;
        if (regf == 2) { gdtLimit = lim; gdtBase = b; } else { idtLimit = lim; idtBase = b; }
      }
      return;
    case 4: writeRM(2, cr[0] & 0xffff); return;
    case 6: { if (pmCheck && !ring0("lmsw")) return; const uint32_t v = readRM(2) & 0xf; cr[0] = (cr[0] & ~0xeu) | (v & 0xe) | (cr[0] & 1) | (v & 1) | 0x10; updateModes(); return; } // (lmsw can't clear PE)
    case 7: if (mod == 3) { ud("Invalid operand for invlpg"); return; } if (pmCheck && !ring0("invlpg")) return; tlbFlush(); return; // invlpg (the whole TLB: simpler, same effect)
    default: ud("Invalid opcode 0F 01"); return;
  }
}

/**
 * CPUID: a Pentium M (family 6, model 13) with what this CPU has: FPU, TSC (rdtsc), CX8 (cmpxchg8b), CMOV, CLFSH (64-byte
 * lines), MMX, FXSR, SSE, SSE2. The vendor is "PocketASMx86".
 */
void CPU::cpuid() {
  const uint32_t leaf = r[0];
  auto str = [](const char *s) { return uint32_t(uint8_t(s[0])) | (uint32_t(uint8_t(s[1])) << 8) | (uint32_t(uint8_t(s[2])) << 16) | (uint32_t(uint8_t(s[3])) << 24); };
  if (leaf == 0) { r[0] = 1; r[3] = str("Pock"); r[2] = str("etAS"); r[1] = str("Mx86"); }
  else if (leaf == 1) { r[0] = 0x06d8; r[3] = 8u << 8; r[1] = 0; r[2] = (1u << 0) | (1u << 4) | (1u << 8) | (1u << 15) | (1u << 19) | (1u << 23) | (1u << 24) | (1u << 25) | (1u << 26); }
  else if (leaf == 0x80000000u) { r[0] = 0x80000000u; r[3] = r[1] = r[2] = 0; }
  else { r[0] = r[3] = r[1] = r[2] = 0; }
}

void CPU::exec0f(int osz) {
  uint32_t op = fetch8();
  // (watched: only integer instructions; no system registers, time stamps, MMX or SSE)
  if (__builtin_expect(watch, 0) && !((op >= 0x40 && op <= 0x4f) || (op >= 0x80 && op <= 0xc1) || (op >= 0xc8 && op <= 0xcf))) watch = 2;
  if (op >= 0x80 && op <= 0x8f) { const uint32_t d = osz == 4 ? fetch32() : uint32_t(int32_t(int16_t(fetch16()))); if (cond(op & 15)) ip = (ip + d) & ipMask; return; }
  if (op >= 0x90 && op <= 0x9f) { modrm(); writeRM(1, cond(op & 15) ? 1 : 0); return; }
  if (op >= 0x40 && op <= 0x4f) { modrm(); uint32_t v = readRM(osz); if (cond(op & 15)) setReg(regf, osz, v); return; }
  if (op >= 0xc8 && op <= 0xcf) {
    int n = op & 7;
    uint32_t v = r[n];
    if (osz == 4) r[n] = ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >> 8) & 0xff00) | (v >> 24);
    else setReg(n, 2, 0); // bswap r16 is undefined; real CPUs zero the low word
    return;
  }
  switch (op) {
    case 0xa0: push(s[FS], osz); return;
    case 0xa1: loadSeg(FS, pop(osz)); return;
    case 0xa8: push(s[GS], osz); return;
    case 0xa9: loadSeg(GS, pop(osz)); return;
    case 0xaf: { modrm(); int32_t a = sx(getReg(regf, osz), osz), b = sx(readRM(osz), osz); setReg(regf, osz, imul2(a, b, osz)); return; }
    case 0xb6: case 0xb7: case 0xbe: case 0xbf: {
      modrm();
      int ssz = (op & 1) ? 2 : 1;
      uint32_t v = readRM(ssz);
      if (op >= 0xbe) v = uint32_t(sx(v, ssz)) & MASK[osz];
      setReg(regf, osz, v);
      return;
    }
    case 0xb2: case 0xb4: case 0xb5: {
      modrm();
      if (mod == 3) { ud("Invalid operand"); return; }
      uint32_t off = rdm(eaSeg, eaOff, osz);
      uint32_t seg = rw(eaSeg, eaOff + osz);
      setReg(regf, osz, off);
      loadSeg(op == 0xb2 ? SS : op == 0xb4 ? FS : GS, seg);
      return;
    }
    case 0xa3: case 0xab: case 0xb3: case 0xbb: case 0xba: {
      modrm();
      int kind;
      uint32_t bit;
      const int nbits = osz * 8;
      if (op == 0xba) { kind = regf - 4; if (kind < 0) { ud("Invalid opcode 0F BA"); return; } bit = fetch8() & (nbits - 1); }
      else { kind = op == 0xa3 ? 0 : op == 0xab ? 1 : op == 0xb3 ? 2 : 3; bit = getReg(regf, osz); }
      uint32_t v;
      if (mod == 3) { bit &= nbits - 1; v = getReg(rmf, osz); }
      else {
        // bit offset can address memory beyond the operand
        int64_t sbit = osz == 2 ? int64_t(sx(bit, 2)) : int64_t(int32_t(bit));
        int64_t byteOff = int64_t(eaOff) + (osz == 2 ? 2 : 4) * floorDiv(sbit, nbits);
        eaOff = a32 ? uint32_t(byteOff) : uint32_t(byteOff) & 0xffff; // (16-bit addresses wrap at 64 KB, 32-bit ones don't)
        bit = uint32_t(((sbit % nbits) + nbits) % nbits);
        v = rdm(eaSeg, eaOff, osz);
      }
      uint32_t old = (v >> bit) & 1;
      fl = (fl & ~CF) | (old ? CF : 0);
      if (kind > 0) {
        uint32_t m = 1u << bit;
        v = kind == 1 ? (v | m) : kind == 2 ? (v & ~m) : (v ^ m);
        writeRM(osz, v);
      }
      return;
    }
    case 0xbc: case 0xbd: {
      modrm();
      uint32_t v = readRM(osz);
      if (v == 0) { fl |= ZF; return; }
      fl &= ~ZF;
      int n;
      if (op == 0xbc) { n = 0; while (!((v >> n) & 1)) n++; } else { n = osz * 8 - 1; while (!((v >> n) & 1)) n--; }
      setReg(regf, osz, uint32_t(n));
      return;
    }
    case 0xa4: case 0xa5: case 0xac: case 0xad: {
      modrm();
      uint32_t cnt = ((op & 1) ? r[1] & 0xff : fetch8()) & 31;
      if (cnt == 0) return;
      const uint32_t bits = osz * 8;
      uint32_t dst = readRM(osz), src = getReg(regf, osz);
      uint32_t res, cf;
      if (op < 0xa8) { // shld
        uint64_t wide = (uint64_t(dst) << bits) | src;
        res = uint32_t((wide << cnt) >> bits) & MASK[osz];
        cf = cnt > bits ? 0 : uint32_t((wide >> (2 * bits - cnt)) & 1);
      } else { // shrd
        uint64_t wide = (uint64_t(src) << bits) | dst;
        res = uint32_t(wide >> cnt) & MASK[osz];
        cf = uint32_t((wide >> (cnt - 1)) & 1);
      }
      uint32_t f = fl & ~(CF | PF | ZF | SF | OF | AF);
      f = setSZP(res, osz, f);
      if (cf) f |= CF;
      if ((res ^ dst) & SIGN[osz]) f |= OF;
      fl = f;
      writeRM(osz, res);
      return;
    }
    case 0x31: { uint64_t t = uint64_t(icount); r[0] = uint32_t(t); r[2] = uint32_t(t >> 32); return; }
    case 0xa2: cpuid(); return;
    case 0x01: exec0f01(); return;
    case 0x06: if (pmCheck && !ring0("clts")) return; cr[0] &= ~8u; return; // clts
    case 0x08: case 0x09: if (pmCheck) ring0("invd/wbinvd"); return;
    case 0x20: case 0x22: case 0x21: case 0x23: { // mov r32, crN / drN and back
      modrm();
      const bool dbg = op & 1;
      if (!dbg && (regf == 1 || regf > 4)) { ud("Invalid control register"); return; }
      if (pmCheck && !ring0(dbg ? "mov to/from a debug register" : "mov to/from a control register")) return;
      if (op & 2) {
        const uint32_t v = r[rmf];
        if (dbg) dr[regf] = v;
        else if (regf == 0) { cr[0] = v | 0x10; if (!(v & 1)) cpl = 0; updateModes(); }
        else { cr[regf] = v; if (regf == 3) tlbFlush(); }
      } else r[rmf] = dbg ? dr[regf] : cr[regf];
      return;
    }
    case 0x00: { // sldt, str, lldt, ltr, verr, verw (protected mode only)
      modrm();
      if (!pe()) { ud("Invalid opcode 0F 00 in real mode"); return; }
      switch (regf) {
        case 0: writeRM(2, ldtr); return;
        case 1: writeRM(2, tr); return;
        case 2: { const uint32_t v = readRM(2); if (exc || !ring0("lldt")) return; loadLdtr(v); return; }
        case 3: { const uint32_t v = readRM(2); if (exc || !ring0("ltr")) return; loadTr(v); return; }
        case 4: case 5: { const uint32_t v = readRM(2); if (exc) return; const bool ok = verify(v, regf == 5); if (!exc) fl = ok ? fl | ZF : fl & ~ZF; return; }
        default: ud("Invalid opcode 0F 00"); return;
      }
    }
    case 0x02: case 0x03: { // lar, lsl
      modrm();
      if (!pe()) { ud("Invalid opcode (lar/lsl) in real mode"); return; }
      const uint32_t sel = readRM(2);
      if (exc) return;
      uint32_t v = 0;
      const bool ok = descInfo(sel, op == 0x03, v);
      if (exc) return;
      if (ok) { setReg(regf, osz, osz == 2 ? v & 0xffff : v); fl |= ZF; } else fl &= ~ZF;
      return;
    }
    case 0xb0: case 0xb1: { // cmpxchg r/m, r: compare the accumulator with r/m; equal: r/m = r, else the accumulator = r/m
      modrm();
      const int sz = op == 0xb0 ? 1 : osz;
      const uint32_t dst = readRM(sz), acc = getReg(0, sz);
      alu(7, acc, dst, sz);
      if (fl & ZF) writeRM(sz, getReg(regf, sz));
      else { writeRM(sz, dst); setReg(0, sz, dst); } // (the destination is written either way, like the CPU)
      return;
    }
    case 0xc0: case 0xc1: { // xadd r/m, r: r = r/m, r/m = the sum
      modrm();
      const int sz = op == 0xc0 ? 1 : osz;
      const uint32_t dst = readRM(sz), src = getReg(regf, sz);
      const uint32_t sum = alu(0, dst, src, sz);
      setReg(regf, sz, dst);
      writeRM(sz, sum);
      return;
    }
    case 0xc7: { // cmpxchg8b m64
      modrm();
      if (mod == 3 || regf != 1) { ud("Invalid opcode 0F C7"); return; }
      const uint64_t m = rq(eaSeg, eaOff), cmp = (uint64_t(r[2]) << 32) | r[0];
      if (m == cmp) { wq(eaSeg, eaOff, (uint64_t(r[1]) << 32) | r[3]); fl |= ZF; }
      else { r[0] = uint32_t(m); r[2] = uint32_t(m >> 32); fl &= ~ZF; }
      return;
    }
    default: {
      // MMX, SSE, SSE2: the mandatory prefix is the last F3h/F2h, else 66h (the prefixes are read again from the
      // instruction's start, like fetch8 reads them: passing them along would cost every instruction a little)
      int rep = 0;
      for (uint32_t k = ipStart;; k = (k + 1) & ipMask) {
        const uint8_t b = mem[(csLin + k) & addrMask];
        if (b == 0x0f) break;
        if (b == 0xf3) rep = 0xf3; else if (b == 0xf2) rep = 0xf2;
      }
      const int pfx = rep ? rep : osz != (csD ? 4 : 2) ? 0x66 : 0;
      if (sse(op, pfx)) return;
      char m[48];
      Str(m, sizeof m).add("Invalid or unsupported opcode 0F ").hex(op, 2);
      ud(m);
    }
  }
}

} // namespace pa
