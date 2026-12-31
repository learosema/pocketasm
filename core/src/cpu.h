// cpu.h - x86 interpreter: real and protected mode, 8086 .. Pentium 4 (x87, MMX, SSE, SSE2)
#pragma once
#include <cstdint>

namespace pa {

enum : uint32_t { CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, TF = 256, IF = 512, DF = 1024, OF = 2048, IOPL_MASK = 0x3000, NT = 0x4000, VM = 0x20000 };
enum : int { ES = 0, CS = 1, SS = 2, DS = 3, FS = 4, GS = 5 };
constexpr uint16_t BIOS_SEG = 0xf000;
constexpr uint32_t BIOS_BASE = 0xff00; // F000:FF00 + n is the default handler stub of interrupt n
constexpr uint32_t FAR_BASE = 0xfef0;  // F000:FEF0 + n is far-call stub n (RETF; the XMS driver)
constexpr uint32_t MEM_SIZE = 0x100000 + 16;  // what real mode addresses (and JS views)
constexpr uint32_t MEM_TOTAL = 16 * 1024 * 1024;  // all of physical memory (16 MB: the first MB, the HMA, XMS and EMS)

// The VESA modes' video memory: behind RAM in mem[], seen by programs at LFB_BASE (the linear frame buffer) and, 64 KB at
// a time, through the window at A000:0000
constexpr uint32_t SVGA_SIZE = 4u << 20;
constexpr uint32_t LFB_BASE = 0xe0000000u;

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
  uint8_t waiting = 0; // a BIOS/DOS service blocks: 1 = waiting for a key, 2 = timed wait (INT 15h/86h), 3 = for a drive (host_dos)
  mutable uint8_t irqWindow = 0; // 1: IF may have changed (sti, popf, iret, end of a shadow): a cheap check will do;
                                 // 2: a device changed (PIC/PIT/DMA/SB writes), an exception, paging: events() must run
  uint8_t shadow = 0;    // sti: interrupts are recognized only after the next instruction (so `sti; hlt` can't miss one)
  char error[128] = {};
  // x87 FPU (fpu.cpp): the registers by physical number, ST(i) = fst[(TOP + i) & 7]; ftw: 3 empty, else 0 (fullTags())
  double fst[8] = {};
  uint16_t fcw = 0x037f, fsw = 0, ftw = 0xffff, fop = 0;
  uint32_t fip = 0, fdp = 0;
  uint32_t ipStart = 0; // the current instruction's IP (its first prefix)
  uint8_t fpuUsed = 0;
  // MMX registers (mmx.cpp) share the FPU's: mm[p] with mmE[p] is physical register p as 80 bits (mantissa, sign +
  // exponent) while mmRaw[p] is set; then fst[p] is that value as a double. An MMX write sets the exponent to FFFFh (the
  // FPU sees NaN or infinity); an FPU write clears mmRaw (an MMX read takes the double's 80-bit mantissa then).
  uint64_t mm[8] = {};
  uint16_t mmE[8] = {};
  uint8_t mmRaw[8] = {};  // an FPU instruction ran since the reset (the debugger shows the FPU then)
  void fpuReset();
  uint16_t fullTags() const;

  uint8_t *mem = nullptr;
  Machine *bus = nullptr; // I/O ports and the host-side BIOS/DOS services (direct calls, no virtual dispatch)
  Vga *vga = nullptr;
  uint8_t vgaPlanar = 0;  // set by the machine: accesses to [vgaLo, vgaLo + vgaLen) go to the VGA planes
  uint32_t vgaLo = 0xa0000, vgaLen = 0x10000; // the graphics controller's memory map (A000h 64/128 KB, B000h, B800h)

