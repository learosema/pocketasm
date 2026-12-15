// cpu.h - 16-bit real mode x86 interpreter (8086/186 + common 386 instructions)
#pragma once
#include <cstdint>

namespace pa {

enum : uint32_t { CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, TF = 256, IF = 512, DF = 1024, OF = 2048 };
enum : int { ES = 0, CS = 1, SS = 2, DS = 3, FS = 4, GS = 5 };
constexpr uint16_t BIOS_SEG = 0xf000;
constexpr uint32_t BIOS_BASE = 0xff00; // F000:FF00 + n is the default handler stub of interrupt n
constexpr uint32_t FAR_BASE = 0xfef0;  // F000:FEF0 + n is far-call stub n (RETF; the XMS driver)
constexpr uint32_t MEM_SIZE = 0x100000 + 16;  // what real mode addresses (and JS views)
constexpr uint32_t MEM_TOTAL = 0x110000 + 16 * 1024 * 1024; // with the HMA and 16 MB of extended memory (XMS, EMS)

class Machine;
class Vga;

class CPU {
public:
  // Register file. Kept together so that JS can view it as typed arrays.
  uint32_t r[8] = {}; // eax ecx edx ebx esp ebp esi edi
  uint16_t s[6] = {}; // es cs ss ds fs gs
  uint32_t ip = 0;
  uint32_t fl = 2;
  double icount = 0;
  uint8_t halted = 0, breakHit = 0, hasError = 0;
  uint8_t waiting = 0; // a BIOS/DOS service blocks: 1 = waiting for a key, 2 = timed wait (INT 15h/86h)
  uint8_t irqWindow = 0; // set when interrupts may have become deliverable (sti, popf, iret, PIC/PIT writes)
  uint8_t shadow = 0;    // sti: interrupts are recognized only after the next instruction (so `sti; hlt` can't miss one)
  char error[128] = {};

  uint8_t *mem = nullptr;
  Machine *bus = nullptr; // I/O ports and the host-side BIOS/DOS services (direct calls, no virtual dispatch)
  Vga *vga = nullptr;
  uint8_t vgaPlanar = 0;  // set by the machine: accesses to A0000-AFFFF go to the VGA planes (Mode X/Y)

  void reset();
  void step();
  void exec();
  void intr(int n);
  void intrTo(uint16_t seg, uint16_t off); // like an interrupt, to seg:off (host-raised events)
  void setStackedFlags(uint32_t mask, uint32_t val);
  uint32_t linIP() const { return ((uint32_t(s[CS]) << 4) + ip) & 0xfffff; }
  uint32_t sp() const { return r[4] & 0xffff; }
  void setSp(uint32_t v) { r[4] = (r[4] & 0xffff0000u) | (v & 0xffff); }
  uint32_t getReg(int n, int sz) const {
    if (sz == 1) return n < 4 ? r[n] & 0xff : (r[n - 4] >> 8) & 0xff;
    return sz == 2 ? r[n] & 0xffff : r[n];
  }
  void setReg(int n, int sz, uint32_t v) {
    if (sz == 1) {
      if (n < 4) r[n] = (r[n] & 0xffffff00u) | (v & 0xff);
      else r[n - 4] = (r[n - 4] & 0xffff00ffu) | ((v & 0xff) << 8);
    } else if (sz == 2) r[n] = (r[n] & 0xffff0000u) | (v & 0xffff);
    else r[n] = v;
  }
  uint8_t rb(int seg, uint32_t off) const {
    const uint32_t a = lin(seg, off);
    if (__builtin_expect(vgaPlanar, 0) && a - 0xa0000 < 0x10000) return vgaRead(a);
    return mem[a];
  }
  void wb(int seg, uint32_t off, uint32_t v) {
    const uint32_t a = lin(seg, off);
    if (__builtin_expect(vgaPlanar, 0) && a - 0xa0000 < 0x10000) { vgaWrite(a, uint8_t(v)); return; }
    mem[a] = uint8_t(v);
  }
  uint32_t rw(int seg, uint32_t off) const;
  void ww(int seg, uint32_t off, uint32_t v);

private:
  uint8_t vgaRead(uint32_t a) const;
  void vgaWrite(uint32_t a, uint8_t v);
  int segOv = -1;
  bool a32 = false;
  int mod = 0, regf = 0, rmf = 0, eaSeg = 0;
  uint32_t eaOff = 0;

  uint32_t lin(int seg, uint32_t off) const { return ((uint32_t(s[seg]) << 4) + (off & 0xffff)) & 0xfffff; }
  uint32_t rd(int seg, uint32_t off) const { return rw(seg, off) | (rw(seg, off + 2) << 16); }
  void wd(int seg, uint32_t off, uint32_t v) { ww(seg, off, v & 0xffff); ww(seg, off + 2, v >> 16); }
  uint32_t rdm(int seg, uint32_t off, int sz) const { return sz == 1 ? rb(seg, off) : sz == 2 ? rw(seg, off) : rd(seg, off); }
  void wrm(int seg, uint32_t off, int sz, uint32_t v) { if (sz == 1) wb(seg, off, v); else if (sz == 2) ww(seg, off, v); else wd(seg, off, v); }

  uint32_t fetch8() { uint32_t v = mem[((uint32_t(s[CS]) << 4) + ip) & 0xfffff]; ip = (ip + 1) & 0xffff; return v; }
  uint32_t fetch16() { uint32_t lo = fetch8(); return lo | (fetch8() << 8); }
  uint32_t fetch32() { uint32_t lo = fetch16(); return lo | (fetch16() << 16); }
  uint32_t fetchImm(int sz) { return sz == 1 ? fetch8() : sz == 2 ? fetch16() : fetch32(); }

  void push(uint32_t v, int sz);
  uint32_t pop(int sz);
  void modrm();
  uint32_t readRM(int sz) { return mod == 3 ? getReg(rmf, sz) : rdm(eaSeg, eaOff, sz); }
  void writeRM(int sz, uint32_t v) { if (mod == 3) setReg(rmf, sz, v); else wrm(eaSeg, eaOff, sz, v); }

  uint32_t alu(int op, uint32_t a, uint32_t b, int sz);
  uint32_t incdec(uint32_t v, int sz, bool dec);
  uint32_t shift(int op, uint32_t v, uint32_t cnt, int sz);
  bool cond(int cc) const;
  void iret(int sz);
  void group3(int sz);
  void groupFF(int osz);
  uint32_t imul2(int64_t a, int64_t b, int sz);
  void stringOp(int op, int sz, int rep);
  void exec0f(int osz);
  void fault(const char *msg);
};

} // namespace pa
