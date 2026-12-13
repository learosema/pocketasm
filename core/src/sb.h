// sb.h - Sound Blaster 2.0 DSP (version 2.01) at base 220h: reset, read/write data, status, 8-bit DMA playback
// (single-cycle, auto-init, high-speed), direct DAC, speaker on/off, silence blocks, MIDI (38h, UART 34h/35h).
//
// DMA bytes are read from memory at the time each sample plays (advance()), and before a block-end IRQ is raised,
// so double-buffering programs can refill the half that just finished. Played samples are recorded with their PIT
// time and rendered by the mixer.
#pragma once
#include <cstdint>

namespace pa {

class Machine;
class Dma;
class Pic;

class SbDsp {
public:
  static constexpr uint32_t BASE = 0x220;
  static constexpr int IRQ = 7, DMA = 1;

  void attach(Machine *m, Dma *d, Pic *p, const uint8_t *memory) { machine = m; dma = d; pic = p; mem = memory; }
  void reset(double t);
  uint32_t read(uint32_t port, double t);
  void write(uint32_t port, uint32_t v, double t);
  /** Plays (consumes) the DMA samples due by PIT time t; raises the IRQ at block ends. */
  void advance(double t);
  /** PIT time of the next block end (or a huge value). */
  double nextEvent() const;
  /** Adds n samples at PIT times t0, t0 + step, ... to out. Returns false if they are all silent. */
  bool render(float *out, int n, double t0, double step, double outRate);
  void sync(double t);
  /** A byte from MIDI in, for the DSP's MIDI read commands. */
  void midiIn(uint8_t b);

private:
  enum Dma8 { NONE, PLAY, SILENCE, RECORD };
  struct Ev { double t; uint8_t level; uint8_t speaker; };
  static constexpr int RING = 16384;

  Machine *machine = nullptr;
  Dma *dma = nullptr;
  Pic *pic = nullptr;
  const uint8_t *mem = nullptr;

  // command interface
  uint8_t out[64]; int outHead = 0, outLen = 0; uint8_t lastOut = 0xaa;
  uint8_t cmd = 0, args[4]; int argNeed = 0, argHave = 0;
  bool resetting = false, uart = false;
  uint8_t testReg = 0;
  uint8_t midiQ[64]; int midiHead = 0, midiLen = 0;

  // playback
  bool speaker = false;
  uint8_t level = 0x80;     // current DAC level
  uint32_t timeConstant = 0xa6, blockSize = 0x7ff;
  Dma8 mode = NONE;
  bool autoInit = false, exitAuto = false, paused = false;
  uint32_t blockLen = 0, consumed = 0;
  double blockStart = 0, pauseStart = 0;

  // recorded output
  Ev ring[RING]; int head = 0, len = 0;
  float lp = 0;

  double rate() const { return 1e6 / (256 - timeConstant); }
  double samplePeriod() const;
  void push(uint8_t b) { if (outLen < 64) { out[(outHead + outLen) % 64] = b; outLen++; } }
  void record(double t, uint8_t lvl);
  void command(double t);
  void startDma(double t, Dma8 m, uint32_t len, bool autoinit);
};

} // namespace pa