  void reset();
  void step();
  int64_t peekLin(uint32_t lin) const; // the debugger: linear -> physical, no side effects (-1: not mapped)
  void stepPaged(); // step() with paging on (the run loop picks it: fetch8 stays as fast as without paging)
  void exec();
  void intr(int n);
  void intrTo(uint16_t seg, uint16_t off); // like an interrupt, to seg:off (host-raised events)
  void setStackedFlags(uint32_t mask, uint32_t val);
  uint32_t linIP() const { return (segBase(CS) + ip) & addrMask; }

  /*
   * Exceptions (#DE, #UD, #GP, #NP, #SS, ...): raise() records one; the instruction stops there (memory accesses after
   * it do nothing), then step() rolls IP and SP back to the instruction's start and delivers it: in protected mode
   * through the IDT (with its error code; a fault while delivering one is a double fault, one more a triple fault,
   * which stops the machine), in real mode through the interrupt table when the program hooked that vector (else the
   * machine stops with the message, which is more useful than the BIOS's do-nothing handler).
   */
  __attribute__((noinline)) void raise(int vec, int err, const char *msg) const;
  /** #UD (an invalid opcode): one argument, so the many call sites in exec() stay small. */
  __attribute__((noinline)) void ud(const char *msg);
  __attribute__((noinline)) void nm(); // #NM: the FPU with CR0.TS/EM set
  __attribute__((noinline)) void tooLong(); // #GP(0): more than 15 bytes (in the prefix loop: kept out of it)
  __attribute__((noinline)) void deliverException();

