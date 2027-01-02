// machine.h - a tiny DOS-like PC: memory, VGA (text mode + mode 13h + DAC), keyboard, PIT, PIC, DMA, PC speaker,
// Sound Blaster 2.0 (DSP + OPL2), MPU-401, BIOS/DOS services
#pragma once
#include "cpu.h"
#include "pic.h"
#include "pit.h"
#include "speaker.h"
#include "dma.h"
#include "opl.h"
#include "sb.h"
#include "midisynth.h"
#include "vga.h"

namespace pa {

enum RunResult : int { R_OK = 0, R_BREAKPOINT, R_UNTIL, R_EXIT, R_ERROR, R_HALT, R_WAIT, R_RUNNING, R_START, R_LOOP };

class Machine {
public:
  uint8_t mem[MEM_TOTAL + SVGA_SIZE]; // RAM, then the VESA modes' video memory (svga)
  uint8_t pal[768]; // the DAC: red, green, blue with 6 bits each (8 with dac8)
  uint8_t bpMap[0x100000 / 8]; // breakpoints by linear address
  uint32_t bpCount = 0;
  CPU cpu;
  Pic pic;
  Pit pit;
  Speaker speaker;
  Dma dma;
  SbDsp sb;
  Opl opl;          // AdLib / Sound Blaster FM at 388h (and 228h)
  MidiSynth synth;  // the built-in General MIDI synth (its own OPL2)

  // MIDI output: where bytes written to the MPU-401 (330h) or the DSP's MIDI commands go
  enum MidiMode : uint8_t { MIDI_OFF = 0, MIDI_SYNTH = 1, MIDI_EXTERNAL = 2 };
  uint8_t midiMode = MIDI_SYNTH;
  static constexpr int MIDI_OUT_CAP = 4096;
  double midiOutTime[MIDI_OUT_CAP];  // MIDI_EXTERNAL: bytes for the host (Web MIDI), with their PIT times
  uint8_t midiOutByte[MIDI_OUT_CAP];
  uint32_t midiOutLen = 0;

