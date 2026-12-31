// pmode.cpp - protected mode's privilege levels (rings 0-3): far jumps and calls (directly and through call gates, with
// the stack switch from the TSS), far returns and IRET to an outer ring, interrupts that change the privilege level,
// the task register and the LDT (ltr, lldt), and the instructions that look at descriptors (lar, lsl, verr, verw,
// arpl). Task switches and paging come later; V86 mode isn't there.
//
// CPL is the CS selector's RPL (kept in `cpl`). A transfer checks the target's DPL against CPL and the selector's RPL,
// as a 386 does, and raises #GP / #NP / #SS / #TS with the selector as the error code where the 386 does.
#include "cpu.h"
#include "machine.h"
#include "util.h"

namespace pa {

namespace {
// descriptor fields
inline uint32_t dAccess(uint64_t d) { return uint32_t(d >> 40) & 0xff; }
inline uint32_t dDpl(uint64_t d) { return (dAccess(d) >> 5) & 3; }
inline bool dPresent(uint64_t d) { return dAccess(d) & 0x80; }
inline bool dSystem(uint64_t d) { return !(dAccess(d) & 0x10); }
inline bool dCode(uint64_t d) { return !dSystem(d) && (dAccess(d) & 8); }
inline bool dConforming(uint64_t d) { return dCode(d) && (dAccess(d) & 4); }
inline uint32_t dBase(uint64_t d) { return uint32_t((d >> 16) & 0xffffff) | (uint32_t(d >> 56) << 24); }
inline uint32_t dLimit(uint64_t d) {
  uint32_t lim = uint32_t(d & 0xffff) | (uint32_t(d >> 32) & 0xf0000);
  return (d >> 55) & 1 ? (lim << 12) | 0xfff : lim;
}
} // namespace

/** Where a selector's descriptor is (linear), in the GDT or the LDT; raises #GP(sel) beyond the table. */
bool CPU::descAddr(uint32_t sel, uint32_t &addr) {
  const uint32_t idx = sel & ~7u;
  if (sel & 4) {
    if (!(ldtr & ~3u) || idx + 7 > ldtLimit) { raise(13, int(sel & 0xfffc), "General protection: selector beyond the LDT (or no LDT)"); return false; }
    addr = ldtBase + idx;
  } else {
    if (idx + 7 > gdtLimit) { raise(13, int(sel & 0xfffc), "General protection: selector beyond the GDT limit"); return false; }
    addr = gdtBase + idx;
  }
  return true;
}

/** The 8-byte descriptor of a selector (GDT or LDT); raises #GP(sel) beyond its table. */
uint64_t CPU::descriptor(uint32_t sel) {
  uint32_t a;
  if (!descAddr(sel, a)) return 0;
  uint64_t d = 0;
  for (int i = 7; i >= 0; i--) d = (d << 8) | mem[sysAddr(a + i, false)];
  return d;
}

/** The inner stack for privilege level `dpl` from the TSS (SS, ESP); raises #TS if the TSS can't give it. */
bool CPU::tssStack(uint32_t dpl, uint32_t &ss, uint32_t &esp) {
  if (!(tr & ~3u)) { raise(10, 0, "Invalid TSS: no task register (ltr) for the stack switch"); return false; }
  const bool big = trType & 8; // a 386 TSS (else a 286 one: 16-bit SP)
  const uint32_t at = big ? 4 + dpl * 8 : 2 + dpl * 4;
  if (at + (big ? 5 : 3) > trLimit) { raise(10, int(tr & 0xfffc), "Invalid TSS: too small for the stack switch"); return false; }
  auto b = [&](uint32_t i) { return uint32_t(mem[sysAddr(trBase + at + i, false)]); };
  if (big) { esp = b(0) | (b(1) << 8) | (b(2) << 16) | (b(3) << 24); ss = b(4) | (b(5) << 8); }
  else { esp = b(0) | (b(1) << 8); ss = b(2) | (b(3) << 8); }
  return true;
}

/** The stack segment for a privilege change to `dpl`: RPL = DPL = dpl, a present writable data segment. Returns it or 0. */
uint64_t CPU::checkInnerSS(uint32_t ss, uint32_t dpl) {
  if (!(ss & ~3u)) { raise(10, int(ss & 0xfffc), "Invalid TSS: a null stack selector"); return 0; }
  const uint64_t d = descriptor(ss);
  if (exc) return 0;
  if ((ss & 3) != dpl || dDpl(d) != dpl || dSystem(d) || dCode(d) || !(dAccess(d) & 2)) { raise(10, int(ss & 0xfffc), "Invalid TSS: the stack segment for the inner ring is wrong"); return 0; }
  if (!dPresent(d)) { raise(12, int(ss & 0xfffc), "Stack fault: the inner stack segment is not present"); return 0; }
  return d;
}

/** Data segment registers that the new (outer) CPL may not use any more become null (after a return to an outer ring). */
void CPU::dropInaccessibleSegs() {
  const int regs[] = {ES, DS, FS, GS};
  for (int seg : regs) {
    if (!((cached >> seg) & 1) || !segType[seg]) continue;
    const bool confCode = (segType[seg] & 0xc) == 0xc;
    if (!confCode && segDpl[seg] < cpl) { s[seg] = 0; segType[seg] = 0; base[seg] = 0; limit[seg] = 0; }
  }
}

/** Loads CS from a checked code descriptor; the selector's RPL becomes the new CPL. */
void CPU::commitCS(uint32_t sel, uint64_t d, uint32_t newCpl) {
  cpl = uint8_t(newCpl);
  loadSeg(CS, (sel & ~3u) | newCpl);
  (void)d;
}

/**
 * A far JMP or CALL in protected mode: to a code segment (same privilege level; a conforming one may be more
 * privileged, CPL stays) or through a call gate (a CALL to a more privileged non-conforming segment switches to that
 * ring's stack from the TSS and copies the gate's parameters).
 */
void CPU::farTransfer(uint32_t sel, uint32_t off, bool call, int osz) {
  sel &= 0xffff;
  if (!(sel & ~3u)) { raise(13, 0, "General protection: a far jump or call to a null selector"); return; }
  const uint64_t d = descriptor(sel);
  if (exc) return;
  const uint32_t rpl = sel & 3, err = sel & 0xfffc;
  if (dCode(d)) {
    if (dConforming(d) ? dDpl(d) > cpl : (rpl > cpl || dDpl(d) != cpl)) { raise(13, int(err), "General protection: a far jump or call to a code segment of another privilege level"); return; }
    if (!dPresent(d)) { raise(11, int(err), "Segment not present"); return; }
    if (call) { push(s[CS], osz); push(ip, osz); if (exc) return; }
    commitCS(sel, d, cpl);
    ip = off & ipMask;
    return;
  }
  const uint32_t type = dAccess(d) & 0x1f;
  if (type == 0x01 || type == 0x09 || type == 0x03 || type == 0x0b) { // a TSS: a task switch
    if (dDpl(d) < cpl || dDpl(d) < rpl) { raise(13, int(err), "General protection: the TSS's DPL is below CPL or RPL"); return; }
    if (type & 2) { raise(13, int(err), "General protection: a jump or call to a busy task"); return; }
    taskSwitch(sel, d, call ? TS_CALL : TS_JMP, -1);
    return;
  }
  if (type == 0x05) { // a task gate: its TSS (in the GDT)
    if (dDpl(d) < cpl || dDpl(d) < rpl) { raise(13, int(err), "General protection: the task gate's DPL is below CPL or RPL"); return; }
    if (!dPresent(d)) { raise(11, int(err), "Task gate not present"); return; }
    taskViaGate(uint32_t(d >> 16) & 0xffff, call ? TS_CALL : TS_JMP, -1);
    return;
  }
  if (type != 0x04 && type != 0x0c) { raise(13, int(err), "General protection: a far jump or call to a system descriptor that isn't a call gate"); return; }
  // a call gate
  if (dDpl(d) < cpl || dDpl(d) < rpl) { raise(13, int(err), "General protection: the call gate's DPL is below CPL or RPL"); return; }
  if (!dPresent(d)) { raise(11, int(err), "Call gate not present"); return; }
  const bool g32 = type == 0x0c;
  const uint32_t tsel = uint32_t(d >> 16) & 0xffff, toff = g32 ? (uint32_t(d & 0xffff) | (uint32_t(d >> 48) << 16)) : uint32_t(d & 0xffff);
  const uint32_t params = uint32_t(d >> 32) & 0x1f, terr = tsel & 0xfffc;
  if (!(tsel & ~3u)) { raise(13, 0, "General protection: a call gate to a null selector"); return; }
  const uint64_t t = descriptor(tsel);
  if (exc) return;
  if (!dCode(t) || dDpl(t) > cpl) { raise(13, int(terr), "General protection: a call gate's target must be a code segment at CPL or more privileged"); return; }
  if (!dPresent(t)) { raise(11, int(terr), "Segment not present"); return; }
  const uint32_t tdpl = dDpl(t), gsz = g32 ? 4 : 2;
  if (!call) {
    if (!dConforming(t) && tdpl != cpl) { raise(13, int(terr), "General protection: a far jump through a call gate can't change the privilege level"); return; }
    commitCS(tsel, t, cpl);
    ip = toff & ipMask;
    return;
  }
  if (dConforming(t) || tdpl == cpl) { // the same ring
    push(s[CS], gsz); push(ip, gsz);
    if (exc) return;
    commitCS(tsel, t, cpl);
    ip = toff & ipMask;
    return;
  }
  // a more privileged ring: its stack from the TSS; old SS:ESP, the parameters, CS:EIP go there
  uint32_t nss, nesp;
  if (!tssStack(tdpl, nss, nesp)) return;
  const uint64_t sd = checkInnerSS(nss, tdpl);
  if (exc) return;
  (void)sd;
  const uint32_t oss = s[SS], oesp = r[4], ocs = s[CS], oip = ip;
  uint32_t par[32];
  for (uint32_t i = 0; i < params; i++) par[i] = rdm(SS, (sp() + i * gsz) & spMask, int(gsz));
  if (exc) return;
  const uint8_t ocpl = cpl;
  cpl = uint8_t(tdpl);
  loadSeg(SS, nss);
  if (exc) { cpl = ocpl; return; }
  r[4] = ssB ? nesp : (r[4] & 0xffff0000u) | (nesp & 0xffff);
  push(oss, gsz); push(oesp & (gsz == 4 ? 0xffffffffu : 0xffff), gsz);
  for (uint32_t i = params; i-- > 0;) push(par[i], gsz);
  push(ocs, gsz); push(oip, gsz);
  if (exc) return;
  commitCS(tsel, t, tdpl);
  ip = toff & ipMask;
}

/** RETF (n bytes of parameters) in protected mode: to the same ring, or to an outer one (its SS:ESP comes off the stack too). */
void CPU::farReturn(int osz, uint32_t n) {
  const uint32_t nip = pop(osz), sel = pop(osz) & 0xffff, rpl = sel & 3, err = sel & 0xfffc;
  if (exc) return;
  if (!(sel & ~3u)) { raise(13, 0, "General protection: a far return to a null selector"); return; }
  if (rpl < cpl) { raise(13, int(err), "General protection: a far return to a more privileged ring"); return; }
  const uint64_t d = descriptor(sel);
  if (exc) return;
  if (!dCode(d) || (dConforming(d) ? dDpl(d) > rpl : dDpl(d) != rpl)) { raise(13, int(err), "General protection: a far return to a wrong code segment"); return; }
  if (!dPresent(d)) { raise(11, int(err), "Segment not present"); return; }
  if (rpl == cpl) {
    commitCS(sel, d, cpl);
    ip = nip & ipMask;
    setSp(sp() + n);
    return;
  }
  setSp(sp() + n);
  const uint32_t nesp = pop(osz), nss = pop(osz) & 0xffff;
  if (exc) return;
  if (!outerSS(nss, rpl)) return;
  commitCS(sel, d, rpl);
  ip = nip & ipMask;
  loadSeg(SS, nss);
  r[4] = ssB ? nesp + n : (r[4] & 0xffff0000u) | ((nesp + n) & 0xffff);
  dropInaccessibleSegs();
}

/** The outer ring's stack segment on a return: RPL = DPL = the new CPL, a present writable data segment. */
bool CPU::outerSS(uint32_t ss, uint32_t level) {
  if (!(ss & ~3u)) { raise(13, 0, "General protection: a return to an outer ring with a null stack selector"); return false; }
  const uint64_t d = descriptor(ss);
  if (exc) return false;
  if ((ss & 3) != level || dDpl(d) != level || dSystem(d) || dCode(d) || !(dAccess(d) & 2)) { raise(13, int(ss & 0xfffc), "General protection: the outer ring's stack segment is wrong"); return false; }
  if (!dPresent(d)) { raise(12, int(ss & 0xfffc), "Stack fault: the outer stack segment is not present"); return false; }
  return true;
}

/** IRET in protected mode: to the same ring, or to an outer one (with its SS:ESP). IOPL changes in ring 0 only, IF when CPL <= IOPL. */
void CPU::pmIret(int sz) {
  if (fl & NT) { // back to the task that called this one (the back link of the current TSS)
    const uint32_t back = uint32_t(mem[sysAddr(trBase, false)]) | (uint32_t(mem[sysAddr(trBase + 1, false)]) << 8);
    if (back & 4) { raise(10, int(back & 0xfffc), "Invalid TSS: the back link points into the LDT"); return; }
    const uint64_t d = descriptor(back);
    if (exc) return;
    const uint32_t t = dAccess(d) & 0x1f;
    if (t != 0x03 && t != 0x0b) { raise(10, int(back & 0xfffc), "Invalid TSS: the back link isn't a busy TSS"); return; }
    taskSwitch(back, d, TS_IRET, -1);
    return;
  }
  const uint32_t nip = pop(sz), sel = pop(sz) & 0xffff, f = pop(sz), rpl = sel & 3, err = sel & 0xfffc;
  if (exc) return;
  if (sz == 4 && (f & VM)) { fault("V86 mode (IRET to a VM86 task) is not supported"); return; }
  if (!(sel & ~3u)) { raise(13, 0, "General protection: IRET to a null selector"); return; }
  if (rpl < cpl) { raise(13, int(err), "General protection: IRET to a more privileged ring"); return; }
  const uint64_t d = descriptor(sel);
  if (exc) return;
  if (!dCode(d) || (dConforming(d) ? dDpl(d) > rpl : dDpl(d) != rpl)) { raise(13, int(err), "General protection: IRET to a wrong code segment"); return; }
  if (!dPresent(d)) { raise(11, int(err), "Segment not present"); return; }
  uint32_t nesp = 0, nss = 0;
  if (rpl > cpl) {
    nesp = pop(sz); nss = pop(sz) & 0xffff;
    if (exc || !outerSS(nss, rpl)) return;
  }
  // the flags, as far as the old CPL allows
  const uint32_t iopl = (fl >> 12) & 3;
  uint32_t keep = 2 | VM; // bit 1, and VM (not settable here)
  if (cpl > 0) keep |= IOPL_MASK;
  if (cpl > iopl) keep |= IF;
  uint32_t nf = sz == 2 ? (fl & 0xffff0000u) | (f & 0xffff) : f;
  nf = (nf & ~keep) | (fl & keep) | 2;
  const uint8_t ocpl = cpl;
  commitCS(sel, d, rpl);
  ip = nip & ipMask;
  fl = nf;
  if (rpl > ocpl) {
    loadSeg(SS, nss);
    r[4] = ssB ? nesp : (r[4] & 0xffff0000u) | (nesp & 0xffff);
    dropInaccessibleSegs();
  }
}

/**
 * An interrupt or exception in protected mode: the IDT's gate (interrupt gate: IF cleared; trap gate: kept); a 32-bit
 * gate pushes 32-bit values. A software INT checks the gate's DPL. A handler in a more privileged ring gets that
 * ring's stack from the TSS (SS, ESP, then EFLAGS, CS, EIP, the error code). Task gates: later.
 */
void CPU::pmIntr(int n, int err) {
  const bool soft = softInt;
  softInt = 0;
  const uint32_t at = uint32_t(n) * 8, gerr = at + 2 + (soft ? 0 : 1); // error code: the IDT entry (IDT bit; EXT for hardware/exceptions)
  if (at + 7 > idtLimit) { raise(13, int(gerr), "General protection: interrupt beyond the IDT limit"); return; }
  const uint32_t a = idtBase + at;
  auto byte = [&](uint32_t i) { return uint32_t(mem[sysAddr(a + i, false)]); };
  const uint32_t off = byte(0) | (byte(1) << 8) | (byte(6) << 16) | (byte(7) << 24), sel = byte(2) | (byte(3) << 8), type = byte(5);
  const uint32_t kind = type & 0x1f;
  if (kind == 0x05) { // a task gate: the handler is a task of its own
    if (soft && ((type >> 5) & 3) < cpl) { raise(13, int(gerr), "General protection: INT n to a gate with a DPL below CPL"); return; }
    if (!(type & 0x80)) { raise(11, int(gerr), "Task gate not present"); return; }
    taskViaGate(sel, TS_INT, err);
    return;
  }
  if (kind != 0x0e && kind != 0x0f && kind != 0x06 && kind != 0x07) { raise(13, int(gerr), "General protection: not an interrupt or trap gate in the IDT"); return; }
  if (soft && ((type >> 5) & 3) < cpl) { raise(13, int(gerr), "General protection: INT n to a gate with a DPL below CPL"); return; }
  if (!(type & 0x80)) { raise(11, int(gerr), "Interrupt gate not present"); return; }
  const int sz = (kind & 8) ? 4 : 2;
  if (!(sel & ~3u)) { raise(13, 0, "General protection: an interrupt gate with a null selector"); return; }
  const uint64_t t = descriptor(sel);
  if (exc) return;
  if (!dCode(t) || dDpl(t) > cpl) { raise(13, int(sel & 0xfffc), "General protection: an interrupt handler must be a code segment at CPL or more privileged"); return; }
  if (!dPresent(t)) { raise(11, int(sel & 0xfffc), "Segment not present"); return; }
  const uint32_t tdpl = dDpl(t), flags = sz == 4 ? fl & 0x00fcffffu : fl & 0xffff;
  if (!dConforming(t) && tdpl < cpl) {
    uint32_t nss, nesp;
    if (!tssStack(tdpl, nss, nesp)) return;
    checkInnerSS(nss, tdpl);
    if (exc) return;
    const uint32_t oss = s[SS], oesp = r[4], ocs = s[CS], oip = ip;
    const uint8_t ocpl = cpl;
    cpl = uint8_t(tdpl);
    loadSeg(SS, nss);
    if (exc) { cpl = ocpl; return; }
    r[4] = ssB ? nesp : (r[4] & 0xffff0000u) | (nesp & 0xffff);
    push(oss, sz); push(sz == 4 ? oesp : oesp & 0xffff, sz);
    push(flags, sz); push(ocs, sz); push(oip, sz);
    if (err >= 0) push(uint32_t(err), sz);
    if (exc) return;
    commitCS(sel, t, tdpl);
  } else {
    push(flags, sz);
    push(s[CS], sz);
    push(ip, sz);
    if (err >= 0) push(uint32_t(err), sz);
    if (exc) return; // (a stack fault: SP goes back with the instruction)
    commitCS(sel, t, cpl);
  }
  ip = sz == 4 ? off : off & 0xffff;
  if (!(kind & 1)) fl &= ~IF; // an interrupt gate
  fl &= ~(TF | NT);
}

/** LTR: the task register from a TSS descriptor (available 286 or 386 TSS) in the GDT; it becomes busy. */
void CPU::loadTr(uint32_t sel) {
  sel &= 0xffff;
  if (!(sel & ~3u) || (sel & 4)) { raise(13, int(sel & 0xfffc), "General protection: ltr needs a TSS selector in the GDT"); return; }
  uint32_t a;
  if (!descAddr(sel, a)) return;
  const uint64_t d = descriptor(sel);
  const uint32_t type = dAccess(d) & 0x1f;
  if (type != 0x01 && type != 0x09) { raise(13, int(sel & 0xfffc), "General protection: ltr needs an available TSS descriptor"); return; }
  if (!dPresent(d)) { raise(11, int(sel & 0xfffc), "Segment not present"); return; }
  mem[sysAddr(a + 5, true)] |= 2; // busy
  tr = uint16_t(sel); trBase = dBase(d); trLimit = dLimit(d); trType = uint8_t(type | 2);
}

/** LLDT: the LDT from an LDT descriptor in the GDT (a null selector: no LDT). */
void CPU::loadLdtr(uint32_t sel) {
  sel &= 0xffff;
  if (!(sel & ~3u)) { ldtr = 0; ldtBase = 0; ldtLimit = 0; return; }
  if (sel & 4) { raise(13, int(sel & 0xfffc), "General protection: lldt needs a selector in the GDT"); return; }
  const uint64_t d = descriptor(sel);
  if (exc) return;
  if ((dAccess(d) & 0x1f) != 0x02) { raise(13, int(sel & 0xfffc), "General protection: lldt needs an LDT descriptor"); return; }
  if (!dPresent(d)) { raise(11, int(sel & 0xfffc), "Segment not present"); return; }
  ldtr = uint16_t(sel); ldtBase = dBase(d); ldtLimit = dLimit(d);
}

/**
 * LAR (lim = false) / LSL (lim = true): the access rights or the limit of a selector's descriptor, if it is visible at
 * CPL/RPL (ZF = 1); else ZF = 0 and the register stays.
 */
bool CPU::descInfo(uint32_t sel, bool lim, uint32_t &out) {
  sel &= 0xffff;
  if (!(sel & ~3u)) return false;
  const uint32_t idx = sel & ~7u;
  if ((sel & 4) ? (!(ldtr & ~3u) || idx + 7 > ldtLimit) : idx + 7 > gdtLimit) return false;
  const uint64_t d = descriptor(sel);
  if (exc) return false;
  const uint32_t type = dAccess(d) & 0x1f;
  if (dSystem(d)) {
    // lar: TSS, LDT, call/task gates; lsl: TSS and LDT (they have limits)
    const bool okLar = type == 1 || type == 2 || type == 3 || type == 4 || type == 5 || type == 9 || type == 0xb || type == 0xc;
    const bool okLsl = type == 1 || type == 2 || type == 3 || type == 9 || type == 0xb;
    if (!(lim ? okLsl : okLar)) return false;
  }
  if (!dConforming(d) && (dDpl(d) < cpl || dDpl(d) < (sel & 3))) return false;
  out = lim ? dLimit(d) : uint32_t(d >> 32) & 0x00f0ff00u;
  return true;
}

/** VERR / VERW: is the segment readable / writable at CPL and RPL? */
bool CPU::verify(uint32_t sel, bool write) {
  sel &= 0xffff;
  if (!(sel & ~3u)) return false;
  const uint32_t idx = sel & ~7u;
  if ((sel & 4) ? (!(ldtr & ~3u) || idx + 7 > ldtLimit) : idx + 7 > gdtLimit) return false;
  const uint64_t d = descriptor(sel);
  if (exc || dSystem(d)) return false;
  if (!dConforming(d) && (dDpl(d) < cpl || dDpl(d) < (sel & 3))) return false;
  if (write) return !dCode(d) && (dAccess(d) & 2);
  return !dCode(d) || (dAccess(d) & 2);
}

/** I/O from a ring above IOPL: allowed only by the 386 TSS's I/O permission bitmap; else #GP(0). */
bool CPU::ioAllowed(uint32_t port, int size) {
  if (!pe() || cpl <= ((fl >> 12) & 3)) return true;
  if ((tr & ~3u) && (trType & 8) && trLimit >= 0x67) {
    const uint32_t mapOff = mem[sysAddr(trBase + 0x66, false)] | (mem[sysAddr(trBase + 0x67, false)] << 8);
    bool ok = true;
    for (int i = 0; i < size; i++) {
      const uint32_t p = port + uint32_t(i), at = mapOff + p / 8;
      if (at > trLimit || (mem[sysAddr(trBase + at, false)] >> (p & 7)) & 1) { ok = false; break; }
    }
    if (ok) return true;
  }
  raise(13, 0, "General protection: I/O above IOPL, not allowed by the TSS's I/O bitmap");
  return false;
}

/** A privileged instruction (lgdt, mov cr0, hlt, ...) outside ring 0: #GP(0). */
bool CPU::ring0(const char *what) {
  if (!pe() || cpl == 0) return true;
  char m[96];
  Str(m, sizeof m).add("General protection: ").add(what).add(" outside ring 0");
  raise(13, 0, m);
  return false;
}

/**
 * A task switch (to the TSS selected by `sel`, descriptor `d`): JMP and IRET leave the old task (its busy bit
 * cleared), CALL and an interrupt through a task gate nest (the new TSS's back link = the old TR, NT set). The old
 * task's registers go into its TSS (EIP: where it continues), the new one's come from its TSS: EFLAGS, EIP, the general
 * registers, the LDT, the segment registers (CPL = its CS's RPL), CR3 (386 TSS). CR0.TS is set. err >= 0: an
 * exception's error code, pushed on the new task's stack.
 */
void CPU::taskSwitch(uint32_t sel, uint64_t d, int reason, int err) {
  const uint32_t type = dAccess(d) & 0x1f, terr = sel & 0xfffc;
  const bool big = type & 8;
  if (dLimit(d) < (big ? 0x67u : 0x2bu)) { raise(10, int(terr), "Invalid TSS: too small"); return; }
  if (!dPresent(d)) { raise(11, int(terr), "Segment not present (TSS)"); return; }
  if (!(tr & ~3u)) { raise(10, 0, "Invalid TSS: no current task (ltr first)"); return; }
  const uint32_t nb = dBase(d), ob = trBase;
  auto w8 = [&](uint32_t a, uint32_t v) { mem[sysAddr(a, true)] = uint8_t(v); };
  auto w16 = [&](uint32_t a, uint32_t v) { w8(a, v); w8(a + 1, v >> 8); };
  auto w32 = [&](uint32_t a, uint32_t v) { w16(a, v); w16(a + 2, v >> 16); };
  auto r16 = [&](uint32_t a) { return uint32_t(mem[sysAddr(a, false)]) | (uint32_t(mem[sysAddr(a + 1, false)]) << 8); };
  auto r32 = [&](uint32_t a) { return r16(a) | (r16(a + 2) << 16); };
  auto setBusy = [&](uint32_t s, bool busy) {
    uint32_t a;
    if (!descAddr(s, a)) return;
    uint8_t &t = mem[sysAddr(a + 5, true)];
    t = busy ? uint8_t(t | 2) : uint8_t(t & ~2);
  };
  // the old task's state
  uint32_t ofl = fl;
  if (reason == TS_IRET) ofl &= ~NT;
  if (trType & 8) {
    w32(ob + 0x20, ip); w32(ob + 0x24, ofl);
    for (int i = 0; i < 8; i++) w32(ob + 0x28 + 4 * i, r[i]);
    for (int i = 0; i < 6; i++) w16(ob + 0x48 + 4 * i, s[i]);
  } else {
    w16(ob + 0x0e, ip); w16(ob + 0x10, ofl);
    for (int i = 0; i < 8; i++) w16(ob + 0x12 + 2 * i, r[i]);
    for (int i = 0; i < 4; i++) w16(ob + 0x22 + 2 * i, s[i]);
  }
  if (reason == TS_JMP || reason == TS_IRET) setBusy(tr, false);
  if (reason != TS_IRET) setBusy(sel, true);
  if (reason == TS_CALL || reason == TS_INT) w16(nb, tr); // the back link
  // the new task
  tr = uint16_t(sel); trBase = nb; trLimit = dLimit(d); trType = uint8_t(type | 2);
  cr[0] |= 8; // TS: the FPU's state belongs to the old task now
  uint32_t nfl, nip, segs[6] = {}, nldt;
  if (big) {
    cr[3] = r32(nb + 0x1c); tlbFlush();
    nip = r32(nb + 0x20); nfl = r32(nb + 0x24);
    for (int i = 0; i < 8; i++) r[i] = r32(nb + 0x28 + 4 * i);
    for (int i = 0; i < 6; i++) segs[i] = r16(nb + 0x48 + 4 * i);
    nldt = r16(nb + 0x60);
  } else {
    nip = r16(nb + 0x0e); nfl = (fl & 0xffff0000u) | r16(nb + 0x10);
    for (int i = 0; i < 8; i++) r[i] = (r[i] & 0xffff0000u) | r16(nb + 0x12 + 2 * i);
    for (int i = 0; i < 4; i++) segs[i] = r16(nb + 0x22 + 2 * i);
    nldt = r16(nb + 0x2a);
  }
  if (reason == TS_CALL || reason == TS_INT) nfl |= NT;
  if (nfl & VM) { fault("V86 mode (a task with VM set) is not supported"); return; }
  fl = (nfl & ~VM) | 2;
  ip = nip;
  // its LDT, then its segments (faults there belong to the new task, as on a 386: #TS for most)
  loadLdtr(nldt);
  if (exc) { exc = 0; raise(10, int(nldt & 0xfffc), "Invalid TSS: the task's LDT"); return; }
  cpl = uint8_t(segs[CS] & 3);
  const int order[] = {CS, SS, DS, ES, FS, GS};
  for (int seg : order) {
    if (!big && seg >= FS) { s[seg] = 0; continue; }
    loadSeg(seg, segs[seg]);
    if (exc) { const int v = exc - 1; exc = 0; raise(v == 13 ? 10 : v, int(segs[seg] & 0xfffc), "Invalid TSS: a segment of the new task"); return; }
  }
  ip &= ipMask;
  if (err >= 0) push(uint32_t(err), big ? 4 : 2);
}

/** Through a task gate: its TSS selector must be an available TSS in the GDT. */
void CPU::taskViaGate(uint32_t tsel, int reason, int err) {
  if ((tsel & 4) || !(tsel & ~3u)) { raise(13, int(tsel & 0xfffc), "General protection: a task gate's TSS must be in the GDT"); return; }
  const uint64_t t = descriptor(tsel);
  if (exc) return;
  const uint32_t type = dAccess(t) & 0x1f;
  if (type != 0x01 && type != 0x09) { raise(13, int(tsel & 0xfffc), "General protection: a task gate to a busy task or not a TSS"); return; }
  taskSwitch(tsel, t, reason, err);
}

/** cli/sti from a ring above IOPL: #GP(0). */
void CPU::iopl(const char *what) {
  char m[96];
  Str(m, sizeof m).add("General protection: ").add(what).add(" above IOPL");
  raise(13, 0, m);
}

/* ------------------------------------------------------------ paging */

/**
 * Paging (CR0.PG): a linear address -> physical through the page directory (CR3) and a page table, 4 KB pages. User
 * accesses (CPL 3) need U/S in both entries, user writes R/W in both; supervisor writes need R/W only with CR0.WP. The
 * accessed bits are set, and the dirty bit on a write. Not present or not allowed: #PF with CR2 = the address and an
 * error code (bit 0: present, 1: a write, 2: user). A small TLB (256 entries) keeps translations until CR3 changes,
 * invlpg, or PG/WP change. Returns the physical address (on a fault: an address whose access does no harm, with exc set).
 */
uint32_t CPU::pageWalk(uint32_t lin, bool write, bool user) const {
  TlbE &e = tlb[(lin >> 12) & (TLB_N - 1)];
  const uint32_t page = lin >> 12;
  if (e.tag == page && (e.flags & TLB_VALID)) {
    const bool ok = user ? (write ? (e.flags & TLB_UW) : (e.flags & TLB_U)) : (!write || (e.flags & TLB_SW));
    if (ok && (!write || (e.flags & TLB_DIRTY))) return phys(e.phys | (lin & 0xfff));
  }
  auto rd32 = [&](uint32_t a) { a &= MEM_TOTAL - 1; return uint32_t(mem[a]) | (uint32_t(mem[a + 1]) << 8) | (uint32_t(mem[a + 2]) << 16) | (uint32_t(mem[a + 3]) << 24); };
  auto wr32 = [&](uint32_t a, uint32_t v) { a &= MEM_TOTAL - 1; mem[a] = uint8_t(v); mem[a + 1] = uint8_t(v >> 8); mem[a + 2] = uint8_t(v >> 16); mem[a + 3] = uint8_t(v >> 24); };
  const uint32_t err = (write ? 2u : 0u) | (user ? 4u : 0u);
  const uint32_t pdeAt = (cr[3] & 0xfffff000u) + ((lin >> 22) << 2);
  const uint32_t pde = rd32(pdeAt);
  auto pf = [&](uint32_t code, const char *why) {
    cr[2] = lin;
    char m[96]; Str(m, sizeof m).add("Page fault: ").add(why);
    raise(14, int(code), m);
    return uint32_t(MEM_TOTAL - 4); // (reads give the top of RAM, writes are skipped by the callers)
  };
  if (!(pde & 1)) return pf(err, "the page table is not present");
  const uint32_t pteAt = (pde & 0xfffff000u) + (((lin >> 12) & 0x3ff) << 2);
  const uint32_t pte = rd32(pteAt);
  if (!(pte & 1)) return pf(err, "the page is not present");
  const bool uOk = (pde & 4) && (pte & 4), rwOk = (pde & 2) && (pte & 2), wp = cr[0] & 0x10000;
  if (user && !uOk) return pf(err | 1, "a user access to a supervisor page");
  if (write && (user || wp) && !rwOk) return pf(err | 1, "a write to a read-only page");
  if (!(pde & 0x20)) wr32(pdeAt, pde | 0x20);
  const uint32_t npte = pte | 0x20 | (write ? 0x40 : 0);
  if (npte != pte) wr32(pteAt, npte);
  e.tag = page; e.phys = pte & 0xfffff000u;
  e.flags = uint8_t(TLB_VALID | (uOk ? TLB_U : 0) | (uOk && rwOk ? TLB_UW : 0) | (!wp || rwOk ? TLB_SW : 0) | ((npte & 0x40) ? TLB_DIRTY : 0));
  return phys(e.phys | (lin & 0xfff));
}

/** A system structure's byte (GDT, IDT, LDT, TSS: linear addresses): through paging as a supervisor access. */
uint32_t CPU::sysAddr(uint32_t lin, bool write) const {
  if (!pgOn) return lin & (MEM_TOTAL - 1);
  return pageWalk(lin, write, false);
}

/** The debugger's view of a linear address: physical, or -1 if not mapped (no accessed bits, no TLB, no faults). */
int64_t CPU::peekLin(uint32_t lin) const {
  if (!pgOn) return inLfb(lin) ? lfbAddr(lin) : lin & (MEM_TOTAL - 1);
  auto rd32 = [&](uint32_t a) { a &= MEM_TOTAL - 1; return uint32_t(mem[a]) | (uint32_t(mem[a + 1]) << 8) | (uint32_t(mem[a + 2]) << 16) | (uint32_t(mem[a + 3]) << 24); };
  const uint32_t pde = rd32((cr[3] & 0xfffff000u) + ((lin >> 22) << 2));
  if (!(pde & 1)) return -1;
  const uint32_t pte = rd32((pde & 0xfffff000u) + (((lin >> 12) & 0x3ff) << 2));
  if (!(pte & 1)) return -1;
  return phys((pte & 0xfffff000u) | (lin & 0xfff));
}

void CPU::tlbFlush() { for (auto &e : tlb) e.flags = 0; }

/**
 * One instruction with paging on. fetch8() reads mem[csLin + ip], so csLin is pointed at the instruction's physical
 * page for this instruction (one translation per instruction, not per byte). An instruction that runs into the next
 * page works the same when that page follows physically; otherwise the 16 bytes after the physical page briefly hold
 * the next page's first bytes (put back afterwards, unless the instruction wrote there itself).
 */
void CPU::stepPaged() {
  waiting = 0;
  if (shadow) { shadow = 0; irqWindow = 1; }
  const uint32_t lin = segBase(CS) + ip, off = lin & 0xfff;
  const bool user = cpl == 3;
  ipStart = ip;
  const uint32_t pA = pageWalk(lin, false, user) & ~0xfffu;
  if (exc) return; // (the run loop delivers the page fault)
  if (off <= 0xff0) { csLin = pA + off - ip; exec(); return; }
  const uint32_t pB = pageWalk((lin | 0xfff) + 1, false, user) & ~0xfffu;
  if (exc) return;
  if (pB == pA + 0x1000) { csLin = pA + off - ip; exec(); return; }
  const uint32_t at = pA + 0x1000, mask = MEM_TOTAL - 1;
  uint8_t orig[16], put[16];
  for (uint32_t i = 0; i < 16; i++) { orig[i] = mem[(at + i) & mask]; put[i] = mem[(pB + i) & mask]; mem[(at + i) & mask] = put[i]; }
  csLin = pA + off - ip;
  exec();
  for (uint32_t i = 0; i < 16; i++) if (mem[(at + i) & mask] == put[i]) mem[(at + i) & mask] = orig[i];
}

} // namespace pa