  /* protected mode (ring 0, flat or based segments, no paging, no tasks; protection faults go through the IDT) */
  mutable uint32_t cr[5] = {0x10, 0, 0, 0, 0x600}; // CR0 (ET: a 387), CR2 (a page fault sets it), CR3, CR4 (OSFXSR and OSXMMEXCPT: SSE enabled)
  uint32_t dr[8] = {};
  uint32_t gdtBase = 0, gdtLimit = 0xffff, idtBase = 0, idtLimit = 0x3ff;
  // segment caches: in real mode a segment's base is its value * 16 (derived, so the BIOS/DOS code and the tests
  // can just write s[]); a segment loaded in protected mode keeps the base of its descriptor (bit set in cached)
  uint32_t base[6] = {}, limit[6] = {0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff};
  uint32_t offMask[6] = {0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff}; // offsets wrap at 64 KB unless the limit is bigger (unreal mode)
  uint8_t cached = 0;
  uint8_t pmCheck = 0;     // protected mode: memory accesses check the segment's limit and type
  uint8_t csD = 0, ssB = 0;   // 32-bit code segment / stack segment
  uint8_t a20 = 0;            // the A20 gate (off: addresses wrap at 1 MB in real mode)
  uint32_t ipMask = 0xffff, spMask = 0xffff, addrMask = 0xfffff;
  uint8_t realFast = 1; // plain real mode (no cached segments, offsets wrap at 64 KB, addresses at 1 MB): the fast formulas
  uint32_t csLin = 0;   // the code segment's base for this instruction's fetches
  uint32_t lfbBank = ~0u; // the 64 KB of video memory whose current bytes are in the window at A000:0000 (~0: none)
  bool pe() const { return cr[0] & 1; }
  uint32_t segBase(int seg) const { return (cached >> seg) & 1 ? base[seg] : uint32_t(s[seg]) << 4; }
  void loadSeg(int seg, uint32_t sel);
  void updateModes();
  void setA20(bool on) { a20 = on; updateModes(); }
  uint32_t sp() const { return r[4] & spMask; }
  void setSp(uint32_t v) {
    if (spIc != icount) { spIc = icount; spStart = r[4]; }
    r[4] = (r[4] & ~spMask) | (v & spMask);
  }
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
  static bool inLfb(uint32_t a) { return a - LFB_BASE < SVGA_SIZE; }
  /** Where the linear frame buffer's byte at address `a` is in mem[]. */
  uint32_t lfbAddr(uint32_t a) const {
    uint32_t o = a - LFB_BASE;
    if (!a20 && !pe()) o &= ~0x100000u; // (A20 off)
    return (o >> 16) == lfbBank ? 0xa0000 + (o & 0xffff) : MEM_TOTAL + o;
  }
  /** A 32-bit address (after paging) as an index into mem[]. Plain real mode doesn't need it: it only reaches the first MB. */
  uint32_t phys(uint32_t a) const { return __builtin_expect(inLfb(a), 0) ? lfbAddr(a) : a & addrMask; }
  /** Protected mode: may `n` bytes at `off` of segment `seg` be read (written)? Raises #GP(0) / #SS(0) if not. */
  __attribute__((noinline)) bool limitOk(int seg, uint32_t off, uint32_t n, bool write) const;
  /*
   * Read tracking (the worker experiment, #227; plain real mode): for a slice of a loop, which bytes it wrote, and which
   * it read before writing them itself. A bit per byte of the first MB; compiled code (codegen.js) does the same.
   */
  uint8_t tracking = 0;
  alignas(4) mutable uint8_t trackR[0x20004] = {};
  alignas(4) mutable uint8_t trackW[0x20004] = {};
  void trackRead(uint32_t a, uint32_t n) const {
    a &= 0xfffff;
    const uint32_t i = a >> 3, m = ((1u << n) - 1) << (a & 7), w = trackW[i] | (trackW[i + 1] << 8), v = m & ~w;
    trackR[i] |= uint8_t(v); trackR[i + 1] |= uint8_t(v >> 8);
  }
  void trackWrite(uint32_t a, uint32_t n) const {
    a &= 0xfffff;
    const uint32_t i = a >> 3, m = ((1u << n) - 1) << (a & 7);
    trackW[i] |= uint8_t(m); trackW[i + 1] |= uint8_t(m >> 8);
  }
  uint8_t rb(int seg, uint32_t off) const {
    uint32_t a;
    if (__builtin_expect(realFast, 1)) a = ((uint32_t(s[seg]) << 4) + (off & 0xffff)) & 0xfffff;
    else {
      if (pmCheck && !limitOk(seg, off, 1, false)) return 0;
      a = phys(segBase(seg) + (off & offMask[seg]));
      if (pgOn) { a = pageWalk(segBase(seg) + (off & offMask[seg]), false, cpl == 3); if (exc) return 0; }
    }
    if (__builtin_expect(vgaPlanar, 0) && a - vgaLo < vgaLen) return vgaRead(a);
    if (__builtin_expect(tracking, 0)) trackRead(a, 1);
    return mem[a];
  }
  void wb(int seg, uint32_t off, uint32_t v) {
    uint32_t a;
    if (__builtin_expect(realFast, 1)) a = ((uint32_t(s[seg]) << 4) + (off & 0xffff)) & 0xfffff;
    else {
      if (pmCheck && !limitOk(seg, off, 1, true)) return;
      spoil(); // (only plain real mode reports its writes)
      a = phys(segBase(seg) + (off & offMask[seg]));
      if (pgOn) { a = pageWalk(segBase(seg) + (off & offMask[seg]), true, cpl == 3); if (exc) return; }
    }
    if (__builtin_expect(vgaPlanar, 0) && a - vgaLo < vgaLen) { vgaWrite(a, uint8_t(v)); return; }
    if (__builtin_expect(tracking, 0)) trackWrite(a, 1);
    mem[a] = uint8_t(v);
    if (__builtin_expect(realFast, 1) && __builtin_expect(codeAt(a, 1), 0)) smc(a, 1); // compiled code there (the JIT)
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

  uint32_t lin(int seg, uint32_t off) const {
    if (__builtin_expect(realFast, 1)) return ((uint32_t(s[seg]) << 4) + (off & 0xffff)) & 0xfffff;
    return (segBase(seg) + (off & offMask[seg])) & addrMask;
  }
  uint32_t rd(int seg, uint32_t off) const { return rw(seg, off) | (rw(seg, off + 2) << 16); }
  void wd(int seg, uint32_t off, uint32_t v) { ww(seg, off, v & 0xffff); ww(seg, off + 2, v >> 16); }
  uint32_t rdm(int seg, uint32_t off, int sz) const { return sz == 1 ? rb(seg, off) : sz == 2 ? rw(seg, off) : rd(seg, off); }
  void wrm(int seg, uint32_t off, int sz, uint32_t v) { if (sz == 1) wb(seg, off, v); else if (sz == 2) ww(seg, off, v); else wd(seg, off, v); }

  uint32_t fetch8() { uint32_t v = mem[(csLin + ip) & addrMask]; ip = (ip + 1) & ipMask; return v; }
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
  void fpu(uint32_t op, int osz);
  int ftop() const;
  void fsetTop(int t);
  int fphys(int i) const;
  bool fempty(int i) const;
  void fsetTag(int phys, uint16_t t);
  double fget(int i);
  void fput(int i, double v);
  void fpush(double v);
  void fpop();
  double fresult(double r, double a, double b);
  uint64_t rq(int seg, uint32_t off) const;
  void wq(int seg, uint32_t off, uint64_t v);
  double rdReal(int sz);
  void wrReal(int sz, double v);
  static double f80ToDouble(uint64_t m, uint16_t se);
  static void doubleToF80(double v, uint64_t &m, uint16_t &se);
  double fround(double v) const;
  void fistore(int bytes, double v);
  void fcompare(double a, double b, bool quiet);
  void fcomparei(double a, double b, bool quiet);
  uint32_t fstoreEnv(int osz);
  uint32_t floadEnv(int osz);
  void fpremFlags(double x, double y, double r);
  void fprem(double x, double y, bool nearest);
  bool mmx(uint32_t op);
  uint64_t mmxRM();
  void mmSync(int p);
  void mmWrote(int p);
  void mmxTouch();
  bool simdUsable();
  // SSE/SSE2 (sse.cpp)
  bool sse(uint32_t op, int pfx);
  bool sseUsable();
  bool aligned16();
  bool xmmRM(uint64_t *v, int n, bool align);
  void xmmStore(const uint64_t *v, int n, bool align);
  bool sseFlags(uint32_t f);
  void sseAE();
  void fxsave();
  void fxrstor();
  void cpuid();
  void exec0f01();
  /** Divide error: a fault (286+): the return address is the dividing instruction itself. */
  void divError() { ip = ipStart; intr(0); }
  void pmIntr(int n, int err = -1);
  // privilege levels (pmode.cpp)
  bool descAddr(uint32_t sel, uint32_t &addr);
  bool tssStack(uint32_t dpl, uint32_t &ss, uint32_t &esp);
  uint64_t checkInnerSS(uint32_t ss, uint32_t dpl);
  bool outerSS(uint32_t ss, uint32_t level);
  void dropInaccessibleSegs();
  void commitCS(uint32_t sel, uint64_t d, uint32_t newCpl);
  void farTransfer(uint32_t sel, uint32_t off, bool call, int osz);
  void farReturn(int osz, uint32_t n);
  void pmIret(int sz);
  void loadTr(uint32_t sel);
  void loadLdtr(uint32_t sel);
  bool descInfo(uint32_t sel, bool lim, uint32_t &out);
  bool verify(uint32_t sel, bool write);
  bool ioAllowed(uint32_t port, int size);
  bool ring0(const char *what);
  enum { TS_JMP, TS_CALL, TS_INT, TS_IRET };
  void taskSwitch(uint32_t sel, uint64_t d, int reason, int err);
  void taskViaGate(uint32_t tsel, int reason, int err);
  // paging (pmode.cpp)
  static constexpr int TLB_N = 256;
  enum : uint8_t { TLB_VALID = 1, TLB_U = 2, TLB_UW = 4, TLB_SW = 8, TLB_DIRTY = 16 };
  struct TlbE { uint32_t tag, phys; uint8_t flags; };
  uint32_t pageWalk(uint32_t lin, bool write, bool user) const;
  uint32_t sysAddr(uint32_t lin, bool write) const;
  void tlbFlush();
  __attribute__((noinline)) void ioOp(uint32_t op, int osz, int rep);
  __attribute__((noinline)) void iopl(const char *what); // #GP(0): cli/sti above IOPL
  uint64_t descriptor(uint32_t sel);
  void farJump(uint32_t sel, uint32_t off);

public:
  // exception state (see raise() above) and protection data, kept at the end: the hot fields keep their places
  mutable uint8_t exc = 0;      // the pending exception's vector + 1 (raise() also sets irqWindow, so the run loop stops for it)
  mutable uint8_t excHasErr = 0;
  mutable uint32_t excErr = 0;
  mutable char excMsg[96] = {};
  // ESP before the instruction's first stack change (saved by setSp, once per instruction: spIc = its icount), so a
  // fault can put it back without a store per instruction
  uint32_t spStart = 0;
  double spIc = -1;
  uint8_t segType[6] = {}; // protected mode: the descriptor's type (access bits 0-4; 0 = a null selector)
  uint8_t segDpl[6] = {};  // and its DPL
  // privilege levels, the task register and the LDT (pmode.cpp)
  uint8_t cpl = 0;           // the current privilege level (CS's RPL in protected mode; 0 in real mode)
  mutable uint8_t softInt = 0; // the interrupt comes from INT n / INT3 / INTO (its gate's DPL is checked)
  uint16_t tr = 0, ldtr = 0;
  uint8_t trType = 0;        // the TSS descriptor's type (0Bh: busy 386 TSS, 03h: busy 286 TSS)
  uint32_t trBase = 0, trLimit = 0, ldtBase = 0, ldtLimit = 0;
  uint8_t pgOn = 0;          // paging (CR0.PG in protected mode)
  uint32_t lastCr0 = 0;
  mutable TlbE tlb[TLB_N] = {};
  // SSE/SSE2 (sse.cpp): xmm0..xmm7 (xmm[n][0] is the low quadword) and MXCSR
  uint64_t xmm[8][2] = {};
  uint32_t mxcsr = 0x1f80;
  uint8_t sseUsed = 0; // an SSE instruction ran since the reset (the debugger shows the xmm registers then)
  // the trap flag (TF): after each instruction that started with TF set, INT 1 (the run loop steps with traceStep()
  // while TF is on: only popf, iret and task switches turn it on, and they leave the fast path anyway)
  uint8_t tookInt = 0; // the instruction went into an interrupt (INT n, an exception): no trap after it
  void traceStep();
  // the JIT (machine.cpp, js/core/jit/): a bit per byte of the first MB that compiled code was made from; a write there
  // throws that code away (smc). Only plain real mode compiles code; leaving it flushes everything (updateModes).
  uint8_t *codeMap = nullptr;
  // idle skipping (Machine::skipIdle) watches one round of a loop: 1 = watching (codeMap is all ones then, so writes report
  // to smc()), 2 = the round did something that can't be repeated by skipping it
  mutable uint8_t watch = 0;
  void spoil() const { if (__builtin_expect(watch, 0)) watch = 2; }
  uint8_t codeLive = 0; // some code is compiled (the map isn't empty)
  /** Do the `n` (1 or 2) bytes at linear address `a` (< 1 MB) hold compiled code? */
  bool codeAt(uint32_t a, uint32_t n) const {
    uint16_t w; __builtin_memcpy(&w, codeMap + (a >> 3), 2);
    return (w >> (a & 7)) & (n == 1 ? 1u : 3u);
  }
  __attribute__((noinline)) void smc(uint32_t a, uint32_t n);
};

} // namespace pa
