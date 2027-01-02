// machine.cpp - a tiny DOS-like PC: memory, VGA (text mode + mode 13h + DAC), keyboard, PIT, PIC, PC speaker,
// BIOS/DOS services
#include "machine.h"
#include "util.h"
#include "font_data.h"
#include <cstring>

// The host's local date and time: year, month (1-12), day, weekday (0 = Sunday), hours, minutes, seconds, milliseconds.
extern "C" __attribute__((import_module("env"), import_name("host_time"))) void host_time(int32_t *out);
// DOS file, directory and handle functions (INT 21h), implemented by the host (js/core/dosfs.js). The host reads and
// writes the registers and memory directly. Returns 1 = done, 0 = unsupported function, 0x100 + n = do the I/O on
// device n (0 stdin, 1 stdout, 2 stderr, 3 aux, 4 prn) here, Machine::HOST_WAIT = nothing done yet, call it again.
extern "C" __attribute__((import_module("env"), import_name("host_dos"))) int32_t host_dos(int32_t ah);
// the JIT (js/core/jit/): compile the code at cs:ip (returns a function table index, 0 if it can't); code made from
// bytes in [lin, lin + len) is invalid now (the host drops those functions and clears their jitCode bits)
extern "C" __attribute__((import_module("env"), import_name("host_jit"))) int32_t host_jit(uint32_t cs, uint32_t ip);
extern "C" __attribute__((import_module("env"), import_name("host_jit_smc"))) void host_jit_smc(uint32_t lin, uint32_t len);