  uint32_t mode = 3;
  uint32_t cursorX = 0, cursorY = 0, textAttr = 7;
  uint8_t exited = 0;
  int32_t exitCode = 0;
  char stopReason[64] = {};
  uint32_t paletteVersion = 0;
  Vga vga;                   // planes (plane 2 = the fonts of the text mode), sequencer, GC, CRTC, attribute controller
  uint32_t fontVersion = 0;  // increases when the fonts or the text geometry change (see fontState())
  uint32_t fontState() const { return fontVersion + vga.plane2Writes; }
  // the 256-colour picture, rendered from the VGA memory and registers (Mode 13h, X, Y, ...): colour indices
  static constexpr uint32_t FRAME_W_MAX = 1280, FRAME_H_MAX = 1024, FRAME_MAX = FRAME_W_MAX * FRAME_H_MAX;
  // (VESA modes without a palette: 2 or 4 bytes per pixel, see frameBits; the biggest pictures are 118h and 11Ah)
  static constexpr uint32_t FRAME_BYTES = 1024 * 768 * 4;
  static_assert(FRAME_BYTES >= FRAME_MAX * 2);
  alignas(4) uint8_t frame[FRAME_BYTES];
  uint8_t framePal[768];     // the frame's colours (6-bit RGB, 8-bit with dac8): the DAC in 256-colour modes, else the 16 colours
  // the kinds of video modes (by BIOS mode number, see video.cpp)
  enum VideoKind : uint8_t { V_TEXT = 0, V_CGA4 = 1, V_CGA2 = 2, V_PLANAR = 3, V_256 = 4, V_VESA = 5 };
  // VESA (VBE 2.0, 256 colours or 15/16/32 bits per pixel): 4 MB of video memory; the 64 KB window at A000:0000 is the
  // bank `vesaBank` of it, kept in plain memory (a bank switch copies it back and fetches the new one). The linear frame
  // buffer (CPU::phys) is the video memory itself, except for that bank: it goes to the window, so both always agree.
  uint8_t *const svga = mem + MEM_TOTAL;
  uint32_t vesaMode = 0, vesaBank = 0, vesaPitch = 0, vesaStartX = 0, vesaStartY = 0; // (the pitch in bytes, the start in pixels)
  uint8_t vesaLinear = 0;                  // the mode was set with bit 14 (the window works, too)
  uint32_t vesaBytes() const;              // bytes per pixel
  uint32_t vesaColour(uint32_t c) const;   // the BIOS's colour c as a pixel
  void vesaInit();
  void vesaSetBank(uint32_t bank);
  void vesaSync();
  bool vesaSetMode(uint32_t bx);
  void int10Vbe(uint32_t al);
  uint8_t dac8 = 0;                        // 4F08h: the DAC has 8 bits per colour (only in VESA modes with 256 colours)
  uint8_t dacMask() const { return dac8 ? 0xff : 0x3f; }
  bool dac8Allowed() const { return vesaMode && vesaBytes() == 1; }
  void setDac8(bool on);
  uint32_t videoState(uint32_t parts, uint32_t at, int dir); // 4F04h
  uint32_t videoKind() const;
  uint32_t gfxWidth() const;
  uint32_t gfxHeight() const;
  uint32_t textBase() const;
  uint32_t attrDac(uint32_t c) const;
  void putPixel(uint32_t x, uint32_t y, uint32_t c);
  bool hasPixel(uint32_t x, uint32_t y) const;
  uint32_t getPixel(uint32_t x, uint32_t y) const;
  void videoInfo(uint8_t *out) const;
  uint32_t frameW = 320, frameH = 200;
  uint32_t frameBits = 8;    // the frame's pixels: 8 = colour indices, 15 = 5:5:5, 16 = 5:6:5 or 32 = x:8:8:8 bits of red, green, blue
  void renderFrame(bool live);
  uint32_t pelMask = 0xff;
  // the PSP of the first DOS program after a reset: 01A2h, as in DOSBox (tiny intros count on some of its bits); the host
  // can choose another one (pasm.json "run.segment")
  static constexpr uint32_t DOS_SEG = 0x01a2;
  uint32_t dosSeg = DOS_SEG;
  uint32_t loadSeg = DOS_SEG, loadBase = 0;
  uint8_t stopOnInt3 = 1;
  /**
   * After a stop, run() goes past the breakpoint it stopped at: 1 = the one at CS:IP when run() starts, 2 = the one at
   * skipBpAt, until that instruction runs (an interrupt handler may run first and return to it).
   */
  uint8_t skipBreakpointOnce = 0;
  uint32_t skipBpAt = 0;
  double nextTick = 0;  // instruction count of the next timer interrupt (IRQ 0)
  double nextEvent = 0; // instruction count at which events() runs next

  // INT 21h output (characters written to stdout), drained by the JS side
  static constexpr uint32_t OUT_CAP = 65536;
  uint8_t out[OUT_CAP];
  uint32_t outLen = 0;

  Machine();
  void reset();
  bool load(const uint8_t *bytes, uint32_t len, uint32_t org, int32_t rawSeg = -1);
  bool loadExe(const uint8_t *bytes, uint32_t len);

  /* DOS memory and processes (dos.cpp) */
  uint32_t shellMcb = 0, shellPsp = 0; // the shell's memory block and PSP, right before the first program
  uint32_t curPsp = 0;      // the running program's PSP
  uint32_t lastReturn = 0;  // INT 21h/4Dh: the last program's return code (AL) and how it ended (AH: 0 normal, 3 resident)
  // collecting (js/collect.js): programs that the running one loads itself and starts with a jump, without EXEC
  uint8_t collecting = 0;   // set by the host: run() returns R_START at the first instruction of such a program
  uint32_t startPsp = 0;    // a PSP that INT 21h/55h or 50h made current, until its program starts (0: none)
  void awaitStart(uint32_t psp);
  bool startsAt(uint32_t sel) const;
  void dosInit();
  uint32_t startProgram(const uint8_t *b, uint32_t len, bool exe, uint32_t envSeg, const uint8_t *tail, bool fromGuest, bool loadOnly = false);
  uint32_t loadedRegs[4] = {}; // INT 21h/4B01h: the loaded program's SS, SP, CS, IP
  uint32_t loadOverlay(const uint8_t *b, uint32_t len, bool exe, uint32_t seg, uint32_t reloc);
  void endProgram(uint32_t code, bool resident, uint32_t keep, const char *reason);
  void dosPrint(const uint8_t *s, uint32_t len); // (for batch files: text on the screen, CLS)
  void dosCls();
  bool atTopLevel() const { return execDepth == 0; }

