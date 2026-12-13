// machine.h - a tiny DOS-like PC: memory, VGA (text mode + mode 13h + DAC), keyboard, PIT, PIC, PC speaker,
// BIOS/DOS services
#pragma once
#include "cpu.h"
#include "pic.h"
#include "pit.h"
#include "speaker.h"

namespace pa {

enum RunResult : int { R_OK = 0, R_BREAKPOINT, R_UNTIL, R_EXIT, R_ERROR, R_HALT, R_WAIT, R_RUNNING };

class Machine {
public:
  uint8_t mem[MEM_SIZE];
  uint8_t pal[768];
  uint8_t bpMap[0x100000 / 8]; // breakpoints by linear address
  uint32_t bpCount = 0;
  CPU cpu;
  Pic pic;
  Pit pit;
  Speaker speaker;

  uint32_t mode = 3;
  uint32_t cursorX = 0, cursorY = 0, textAttr = 7;
  uint8_t exited = 0;
  int32_t exitCode = 0;
  char stopReason[64] = {};
  uint32_t paletteVersion = 0;
  uint32_t pelMask = 0xff;
  uint32_t loadSeg = 0x1000, loadBase = 0;
  uint8_t stopOnInt3 = 1;
  uint8_t skipBreakpointOnce = 0;
  double nextTick = 0;  // instruction count of the next timer interrupt (IRQ 0)
  double nextEvent = 0; // instruction count at which events() runs next

  // INT 21h output (characters written to stdout), drained by the JS side
  static constexpr uint32_t OUT_CAP = 65536;
  uint8_t out[OUT_CAP];
  uint32_t outLen = 0;

  Machine();
  void reset();
  bool load(const uint8_t *bytes, uint32_t len, uint32_t org);
  void setIpf(double v);
  double ipf() const { return ipf_; }
  /** BIOS timer ticks since midnight (0040:006C). */
  uint32_t ticks() const { return mem[0x46c] | (mem[0x46d] << 8) | (mem[0x46e] << 16) | (uint32_t(mem[0x46f]) << 24); }
  void key(uint32_t scancode, uint32_t ascii, bool down);
  void setUntil(uint32_t cs, uint32_t ip, uint32_t sp) { untilOn = 1; untilCs = cs; untilIp = ip; untilSp = sp; }
  void clearUntil() { untilOn = 0; }
  bool untilActive() const { return untilOn; }
  int run(double budget);
  int stepOne();
  int stepOver(uint32_t nextAddr);

  /** PIT time (in PIT clocks) now: `ipf` × 70 instructions are one second. */
  double pitNow() const { return pitBase + (cpu.icount - icountBase) * pitPerInstr(); }
  int renderAudio(bool &silent) { return speaker.render(pitNow(), silent); }
  void syncAudio() { speaker.sync(pitNow()); }

  uint32_t portIn(uint32_t p, int sz);
  void portOut(uint32_t p, int sz, uint32_t v);
  bool hle(int n);

private:
  double ipf_ = 20000; // instructions per virtual video frame (70 Hz)
  double pitBase = 0, icountBase = 0; // PIT time = pitBase + (icount - icountBase) * pitPerInstr()
  double irq0Next = PIT_NEVER;        // PIT time of the next rising edge of channel 0
  uint8_t port61 = 0;
  uint8_t slaveImr = 0xff;
  uint8_t noIrq = 0;                  // set while the debugger executes the stepped instruction
  uint8_t waitActive = 0;             // INT 15h/86h is waiting
  double waitTarget = 0;
  uint32_t dacWriteIdx = 0, dacReadIdx = 0, dacPhase = 0, dacReadPhase = 0;
  uint16_t keyBuf[16]; uint32_t keyLen = 0;
  uint8_t scanQ[256]; uint32_t scanHead = 0, scanLen = 0;
  uint32_t lastScan = 0, keyShift = 0;
  uint8_t untilOn = 0;
  uint32_t untilCs = 0, untilIp = 0, untilSp = 0;

  double pitPerInstr() const { return PIT_HZ / (ipf_ * 70); }
  double icountAt(double pitTime) const { return icountBase + (pitTime - pitBase) / pitPerInstr(); }
  void stop(const char *reason);
  void clearText();
  void putChar(uint32_t ch);
  void setMode(uint32_t m);
  bool events();
  bool canWake() const;
  void idleUntil(double limit);
  bool int10(uint32_t ah, uint32_t al);
  void int10Palette(uint32_t al);
  bool int1a(uint32_t ah);
  bool int21(uint32_t ah, uint32_t al);
  void dosChar(uint32_t c);
  uint32_t keyPop();
  uint32_t scanPop() { uint32_t v = scanQ[scanHead]; scanHead = (scanHead + 1) & 255; scanLen--; return v; }
  void wr16(uint32_t a, uint32_t v) { mem[a] = uint8_t(v); mem[a + 1] = uint8_t(v >> 8); }
};

void defaultPalette(uint8_t *p);

} // namespace pa