namespace pa {

namespace {
constexpr double NEVER = 1e300;

// video BIOS ROM at C000: the VGA fonts (INT 10h AX=1130h returns pointers into it)
constexpr uint32_t VBIOS_NAME = 0x001e; // " IBM VGA" (programs look for "IBM" or "VGA" in the ROM)
constexpr uint32_t VBIOS_STATIC = 0x0080; // INT 10h AH=1Bh: the static functionality table
// an IBM VGA's static functionality table: modes 00h-07h, 0Dh-13h; 200/350/400 scan lines; 8 font blocks, 2 active;
// the BIOS functions (palette, fonts, DCC, state save) as a real VGA BIOS reports them
const uint8_t VBIOS_STATIC_TABLE[16] = {0xff, 0xe0, 0x0f, 0, 0, 0, 0, 0x07, 0x08, 0x02, 0xff, 0x0e, 0, 0, 0x3f, 0};
constexpr uint32_t F8LO_SYS = 0xfa6e; // F000:FA6E, the system BIOS's 8x8 font (characters 0-127)

// BIOS INT 8 handler (IRQ 0), real code at F000:E000 so that programs can chain to it:
// increments the tick counter at 0040:006C (midnight rollover sets 0040:0070), calls INT 1Ch, sends the EOI.
constexpr uint32_t INT8_OFF = 0xe000;
const uint8_t INT8_CODE[] = {
  0x50, 0x1e, 0x31, 0xc0, 0x8e, 0xd8, 0x83, 0x06, 0x6c, 0x04, 0x01, 0x83, 0x16, 0x6e, 0x04, 0x00,
  0x83, 0x3e, 0x6e, 0x04, 0x18, 0x72, 0x19, 0x81, 0x3e, 0x6c, 0x04, 0xb0, 0x00, 0x72, 0x11, 0xc7,
  0x06, 0x6c, 0x04, 0x00, 0x00, 0xc7, 0x06, 0x6e, 0x04, 0x00, 0x00, 0xc6, 0x06, 0x70, 0x04, 0x01,
  0xcd, 0x1c, 0xfa, 0xb0, 0x20, 0xe6, 0x20, 0x1f, 0x58, 0xcf,
};

inline uint8_t bcd(int v) { return uint8_t(((v / 10) << 4) | (v % 10)); }
} // namespace

/** The default VGA palette (6-bit components), generated algorithmically. */
void defaultPalette(uint8_t *p) {
  std::memset(p, 0, 768); // entries 248-255 are black
  auto set = [&](int i, int r, int g, int b) { p[i * 3] = uint8_t(r); p[i * 3 + 1] = uint8_t(g); p[i * 3 + 2] = uint8_t(b); };
  static const uint8_t ega[16][3] = {{0, 0, 0}, {0, 0, 42}, {0, 42, 0}, {0, 42, 42}, {42, 0, 0}, {42, 0, 42}, {42, 21, 0}, {42, 42, 42},
    {21, 21, 21}, {21, 21, 63}, {21, 63, 21}, {21, 63, 63}, {63, 21, 21}, {63, 21, 63}, {63, 63, 21}, {63, 63, 63}};
  for (int i = 0; i < 16; i++) set(i, ega[i][0], ega[i][1], ega[i][2]);
  static const uint8_t grey[16] = {0, 5, 8, 11, 14, 17, 20, 24, 28, 32, 36, 40, 45, 50, 56, 63};
  for (int i = 0; i < 16; i++) set(16 + i, grey[i], grey[i], grey[i]);
  static const uint8_t levels[9][5] = {{0, 16, 31, 47, 63}, {31, 39, 47, 55, 63}, {45, 49, 54, 58, 63}, {0, 7, 14, 21, 28}, {14, 17, 21, 24, 28},
    {20, 22, 24, 26, 28}, {0, 4, 8, 12, 16}, {8, 10, 12, 14, 16}, {11, 12, 13, 15, 16}};
  for (int g = 0; g < 9; g++) {
    const uint8_t *lv = levels[g];
    int mn = lv[0], mx = lv[4];
    for (int i = 0; i < 24; i++) {
      int seg = i / 4, j = i % 4, r, gg, b;
      switch (seg) {
        case 0: r = lv[j]; gg = mn; b = mx; break;
        case 1: r = mx; gg = mn; b = lv[4 - j]; break;
        case 2: r = mx; gg = lv[j]; b = mn; break;
        case 3: r = lv[4 - j]; gg = mx; b = mn; break;
        case 4: r = mn; gg = mx; b = lv[j]; break;
        default: r = mn; gg = lv[4 - j]; b = mx;
      }
      set(32 + g * 24 + i, r, gg, b);
    }
  }
}

/**
 * The 16-colour modes' DAC: the VGA BIOS loads entries 0-63 with the EGA's 64 colours (index bits: 5 r, 4 g, 3 b at a
 * third, 2 R, 1 G, 0 B at two thirds), so the attribute controller's palette (0-5, 14h, 7, 38h-3Fh) gives the 16 colours.
 */
void egaPalette(uint8_t *p) {
  for (int i = 0; i < 64; i++) {
    const int r = ((i >> 2) & 1) * 42 + ((i >> 5) & 1) * 21, g = ((i >> 1) & 1) * 42 + ((i >> 4) & 1) * 21, b = (i & 1) * 42 + ((i >> 3) & 1) * 21;
    p[i * 3] = uint8_t(r); p[i * 3 + 1] = uint8_t(g); p[i * 3 + 2] = uint8_t(b);
  }
}

Machine::Machine() {
  cpu.mem = mem;
  cpu.bus = this;
  cpu.codeMap = jitCode;
  cpu.vga = &vga;
  sb.attach(this, &dma, &pic, mem);
  std::memset(bpMap, 0, sizeof bpMap);
  reset();
}

/** Instructions per virtual video frame. The PIT keeps its phase, so a pending timer tick rescales at once. */
void Machine::setIpf(double v) {
  pitBase = pitNow();
  icountBase = cpu.icount;
  ipf_ = v;
  nextTick = irq0Next >= PIT_NEVER ? NEVER : __builtin_ceil(icountAt(irq0Next) + 1e-6);
  nextEvent = cpu.icount;
}

void Machine::reset() {
  std::memset(mem, 0, sizeof mem);
  cpu.reset();
  // interrupt vector table: every vector points to its stub in the BIOS segment, which holds an IRET
  for (uint32_t n = 0; n < 256; n++) {
    mem[n * 4] = uint8_t(BIOS_BASE + n); mem[n * 4 + 1] = uint8_t((BIOS_BASE + n) >> 8);
    mem[n * 4 + 2] = uint8_t(BIOS_SEG); mem[n * 4 + 3] = uint8_t(BIOS_SEG >> 8);
    mem[(uint32_t(BIOS_SEG) << 4) + BIOS_BASE + n] = 0xcf;
  }
  // INT 8 runs real code
  std::memcpy(mem + (uint32_t(BIOS_SEG) << 4) + INT8_OFF, INT8_CODE, sizeof INT8_CODE);
  wr16(8 * 4, INT8_OFF);
  // BIOS data area
  wr16(0x410, 0x0023);  // equipment: 80x25 colour, a maths coprocessor, no floppies
  wr16(0x413, 640);     // conventional memory in KiB
  mem[0x449] = 3;       // video mode
  wr16(0x44a, 80);      // columns
  wr16(0x44c, 4000);    // bytes per page
  wr16(0x463, 0x3d4);   // CRTC port
  mem[0x484] = 24;      // rows - 1
  mem[0x485] = 16;      // scan lines per character
  // video BIOS ROM with the fonts; INT 1Fh -> characters 128-255 (8x8), INT 43h -> the graphics font
  mem[0xc0000] = 0x55; mem[0xc0001] = 0xaa; mem[0xc0002] = 0x40; // the option ROM signature, 32 KB
  mem[0xc0003] = 0xcb; // its init entry: RETF
  std::memcpy(mem + (VBIOS_SEG << 4) + VBIOS_NAME, " IBM VGA", 8);
  std::memcpy(mem + (VBIOS_SEG << 4) + VBIOS_STATIC, VBIOS_STATIC_TABLE, sizeof VBIOS_STATIC_TABLE);
  mem[0x487] = 0x60;    // EGA/VGA: 256 KB video memory, the BIOS emulates the cursor
  mem[0x488] = 0x09;    // EGA switches: colour display, 80x25 enhanced
  mem[0x489] = 0x11;    // VGA: active, 400 scan lines in text modes
  mem[0x48a] = 0x0b;    // display combination code table index
  std::memcpy(mem + (VBIOS_SEG << 4) + F16_OFF, FONT_8X16, sizeof FONT_8X16);
  std::memcpy(mem + (VBIOS_SEG << 4) + F14_OFF, FONT_8X14, sizeof FONT_8X14);
  std::memcpy(mem + (VBIOS_SEG << 4) + F8_OFF, FONT_8X8, sizeof FONT_8X8);
  std::memcpy(mem + (uint32_t(BIOS_SEG) << 4) + F8LO_SYS, FONT_8X8, 1024);
  setVector(0x1f, VBIOS_SEG, F8HI_OFF);
  setVector(0x43, VBIOS_SEG, F8_OFF);
  vga.reset();
  vesaInit();
  cpu.vgaPlanar = 0;
  startLatched = 0; latchFrame = -1;
  loadFont(0, FONT_8X16, 16, 0, 256);

  exited = 0;
  exitCode = 0;
  stopReason[0] = 0;
  mode = 3;
  cursorX = 0; cursorY = 0; textAttr = 7;
  defaultPalette(pal);
  egaPalette(pal); // text mode
  dacWriteIdx = 0; dacReadIdx = 0; dacPhase = 0; dacReadPhase = 0; pelMask = 0xff;
  keyLen = 0;
  scanHead = 0; scanLen = 0;
  lastScan = 0;
  scanFull = 0;
  keyShift = 0;
  outLen = 0;
  clearText();
  skipBreakpointOnce = 0;
  paletteVersion = 0;
  untilOn = 0;
  noIrq = 0;
  waitActive = 0;

  jitFlush();
  pitBase = 0; icountBase = 0;
  pic.reset();
  slaveImr = 0xff;
  pit.reset();
  pit.changed0 = pit.changed2 = false;
  port61 = 0;
  irq0Next = pit.ch[0].nextRise(0);
  nextTick = icountAt(irq0Next);
  nextEvent = 0;
  idleNext = idleGap = 0;
  speaker.reset(0, port61, pit.ch[2]);
  dma.reset();
  sb.reset(0);
  opl.reset();
  synth.reset();
  mpuHead = mpuLen = 0; mpuUart = false;
  stdinPos = 0;
  editLen = 0; editing = false; conLen = conPos = 0;
  midiOutLen = 0;
  audioPos = 0;
  dosInit();
  extInit();
  mouseInit();
}

/** Load an assembled program. org 0x100 -> .COM (a DOS program), 0x7C00 -> boot sector style, anything else: raw at 1000:org. rawSeg: another segment for the last two */
bool Machine::load(const uint8_t *bytes, uint32_t len, uint32_t org, int32_t rawSeg) {
  reset();
  if (org == 0x100) return startProgram(bytes, len, false, 0, nullptr, false) == 0;
  uint32_t seg = rawSeg >= 0 ? uint32_t(rawSeg) : org == 0x7c00 ? 0 : 0x1000;
  uint32_t base = (seg << 4) + org;
  if (base + len > 0x9ffff) return false;
  std::memcpy(mem + base, bytes, len);
  for (int i = 0; i < 6; i++) cpu.s[i] = uint16_t(seg);
  cpu.ip = org;
  cpu.r[4] = org == 0x7c00 ? 0x7c00 : 0xfffe;
  cpu.fl = 0x202;
  loadBase = base;
  loadSeg = seg;
  return true;
}

/**
 * Load an .exe (MZ) file like DOS: the PSP in the first free memory (01A2:0000), the image right after it (01B2:0000), the relocations
 * get the image's segment added, CS:IP and SS:SP from the header, DS = ES = the PSP.
 */
bool Machine::loadExe(const uint8_t *b, uint32_t len) {
  if (len < 0x1c || !((b[0] == 'M' && b[1] == 'Z') || (b[0] == 'Z' && b[1] == 'M'))) return false; // (ZM: very old linkers)
  reset();
  return startProgram(b, len, true, 0, nullptr, false) == 0;
}

/* ------------------------------------------------------------ keyboard, timer, interrupts */

/** What the BIOS puts into its buffer for a key: with Ctrl, Alt or Shift held, some keys have other codes (Ctrl+C: 2E03h). */
static uint32_t biosKey(uint32_t sc, uint32_t ascii, uint32_t shifts) {
  const bool shift = shifts & 3, ctrl = shifts & 4, alt = shifts & 8;
  const uint32_t plain = (sc << 8) | (ascii & 0xff);
  if (sc >= 0x3b && sc <= 0x44) return (alt ? sc + 0x2d : ctrl ? sc + 0x23 : shift ? sc + 0x19 : sc) << 8; // F1-F10
  if (sc == 0x57 || sc == 0x58) return (sc + (alt ? 0x34 : ctrl ? 0x32 : shift ? 0x30 : 0x2e)) << 8;       // F11, F12
  if (sc == 0x0f && shift) return 0x0f00;
  if (alt) {
    if (ctrl) return plain; // (AltGr on some keyboards: the character counts)
    if ((sc >= 0x10 && sc <= 0x19) || (sc >= 0x1e && sc <= 0x26) || (sc >= 0x2c && sc <= 0x32)) return sc << 8; // letters
    if (sc >= 0x02 && sc <= 0x0d) return (sc + 0x76) << 8; // digits, - and =
    return plain;
  }
  if (!ctrl) return plain;
  const uint32_t up = ascii & 0xdf;
  if (sc && up >= 'A' && up <= 'Z' && ascii < 0x80) return (sc << 8) | (up & 0x1f);
  switch (sc) {
    case 0x0e: return 0x0e7f; // Backspace
    case 0x1c: return 0x1c0a; // Enter
    case 0x47: return 0x7700; case 0x49: return 0x8400; case 0x4b: return 0x7300; // Home, Page up, left
    case 0x4d: return 0x7400; case 0x4f: return 0x7500; case 0x51: return 0x7600; // right, End, Page down
  }
  return plain;
}

void Machine::key(uint32_t sc, uint32_t ascii, bool down) {
  if (sc) {
    if (scanLen < 256) { scanQ[(scanHead + scanLen) & 255] = uint8_t(down ? sc : sc | 0x80); scanLen++; }
    nextEvent = 0;
  }
  // Shift, Ctrl and Alt: the BIOS keeps their state (INT 16h AH=02h, 0040:0017) and doesn't buffer them as keys
  const uint32_t bit = sc == 0x36 ? 0x01 : sc == 0x2a ? 0x02 : sc == 0x1d ? 0x04 : sc == 0x38 ? 0x08 : 0;
  if (bit) {
    keyShift = down ? (keyShift | bit) : (keyShift & ~bit);
    mem[0x417] = uint8_t((mem[0x417] & 0xf0) | keyShift);
    return;
  }
  if (!down) return;
  if (keyLen == 15) { std::memmove(keyBuf, keyBuf + 1, 14 * sizeof keyBuf[0]); keyLen = 14; }
  keyBuf[keyLen++] = uint16_t(biosKey(sc, ascii, keyShift));
}

uint32_t Machine::keyPop() {
  uint32_t k = keyBuf[0];
  std::memmove(keyBuf, keyBuf + 1, (keyLen - 1) * sizeof keyBuf[0]);
  keyLen--;
  return k;
}

/**
 * Hardware events: timer edges and keyboard bytes raise IRQs at the PIC; the highest pending IRQ is delivered when
 * the CPU accepts interrupts. Returns true if an interrupt was delivered.
 */
bool Machine::events() {
  const double now = pitNow();
  if (pit.changed0) { pit.changed0 = false; irq0Next = pit.ch[0].nextRise(now); }
  if (now >= irq0Next) { pic.raise(0); irq0Next = pit.ch[0].nextRise(now); }
  const double sbNext = sb.nextEvent();
  if (now >= sbNext) sb.advance(now);
  if (scanLen && !pic.inService(1)) {
    // The byte appears at port 60h and raises IRQ 1, which the PIC holds while interrupts are off (CLI). A program that
    // polls the port with them off gets the next byte once it has read this one.
    const bool masked = pic.masked(1), pending = pic.irr & 2;
    if (masked || !pending || (!(cpu.fl & IF) && !scanFull)) {
      lastScan = scanPop();
      scanFull = 1;
      if (!masked) pic.raise(1);
    }
  }
  bool delivered = false;
  if ((cpu.fl & IF) && !noIrq && !cpu.shadow) {
    const int irq = pic.pending();
    if (irq >= 0) {
      const int vec = pic.acknowledge(irq);
      cpu.halted = 0;
      cpu.ipStart = cpu.ip; cpu.spStart = cpu.r[4]; cpu.spIc = cpu.icount; // (between instructions: a fault while delivering goes back here)
      cpu.intr(vec);
      if (cpu.exc) cpu.deliverException();
      delivered = true;
    }
    if (!delivered) delivered = mouseDeliver(); // a mouse event for the program's handler
  }
  // the instruction at which the next edge is due (rounded up, so that the PIT time has really reached it then)
  nextTick = irq0Next >= PIT_NEVER ? NEVER : __builtin_ceil(icountAt(irq0Next) + 1e-6);
  // at least every EVENT_SLICE instructions (host input resets nextEvent, port writes set irqWindow: nothing waits for
  // this; a longer slice lets compiled code run longer between calls)
  double soon = cpu.icount + EVENT_SLICE;
  if (waitActive && waitTarget < soon) soon = waitTarget; // (INT 15h/86h: retried when its time is up)
  const double sbAt = sb.nextEvent();
  if (sbAt < 1e299) { const double i = __builtin_ceil(icountAt(sbAt) + 1e-6); if (i < soon) soon = i; }
  nextEvent = nextTick < soon ? nextTick : soon;
  if (nextEvent <= cpu.icount) nextEvent = cpu.icount + 1; // always make progress
  return delivered;
}

/** After sti/popf/iret: could events() deliver something now? (Everything else it does is scheduled by nextEvent.) */
bool Machine::irqNow() const {
  return (cpu.fl & IF) && !noIrq && !cpu.shadow && (pic.pending() >= 0 || mouseReady() || scanLen);
}

/** Can a halted (or waiting) CPU be woken by an interrupt? */
bool Machine::canWake() const { return (cpu.fl & IF) && ((pic.imr & 3) != 3 || pic.pending() >= 0); }

/** Let virtual time pass without executing instructions (hlt, or a BIOS service waiting for input). */
void Machine::idleUntil(double limit) {
  double t = nextEvent < limit ? nextEvent : limit;
  if (t <= cpu.icount) t = cpu.icount + 1;
  idled += t - cpu.icount;
  cpu.icount = t;
}

/* ------------------------------------------------------------ ports */

uint32_t Machine::portIn(uint32_t p, int sz) {
  if (sz == 2) return portIn(p, 1) | (portIn(p + 1, 1) << 8);
  if (sz == 4) return portIn(p, 2) | (portIn(p + 2, 2) << 16);
  if (__builtin_expect(cpu.watch, 0)) watchPort(p);
  switch (p) {
    case 0x20: case 0x21: return pic.read(p);
    case 0xa0: return 0;
    case 0xa1: return slaveImr;
    case 0x40: case 0x41: case 0x42: case 0x43: return pit.read(p, pitNow());
    case 0x60: scanFull = 0; return lastScan;
    case 0x61: {
      // bit 4 toggles with every DRAM refresh (~15 µs; programs use it for short delays), bit 5 = timer 2 output
      const double now = pitNow();
      return (port61 & 0x0f) | ((uint64_t(now / 18) & 1) ? 0x10 : 0) | (pit.ch[2].out(now) ? 0x20 : 0);
    }
    case 0x64: return 0x1c | (scanLen || scanFull ? 1 : 0);
    case 0x92: return cpu.a20 ? 2 : 0; // system control port A: bit 1 = A20
    case 0x00: case 0x01: case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08:
      sb.advance(pitNow()); return dma.read(p);
    case 0x81: case 0x82: case 0x83: case 0x87: return dma.ch[Dma::pageChannel(p)].page;
    case 0x388: case 0x228: return opl.status(pitNow());
    case 0x389: case 0x229: return 0xff;
    case 0x22a: case 0x22c: case 0x22e: return sb.read(p, pitNow());
    case 0x330: { if (!mpuLen) return 0xfe; const uint8_t b = mpuIn[mpuHead]; mpuHead = (mpuHead + 1) & 255; mpuLen--; return b; }
    case 0x331: return 0x3f | (mpuLen ? 0 : 0x80); // bit 6 = 0: ready for data/commands; bit 7 = 0: data to read
    case 0x3c6: return pelMask;
    case 0x3c7: return 0;
    case 0x3c8: return dacWriteIdx;
    case 0x3c9: {
      uint32_t v = pal[dacReadIdx * 3 + dacReadPhase];
      if (++dacReadPhase == 3) { dacReadPhase = 0; dacReadIdx = (dacReadIdx + 1) & 0xff; }
      return v;
    }
    case 0x3c0: return vga.attrIdx;
    case 0x3c1: return vga.attr[vga.attrIdx & 0x1f];
    case 0x3c4: return vga.seqIdx;
    case 0x3c5: return vga.seq[vga.seqIdx & 7];
    case 0x3cc: return vga.misc;
    case 0x3ce: return vga.gcIdx;
    case 0x3cf: return vga.gc[vga.gcIdx & 15];
    case 0x3d4: return vga.crtcIdx;
    case 0x3d5: return vga.crtc[vga.crtcIdx & 0x1f];
    case 0x3da: {
      vga.attrFlip = false; // reading the input status register resets the attribute controller's index/data flip-flop
      // vertical retrace is active during the last 10% of each virtual video frame
      const double f = frameNow();
      uint32_t vr = f - __builtin_floor(f) > 0.9 ? 8 : 0;
      uint32_t dd = (vr || ((uint64_t(cpu.icount) >> 4) & 1)) ? 1 : 0;
      return vr | dd;
    }
    default: return 0xff;
  }
}

void Machine::portOut(uint32_t p, int sz, uint32_t v) {
  if (sz == 2) { portOut(p, 1, v & 0xff); portOut(p + 1, 1, (v >> 8) & 0xff); return; }
  if (sz == 4) { portOut(p, 2, v & 0xffff); portOut(p + 2, 2, v >> 16); return; }
  v &= 0xff;
  cpu.spoil();
  switch (p) {
    case 0x20: case 0x21: pic.write(p, v); cpu.irqWindow = 2; break;
    case 0xa1: slaveImr = uint8_t(v); break;
    case 0x40: case 0x41: case 0x42: case 0x43: {
      const double now = pitNow();
      pit.write(p, v, now);
      if (pit.changed2) { pit.changed2 = false; speaker.change(now, port61, pit.ch[2]); }
      if (pit.changed0) cpu.irqWindow = 2; // events() reschedules IRQ 0
      break;
    }
    case 0x92: cpu.setA20(v & 2); break;
    case 0x64: // keyboard controller commands: D1h (write the output port: bit 1 = A20, next byte at 60h), DDh/DFh (A20 off/on)
      if (v == 0xd1) kbcCmd = 0xd1;
      else if (v == 0xdd || v == 0xdf) cpu.setA20(v == 0xdf);
      break;
    case 0x60: if (kbcCmd == 0xd1) { cpu.setA20(v & 2); kbcCmd = 0; } break;
    case 0x61: {
      const double now = pitNow();
      port61 = uint8_t(v & 0x0f);
      pit.setGate2(v & 1, now);
      pit.changed2 = false;
      speaker.change(now, port61, pit.ch[2]);
      break;
    }
    case 0x00: case 0x01: case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07:
    case 0x08: case 0x09: case 0x0a: case 0x0b: case 0x0c: case 0x0d: case 0x0e: case 0x0f:
      sb.advance(pitNow()); dma.write(p, v); cpu.irqWindow = 2; break;
    case 0x81: case 0x82: case 0x83: case 0x87: dma.ch[Dma::pageChannel(p)].page = uint8_t(v); break;
    case 0x388: case 0x228: opl.writeIndex(uint8_t(v)); break;
    case 0x389: case 0x229: opl.writeData(pitNow(), uint8_t(v)); break;
    case 0x226: case 0x22c: sb.write(p, v, pitNow()); break;
    case 0x330: midiOut(pitNow(), uint8_t(v)); break;
    case 0x331: // MPU-401 command: only reset (FFh) and UART mode (3Fh) matter; every command is acknowledged with FEh
      if (mpuUart && v != 0xff) break;
      if (v == 0xff) { const bool wasUart = mpuUart; mpuUart = false; mpuHead = mpuLen = 0; if (!wasUart) mpuPush(0xfe); }
      else { if (v == 0x3f) mpuUart = true; mpuPush(0xfe); }
      break;
    case 0x3c0:
      if (!vga.attrFlip) vga.attrIdx = uint8_t(v & 0x3f);
      else { vga.attr[vga.attrIdx & 0x1f] = uint8_t(v); }
      vga.attrFlip = !vga.attrFlip;
      break;
    case 0x3c2: vga.misc = uint8_t(v); break;
    case 0x3c4: vga.seqIdx = uint8_t(v & 7); break;
    case 0x3c5: {
      const bool was = vga.chain4();
      vga.seq[vga.seqIdx & 7] = uint8_t(v);
      if ((vga.seqIdx & 7) == 3) fontVersion++;
      if (vga.chain4() != was) vgaChain4(vga.chain4());
      syncVgaMap();
      break;
    }
    case 0x3ce: vga.gcIdx = uint8_t(v & 15); break;
    case 0x3cf: vga.gc[vga.gcIdx & 15] = uint8_t(v); syncVgaMap(); break;
    case 0x3d4: vga.crtcIdx = uint8_t(v & 0x1f); break;
    case 0x3d5: {
      const uint32_t i = vga.crtcIdx & 0x1f;
      if ((vga.crtc[0x11] & 0x80) && i <= 7) { if (i == 7) vga.crtc[7] = uint8_t((vga.crtc[7] & ~0x10) | (v & 0x10)); break; } // write protect
      if (i == 0x0c || i == 0x0d) latchStart(); // the old start address still applies to frames that began before
      vga.crtc[i] = uint8_t(v);
      break;
    }
    case 0x3c6: pelMask = v; break;
    case 0x3c7: dacReadIdx = v; dacReadPhase = 0; break;
    case 0x3c8: dacWriteIdx = v; dacPhase = 0; break;
    case 0x3c9:
      pal[dacWriteIdx * 3 + dacPhase] = uint8_t(v & dacMask());
      paletteVersion++;
      if (++dacPhase == 3) { dacPhase = 0; dacWriteIdx = (dacWriteIdx + 1) & 0xff; }
      break;
    default: break;
  }
}

/* ------------------------------------------------------------ BIOS / DOS services (host side) */

void Machine::stop(const char *reason) {
  exited = 1;
  Str(stopReason, sizeof stopReason).add(reason);
}

/** Handles a software interrupt whose vector still points to the default stub. Returns false to block. */
bool Machine::hle(int n) {
  if (__builtin_expect(cpu.watch, 0) && !watchCall(n)) cpu.watch = 2;
  uint32_t *r = cpu.r;
  uint32_t ah = (r[0] >> 8) & 0xff, al = r[0] & 0xff;
  // default handlers of the hardware interrupts (keyboard, unexpected IRQs): acknowledge at the PIC
  const int irq = n - pic.base;
  if (irq >= 0 && irq < 8 && pic.inService(irq)) pic.eoi(irq);
  switch (n) {
    case 0: stop("Divide error (INT 0)"); return true;
    case 3: return true;
    case 0x10: return int10(ah, al);
    case 0x16: {
      if (ah == 0 || ah == 0x10) {
        if (!keyLen) { cpu.waiting = 1; return false; }
        cpu.setReg(0, 2, keyPop());
      } else if (ah == 1 || ah == 0x11) {
        if (keyLen) { cpu.setReg(0, 2, keyBuf[0]); cpu.setStackedFlags(ZF, 0); } else cpu.setStackedFlags(ZF, ZF);
      } else if (ah == 2) cpu.setReg(0, 1, keyShift);
      return true;
    }
    case 0x1a: return int1a(ah);
    case 0x20: endProgram(0, false, 0, "Program terminated (INT 20h)"); return true;
    case 0x27: endProgram(0, true, ((r[2] & 0xffff) + 15) >> 4, "Program stayed resident (INT 27h)"); return true;
    case 0x21: return int21(ah, al);
    case 0x2f: return int2f();
    case 0x33: return int33();
    case 0x67: return int67();
    case 0x15:
      if (int15Ext(ah)) return true;
      if (ah == 0x86) { // wait CX:DX microseconds (in virtual time; interrupts keep running)
        if (!waitActive) {
          const double us = double(((r[1] & 0xffff) << 16) | (r[2] & 0xffff));
          waitActive = 1;
          waitTarget = cpu.icount + us * ipf_ * 70 / 1e6;
        }
        if (cpu.icount < waitTarget) { cpu.waiting = 2; return false; } // 2 = timed wait, not a key
        waitActive = 0;
        cpu.setStackedFlags(CF, 0);
        return true;
      }
      cpu.setStackedFlags(CF, CF); return true;
    case 0x11: cpu.setReg(0, 2, 0x0023); return true; // (bit 1: a maths coprocessor)
    case 0x12: cpu.setReg(0, 2, 640); return true;
    default: return true;
  }
}

bool Machine::int1a(uint32_t ah) {
  switch (ah) {
    case 0x00: { // read the tick counter, AL = midnight flag (cleared)
      const uint32_t t = ticks();
      cpu.setReg(1, 2, t >> 16); cpu.setReg(2, 2, t & 0xffff);
      cpu.setReg(0, 1, mem[0x470]); mem[0x470] = 0;
      break;
    }
    case 0x01: wr16(0x46c, cpu.r[2]); wr16(0x46e, cpu.r[1]); mem[0x470] = 0; break;
    case 0x02: { // RTC time (BCD)
      int32_t t[8]; host_time(t);
      cpu.setReg(1, 2, (bcd(t[4]) << 8) | bcd(t[5])); cpu.setReg(2, 2, bcd(t[6]) << 8);
      cpu.setStackedFlags(CF, 0);
      break;
    }
    case 0x04: { // RTC date (BCD)
      int32_t t[8]; host_time(t);
      cpu.setReg(1, 2, (bcd(t[0] / 100) << 8) | bcd(t[0] % 100)); cpu.setReg(2, 2, (bcd(t[1]) << 8) | bcd(t[2]));
      cpu.setStackedFlags(CF, 0);
      break;
    }
    default: break;
  }
  return true;
}

bool Machine::int10(uint32_t ah, uint32_t al) {
  uint32_t *r = cpu.r;
  switch (ah) {
    case 0x00: setMode(al); break;
    case 0x02: cursorY = (r[2] >> 8) & 0xff; cursorX = r[2] & 0xff; break;
    case 0x01: vga.crtc[0x0a] = uint8_t((r[1] >> 8) & 0x3f); vga.crtc[0x0b] = uint8_t(r[1] & 0x1f); break; // cursor shape (CH bit 5: off)
    case 0x03: cpu.setReg(2, 2, (cursorY << 8) | cursorX); cpu.setReg(1, 2, (uint32_t(vga.crtc[0x0a]) << 8) | vga.crtc[0x0b]); break;
    case 0x06: case 0x07: // scroll window: AL lines (0 = clear), BH fill attribute/colour, CH/CL top left, DH/DL bottom right
      scrollWindow(ah == 6, int(al), (r[3] >> 8) & 0xff, int((r[1] >> 8) & 0xff), int(r[1] & 0xff), int((r[2] >> 8) & 0xff), int(r[2] & 0xff));
      break;
    case 0x05: { // select the active page (text modes): the CRTC start address and 0040:004E/0062
      const uint32_t page = al & 7, start = page * rd16(0x44c);
      if (videoKind() != V_TEXT || start >= 0x8000) break;
      mem[0x462] = uint8_t(page); wr16(0x44e, start);
      vga.crtc[0x0c] = uint8_t((start >> 9) & 0xff); vga.crtc[0x0d] = uint8_t((start >> 1) & 0xff); // in words
      latchStart();
      break;
    }
    case 0x08: // read character (and attribute) at the cursor
      if (videoKind() != V_TEXT) cpu.setReg(0, 2, readGlyph(cursorX, cursorY));
      else { const uint32_t o = textBase() + (cursorY * cols() + cursorX) * 2; if (o + 1 < MEM_SIZE) cpu.setReg(0, 2, (mem[o + 1] << 8) | mem[o]); }
      break;
    case 0x09: case 0x0a: { // write character CX times (09h: attribute BL; graphics modes: both colour BL, bit 7 XOR). The cursor doesn't move.
      const uint32_t cnt = r[1] & 0xffff, nc = cols(), nr = rows(), base = textBase();
      const bool gfx = videoKind() != V_TEXT;
      for (uint32_t i = 0; i < cnt; i++) {
        const uint32_t x = cursorX + i, col = x % nc, row = cursorY + x / nc;
        if (row >= nr) break;
        if (gfx) { drawGlyph(al, col, row, r[3] & 0xff); continue; }
        const uint32_t o = base + (row * nc + col) * 2;
        mem[o] = uint8_t(al); if (ah == 9) mem[o + 1] = uint8_t(r[3]);
      }
      break;
    }
    case 0x0b: { // CGA palette: BH=0 background/border colour BL (bit 4: bright foregrounds), BH=1 palette BL (0: green/red/brown, 1: cyan/magenta/white)
      const uint32_t bh = (r[3] >> 8) & 0xff, bl = r[3] & 0xff;
      uint8_t sel = mem[0x466];
      if (bh == 0) sel = uint8_t((sel & 0xe0) | (bl & 0x1f));
      else if (bh == 1) sel = uint8_t((sel & 0xdf) | ((bl & 1) << 5));
      else break;
      mem[0x466] = sel;
      // IRGB -> the attribute palette's colour: the 200-line graphics modes use the CGA colours (bit 4 = bright), text the EGA's
      const uint8_t egaBg = uint8_t((sel & 7) | ((sel & 8) ? (videoKind() == V_TEXT ? 0x38 : 0x10) : 0));
      if (videoKind() == V_CGA4) {
        vga.attr[0] = egaBg;
        const uint8_t bright = (sel & 0x10) ? 0x10 : 0;
        for (uint32_t i = 1; i < 4; i++) vga.attr[i] = uint8_t(((sel & 0x20) ? 1 : 0) + 2 * i | bright);
      } else if (videoKind() == V_TEXT) vga.attr[0x11] = egaBg; // the border
      else if (videoKind() == V_PLANAR && bh == 0) vga.attr[0] = egaBg;
      paletteVersion++;
      break;
    }
    case 0x0c: // put pixel: AL = colour (bit 7: XOR, not in mode 13h), CX = x, DX = y
      putPixel(r[1] & 0xffff, r[2] & 0xffff, al);
      break;
    case 0x0d: // read pixel
      cpu.setReg(0, 1, getPixel(r[1] & 0xffff, r[2] & 0xffff));
      break;
    case 0x0e: // teletype; in graphics modes BL is the colour
      if (videoKind() != V_TEXT) { const uint32_t save = textAttr; textAttr = r[3] & 0xff; putChar(al); textAttr = save; }
      else putChar(al);
      break;
    case 0x0f: cpu.setReg(0, 2, (cols() << 8) | mode); cpu.setReg(3, 1, mem[0x462]); break;
    case 0x12: { // alternate select: BL=10h EGA information; 30h-36h settings (accepted: AL=12h)
      const uint32_t bl = r[3] & 0xff;
      if (bl == 0x10) { cpu.setReg(3, 2, 0x0003); cpu.setReg(1, 2, 0x0009); } // BH=0 colour, BL=3 256 KB; CL = switches
      else if (bl >= 0x30 && bl <= 0x36) cpu.setReg(0, 1, 0x12);
      break;
    }
    case 0x1a: // display combination code: AL=00h read (BL = active 08h: VGA with a colour display, BH = none), 01h set
      if (al <= 1) { cpu.setReg(0, 1, 0x1a); if (al == 0) cpu.setReg(3, 2, 0x0008); }
      break;
    case 0x4f: int10Vbe(al); break; // VESA BIOS extensions
    case 0x1b: // functionality and state information: BX=0, a 64-byte table at ES:DI
      if ((r[3] & 0xffff) == 0) { int10State(cpu.s[ES], r[7] & 0xffff); cpu.setReg(0, 1, 0x1b); }
      break;
    case 0x10: int10Palette(al); break;
    case 0x11: int10Font(al); break;
    case 0x13: { // write string: AL=mode, BL=attr, CX=len, DH/DL=row/col, ES:BP=string
      uint32_t len = r[1] & 0xffff;
      uint32_t saveX = cursorX, saveY = cursorY;
      cursorY = (r[2] >> 8) & 0xff; cursorX = r[2] & 0xff;
      uint32_t p = r[5] & 0xffff;
      for (uint32_t i = 0; i < len; i++) {
        uint32_t ch = cpu.rb(ES, p++);
        if (al & 2) textAttr = cpu.rb(ES, p++); else textAttr = r[3] & 0xff;
        putChar(ch);
      }
      textAttr = 7;
      if (!(al & 1)) { cursorX = saveX; cursorY = saveY; }
      break;
    }
    default: break;
  }
  return true;
}

/** INT 10h AH=1Bh: the state table (64 bytes) at es:di, as an IBM VGA BIOS fills it. */
void Machine::int10State(uint32_t es, uint32_t di) {
  const uint32_t a = ((es << 4) + di) & 0xfffff;
  if (a + 64 > MEM_SIZE) return;
  uint8_t *t = mem + a;
  std::memset(t, 0, 64);
  t[0] = uint8_t(VBIOS_STATIC); t[1] = 0; t[2] = uint8_t(VBIOS_SEG); t[3] = uint8_t(VBIOS_SEG >> 8);
  t[4] = mem[0x449];                                       // mode
  t[5] = mem[0x44a]; t[6] = mem[0x44b];                    // columns
  t[7] = mem[0x44c]; t[8] = mem[0x44d];                    // page size
  t[9] = mem[0x44e]; t[10] = mem[0x44f];                   // page start
  t[11] = uint8_t(cursorX); t[12] = uint8_t(cursorY);      // cursor of page 0 (pages 1-7 stay 0)
  t[0x1b] = vga.crtc[0x0b]; t[0x1c] = vga.crtc[0x0a];      // cursor end, start
  t[0x1d] = mem[0x462];                                    // active page
  t[0x1e] = mem[0x463]; t[0x1f] = mem[0x464];              // CRTC port
  t[0x20] = mem[0x465]; t[0x21] = mem[0x466];              // 3x8h, 3x9h
  t[0x22] = uint8_t(rows());
  t[0x23] = uint8_t(charHeight());
  t[0x25] = 0x08;                                          // active display: VGA, colour
  const uint32_t kind = videoKind();
  const uint32_t colours = kind == V_256 || kind == V_VESA ? 256 : kind == V_CGA4 ? 4 : kind == V_CGA2 ? 2 : mode == 0x11 ? 2 : 16;
  t[0x27] = uint8_t(colours); t[0x28] = uint8_t(colours >> 8);
  t[0x29] = uint8_t(kind == V_TEXT ? 0x8000 / rd16(0x44c) : kind == V_PLANAR ? 0x10000 / rd16(0x44c) : 1); // pages
  const uint32_t lines = kind == V_TEXT ? 400 : gfxHeight();
  t[0x2a] = uint8_t(lines == 200 ? 0 : lines == 350 ? 1 : lines == 400 ? 2 : 3); // scan lines
  const uint32_t sel = vga.seq[3];                         // character map select: B (attribute bit 3 = 0), A
  t[0x2b] = uint8_t((sel & 3) | ((sel >> 2) & 4));         // primary font block
  t[0x2c] = uint8_t(((sel >> 2) & 3) | ((sel >> 3) & 4));  // secondary
  t[0x2d] = 0x21;                                          // all modes on all displays, blinking
  t[0x31] = 0x03;                                          // 256 KB video memory
}

/** INT 10h AH=11h: character generator (fonts). */
void Machine::int10Font(uint32_t al) {
  uint32_t *r = cpu.r;
  const uint32_t bl = r[3] & 0xff, bh = (r[3] >> 8) & 0xff;
  const uint32_t es = cpu.s[ES], bp = r[5] & 0xffff;
  auto gfxRows = [&](uint32_t height) { // AL=21h..24h: BL = rows (0: DL, 1: 14, 2: 25, 3: 43)
    static const uint8_t ROWS[4] = {0, 14, 25, 43};
    uint32_t nr = bl == 0 ? (r[2] & 0xff) : bl < 4 ? ROWS[bl] : 25;
    if (nr < 1) nr = 1;
    mem[0x485] = uint8_t(height); mem[0x484] = uint8_t(nr - 1);
    if (cursorY >= nr) cursorY = nr - 1;
  };
  switch (al) {
    case 0x00: case 0x10: { // user font: ES:BP table, CX glyphs from DX, BH bytes per glyph, BL block (10h: and activate)
      const uint32_t h = bh ? bh : 16, cnt = r[1] & 0xffff, first = r[2] & 0xffff;
      const uint32_t src = ((es << 4) + bp) & 0xfffff;
      if (h > 32 || src + cnt * h > MEM_SIZE) break;
      loadFont(bl, mem + src, h, first, cnt);
      if (al == 0x10) setTextRows(h);
      break;
    }
    case 0x01: case 0x11: loadFont(bl, FONT_8X14, 14, 0, 256); if (al == 0x11) setTextRows(14); break;
    case 0x02: case 0x12: loadFont(bl, FONT_8X8, 8, 0, 256); if (al == 0x12) setTextRows(8); break;
    case 0x04: case 0x14: loadFont(bl, FONT_8X16, 16, 0, 256); if (al == 0x14) setTextRows(16); break;
    case 0x03: vga.seq[3] = uint8_t(bl); fontVersion++; break;
    case 0x20: setVector(0x1f, es, bp); break;
    case 0x21: setVector(0x43, es, bp); gfxRows(r[1] & 0xff); break;
    case 0x22: setVector(0x43, VBIOS_SEG, F14_OFF); gfxRows(14); break;
    case 0x23: setVector(0x43, VBIOS_SEG, F8_OFF); gfxRows(8); break;
    case 0x24: setVector(0x43, VBIOS_SEG, F16_OFF); gfxRows(16); break;
    case 0x30: { // font information: BH selects the pointer returned in ES:BP; CX = scan lines per char, DL = rows - 1
      uint32_t seg = VBIOS_SEG, off = 0;
      switch (bh) {
        case 0: seg = mem[0x1f * 4 + 2] | (mem[0x1f * 4 + 3] << 8); off = mem[0x1f * 4] | (mem[0x1f * 4 + 1] << 8); break;
        case 1: seg = mem[0x43 * 4 + 2] | (mem[0x43 * 4 + 3] << 8); off = mem[0x43 * 4] | (mem[0x43 * 4 + 1] << 8); break;
        case 2: off = F14_OFF; break;
        case 3: off = F8_OFF; break;
        case 4: off = F8HI_OFF; break;
        case 6: off = F16_OFF; break;
        default: off = ALT_OFF; break; // 9-dot alternate tables: empty (the renderer duplicates column 8 itself)
      }
      cpu.s[ES] = uint16_t(seg); cpu.setReg(5, 2, off);
      cpu.setReg(1, 2, charHeight()); cpu.setReg(2, 1, rows() - 1);
      break;
    }
    default: break;
  }
}

void Machine::int10Palette(uint32_t al) {
  uint32_t *r = cpu.r;
  uint8_t *a = vga.attr;
  const uint32_t bl = r[3] & 0xff, bh = (r[3] >> 8) & 0xff;
  switch (al) {
    // the attribute controller: palette registers 0-15 (colour -> DAC entry), the border, blinking, colour pages
    case 0x00: if (bl < 16) { a[bl] = uint8_t(bh & 0x3f); paletteVersion++; } break;
    case 0x01: a[0x11] = uint8_t(bh); paletteVersion++; break;
    case 0x02: { uint32_t p = r[2] & 0xffff; for (int i = 0; i < 17; i++) a[i < 16 ? i : 0x11] = cpu.rb(ES, p++); paletteVersion++; break; }
    case 0x03: a[0x10] = uint8_t(bl & 1 ? a[0x10] | 8 : a[0x10] & ~8); paletteVersion++; break; // BL=1 blinking, 0 bright backgrounds
    case 0x07: if (bl < 16) cpu.setReg(7, 1, a[bl]); break; // BH
    case 0x08: cpu.setReg(7, 1, a[0x11]); break;
    case 0x09: { uint32_t p = r[2] & 0xffff; for (int i = 0; i < 17; i++) cpu.wb(ES, p++, a[i < 16 ? i : 0x11]); break; }
    case 0x13: // BL=0: BH = paging mode (1: 16 pages of 16 DAC entries), BL=1: BH = the colour page
      if (bl == 0) a[0x10] = uint8_t(bh & 1 ? a[0x10] | 0x80 : a[0x10] & ~0x80);
      else if (bl == 1) a[0x14] = uint8_t(a[0x10] & 0x80 ? bh & 15 : (bh & 3) << 2);
      paletteVersion++;
      break;
    case 0x1a: cpu.setReg(3, 1, (a[0x10] >> 7) & 1); cpu.setReg(7, 1, a[0x10] & 0x80 ? a[0x14] & 15 : (a[0x14] >> 2) & 3); break;
    case 0x10: { uint32_t i = r[3] & 0xff; pal[i * 3] = (r[2] >> 8) & dacMask(); pal[i * 3 + 1] = (r[1] >> 8) & dacMask(); pal[i * 3 + 2] = r[1] & dacMask(); paletteVersion++; break; }
    case 0x12: { // set block: BX=first, CX=count, ES:DX=table of RGB triplets
      uint32_t p = r[2] & 0xffff;
      uint32_t first = r[3] & 0xffff, cnt = r[1] & 0xffff;
      for (uint32_t k = 0; k < cnt && first + k < 256; k++) for (int c = 0; c < 3; c++) pal[(first + k) * 3 + c] = cpu.rb(ES, p++) & dacMask();
      paletteVersion++;
      break;
    }
    case 0x15: { uint32_t i = r[3] & 0xff; cpu.setReg(6, 1, pal[i * 3]); cpu.setReg(5, 1, pal[i * 3 + 1]); cpu.setReg(1, 1, pal[i * 3 + 2]); break; }
    case 0x17: {
      uint32_t p = r[2] & 0xffff;
      uint32_t first = r[3] & 0xffff, cnt = r[1] & 0xffff;
      for (uint32_t k = 0; k < cnt && first + k < 256; k++) for (int c = 0; c < 3; c++) cpu.wb(ES, p++, pal[(first + k) * 3 + c]);
      break;
    }
    default: break;
  }
}

bool Machine::int21(uint32_t ah, uint32_t al) {
  uint32_t *r = cpu.r;
  if (int21Process(ah, al)) return true;
  // a redirected input on a disk has to be read before a function takes from it
  if (stdinFile && (ah == 0x01 || (ah >= 0x06 && ah <= 0x08) || ah == 0x0a || ah == 0x0b || ah == 0x0c) &&
      host_dos(EV_STDIN_READY) == HOST_WAIT) { cpu.waiting = 3; return false; }
  switch (ah) {
    case 0x01: case 0x07: case 0x08: { // character input (from stdin: redirected or the keyboard)
      uint32_t k;
      if (redirectedInput()) { uint8_t c; k = stdinGet(c) ? c : 0x1a; }
      else if (dosScan) { k = dosScan & 0xff; dosScan = 0; } // the second half of an extended key
      else {
        if (!keyLen) { cpu.waiting = 1; return false; }
        k = dosKey(keyPop());
      }
      cpu.setReg(0, 1, k);
      if (ah == 1) stdoutChar(k);
      break;
    }
    case 0x02: stdoutChar(r[2] & 0xff); break;
    case 0x06: {
      uint32_t dl = r[2] & 0xff;
      if (dl == 0xff) {
        uint8_t c;
        if (!redirectedInput() && dosScan) { cpu.setReg(0, 1, dosScan & 0xff); dosScan = 0; cpu.setStackedFlags(ZF, 0); }
        else if (redirectedInput() ? stdinGet(c) : keyLen > 0) { cpu.setReg(0, 1, redirectedInput() ? c : dosKey(keyPop())); cpu.setStackedFlags(ZF, 0); }
        else { cpu.setReg(0, 1, 0); cpu.setStackedFlags(ZF, ZF); }
      } else stdoutChar(dl);
      break;
    }
    case 0x09: { uint32_t p = r[2] & 0xffff; for (int i = 0; i < 65536; i++) { uint32_t c = cpu.rb(DS, p++); if (c == 0x24) break; stdoutChar(c); } break; }
    case 0x0a: return bufferedInput();
    case 0x0b: cpu.setReg(0, 1, (stdinFile ? host_dos(EV_STDIN_READY) : stdinRedirected ? stdinPos < stdinLen : keyLen > 0) ? 0xff : 0); break;
    case 0x0c: // flush the keyboard buffer, then run input function AL
      if (!redirectedInput()) keyLen = 0;
      if (al == 0x01 || al == 0x06 || al == 0x07 || al == 0x08 || al == 0x0a) { cpu.setReg(0, 2, (al << 8) | (r[2] & 0xff)); return int21(al, r[2] & 0xff); }
      cpu.setReg(0, 1, 0);
      break;
    case 0x25: { uint32_t a = al * 4; mem[a] = r[2] & 0xff; mem[a + 1] = (r[2] >> 8) & 0xff; mem[a + 2] = cpu.s[DS] & 0xff; mem[a + 3] = cpu.s[DS] >> 8; break; }
    case 0x35: { uint32_t a = al * 4; cpu.setReg(3, 2, mem[a] | (mem[a + 1] << 8)); cpu.s[ES] = uint16_t(mem[a + 2] | (mem[a + 3] << 8)); break; }
    case 0x2c: { int32_t t[8]; host_time(t); cpu.setReg(1, 2, uint32_t((t[4] << 8) | t[5])); cpu.setReg(2, 2, uint32_t((t[6] << 8) | (t[7] / 10))); break; }
    case 0x2a: { int32_t t[8]; host_time(t); cpu.setReg(1, 2, uint32_t(t[0])); cpu.setReg(2, 2, uint32_t((t[1] << 8) | t[2])); cpu.setReg(0, 1, uint32_t(t[3])); break; }
    case 0x30: cpu.setReg(0, 2, 0x0005); cpu.setReg(3, 2, 0); cpu.setReg(1, 2, 0); break; // DOS 5.0
    default: {
      const int32_t res = host_dos(int32_t(ah));
      if (res == HOST_WAIT) { cpu.waiting = 3; return false; } // (the folder behind the drive is being read)
      if (res >= 0x100) return deviceIo(ah, res - 0x100);
      // unsupported: CF and AX = 1; the long file name functions (71xxh) answer AX = 7100h like DOS without LFN support
      // (programs test for that and fall back to the short-name functions)
      if (res == 0) { cpu.setStackedFlags(CF, CF); cpu.setReg(0, 2, ah == 0x71 ? 0x7100 : 1); }
      break;
    }
  }
  return true;
}

/**
 * Line editing for console input: typed characters are echoed, Backspace removes one, Enter ends the line.
 * Returns the line's length when Enter was pressed, or -1 while the line is still being typed (the caller blocks).
 */
int Machine::lineEdit(uint32_t max) {
  if (!editing) { editing = true; editLen = 0; }
  while (keyLen) {
    const uint32_t c = keyPop() & 0xff;
    if (c == 13) { editing = false; return int(editLen); }
    if (c == 8) { if (editLen) { editLen--; dosChar(8); dosChar(' '); dosChar(8); } continue; }
    if (c == 0 || c == 27) continue;
    if (editLen < max && editLen < sizeof editBuf) { editBuf[editLen++] = uint8_t(c); dosChar(c); }
  }
  cpu.waiting = 1;
  return -1;
}

/** INT 21h/0Ah: buffered input into DS:DX ([max][count][characters ... CR]). */
bool Machine::bufferedInput() {
  const uint32_t buf = cpu.r[2] & 0xffff;
  const uint32_t max = cpu.rb(DS, buf);
  if (!max) return true;
  uint32_t n = 0;
  if (redirectedInput()) {
    uint8_t c = 0;
    while (n < max - 1 && stdinGet(c) && c != 13) { if (c == 10) continue; cpu.wb(DS, buf + 2 + n++, c); }
    if (!stdinFile && c == 13 && stdinPos < stdinLen && stdinBuf[stdinPos] == 10) stdinPos++;
  } else {
    const int len = lineEdit(max - 1);
    if (len < 0) return false;
    for (int i = 0; i < len; i++) cpu.wb(DS, buf + 2 + i, editBuf[i]);
    n = uint32_t(len);
    dosChar(13);
  }
  cpu.wb(DS, buf + 1, n);
  cpu.wb(DS, buf + 2 + n, 13);
  return true;
}

/** INT 21h/3Fh (read) and 40h (write) on a character device: the console, or AUX/PRN (nothing there). */
/** A key for the DOS character functions: an extended key (arrows, F1 …: character 00h or E0h) reads as 00h, its scan
 * code comes with the next call (dosScan). */
uint32_t Machine::dosKey(uint32_t key) {
  const uint32_t ch = key & 0xff;
  if (ch == 0 || ch == 0xe0) { dosScan = 0x100 | ((key >> 8) & 0xff); return 0; }
  return ch;
}

bool Machine::deviceIo(uint32_t ah, int dev) {
  const uint32_t cnt = cpu.r[1] & 0xffff, buf = cpu.r[2] & 0xffff;
  if (ah == 0x40) {
    if (dev <= 2) for (uint32_t i = 0; i < cnt; i++) dosChar(cpu.rb(DS, buf + i));
    cpu.setReg(0, 2, cnt);
  } else if (ah == 0x3f) {
    uint32_t n = 0;
    if (dev <= 2) {
      if (stdinRedirected) {
        uint8_t c;
        while (n < cnt && stdinGet(c)) cpu.wb(DS, buf + n++, c);
      } else {
        if (conPos >= conLen) { // read a new line from the keyboard
          const int len = lineEdit(126);
          if (len < 0) return false;
          std::memcpy(conLine, editBuf, uint32_t(len));
          conLine[len] = 13; conLine[len + 1] = 10;
          conLen = uint32_t(len) + 2; conPos = 0;
          dosChar(13); dosChar(10);
        }
        while (n < cnt && conPos < conLen) cpu.wb(DS, buf + n++, conLine[conPos++]);
      }
    }
    cpu.setReg(0, 2, n);
  }
  cpu.setStackedFlags(CF, 0);
  return true;
}

bool Machine::stdinGet(uint8_t &c) {
  if (stdinFile) {
    const int32_t r = host_dos(EV_STDIN);
    if (r < 0 || r > 0xff) return false;
    c = uint8_t(r);
    return true;
  }
  if (stdinPos >= stdinLen) return false;
  c = stdinBuf[stdinPos++];
  return true;
}

/** A character for standard output: the screen, or where handle 1 points to (dosfs.js writes it). */
void Machine::stdoutChar(uint32_t c) {
  if (!stdoutRedirected || !host_dos(EV_STDOUT | int32_t(c & 0xff))) dosChar(c);
}

void Machine::dosChar(uint32_t c) {
  putChar(c);
  if (outLen < OUT_CAP) out[outLen++] = uint8_t(c);
}

/* ------------------------------------------------------------ MIDI and audio */

void Machine::midiOut(double t, uint8_t b) {
  switch (midiMode) {
    case MIDI_SYNTH: synth.write(t, b); break;
    case MIDI_EXTERNAL:
      if (midiOutLen < MIDI_OUT_CAP) { midiOutTime[midiOutLen] = t; midiOutByte[midiOutLen] = b; midiOutLen++; }
      break;
    default: break;
  }
}

void Machine::midiIn(uint8_t b) { mpuPush(b); sb.midiIn(b); }

void Machine::setAudioRate(double rate) {
  audioRate = rate;
  audioStep = rate > 0 ? PIT_HZ / rate : 0;
  opl.setLive(rate > 0);
  synth.setLive(rate > 0);
  syncAudio();
}

void Machine::syncAudio() {
  const double now = pitNow();
  sb.advance(now);
  speaker.sync(now);
  sb.sync(now);
  opl.render(audioBuf, 0, now, audioStep, 0);   // apply the register writes up to now, without sound
  synth.render(audioBuf, 0, now, audioStep, 0);
  audioPos = now;
}

/** Mixes all sound sources for the time since the last call into audioBuf. Returns the number of samples. */
int Machine::renderAudio(bool &silent) {
  silent = true;
  if (audioStep <= 0) return 0;
  const double now = pitNow();
  sb.advance(now);
  if (now <= audioPos) return 0;
  int n = int((now - audioPos) / audioStep);
  if (n > AUDIO_BUF) { audioPos = now - AUDIO_BUF * audioStep; n = AUDIO_BUF; } // fell behind: skip ahead
  if (n <= 0) return 0;
  std::memset(audioBuf, 0, sizeof(float) * n);
  speaker.render(audioBuf, n, audioPos, audioStep);
  sb.render(audioBuf, n, audioPos, audioStep, audioRate);
  // levels: the sources sit around -18 to -22 dBFS for typical programs, with headroom for many voices
  opl.render(audioBuf, n, audioPos, audioStep, 2.0f);
  synth.render(audioBuf, n, audioPos, audioStep, 3.0f);
  for (int i = 0; i < n; i++) {
    float x = audioBuf[i];
    if (x > 1e-4f || x < -1e-4f) silent = false;
    // soft limit against clipping when several sources play loudly
    if (x > 1) x = 1; else if (x < -1) x = -1;
    audioBuf[i] = x - x * x * x / 3 * 0.5f;
  }
  audioPos += n * audioStep;
  return n;
}

/* ------------------------------------------------------------ running */

/**
 * Executes up to `budget` instructions. After stopping in front of a breakpoint (or a step-over target), the next
 * run() executes that instruction instead of stopping at the same address again, so "continue" works directly.
 */
int Machine::run(double budget) {
  if (exited) return R_EXIT; // (the program is gone: nothing more runs)
  CPU &c = cpu;
  c.csLin = c.segBase(CS); // (the host or the tests may have written CS; inside the CPU loadSeg keeps it)
  const double limit = c.icount + budget;
  if (skipBreakpointOnce == 1) { skipBreakpointOnce = 2; skipBpAt = c.linIP(); }
  while (c.icount < limit) {
    if (c.icount >= nextEvent || c.irqWindow) {
      if (c.irqWindow == 1 && c.icount < nextEvent && !irqNow()) c.irqWindow = 0; // (nothing to deliver: no need for events())
      else { c.irqWindow = 0; events(); }
    }
    if (c.halted) {
      if (c.hasError) return R_ERROR;
      if (!canWake()) return R_HALT;
      idleUntil(limit); // hlt: nothing to do until the next interrupt
      continue;
    }
    if (untilOn && c.ip == untilIp && c.s[CS] == untilCs && c.sp() >= untilSp) { untilOn = 0; skipBreakpointOnce = 1; return R_UNTIL; }
    if (!bpCount) skipBreakpointOnce = 0;
    else {
      const uint32_t a = c.linIP();
      if (skipBreakpointOnce && a == skipBpAt) skipBreakpointOnce = 0;
      else if (a < 0x100000 && (bpMap[a >> 3] & (1 << (a & 7)))) { untilOn = 0; skipBreakpointOnce = 1; return R_BREAKPOINT; }
    }
    if (__builtin_expect(loopHead != NO_LOOP, 0) && loopStops()) return R_LOOP;
    bool ran = false;
    // (not while counting a loop's iterations or in a helper; waiting for a head is no reason to stop skipping)
    if (c.icount >= idleNext && idleSkip && !untilOn && !bpCount && !c.pgOn && !(c.fl & TF) && !loopLeft && !loopContain) {
      c.waiting = 0; // (from the last round of this loop)
      skipIdle(limit);
      if (!(c.exc | c.breakHit | c.waiting | exited)) continue;
      ran = true; // (an instruction it ran ended with something for the lines below)
    }
    if (ran) {}
    else if (__builtin_expect(c.fl & TF, 0)) c.traceStep(); // the trap flag: one instruction at a time, INT 1 after each
    else if (__builtin_expect(c.pgOn, 0)) { // paging: the same loop with stepPaged()
      c.stepPaged();
      if (!untilOn && !bpCount) while (c.icount < nextEvent && c.icount < limit && !(c.halted | c.waiting | c.breakHit | c.irqWindow | exited)) c.stepPaged();
    } else if (jitOn && c.realFast && !c.csD && !c.ssB && !untilOn && !bpCount) {
      jitLoop(limit);
    } else if (__builtin_expect(loopHead != NO_LOOP, 0)) {
      loopStep(); // (one at a time: interpreted, without the JIT)
    } else {
      c.step();
      if (!untilOn && !bpCount) {
        // fast path: nothing to check per instruction until the next hardware event, the budget's end,
        // or until something happened (hlt, waiting for input, fault, int3, exit, interrupts may have become deliverable)
        while (c.icount < nextEvent && c.icount < limit && !(c.halted | c.waiting | c.breakHit | c.irqWindow | exited)) c.step();
      }
    }
    if (__builtin_expect(c.exc, 0) && loopContain) return R_LOOP; // (a helper gives up: the handler is the program's)
    if (__builtin_expect(c.exc, 0)) c.deliverException(); // an exception: back to the instruction's start, into its handler
    if (exited) return R_EXIT;
    if (c.breakHit) {
      const bool start = c.breakHit == 2; // (a program starts: see startsAt)
      c.breakHit = 0;
      if (start) return R_START;
      if (stopOnInt3) return R_BREAKPOINT;
    }
    if (c.waiting) {
      // a BIOS/DOS service waits (for a key, or INT 15h/86h): like the real BIOS's sti/hlt loop, interrupts keep
      // running meanwhile; afterwards the service is retried
      c.fl |= IF;
      idleUntil(limit);
    }
  }
  if (c.hasError) return R_ERROR;
  return c.waiting ? R_WAIT : R_OK;
}

/* ------------------------------------------------------------ idle skipping */

/** A loop reads a port: how long does the value stay the same? */
void Machine::watchPort(uint32_t p) {
  switch (p) {
    case 0x3da: {
      if (vga.attrFlip) { cpu.watch = 2; return; } // (this read resets it: the next round is the same as this one)
      const double f = frameNow(), whole = __builtin_floor(f);
      const bool retrace = f - whole > 0.9;
      const double edge = icountAt((retrace ? whole + 1 : whole + 0.9) * PIT_HZ / 70) - 2; // (2: rounding)
      if (edge < watchUntil) watchUntil = edge;
      if (!retrace) watchPhase = true;
      return;
    }
    // these only change with a write or in events()
    case 0x20: case 0x21: case 0xa0: case 0xa1: case 0x60: case 0x64: case 0x92: case 0x331:
    case 0x3c0: case 0x3c1: case 0x3c4: case 0x3c5: case 0x3c6: case 0x3c7: case 0x3c8: case 0x3cc: case 0x3ce: case 0x3cf: case 0x3d4: case 0x3d5:
      return;
    default: cpu.watch = 2;
  }
}

/** Is the BIOS or DOS function called now one that only looks (for a key, the mouse, the time)? */
bool Machine::watchCall(int n) const {
  const uint32_t ax = cpu.r[0] & 0xffff, ah = ax >> 8;
  if (n >= pic.base && n < pic.base + 8) return false;
  switch (n) {
    case 0x16: return ah == 1 || ah == 0x11 || ah == 2;
    case 0x1a: return ah == 0 && !mem[0x470];
    case 0x21: return ah == 0x0b;
    case 0x33: return ax == 3 && mouse.installed;
    default: return false;
  }
}

void Machine::watchWrite(uint32_t a, uint32_t n) {
  for (; n; a++, n--) {
    uint32_t i = 0;
    while (i < watchN && watchAddr[i] != a) i++;
    if (i < watchN) continue;
    if (watchN == WATCH_MAX) { cpu.watch = 2; return; }
    watchAddr[watchN++] = a;
  }
}

/**
 * Programs that wait (for the retrace, the timer, a key) repeat a short loop. When a round ends with exactly the state it
 * started with (registers, flags, memory) and all it read stays the same for a while, the rounds until then do the same:
 * they're skipped, and the machine ends up in the state it would have had, at the same instruction count. This runs a
 * few rounds in the interpreter to find out. A failed try costs time, so each one doubles the distance to the next.
 */
void Machine::skipIdle(double limit) {
  static uint8_t ones[0x100000 / 8 + 4];
  if (!ones[0]) std::memset(ones, 0xff, sizeof ones);
  CPU &c = cpu;
  struct Regs {
    uint32_t r[8], base[6], limit[6], ip, fl; uint16_t s[6]; uint8_t cached, shadow, pad[2];
  } from, now;
  const auto save = [&](Regs &x) {
    std::memcpy(x.r, c.r, sizeof x.r); std::memcpy(x.base, c.base, sizeof x.base); std::memcpy(x.limit, c.limit, sizeof x.limit);
    std::memcpy(x.s, c.s, sizeof x.s); x.ip = c.ip; x.fl = c.fl; x.cached = c.cached; x.shadow = c.shadow; x.pad[0] = x.pad[1] = 0;
  };
  const double room = nextEvent < limit ? nextEvent : limit;
  double at = c.icount, lastTop = at;
  uint32_t tops = 0;    // rounds in all
  bool polls = false;   // one of them read the display enable bit: finding its phase takes up to 32 rounds and more
  uint32_t rounds = 0, keep = 1; // rounds since `from`; after `keep` of them the state to compare with is a newer one
  bool second = false;           // a round that writes is watched twice: both have to leave the same bytes
  uint32_t firstN = 0;
  const auto restart = [&] { save(from); at = c.icount; rounds = 0; second = false; watchN = 0; watchPhase = false; watchUntil = 1e300; };
  double skipped = 0;
  bool found = false;
  uint8_t *const map = c.codeMap;
  c.codeMap = ones;
  c.watch = 1;
  restart();
  while (c.icount < room) {
    c.step();
    if (__builtin_expect(loopHead != NO_LOOP, 0) && loopStops()) break; // (a loop's head or exit: run() stops there)
    if (c.watch != 1 || c.halted | c.waiting | c.breakHit | c.exc | exited || (c.fl & TF)) break; // (the trap flag: run() steps)
    if (c.irqWindow) {
      if (c.irqWindow != 1 || irqNow()) break;
      c.irqWindow = 0;
    }
    if (c.ip != from.ip || c.s[CS] != from.s[CS]) { if (c.icount - lastTop > 128) break; continue; } // (too long, or no loop)
    lastTop = c.icount;
    rounds++; tops++; polls |= watchPhase;
    save(now);
    const double len = c.icount - at;
    if (!std::memcmp(&from, &now, sizeof now) && (!watchPhase || !(uint64_t(len) & 31))) {
      bool same = !watchN || second;
      if (second) { same = watchN == firstN; for (uint32_t i = 0; same && i < watchN; i++) same = watchVal[i] == c.mem[watchAddr[i]]; }
      if (same) {
        // up to the next event; the ones that only come round regularly (events(), EVENT_SLICE) don't count when they'd find nothing
        double end = nextEvent;
        if (!scanLen && !mouse.pending && !waitActive && pic.pending() < 0) {
          const double sbAt = sb.nextEvent();
          end = nextTick;
          if (sbAt < 1e299) { const double i = __builtin_ceil(icountAt(sbAt) + 1e-6); if (i < end) end = i; }
        }
        if (limit < end) end = limit;
        if (watchUntil < end) end = watchUntil;
        const double n = __builtin_floor((end - c.icount) / len);
        if (n > 0) skipped = n * len;
        found = true;
        break;
      }
      if (second) break;
      second = true; firstN = watchN; rounds = 0; keep = 0xffffffffu; at = c.icount;
      for (uint32_t i = 0; i < watchN; i++) watchVal[i] = c.mem[watchAddr[i]];
      continue;
    }
    if (tops > 4 && !polls) break; // (it counts or copies something)
    if (rounds >= keep) { restart(); keep *= 2; }
  }
  c.watch = 0;
  c.codeMap = map;
  c.icount += skipped;
  idled += skipped;
  idleGap = found ? 0 : idleGap ? (idleGap < 65536 ? idleGap * 2 : idleGap) : EVENT_SLICE;
  idleNext = c.icount + idleGap;
}

/* ------------------------------------------------------------ the JIT */

void Machine::jitFlush() {
  for (auto &e : jitE) e = JitEntry{0xffffffffu, 0, 0, 0};
  if (cpu.codeLive) host_jit_smc(0, 0x100000);
  __builtin_memset(jitCode, 0, sizeof jitCode);
  cpu.codeLive = 0;
  jitSmcAddr = 0;
}

/** Drops the entry cs:ip if it calls `fn` (another region may own that slot by now). */
void Machine::jitDrop(uint32_t cs, uint32_t ip, int32_t fn) {
  JitEntry &e = jitSlot((cs << 16) | ip);
  if (e.key == ((cs << 16) | ip) && e.fn == fn) e = JitEntry{0xffffffffu, 0, 0, 0};
}

/**
 * The debugger edits a byte. Where the CPU reaches the VGA's planes at A0000h (16 colours, Mode X), all four planes get
 * it and the VGA's registers and latches stay; the plain memory under them too, which the memory view shows.
 */
void Machine::poke(uint32_t a, uint8_t v) {
  cpu.mem[a] = v;
  if (cpu.vgaPlanar && cpu.vgaLo == VGA_BASE && a - cpu.vgaLo < cpu.vgaLen) vga.poke(a - cpu.vgaLo, v);
  jitWritten(a, 1);
}

void Machine::jitWritten(uint32_t a, uint32_t n) {
  if (__builtin_expect(cpu.watch, 0)) watchWrite(a, n);
  if (!cpu.codeLive || a >= 0x100000) return;
  if (n > 0x100000 - a) n = 0x100000 - a;
  uint32_t b = a;
  const uint32_t end = a + n;
  for (; b < end && (b & 63); b++) if (jitCode[b >> 3] & (1u << (b & 7))) { host_jit_smc(a, n); return; }
  for (; b + 64 <= end; b += 64) { // (64 bytes of memory: 8 bytes of the map)
    uint64_t w; __builtin_memcpy(&w, jitCode + (b >> 3), 8);
    if (w) { host_jit_smc(a, n); return; }
  }
  for (; b < end; b++) if (jitCode[b >> 3] & (1u << (b & 7))) { host_jit_smc(a, n); return; }
}

/**
 * The fast path with the JIT: like the interpreter's (until the next event, the budget's end, or something happened),
 * but at branch targets (an instruction that moved IP more than 15 bytes forward or anywhere backward) the entry table
 * is looked up, hot entries get compiled, compiled ones are called.
 */
void Machine::jitLoop(double limit) {
  CPU &c = cpu;
  bool probe = true;
  for (;;) {
    if (__builtin_expect(loopHead != NO_LOOP, 0) && loopStops()) return;
    if (probe && !startPsp && !c.shadow && c.realFast && !c.csD && !c.ssB && c.s[CS] != BIOS_SEG) {
      const uint32_t key = (uint32_t(c.s[CS]) << 16) | c.ip;
      JitEntry &e = jitSlot(key);
      if (e.key == key) {
        if (e.fn > 0) {
          const double room = (nextEvent < limit ? nextEvent : limit) - c.icount;
          jitIc0 = c.icount;
          jitIrqReady = (!noIrq && (pic.pending() >= 0 || mouseReady() || scanLen)) ? 1 : 0;
          const int32_t n = reinterpret_cast<int32_t (*)(int32_t, int32_t, int32_t)>(uintptr_t(e.fn))(room > 1e6 ? 1000000 : int32_t(room), int32_t(e.pc), 0);
          if (n > 0) {
            c.icount += n; jitRuns++; jitInstr += n; jitStop = 0;
            if (__builtin_expect(jitSmcAddr != 0, 0)) { const uint32_t a = jitSmcAddr - 1; jitSmcAddr = 0; host_jit_smc(a, jitSmcLen); }
            if (c.irqWindow == 1 && !(c.fl & TF) && !irqNow()) c.irqWindow = 0; // (sti/iret/popf with nothing to deliver: go on; the trap flag: run() single-steps)
            if (!(c.icount < nextEvent && c.icount < limit && !(c.halted | c.waiting | c.breakHit | c.irqWindow | exited))) return;
            continue;
          }
        } else if (e.fn == 0 && ++e.count >= JIT_HOT) {
          e.fn = -1; // (while compiling, and for good if it can't)
          const int32_t f = host_jit(c.s[CS], c.ip);
          JitEntry &e2 = jitSlot(key); // (the host may have dropped entries meanwhile)
          if (f > 0) { e2 = JitEntry{key, f, 0, 0}; c.codeLive = 1; }
          continue;
        }
      } else if (e.fn <= 0 || e.pc > 0) e = JitEntry{key, 0, 1, 0}; // (regions' entries stay until their code is written or flushed)
    }
    if (__builtin_expect(loopHead != NO_LOOP, 0)) loopStep(); else c.step();
    probe = c.ip - c.ipStart > 15u;
    if (!(c.icount < nextEvent && c.icount < limit && !(c.halted | c.waiting | c.breakHit | c.irqWindow | exited))) return;
  }
}

/**
 * Executes exactly one instruction (a `rep` string instruction counts as one). Hardware interrupts that arrive
 * meanwhile run invisibly to completion first (like a debugger stepping with interrupts enabled), so a step never
 * lands in the BIOS timer handler. A halted CPU waits for the next interrupt.
 */
int Machine::stepOne() {
  if (exited) return R_EXIT;
  const double isrBudget = ipf_ > 100000 ? ipf_ : 100000;
  const bool wasHalted = cpu.halted;
  bool woke = false;
  for (int guard = 0; guard < 16; guard++) {
    const uint32_t cs0 = cpu.s[CS], ip0 = cpu.ip, sp0 = cpu.sp();
    if (cpu.halted && !cpu.hasError && canWake() && cpu.icount < nextTick && nextTick < NEVER && pic.pending() < 0) cpu.icount = nextTick;
    if (!events()) break;
    setUntil(cs0, ip0, sp0);
    const int r = run(isrBudget);
    if (r == R_UNTIL) { woke = true; continue; }
    if (r == R_OK || r == R_WAIT) return R_RUNNING; // a long handler: keep running until it returns (run() stops with R_UNTIL)
    return r;                                       // breakpoint in the handler, exit, error
  }
  if (wasHalted && woke) { skipBreakpointOnce = 1; return R_OK; } // the step was: wait for the interrupt (hlt)
  skipBreakpointOnce = 1;
  noIrq = 1;
  const int r = run(1);
  noIrq = 0;
  return r;
}

/**
 * Step over calls and interrupts. Executes the current instruction; if it entered a subroutine, arms an
 * `until` condition that run() honours (returns R_UNTIL when control is back at `nextAddr`).
 */
int Machine::stepOver(uint32_t nextAddr) {
  uint32_t startSp = cpu.sp(), startCs = cpu.s[CS];
  int res = stepOne();
  if (res != R_OK) return res;
  if (cpu.sp() >= startSp || (cpu.s[CS] == startCs && cpu.ip == nextAddr)) return R_OK;
  setUntil(startCs, nextAddr, startSp);
  return R_RUNNING;
}

} // namespace pa