  /* memory above 1 MB (extmem.cpp): XMS and EMS sizes in KB, applied by reset() */
  void setExtMemory(uint32_t xmsKb, uint32_t emsKb);
  uint32_t xmsSize = 11200, emsSize = 4096; // together all of extended memory (16 MB of RAM in all)
  bool hleFar(int n);

  /* the INT 33h mouse driver (mouse.cpp): the UI moves it and presses its buttons */
  struct Mouse {
    uint8_t installed, busy, disabled;
    int32_t shown;                        // the cursor shows while >= 0
    int32_t x, y, minX, maxX, minY, maxY; // virtual coordinates (640 x 200 in text mode and mode 13h)
    uint32_t buttons;
    uint32_t pressCount[3], releaseCount[3];
    int32_t pressX[3], pressY[3], relX[3], relY[3];
    int32_t mickX, mickY, rawX, rawY;     // since the last 0Bh; in total (for handlers)
    double fracX, fracY;
    uint32_t ratioX, ratioY;              // mickeys per 8 pixels
    uint32_t handlerMask, handlerSeg, handlerOff, pending;
    uint16_t textScreen, textCursor;
    int32_t hotX, hotY;
    uint16_t masks[32];                   // the graphics cursor: 16 AND rows, 16 XOR rows
    uint32_t sensX, sensY, dblSpeed, page;
  } mouse;
  int32_t mouseInfo[48];
  void mouseMoveTo(double fx, double fy);
  void mouseMoveBy(double dx, double dy);
  void mouseButtons(uint32_t b);
  void mouseSnap();
  void setIpf(double v);
  double ipf() const { return ipf_; }
  double idled = 0;            // instructions' worth of time skipped while halted or waiting (Max: not the device's work)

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
  /** Virtual video frames (70 Hz) since the reset, on the PIT's clock: the retrace keeps its phase when the speed changes. */
  double frameNow() const { return pitNow() * 70 / PIT_HZ; }
  /* audio mixer: all sources render the same window [audioPos, now) */
  static constexpr int AUDIO_BUF = 8192;
  float audioBuf[AUDIO_BUF];
  void setAudioRate(double rate);
  int renderAudio(bool &silent);
  void syncAudio();

  void midiOut(double t, uint8_t b);
  void midiIn(uint8_t b);

  /* standard input: redirected from a buffer (the UI's stdin box), or the keyboard with DOS line editing */
  static constexpr uint32_t STDIN_CAP = 65536;
  uint8_t stdinBuf[STDIN_CAP];
  uint32_t stdinLen = 0, stdinPos = 0;
  bool stdinFile = false; // standard input (handle 0) is a file the program redirected: dosfs.js reads it
  uint16_t allocStrategy = 0; // INT 21h/58h: 0 first fit, 1 best fit, 2 last fit (the upper bits are for UMBs)
  bool stdinRedirected = false;
  bool stdoutRedirected = false; // standard output (handle 1) isn't the console: dosfs.js takes the characters
  static constexpr int32_t EV_STDOUT = 0x2000; // host_dos(): a character for standard output (returns 0: to the screen)
  static constexpr int32_t EV_STDIN = 0x2100, EV_STDIN_READY = 0x2101; // host_dos(): the next byte of a redirected input (or -1); is there one?
  static constexpr int32_t HOST_WAIT = 0x4000; // host_dos() returns it: the drive has to be read first, try the call again
  void stdoutChar(uint32_t c);

