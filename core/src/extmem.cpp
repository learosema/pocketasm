// extmem.cpp - memory above 1 MB: an XMS 3.0 driver (like HIMEM.SYS: INT 2Fh AX=4300h/4310h, then far calls),
// an EMS 4.0 driver (like EMM386: INT 67h, a 64 KB page frame at E000h) and INT 15h AH=87h/88h.
//
// Extended memory is part of mem[] at its physical addresses: the XMS blocks from 110000h (after the HMA, which
// a program can request: XMS 01h), the EMS pages after them. EMS mapping copies a 16 KB page between the frame and its place in
// extended memory, so normal memory accesses stay exactly as fast as without EMS.
#include "machine.h"
#include <cstring>

namespace pa {

namespace {
constexpr uint32_t XMS_BASE = 0x110000;       // the first byte of the XMS pool (physical)
constexpr uint32_t EMS_FRAME = 0xe000;        // the page frame's segment
constexpr uint32_t EMS_PAGE = 16384;
constexpr uint32_t XMS_ENTRY_OFF = 0xe100;    // F000:E100: the driver's entry point (a hookable short jump, then the stub)
constexpr uint32_t FAR_XMS = 0;               // far stub 0 (F000:FEF0)
constexpr uint8_t EMS_NAME[] = "EMMXXXX0";    // at offset 0Ah of INT 67h's segment: how programs find an EMS driver
} // namespace

/** pasm.json "memory": the XMS and EMS sizes in KB (0 = no driver); applied by the next reset(). */
void Machine::setExtMemory(uint32_t xmsKb, uint32_t emsKb) {
  const uint32_t room = (MEM_TOTAL - XMS_BASE) / 1024;
  if (xmsKb > room) xmsKb = room;
  emsKb = (emsKb / 16) * 16;
  if (emsKb > room - xmsKb) emsKb = ((room - xmsKb) / 16) * 16;
  xmsSize = xmsKb; emsSize = emsKb;
}

void Machine::extInit() {
  std::memset(xmsH, 0, sizeof xmsH);
  umbCount = 0; hmaUsed = 0;
  std::memset(emsH, 0, sizeof emsH);
  for (auto &o : emsOwner) o = 0xffff;
  for (auto &c : emsCur) c = -1;
  emsSaved = false;
  const uint32_t bios = uint32_t(BIOS_SEG) << 4;
  if (xmsSize) {
    // jmp short +3, nop × 3 (where hooking programs patch in a far jump), then jmp far F000:FEF0
    static const uint8_t entry[] = { 0xeb, 0x03, 0x90, 0x90, 0x90, 0xea, 0xf0, 0xfe, 0x00, 0xf0 };
    std::memcpy(mem + bios + XMS_ENTRY_OFF, entry, sizeof entry);
  }
  if (emsSize) {
    std::memcpy(mem + bios + 0x0a, EMS_NAME, 8);
    emsH[0].used = 1; // handle 0: the operating system's (no pages)
  }
}

/* ------------------------------------------------------------ XMS */

uint32_t Machine::xmsFreeKb(uint32_t &largest) const {
  // the gaps between the blocks (sorted by start), in KB
  uint32_t total = 0, pos = 0;
  largest = 0;
  for (;;) {
    uint32_t next = xmsSize; int nb = -1;
    for (int i = 0; i < XMS_HANDLES; i++) if (xmsH[i].used && xmsH[i].start >= pos && xmsH[i].start < next) { next = xmsH[i].start; nb = i; }
    const uint32_t gap = next - pos;
    total += gap;
    if (gap > largest) largest = gap;
    if (nb < 0) break;
    pos = xmsH[nb].start + xmsH[nb].size;
  }
  return total;
}

/** First fit in upper memory: the segment of a gap of `paras` (or -1); `largest` = the largest gap. */
int32_t Machine::umbFind(uint32_t paras, int skip, uint32_t &largest) const {
  largest = 0;
  int32_t found = -1;
  for (uint32_t pos = UMB_START; pos < UMB_END;) {
    uint32_t next = UMB_END; int nb = -1;
    for (uint32_t i = 0; i < umbCount; i++) if (int(i) != skip && umbs[i].seg >= pos && umbs[i].seg < next) { next = umbs[i].seg; nb = int(i); }
    const uint32_t gap = next - pos;
    if (gap > largest) largest = gap;
    if (found < 0 && gap >= paras) found = int32_t(pos);
    if (nb < 0) break;
    pos = umbs[nb].seg + umbs[nb].paras;
  }
  return found;
}

/** First fit: the start (in KB from XMS_BASE) of a gap of `kb`, ignoring block `skip`; or -1. */
int32_t Machine::xmsFind(uint32_t kb, int skip) const {
  uint32_t pos = 0;
  for (;;) {
    uint32_t next = xmsSize; int nb = -1;
    for (int i = 0; i < XMS_HANDLES; i++) if (i != skip && xmsH[i].used && xmsH[i].start >= pos && xmsH[i].start < next) { next = xmsH[i].start; nb = i; }
    if (next - pos >= kb) return int32_t(pos);
    if (nb < 0) return -1;
    pos = xmsH[nb].start + xmsH[nb].size;
  }
}

/** The XMS driver (a far call to its entry point): AH = function. */
void Machine::xmsCall() {
  uint32_t *r = cpu.r;
  const uint32_t ah = (r[0] >> 8) & 0xff, dx = r[2] & 0xffff;
  auto ok = [&]() { cpu.setReg(0, 2, 1); cpu.setReg(3, 1, 0); };
  auto fail = [&](uint32_t bl) { cpu.setReg(0, 2, 0); cpu.setReg(3, 1, bl); };
  auto handle = [&](uint32_t h) -> XmsBlock * { return h >= 1 && h <= XMS_HANDLES && xmsH[h - 1].used ? &xmsH[h - 1] : nullptr; };
  switch (ah) {
    case 0x00: cpu.setReg(0, 2, 0x0300); cpu.setReg(3, 2, 0x0300); cpu.setReg(2, 2, 1); return; // XMS 3.0, the HMA exists
    case 0x01: if (hmaUsed) fail(0x91); else { hmaUsed = 1; ok(); } return; // request the HMA (DX = bytes wanted: all of it)
    case 0x02: if (!hmaUsed) fail(0x93); else { hmaUsed = 0; ok(); } return; // release it
    case 0x03: case 0x05: cpu.setA20(true); ok(); return;            // A20 on (global / local)
    case 0x04: case 0x06: cpu.setA20(false); ok(); return;           // A20 off
    case 0x07: cpu.setReg(0, 2, cpu.a20 ? 1 : 0); cpu.setReg(3, 1, 0); return;
    case 0x08: case 0x88: {
      uint32_t largest;
      const uint32_t total = xmsFreeKb(largest);
      if (ah == 0x08) { cpu.setReg(0, 2, largest > 0xffff ? 0xffff : largest); cpu.setReg(2, 2, total > 0xffff ? 0xffff : total); cpu.setReg(3, 1, total ? 0 : 0xa0); }
      else { r[0] = largest; r[2] = total; r[1] = XMS_BASE + xmsSize * 1024 - 1; cpu.setReg(3, 1, total ? 0 : 0xa0); }
      return;
    }
    case 0x09: case 0x89: {
      const uint32_t kb = ah == 0x09 ? dx : r[2];
      int slot = -1;
      for (int i = 0; i < XMS_HANDLES; i++) if (!xmsH[i].used) { slot = i; break; }
      if (slot < 0) { fail(0xa1); return; }
      const int32_t at = xmsFind(kb, -1);
      if (at < 0) { fail(0xa0); return; }
      xmsH[slot] = { uint32_t(at), kb, 0, 1 };
      ok(); cpu.setReg(2, 2, uint32_t(slot + 1));
      return;
    }
    case 0x0a: {
      XmsBlock *b = handle(dx);
      if (!b) { fail(0xa2); return; }
      if (b->lock) { fail(0xab); return; }
      b->used = 0; ok();
      return;
    }
    case 0x0b: { // move: DS:SI = length (dd), source handle, offset (dd), destination handle, offset (dd)
      const uint32_t si = r[6] & 0xffff;
      auto d = [&](uint32_t o) { return cpu.rw(DS, si + o) | (cpu.rw(DS, si + o + 2) << 16); };
      const uint32_t len = d(0);
      if (len & 1) { fail(0xa7); return; }
      uint32_t addr[2];
      for (int k = 0; k < 2; k++) {
        const uint32_t h = cpu.rw(DS, si + 4 + k * 6), off = d(6 + k * 6);
        if (h == 0) { // a real-mode segment:offset
          addr[k] = ((off >> 16) << 4) + (off & 0xffff);
          if (addr[k] + len > MEM_SIZE + 0xffef) { fail(k ? 0xa6 : 0xa4); return; }
        } else {
          XmsBlock *b = handle(h);
          if (!b) { fail(k ? 0xa5 : 0xa3); return; }
          if (off > b->size * 1024) { fail(k ? 0xa6 : 0xa4); return; }
          if (off + len > b->size * 1024) { fail(0xa7); return; }
          addr[k] = XMS_BASE + b->start * 1024 + off;
        }
      }
      std::memmove(mem + addr[1], mem + addr[0], len);
      jitWritten(addr[1], len);
      ok();
      return;
    }
    case 0x0c: {
      XmsBlock *b = handle(dx);
      if (!b) { fail(0xa2); return; }
      if (b->lock == 255) { fail(0xac); return; }
      b->lock++;
      const uint32_t a = XMS_BASE + b->start * 1024;
      ok(); cpu.setReg(2, 2, a >> 16); cpu.setReg(3, 2, a & 0xffff);
      return;
    }
    case 0x0d: {
      XmsBlock *b = handle(dx);
      if (!b) { fail(0xa2); return; }
      if (!b->lock) { fail(0xaa); return; }
      b->lock--; ok();
      return;
    }
    case 0x0e: case 0x8e: {
      XmsBlock *b = handle(dx);
      if (!b) { fail(0xa2); return; }
      int freeH = 0;
      for (int i = 0; i < XMS_HANDLES; i++) freeH += !xmsH[i].used;
      cpu.setReg(0, 2, 1);
      if (ah == 0x0e) { cpu.setReg(3, 2, (b->lock << 8) | (freeH > 255 ? 255 : freeH)); cpu.setReg(2, 2, b->size > 0xffff ? 0xffff : b->size); }
      else { cpu.setReg(3, 2, b->lock << 8); cpu.setReg(1, 2, uint32_t(freeH)); r[2] = b->size; }
      return;
    }
    case 0x0f: case 0x8f: {
      XmsBlock *b = handle(dx);
      if (!b) { fail(0xa2); return; }
      const uint32_t kb = ah == 0x0f ? r[3] & 0xffff : r[3];
      if (kb <= b->size) { b->size = kb; ok(); return; }
      const int self = int(b - xmsH);
      const int32_t at = xmsFind(kb, self);
      if (at < 0) { fail(0xa0); return; }
      if (uint32_t(at) != b->start) {
        if (b->lock) { fail(0xab); return; }
        std::memmove(mem + XMS_BASE + uint32_t(at) * 1024, mem + XMS_BASE + b->start * 1024, b->size * 1024);
        b->start = uint32_t(at);
      }
      b->size = kb; ok();
      return;
    }
    case 0x10: { // request an upper memory block: DX paragraphs -> BX segment, DX size; else BL=B0h and DX the largest
      uint32_t largest;
      const int32_t seg = umbCount < UMB_MAX ? umbFind(dx, -1, largest) : (umbFind(0xffff, -1, largest), -1);
      if (seg < 0 || !dx) { fail(largest ? 0xb0 : 0xb1); cpu.setReg(2, 2, largest); return; }
      umbs[umbCount++] = { uint32_t(seg), dx };
      ok(); cpu.setReg(3, 2, uint32_t(seg)); cpu.setReg(2, 2, dx);
      return;
    }
    case 0x11: { // release the block at segment DX
      for (uint32_t i = 0; i < umbCount; i++) if (umbs[i].seg == dx) { umbs[i] = umbs[--umbCount]; ok(); return; }
      fail(0xb2); return;
    }
    case 0x12: { // resize the block at segment DX to BX paragraphs (in place)
      const uint32_t bx = r[3] & 0xffff;
      for (uint32_t i = 0; i < umbCount; i++) {
        if (umbs[i].seg != dx) continue;
        uint32_t next = UMB_END;
        for (uint32_t k = 0; k < umbCount; k++) if (umbs[k].seg > dx && umbs[k].seg < next) next = umbs[k].seg;
        if (dx + bx > next) { fail(0xb0); cpu.setReg(2, 2, next - dx); return; }
        umbs[i].paras = bx; ok(); return;
      }
      fail(0xb2); return;
    }
    default: fail(0x80); return;
  }
}

/* ------------------------------------------------------------ EMS */

/** The page of extended memory that holds logical page `l` of EMS handle `h`, or -1. */
int32_t Machine::emsPage(uint32_t h, uint32_t l) const {
  const uint32_t n = emsSize / 16;
  for (uint32_t p = 0; p < n; p++) if (emsOwner[p] == h && emsIndex[p] == l) return int32_t(p);
  return -1;
}

uint32_t Machine::emsAddr(int32_t page) const { return XMS_BASE + xmsSize * 1024 + uint32_t(page) * EMS_PAGE; }

/** Maps extended-memory page `page` (-1: none) into physical page `phys` of the frame. */
void Machine::emsMap(int phys, int32_t page) {
  uint8_t *frame = mem + (EMS_FRAME << 4) + phys * EMS_PAGE;
  if (emsCur[phys] == page) return;
  if (emsCur[phys] >= 0) std::memcpy(mem + emsAddr(emsCur[phys]), frame, EMS_PAGE);
  if (page >= 0) {
    for (int k = 0; k < 4; k++) if (k != phys && emsCur[k] == page) std::memcpy(mem + emsAddr(page), mem + (EMS_FRAME << 4) + k * EMS_PAGE, EMS_PAGE);
    std::memcpy(frame, mem + emsAddr(page), EMS_PAGE);
    jitWritten((EMS_FRAME << 4) + phys * EMS_PAGE, EMS_PAGE);
  }
  emsCur[phys] = page;
}

/** Writes the mapped pages back to extended memory (before reading EMS memory there). */
void Machine::emsFlush() {
  for (int k = 0; k < 4; k++) if (emsCur[k] >= 0) std::memcpy(mem + emsAddr(emsCur[k]), mem + (EMS_FRAME << 4) + k * EMS_PAGE, EMS_PAGE);
}
/** After writing EMS memory in extended memory: the mapped pages again. */
void Machine::emsReload() {
  for (int k = 0; k < 4; k++) if (emsCur[k] >= 0) std::memcpy(mem + (EMS_FRAME << 4) + k * EMS_PAGE, mem + emsAddr(emsCur[k]), EMS_PAGE);
  jitWritten(EMS_FRAME << 4, 4 * EMS_PAGE);
}

uint32_t Machine::emsFreePages() const {
  uint32_t n = 0;
  for (uint32_t p = 0; p < emsSize / 16; p++) n += emsOwner[p] == 0xffff;
  return n;
}

uint32_t Machine::emsCount(uint32_t h) const {
  uint32_t n = 0;
  for (uint32_t p = 0; p < emsSize / 16; p++) n += emsOwner[p] == h;
  return n;
}

/** Gives handle `h` `count` pages in total (more or fewer). Returns 0 or the EMS error. */
uint32_t Machine::emsResize(uint32_t h, uint32_t count) {
  const uint32_t have = emsCount(h), total = emsSize / 16;
  if (count > total) return 0x87;
  if (count > have && count - have > emsFreePages()) return 0x88;
  for (uint32_t l = have; l < count; l++) for (uint32_t p = 0; p < total; p++) if (emsOwner[p] == 0xffff) {
    emsOwner[p] = uint16_t(h); emsIndex[p] = uint16_t(l);
    std::memset(mem + emsAddr(int32_t(p)), 0, EMS_PAGE);
    break;
  }
  for (uint32_t p = 0; p < total; p++) if (emsOwner[p] == h && emsIndex[p] >= count) {
    for (int k = 0; k < 4; k++) if (emsCur[k] == int32_t(p)) emsCur[k] = -1;
    emsOwner[p] = 0xffff;
  }
  return 0;
}

/** INT 67h. Returns false if there is no EMS driver (the call returns unchanged). */
bool Machine::int67() {
  if (!emsSize) return true;
  uint32_t *r = cpu.r;
  const uint32_t ah = (r[0] >> 8) & 0xff, al = r[0] & 0xff, bx = r[3] & 0xffff, dx = r[2] & 0xffff;
  auto status = [&](uint32_t s) { cpu.setReg(0, 2, (s << 8) | (r[0] & 0xff)); };
  auto valid = [&](uint32_t h) { return h < EMS_HANDLES && emsH[h].used; };
  const uint32_t total = emsSize / 16;
  status(0);
  switch (ah) {
    case 0x40: break;
    case 0x41: cpu.setReg(3, 2, EMS_FRAME); break;
    case 0x42: cpu.setReg(3, 2, emsFreePages()); cpu.setReg(2, 2, total); break;
    case 0x43: case 0x5a: {
      if (ah == 0x5a && al > 1) { status(0x8f); break; }
      if (ah == 0x43 && bx == 0) { status(0x89); break; }
      uint32_t h = 1;
      while (h < EMS_HANDLES && emsH[h].used) h++;
      if (h == EMS_HANDLES) { status(0x85); break; }
      const uint32_t e = emsResize(h, bx);
      if (e) { status(e); break; }
      emsH[h].used = 1; std::memset(emsH[h].name, 0, 8);
      cpu.setReg(2, 2, h);
      break;
    }
    case 0x44: {
      if (!valid(dx)) { status(0x83); break; }
      if (al > 3) { status(0x8b); break; }
      if (bx == 0xffff) { emsMap(int(al), -1); break; }
      const int32_t p = emsPage(dx, bx);
      if (p < 0) { status(0x8a); break; }
      emsMap(int(al), p);
      break;
    }
    case 0x45:
      if (!valid(dx)) { status(0x83); break; }
      emsResize(dx, 0);
      if (dx) emsH[dx].used = 0;
      break;
    case 0x46: cpu.setReg(0, 1, 0x40); break;
    case 0x47: case 0x48:
      if (!valid(dx)) { status(0x83); break; }
      if (ah == 0x47) { if (emsSaved) { status(0x8d); break; } std::memcpy(emsSave, emsCur, sizeof emsSave); emsSaved = true; }
      else { if (!emsSaved) { status(0x8e); break; } for (int k = 0; k < 4; k++) emsMap(k, emsSave[k]); emsSaved = false; }
      break;
    case 0x4b: { uint32_t n = 0; for (uint32_t h = 0; h < EMS_HANDLES; h++) n += emsH[h].used; cpu.setReg(3, 2, n); break; }
    case 0x4c: if (!valid(dx)) { status(0x83); break; } cpu.setReg(3, 2, emsCount(dx)); break;
    case 0x4d: {
      uint32_t n = 0, di = r[7] & 0xffff;
      for (uint32_t h = 0; h < EMS_HANDLES; h++) if (emsH[h].used) { cpu.ww(ES, di, h); cpu.ww(ES, di + 2, emsCount(h)); di += 4; n++; }
      cpu.setReg(3, 2, n);
      break;
    }
    case 0x4e: case 0x4f: { // page map: 4 words (the extended-memory page + 1, 0 = unmapped)
      const uint32_t si = r[6] & 0xffff, di = r[7] & 0xffff;
      if (al == 3 || (ah == 0x4f && al == 2)) { cpu.setReg(0, 1, 8); break; }
      if (al == 0 || al == 2) for (int k = 0; k < 4; k++) cpu.ww(ES, di + 2 * k, uint32_t(emsCur[k] + 1));
      if (al == 1 || al == 2) for (int k = 0; k < 4; k++) { const uint32_t v = cpu.rw(DS, si + 2 * k); emsMap(k, v && v <= total ? int32_t(v - 1) : -1); }
      if (al > 3) status(0x8f);
      break;
    }
    case 0x50: { // map several pages: DS:SI = (logical page, physical page or segment) × CX
      if (!valid(dx)) { status(0x83); break; }
      if (al > 1) { status(0x8f); break; }
      const uint32_t si = r[6] & 0xffff, cx = r[1] & 0xffff;
      for (uint32_t i = 0; i < cx; i++) {
        const uint32_t l = cpu.rw(DS, si + 4 * i);
        uint32_t phys = cpu.rw(DS, si + 4 * i + 2);
        if (al == 1) phys = (phys - EMS_FRAME) / (EMS_PAGE / 16);
        if (phys > 3) { status(0x8b); break; }
        if (l == 0xffff) { emsMap(int(phys), -1); continue; }
        const int32_t p = emsPage(dx, l);
        if (p < 0) { status(0x8a); break; }
        emsMap(int(phys), p);
      }
      break;
    }
    case 0x51: {
      if (!valid(dx)) { status(0x83); break; }
      const uint32_t e = emsResize(dx, bx);
      if (e) status(e);
      cpu.setReg(3, 2, emsCount(dx));
      break;
    }
    case 0x52: if (al == 0 || al == 2) cpu.setReg(0, 1, 0); else if (al == 1) { if (bx & 1) status(0x91); } else status(0x8f); break;
    case 0x53: {
      if (!valid(dx)) { status(0x83); break; }
      if (al == 0) for (int i = 0; i < 8; i++) cpu.wb(ES, (r[7] & 0xffff) + i, emsH[dx].name[i]);
      else if (al == 1) for (int i = 0; i < 8; i++) emsH[dx].name[i] = cpu.rb(DS, (r[6] & 0xffff) + i);
      else status(0x8f);
      break;
    }
    case 0x54: {
      if (al == 0) {
        uint32_t n = 0, di = r[7] & 0xffff;
        for (uint32_t h = 0; h < EMS_HANDLES; h++) if (emsH[h].used) { cpu.ww(ES, di, h); for (int i = 0; i < 8; i++) cpu.wb(ES, di + 2 + i, emsH[h].name[i]); di += 10; n++; }
        cpu.setReg(0, 1, n);
      } else if (al == 1) {
        uint8_t name[8];
        for (int i = 0; i < 8; i++) name[i] = cpu.rb(DS, (r[6] & 0xffff) + i);
        uint32_t h = 0;
        while (h < EMS_HANDLES && !(emsH[h].used && std::memcmp(emsH[h].name, name, 8) == 0)) h++;
        if (h == EMS_HANDLES) status(0xa0); else cpu.setReg(2, 2, h);
      } else if (al == 2) cpu.setReg(3, 2, EMS_HANDLES);
      else status(0x8f);
      break;
    }
    case 0x57: { // move (AL=0) or exchange (AL=1) a region: DS:SI = length (dd), source and destination descriptors
      if (al > 1) { status(0x8f); break; }
      const uint32_t si = r[6] & 0xffff;
      const uint32_t len = cpu.rw(DS, si) | (cpu.rw(DS, si + 2) << 16);
      if (len > 0x100000) { status(0x96); break; }
      emsFlush();
      // each side: type (0 conventional, 1 EMS), handle, offset, segment (or the first logical page)
      uint32_t type[2], h[2], off[2], seg[2];
      for (int k = 0; k < 2; k++) {
        const uint32_t d = si + 4 + k * 7;
        type[k] = cpu.rb(DS, d); h[k] = cpu.rw(DS, d + 1); off[k] = cpu.rw(DS, d + 3); seg[k] = cpu.rw(DS, d + 5);
        if (type[k] != 1) { if ((seg[k] << 4) + off[k] + len > MEM_SIZE) { status(0xa2); return true; } continue; }
        if (!valid(h[k])) { status(0x83); return true; }
        if (off[k] >= EMS_PAGE) { status(0x95); return true; }
        const uint32_t pages = (off[k] + len + EMS_PAGE - 1) / EMS_PAGE;
        for (uint32_t i = 0; i < pages; i++) if (emsPage(h[k], seg[k] + i) < 0) { status(0x8a); return true; }
      }
      // a handle's pages aren't contiguous in extended memory: copy page piece by page piece, through buffers
      // (so overlapping regions move as if copied at once)
      static uint8_t bufA[0x100000], bufB[0x100000];
      auto pieces = [&](int k, uint8_t *buf, bool toBuf) {
        if (type[k] != 1) {
          uint8_t *p = mem + (seg[k] << 4) + off[k];
          if (toBuf) std::memcpy(buf, p, len); else std::memcpy(p, buf, len);
          return;
        }
        for (uint32_t i = 0; i < len;) {
          const uint32_t pos = off[k] + i, n = EMS_PAGE - pos % EMS_PAGE < len - i ? EMS_PAGE - pos % EMS_PAGE : len - i;
          uint8_t *p = mem + emsAddr(emsPage(h[k], seg[k] + pos / EMS_PAGE)) + pos % EMS_PAGE;
          if (toBuf) std::memcpy(buf + i, p, n); else std::memcpy(p, buf + i, n);
          i += n;
        }
      };
      pieces(0, bufA, true);
      if (al == 1) { pieces(1, bufB, true); pieces(0, bufB, false); }
      pieces(1, bufA, false);
      emsReload();
      break;
    }
    case 0x58:
      if (al == 0) for (int k = 0; k < 4; k++) { cpu.ww(ES, (r[7] & 0xffff) + 4 * k, EMS_FRAME + k * (EMS_PAGE / 16)); cpu.ww(ES, (r[7] & 0xffff) + 4 * k + 2, uint32_t(k)); }
      else if (al != 1) { status(0x8f); break; }
      cpu.setReg(1, 2, 4);
      break;
    case 0x59:
      if (al == 0) { status(0xa4); break; } // the hardware configuration: for operating systems only
      if (al == 1) { cpu.setReg(3, 2, emsFreePages()); cpu.setReg(2, 2, total); break; }
      status(0x8f);
      break;
    default: status(0x84); break;
  }
  return true;
}

/* ------------------------------------------------------------ INT 15h, INT 2Fh */

/** INT 15h AH=87h (copy CX words between the addresses in the descriptors at ES:SI+10h/18h) and 88h. */
bool Machine::int15Ext(uint32_t ah) {
  if (ah == 0x88) { // extended memory not taken by a driver, in KB
    cpu.setReg(0, 2, xmsSize || emsSize ? 0 : (MEM_TOTAL - 0x100000) / 1024);
    cpu.setStackedFlags(CF, 0);
    return true;
  }
  if (ah != 0x87) return false;
  const uint32_t si = cpu.r[6] & 0xffff, words = cpu.r[1] & 0xffff;
  auto base = [&](uint32_t d) { return cpu.rb(ES, si + d + 2) | (cpu.rb(ES, si + d + 3) << 8) | (cpu.rb(ES, si + d + 4) << 16) | (cpu.rb(ES, si + d + 7) << 24); };
  const uint32_t src = base(0x10), dst = base(0x18), len = words * 2;
  if (words > 0x8000 || src + len > MEM_TOTAL || dst + len > MEM_TOTAL) { cpu.setReg(0, 1, 0); cpu.r[0] = (cpu.r[0] & 0xffff00ff) | 0x0300; cpu.setStackedFlags(CF, CF); return true; }
  std::memmove(mem + dst, mem + src, len);
  cpu.r[0] &= 0xffff00ff;
  cpu.setStackedFlags(CF | ZF, ZF);
  return true;
}

/** INT 2Fh: AX=4300h (is an XMS driver there? AL = 80h) and 4310h (its entry point in ES:BX). */
bool Machine::int2f() {
  const uint32_t ax = cpu.r[0] & 0xffff;
  if (ax == 0x4300 && xmsSize) cpu.setReg(0, 1, 0x80);
  else if (ax == 0x4310 && xmsSize) { cpu.s[ES] = BIOS_SEG; cpu.setReg(3, 2, XMS_ENTRY_OFF); }
  return true;
}

/** Far-call stubs (F000:FEF0 + n), returning with RETF: n = 0 is the XMS driver. */
bool Machine::hleFar(int n) {
  cpu.spoil();
  if (n == int(FAR_XMS)) xmsCall();
  else if (n == 1 || n == 2) mouseFar(n);
  return true;
}

} // namespace pa
