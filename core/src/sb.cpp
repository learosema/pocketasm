// sb.cpp - Sound Blaster 2.0 DSP
#include "sb.h"
#include "dma.h"
#include "machine.h"
#include "pic.h"
#include "pit.h"
#include <cmath>

namespace pa {

namespace {
int argCount(uint8_t c) {
  switch (c) {
    case 0x10: case 0x38: case 0x40: case 0xe0: case 0xe4: return 1;
    case 0x14: case 0x16: case 0x17: case 0x24: case 0x48: case 0x74: case 0x75: case 0x76: case 0x77: case 0x80: return 2;
    default: return 0;
  }
}
} // namespace

double SbDsp::samplePeriod() const { return PIT_HZ / rate(); }

void SbDsp::reset(double t) {
  outHead = outLen = 0; lastOut = 0xaa;
  argNeed = argHave = 0;
  resetting = false; uart = false;
  speaker = false;
  level = 0x80;
  mode = NONE; autoInit = exitAuto = paused = false;
  blockLen = consumed = 0;
  head = 0; len = 1;
  ring[0] = Ev{t, 0x80, 0};
  lp = 0;
}

void SbDsp::record(double t, uint8_t lvl) {
  level = lvl;
  if (len == RING) { head = (head + 1) % RING; len--; }
  ring[(head + len) % RING] = Ev{t, lvl, uint8_t(speaker)};
  len++;
}

void SbDsp::midiIn(uint8_t b) { if (midiLen < 64) { midiQ[(midiHead + midiLen) % 64] = b; midiLen++; } }

void SbDsp::startDma(double t, Dma8 m, uint32_t n, bool autoinit) {
  advance(t);
  mode = m;
  autoInit = autoinit;
  exitAuto = false;
  paused = false;
  blockLen = n;
  consumed = 0;
  blockStart = t;
  machine->cpu.irqWindow = 1; // events() picks up the new block end
}

double SbDsp::nextEvent() const {
  if (mode == NONE || paused) return 1e300;
  return blockStart + (blockLen ? blockLen - 1 : 0) * samplePeriod();
}

void SbDsp::advance(double t) {
  for (int guard = 0; guard < 64 && mode != NONE && !paused && t >= blockStart; guard++) {
    const double per = samplePeriod();
    double due = std::floor((t - blockStart) / per) + 1; // samples i with blockStart + i * per <= t
    const uint32_t target = due > blockLen ? blockLen : uint32_t(due);
    while (consumed < target) {
      const double ts = blockStart + consumed * per;
      uint8_t b = 0x80;
      if (mode == PLAY || mode == RECORD) {
        if (!dma->read(DMA, mem, b)) { blockStart = t - consumed * per + per; return; } // channel masked: the DSP waits
        if (mode == RECORD) b = 0x80;
      }
      record(ts, b);
      consumed++;
    }
    if (consumed < blockLen) return;
    pic->raise(IRQ);
    if (autoInit && !exitAuto && mode != SILENCE) {
      blockStart += blockLen * per;
      blockLen = blockSize + 1;
      consumed = 0;
      continue;
    }
    record(blockStart + blockLen * per, 0x80);
    mode = NONE; autoInit = exitAuto = false;
  }
}

void SbDsp::command(double t) {
  const uint32_t a = args[0] | (args[1] << 8);
  switch (cmd) {
    case 0x10: if (mode == NONE) record(t, args[0]); break;                                  // direct DAC
    case 0x14: case 0x16: case 0x17: case 0x74: case 0x75: case 0x76: case 0x77:             // 8-bit single-cycle (ADPCM played as PCM)
      startDma(t, PLAY, a + 1, false); break;
    case 0x1c: case 0x1f: case 0x7d: case 0x7f: case 0x90: startDma(t, PLAY, blockSize + 1, true); break; // auto-init
    case 0x91: startDma(t, PLAY, blockSize + 1, false); break;                              // high-speed single-cycle
    case 0x24: startDma(t, RECORD, a + 1, false); break;                                     // input: silence
    case 0x2c: case 0x98: startDma(t, RECORD, blockSize + 1, true); break;
    case 0x99: startDma(t, RECORD, blockSize + 1, false); break;
    case 0x20: push(0x80); break;                                                           // direct ADC
    case 0x30: case 0x31: if (midiLen) { push(midiQ[midiHead]); midiHead = (midiHead + 1) % 64; midiLen--; } break;
    case 0x34: case 0x35: case 0x36: case 0x37: uart = true; break;                         // MIDI UART mode
    case 0x38: machine->midiOut(t, args[0]); break;                                         // MIDI write
    case 0x40: advance(t); timeConstant = args[0]; break;
    case 0x48: blockSize = a; break;
    case 0x80: startDma(t, SILENCE, a + 1, false); break;
    case 0xd0: if (mode != NONE && !paused) { advance(t); paused = true; pauseStart = t; } break;
    case 0xd4: if (paused) { blockStart += t - pauseStart; paused = false; machine->cpu.irqWindow = 1; } break;
    case 0xd1: speaker = true; record(t, level); break;
    case 0xd3: speaker = false; record(t, level); break;
    case 0xd8: push(speaker ? 0xff : 0x00); break;
    case 0xda: exitAuto = true; break;
    case 0xe0: push(uint8_t(~args[0])); break;                                               // identification
    case 0xe1: push(2); push(1); break;                                                     // version 2.01
    case 0xe4: testReg = args[0]; break;
    case 0xe8: push(testReg); break;
    case 0xf2: pic->raise(IRQ); machine->cpu.irqWindow = 1; break;                           // trigger IRQ
    case 0xf8: push(0); break;
    default: break;
  }
}

uint32_t SbDsp::read(uint32_t port, double t) {
  advance(t);
  switch (port - BASE) {
    case 0xa:
      if (uart && midiLen) { lastOut = midiQ[midiHead]; midiHead = (midiHead + 1) % 64; midiLen--; }
      else if (outLen) { lastOut = out[outHead]; outHead = (outHead + 1) % 64; outLen--; }
      return lastOut;
    case 0xc: return 0x7f; // write buffer ready
    case 0xe: return (outLen || (uart && midiLen)) ? 0xff : 0x7f; // read buffer status (also acknowledges the IRQ)
    default: return 0xff;
  }
}

void SbDsp::write(uint32_t port, uint32_t v, double t) {
  v &= 0xff;
  advance(t);
  switch (port - BASE) {
    case 0x6:
      if (v & 1) resetting = true;
      else if (resetting) { const double now = t; reset(now); push(0xaa); }
      break;
    case 0xc:
      if (uart) { machine->midiOut(t, uint8_t(v)); break; }
      if (argNeed) {
        args[argHave++] = uint8_t(v);
        if (argHave == argNeed) { argNeed = 0; command(t); }
      } else {
        cmd = uint8_t(v);
        argNeed = argCount(cmd);
        argHave = 0;
        args[0] = args[1] = 0;
        if (!argNeed) command(t);
      }
      break;
    default: break;
  }
}

void SbDsp::sync(double t) {
  while (len > 1 && ring[(head + 1) % RING].t <= t) { head = (head + 1) % RING; len--; }
}

bool SbDsp::render(float *outBuf, int n, double t0, double step, double outRate) {
  if (len == 1 && ring[head].level == 0x80 && lp == 0) return false; // idle
  double fc = rate() * 0.45;
  if (fc > 16000) fc = 16000;
  const float a = float(1 - std::exp(-2 * 3.14159265358979 * fc / outRate));
  bool sound = false;
  for (int i = 0; i < n; i++) {
    const double ts = t0 + i * step;
    while (len > 1 && ring[(head + 1) % RING].t <= ts) { head = (head + 1) % RING; len--; }
    const Ev &e = ring[head];
    const float x = e.speaker ? (float(e.level) - 128.0f) / 128.0f * 0.5f : 0.0f;
    lp += a * (x - lp);
    if (lp < 1e-6f && lp > -1e-6f) lp = 0;
    outBuf[i] += lp;
    if (lp > 1e-4f || lp < -1e-4f) sound = true;
  }
  return sound;
}

} // namespace pa