  /*
   * The JIT (the x86 -> wasm generator is in JS: js/core/jit/). In plain real mode, without breakpoints or stepping,
   * run() looks up branch targets (cs:ip) in a table; an entry reached JIT_HOT times is compiled by the host
   * (host_jit returns a function table index), then run() calls it: fn(budget) runs up to `budget` instructions and
   * returns how many it ran (0: not even the first block fit, the interpreter steps). Compiled code marks its bytes
   * in jitCode; a write there (cpu.smc, jitWritten) has the host throw that code away (host_jit_smc).
   */
  static constexpr uint32_t JIT_SLOTS = 16384, JIT_HOT = 50;
  static constexpr double EVENT_SLICE = 2048;
  // key: cs << 16 | ip; fn: table index, 0 none yet, -1 can't; pc: the block to start at (0: the region's entry; a
  // block inside a region is a secondary entry: compiled code that stopped for an event goes on there; other code
  // may take its slot)
  struct JitEntry { uint32_t key; int32_t fn; uint32_t count; uint32_t pc; };
  JitEntry jitE[JIT_SLOTS];
  uint8_t jitCode[0x100000 / 8 + 4];
  uint8_t jitOn = 0;
  uint32_t jitSmcAddr = 0; // compiled code wrote into compiled code: the address + 1 (it returned right after the write)
  uint32_t jitSmcLen = 0;
  double jitIc0 = 0;       // icount when compiled code was called (in/out set the exact count meanwhile)
  uint8_t jitIrqReady = 0; // (for chained regions) an interrupt could be delivered if IF were set: PIC, mouse, keyboard
  uint8_t jitStop = 0;     // set by in/out from compiled code: the run loop must take over (it returns then)
  /** in/out from compiled code: `done` instructions ran so far (the in/out included). */
  uint32_t jitIn(uint32_t port, int sz, uint32_t done) {
    const double ic = cpu.icount; cpu.icount = jitIc0 + done;
    const uint32_t v = portIn(port & 0xffff, sz);
    cpu.icount = ic; jitCheck(); return v;
  }
  void jitOut(uint32_t port, int sz, uint32_t v, uint32_t done) {
    const double ic = cpu.icount; cpu.icount = jitIc0 + done;
    const uint8_t planar = cpu.vgaPlanar; const uint32_t lo = cpu.vgaLo, len = cpu.vgaLen;
    portOut(port & 0xffff, sz, v);
    cpu.icount = ic; jitCheck();
    if (cpu.vgaPlanar != planar || cpu.vgaLo != lo || cpu.vgaLen != len) jitStop = 1; // (compiled code read the VGA's map at its entry)
  }
  void jitCheck() {
    jitStop = cpu.irqWindow || !cpu.realFast || cpu.csD || cpu.ssB || cpu.halted || exited || !jitOn ? 1 : 0;
    jitIrqReady = (!noIrq && (pic.pending() >= 0 || mouseReady() || scanLen)) ? 1 : 0; // (a port access can raise an IRQ: SB DMA)
  }
  /** compiled code in a planar VGA mode: a byte in the VGA's window [vgaLo, vgaLo + vgaLen) */
  uint32_t jitVgaRead(uint32_t a) { return vga.read(a - cpu.vgaLo); }
  void jitVgaWrite(uint32_t a, uint32_t v) { vga.write(a - cpu.vgaLo, uint8_t(v)); }
  /*
   * A range of a loop's iterations (for running them on several machines, #227). With a loop set, run() returns R_LOOP
   * when the head is reached with no iterations left, and when the exit is reached. An iteration is counted when the
   * instruction at the head runs: here in the interpreter, and by compiled code at the start of the head's block. The
   * head is an ordinary instruction (not a rep string instruction or an int, which can run more than once). Plain real
   * mode.
   */
  static constexpr uint32_t NO_LOOP = 0xffffffffu;
  uint32_t loopHead = NO_LOOP, loopExit = NO_LOOP; // cs << 16 | ip
  uint32_t loopLeft = 0;                           // iterations that may still start
  uint32_t here() const { return (uint32_t(cpu.s[CS]) << 16) | cpu.ip; }
  uint8_t loopContain = 0; // a helper machine: it stops before anything only the real machine may do
  uint8_t loopPass = 0;    // standing at the exit: go on (the loop stays set)
  bool loopStops() const {
    const uint32_t at = here();
    return (at == loopExit && !loopPass) || (at == loopHead && !loopLeft) || (loopContain && forbidden());
  }
  /**
   * Is the next instruction one a helper mustn't run: INT, IN/OUT, HLT, an x87 save (it stores empty registers, which
   * a helper has other leftovers in), or anything behind 0Fh but the plain integer ones (system, MSR, MMX, SSE, timers)?
   */
  bool forbidden() const {
    uint32_t a = cpu.linIP();
    for (int i = 0; i < 15; i++, a = (a + 1) & 0xfffff) {
      const uint8_t b = mem[a];
      if (b == 0x26 || b == 0x2e || b == 0x36 || b == 0x3e || (b >= 0x64 && b <= 0x67) || b == 0xf0 || b == 0xf2 || b == 0xf3) continue;
      if ((b >= 0xcc && b <= 0xce) || (b >= 0xe4 && b <= 0xe7) || (b >= 0xec && b <= 0xef) || (b >= 0x6c && b <= 0x6f) || b == 0xf4 || b == 0xf1) return true;
      const uint8_t m = mem[(a + 1) & 0xfffff];
      if ((b == 0xd9 || b == 0xdd) && m < 0xc0 && ((m >> 3) & 7) == 6) return true; // fnstenv, fnsave
      if (b != 0x0f) return false;
      return !((m >= 0x40 && m <= 0x4f) || (m >= 0x80 && m <= 0xa1) || (m >= 0xa3 && m <= 0xa5) || (m >= 0xa8 && m <= 0xa9)
        || (m >= 0xab && m <= 0xad) || (m >= 0xaf && m <= 0xbf) || (m >= 0xc8 && m <= 0xcf));
    }
    return true;
  }
  /** Instructions until the next timer or sound event: what may be done in one go. */
  double loopRoom() const {
    double at = nextTick;
    const double sbAt = sb.nextEvent();
    if (sbAt < 1e299) { const double i = icountAt(sbAt); if (i < at) at = i; }
    return at - cpu.icount;
  }
  /**
   * The length of a jump, call or return at `a` (where the CPU goes next says nothing about it); 0 for other
   * instructions.
   */
  uint32_t jumpLength(uint32_t a) const {
    auto at = [&](uint32_t i) { return mem[(a + i) & 0xfffff]; };
    uint32_t p = 0;
    bool wide = false;
    for (; p < 14; p++) {
      const uint8_t b = at(p);
      if (b == 0x66) wide = true;
      else if (b != 0x26 && b != 0x2e && b != 0x36 && b != 0x3e && b != 0x64 && b != 0x65 && b != 0x67 && b != 0xf0 && b != 0xf2 && b != 0xf3) break;
    }
    const uint8_t b = at(p), m = at(p + 1);
    if ((b >= 0x70 && b <= 0x7f) || (b >= 0xe0 && b <= 0xe3) || b == 0xeb || b == 0xcd) return p + 2;
    if (b == 0xe8 || b == 0xe9) return p + (wide ? 5 : 3);
    if (b == 0xc3 || b == 0xcb || b == 0xcf) return p + 1;
    if (b == 0xc2 || b == 0xca) return p + 3;
    if (b == 0x9a || b == 0xea) return p + (wide ? 7 : 5);
    if (b == 0x0f && m >= 0x80 && m <= 0x8f) return p + (wide ? 6 : 4);
    const int n = (m >> 3) & 7, mod = m >> 6, rm = m & 7;
    if (b == 0xff && n >= 2 && n <= 5) return p + 2 + (mod == 1 ? 1 : mod == 2 || (mod == 0 && rm == 6) ? 2 : 0);
    return 0;
  }
  /** one instruction, counted if it's the head's */
  void loopStep() {
    const bool head = here() == loopHead;
    const uint32_t from = cpu.linIP();
    // (a helper's tracking: the instruction's bytes are read too, code patched on the way; compiled code's are added
    // by the host, which has the JIT's map of them)
    const uint32_t jump = __builtin_expect(cpu.tracking, 0) ? jumpLength(from) : 0;
    cpu.step();
    loopPass = 0;
    if (__builtin_expect(cpu.tracking, 0)) {
      const uint32_t next = cpu.linIP() - from, n = jump ? jump : next && next <= 15 ? next : 1;
      for (uint32_t i = 0; i < n; i++) cpu.trackRead(from + i, 1);
    }
    if (head && !cpu.exc) loopLeft--;
  }
  double jitRuns = 0, jitInstr = 0; // statistics: calls into compiled code, instructions they ran
  void jitEnable(bool on) { if (!on) jitFlush(); jitOn = on; }
  void jitFlush();
  /** An entry that couldn't be compiled may be tried again (what's there changed: a loop's head or exit). */
  void jitForget(uint32_t key) { JitEntry &e = jitSlot(key); if (e.key == key && e.fn <= 0) e = JitEntry{key, 0, 0, 0}; }
  void jitDrop(uint32_t cs, uint32_t ip, int32_t fn);
  void jitAdd(uint32_t cs, uint32_t ip, int32_t fn, uint32_t pc) {
    const uint32_t key = (cs << 16) | ip;
    JitEntry &e = jitSlot(key);
    if (e.fn <= 0 || e.pc > 0) e = JitEntry{key, fn, 0, pc};
    cpu.codeLive = 1;
  }
  /** Bytes at linear [a, a + n) were written (by the CPU or a host service): throw away compiled code made from them. */
  void jitWritten(uint32_t a, uint32_t n);
  void poke(uint32_t a, uint8_t v); // the debugger edits a byte (a physical address)
  JitEntry &jitSlot(uint32_t key) { return jitE[(key ^ (key >> 14) ^ (key >> 20)) & (JIT_SLOTS - 1)]; }

  uint8_t idleSkip = 1;
  uint32_t portIn(uint32_t p, int sz);
  void portOut(uint32_t p, int sz, uint32_t v);
  bool hle(int n);

private:
  double ipf_ = 20000; // instructions per virtual video frame (70 Hz)
  double pitBase = 0, icountBase = 0; // PIT time = pitBase + (icount - icountBase) * pitPerInstr()
  double irq0Next = PIT_NEVER;        // PIT time of the next rising edge of channel 0
  uint8_t port61 = 0;
  uint8_t kbcCmd = 0;                 // a keyboard controller command waiting for its data byte (D1h: A20)
  uint8_t slaveImr = 0xff;
  uint8_t noIrq = 0;                  // set while the debugger executes the stepped instruction
  uint8_t waitActive = 0;             // INT 15h/86h is waiting
  double waitTarget = 0;
  uint32_t dacWriteIdx = 0, dacReadIdx = 0, dacPhase = 0, dacReadPhase = 0;
  uint16_t keyBuf[16]; uint32_t keyLen = 0;
  uint8_t scanQ[256]; uint32_t scanHead = 0, scanLen = 0;
  uint32_t lastScan = 0, keyShift = 0;
  uint8_t scanFull = 0; // the byte at port 60h hasn't been read (port 64h, bit 0)
  uint8_t untilOn = 0;
  uint32_t untilCs = 0, untilIp = 0, untilSp = 0;
  double audioRate = 0, audioStep = 0, audioPos = 0;
  // MPU-401 (UART mode only)
  uint8_t mpuIn[256]; uint32_t mpuHead = 0, mpuLen = 0;
  bool mpuUart = false;
  // console line editor (INT 21h/0Ah and reading CON): the line being typed, and a finished line not read yet
  uint8_t editBuf[256]; uint32_t editLen = 0; bool editing = false;
  uint8_t conLine[260]; uint32_t conLen = 0, conPos = 0;
  void mpuPush(uint8_t b) { if (mpuLen < 256) { mpuIn[(mpuHead + mpuLen) & 255] = b; mpuLen++; } }

  double pitPerInstr() const { return PIT_HZ / (ipf_ * 70); }
  double icountAt(double pitTime) const { return icountBase + (pitTime - pitBase) / pitPerInstr(); }
  void stop(const char *reason);
  // programs started with EXEC: the parent's registers and its INT 21h stack frame, restored when the program ends
  static constexpr int MAX_EXEC = 16;
  struct Exec { uint32_t r[8]; uint16_t s[6]; uint32_t ip, fl, psp; uint8_t frame[6]; };
  Exec execStack[MAX_EXEC];
  int execDepth = 0;
  uint16_t dosScan = 0; // 100h + a scan code: the second half of an extended key for INT 21h 01h/06h/07h/08h
  uint32_t dosKey(uint32_t key);
  // PSPs made with INT 21h/55h (not EXEC): ending one returns to its terminate address (PSP:0Ah) on the parent's stack
  struct Kid { uint16_t psp, parent, ss, sp; };
  Kid kids[8] = {};
  uint8_t kidCount = 0;
  uint32_t rd16(uint32_t a) const;
  template <typename F> bool eachBlock(F f);
  bool mergeFree();
  void splitBlock(uint32_t mcb, uint32_t paras);
  uint32_t memAlloc(uint32_t paras, uint32_t owner, uint32_t &largest, uint32_t &err);
  uint32_t blockMcb(uint32_t seg);
  uint32_t memFree(uint32_t seg);
  uint32_t memResize(uint32_t seg, uint32_t paras, uint32_t &max);
  void freeOwnedBy(uint32_t psp);
  bool int21Process(uint32_t ah, uint32_t al);
  // XMS: blocks of the pool (in KB from 110000h)
  static constexpr int XMS_HANDLES = 64;
  struct XmsBlock { uint32_t start, size; uint8_t lock, used; };
  XmsBlock xmsH[XMS_HANDLES];
  // the HMA (FFFF:0010-FFFF:FFFF, XMS 01h/02h) and upper memory blocks (XMS 10h-12h) in C800h-DFFFh
  static constexpr uint32_t UMB_START = 0xc800, UMB_END = 0xe000, UMB_MAX = 16;
  struct Umb { uint32_t seg, paras; };
  Umb umbs[UMB_MAX];
  uint32_t umbCount = 0;
  uint8_t hmaUsed = 0;
  int32_t umbFind(uint32_t paras, int skip, uint32_t &largest) const;
  // EMS: 16 KB pages after the XMS pool; each has an owner (handle, 0xffff = free) and a logical page number
  static constexpr int EMS_HANDLES = 255;
  static constexpr uint32_t EMS_MAX_PAGES = (MEM_TOTAL - 0x110000) / 16384;
  struct EmsHandle { uint8_t used; uint8_t name[8]; };
  EmsHandle emsH[EMS_HANDLES];
  uint16_t emsOwner[EMS_MAX_PAGES], emsIndex[EMS_MAX_PAGES];
  int32_t emsCur[4], emsSave[4]; // the pages mapped into the frame (-1 = none), and 47h's saved copy
  bool emsSaved = false;
  void extInit();
  uint32_t xmsFreeKb(uint32_t &largest) const;
  int32_t xmsFind(uint32_t kb, int skip) const;
  void xmsCall();
  int32_t emsPage(uint32_t h, uint32_t l) const;
  uint32_t emsAddr(int32_t page) const;
  void emsMap(int phys, int32_t page);
  void emsFlush();
  void emsReload();
  uint32_t emsFreePages() const;
  uint32_t emsCount(uint32_t h) const;
  uint32_t emsResize(uint32_t h, uint32_t count);
  bool int67();
  bool int15Ext(uint32_t ah);
  bool int2f();
  void mouseInit();
  void mouseReset();
  void mouseDims(int32_t &w, int32_t &h) const;
  void mouseClamp();
  void mouseEvent(uint32_t bits);
  void mouseFar(int n);
  bool mouseReady() const;
  double mouseHold = 0; // the tick (nextTick) a mouse event waits for, or 0
  bool mouseDeliver();
  bool int33();
  void clearText();
  void putChar(uint32_t ch);
  void setMode(uint32_t m);
  /* text output: the geometry comes from the BIOS data area (columns 44Ah, rows - 1 484h, scan lines per char 485h) */
  uint32_t cols() const { return mem[0x44a]; }
  uint32_t rows() const { return mem[0x484] + 1u; }
  uint32_t charHeight() const { return mem[0x485]; }
  /** Byte `i` of the table an interrupt vector points to (segment:offset arithmetic, so the offset wraps at 64 KB). */
  uint8_t vecByte(uint32_t vec, uint32_t i) const {
    const uint32_t seg = mem[vec * 4 + 2] | (mem[vec * 4 + 3] << 8), off = mem[vec * 4] | (mem[vec * 4 + 1] << 8);
    return mem[((seg << 4) + ((off + i) & 0xffff)) & 0xfffff];
  }
  void setVector(uint32_t vec, uint32_t seg, uint32_t off) { wr16(vec * 4, off); wr16(vec * 4 + 2, seg); }
  void setTextRows(uint32_t height);
  void loadFont(uint32_t block, const uint8_t *src, uint32_t height, uint32_t first, uint32_t count);
  void drawGlyph(uint32_t ch, uint32_t col, uint32_t row, uint32_t color);
  uint32_t readGlyph(uint32_t col, uint32_t row);
  void scrollWindow(bool up, int lines, uint32_t fill, int top, int left, int bottom, int right);
  void int10Font(uint32_t al);
  void int10State(uint32_t es, uint32_t di);
  void vgaChain4(bool on);
  void syncVgaMap() { cpu.vgaPlanar = vga.planarWindow(cpu.vgaLo, cpu.vgaLen) ? 1 : 0; }
  void latchStart();
  bool irqNow() const;
  uint32_t startLatched = 0;   // CRTC start address as of the last vertical retrace (page flips take effect then)
  double latchFrame = -1;      // the virtual frame whose retrace latched it
  bool events();
  void jitLoop(double limit);
  bool canWake() const;
  void idleUntil(double limit);
  // idle skipping (skipIdle)
  double idleNext = 0, idleGap = 0;   // instruction count of the next try, and how far the one after it is if it fails
  double watchUntil = 0;              // what the watched round read stays the same until this instruction count
  bool watchPhase = false;            // it read the display enable bit, which changes every 16 instructions
  static constexpr uint32_t WATCH_MAX = 64;
  uint32_t watchAddr[WATCH_MAX], watchN = 0; // the bytes it wrote
  uint8_t watchVal[WATCH_MAX];
  void watchPort(uint32_t p);
  bool watchCall(int n) const;
  void watchWrite(uint32_t a, uint32_t n);
  void skipIdle(double limit);
  bool int10(uint32_t ah, uint32_t al);
  void int10Palette(uint32_t al);
  bool int1a(uint32_t ah);
  bool int21(uint32_t ah, uint32_t al);
  void dosChar(uint32_t c);
  bool stdinGet(uint8_t &c); // from the redirected input; false at its end
  bool redirectedInput() const { return stdinFile || stdinRedirected; }
  int lineEdit(uint32_t max);
  bool deviceIo(uint32_t ah, int dev);
  bool bufferedInput();
  uint32_t keyPop();
  uint32_t scanPop() { uint32_t v = scanQ[scanHead]; scanHead = (scanHead + 1) & 255; scanLen--; return v; }
  void wr16(uint32_t a, uint32_t v) { mem[a] = uint8_t(v); mem[a + 1] = uint8_t(v >> 8); }
};

// memory: the text and CGA screen, mode 13h's pixels; the video BIOS ROM with its fonts (INT 10h AX=1130h)
constexpr uint32_t TEXT_BASE = 0xb8000;
constexpr uint32_t VGA_BASE = 0xa0000;
constexpr uint32_t VBIOS_SEG = 0xc000;
constexpr uint32_t F16_OFF = 0x0100, F14_OFF = 0x1100, F8_OFF = 0x1f00, F8HI_OFF = 0x2300, ALT_OFF = 0x2700;

void defaultPalette(uint8_t *p);
void egaPalette(uint8_t *p);

} // namespace pa
