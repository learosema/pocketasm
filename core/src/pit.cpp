// pit.cpp - 8253/8254 programmable interval timer
#include "pit.h"

namespace pa {

namespace {
inline double elapsed(const PitChannel &c, double t) { double e = t - c.start; return e < 0 ? 0 : __builtin_floor(e); }
inline uint64_t u(double v) { return uint64_t(v); }
} // namespace

uint32_t PitChannel::count(double t) const {
  if (!counting) return frozen; // (a control word stops the counter where it is, until a new count is loaded)
  if (!gate && (mode == 2 || mode == 3)) return (held >= 0 ? uint32_t(held) : reload) & 0xffff; // stopped: holds
  const uint64_t e = u(elapsed(*this, t));
  switch (mode) {
    case 2: return uint32_t(reload - e % reload) & 0xffff;
    case 3: {
      // counts down by 2, twice per period (output high for the first half, low for the second)
      const uint64_t half = (reload + 1) / 2;
      const uint64_t ph = e % reload;
      const uint64_t inHalf = ph < half ? ph : ph - half;
      return uint32_t((reload - 2 * inHalf) & 0xfffe) & 0xffff;
    }
    default: return uint32_t((uint64_t(reload) - e) & 0xffff); // 0, 1, 4, 5: count down once, then wrap
  }
}

bool PitChannel::out(double t) const {
  if (!counting) return mode != 0; // mode 0: output low after the control word; others: high
  if (!gate && (mode == 2 || mode == 3)) return true;
  const uint64_t e = u(elapsed(*this, t));
  switch (mode) {
    case 0: case 1: return e >= reload;
    case 2: return e % reload != reload - 1;
    case 3: return e % reload < (reload + 1) / 2;
    default: return e != reload; // 4, 5: one low pulse at the terminal count
  }
}

double PitChannel::nextRise(double after) const {
  if (!counting || (!gate && (mode == 2 || mode == 3))) return PIT_NEVER;
  switch (mode) {
    case 2: case 3: {
      // rising edges at start + k * reload (k >= 1)
      double k = __builtin_floor((after - start) / reload) + 1;
      if (k < 1) k = 1;
      return start + k * reload;
    }
    case 0: case 4: { double t = start + reload + (mode == 4 ? 1 : 0); return t > after ? t : PIT_NEVER; }
    default: return PIT_NEVER; // 1, 5: triggered by a gate edge (not wired for channel 0)
  }
}

void Pit::reset() {
  for (auto &c : ch) c = PitChannel();
  // BIOS: channel 0 mode 3 with count 0 (65536) -> 18.2 Hz; channel 1 (DRAM refresh) mode 2 with 18; channel 2 mode 3 idle
  ch[0].counting = true; ch[0].nullCount = false;
  ch[1].mode = 2; ch[1].reload = 18; ch[1].counting = true; ch[1].nullCount = false;
  ch[2].gate = false;
  changed0 = changed2 = true;
}

void Pit::load(PitChannel &c, uint32_t v, double now) {
  c.reload = v ? v : 0x10000;
  c.held = -1;
  if (c.mode == 2 || c.mode == 3) { if (c.reload == 1) c.reload = 2; }
  c.start = __builtin_ceil(now);
  c.counting = true;
  c.nullCount = false;
}

void Pit::write(uint32_t port, uint32_t v, double now) {
  v &= 0xff;
  if (port == 0x43) {
    const int sel = int(v >> 6);
    if (sel == 3) { // read-back command (8254)
      for (int i = 0; i < 3; i++) {
        if (!(v & (2 << i))) continue;
        PitChannel &c = ch[i];
        if (!(v & 0x20) && !c.latched) { c.latched = true; c.latch = uint16_t(c.count(now)); c.readHigh = false; }
        if (!(v & 0x10) && !c.statusLatched) {
          c.statusLatched = true;
          c.status = uint8_t((c.out(now) ? 0x80 : 0) | (c.nullCount ? 0x40 : 0) | (c.access << 4) | (c.mode << 1) | c.bcd);
        }
      }
      return;
    }
    PitChannel &c = ch[sel];
    const uint32_t acc = (v >> 4) & 3;
    if (acc == 0) { // counter latch command
      if (!c.latched) { c.latched = true; c.latch = uint16_t(c.count(now)); c.readHigh = false; }
      return;
    }
    c.access = uint8_t(acc);
    uint8_t mode = uint8_t((v >> 1) & 7);
    if (mode > 5) mode -= 4; // 6, 7 are aliases of 2, 3
    c.mode = mode;
    c.bcd = uint8_t(v & 1);
    // the counter stops where it is and waits for a new count; reading it meanwhile gives that count (Second
    // Reality measures a frame this way: count, one frame, control word, read)
    if (c.counting) c.frozen = uint16_t(c.count(now));
    c.counting = false;
    c.nullCount = true;
    c.writeHigh = false; c.readHigh = false; c.latched = false;
    if (sel == 0) changed0 = true;
    if (sel == 2) changed2 = true;
    return;
  }
  PitChannel &c = ch[port & 3];
  bool loaded = false;
  switch (c.access) {
    case 1: load(c, v, now); loaded = true; break;
    case 2: load(c, v << 8, now); loaded = true; break;
    default:
      if (!c.writeHigh) {
        c.lowByte = uint8_t(v); c.writeHigh = true;
        if (c.mode == 0 && c.counting) { c.frozen = uint16_t(c.count(now)); c.counting = false; } // (mode 0: the first byte stops it)
      }
      else { c.writeHigh = false; load(c, c.lowByte | (v << 8), now); loaded = true; }
  }
  if (loaded && (port & 3) == 0) changed0 = true;
  if (loaded && (port & 3) == 2) changed2 = true;
}

uint32_t Pit::read(uint32_t port, double now) {
  if (port == 0x43) return 0xff;
  PitChannel &c = ch[port & 3];
  if (c.statusLatched) { c.statusLatched = false; return c.status; }
  const uint32_t val = c.latched ? c.latch : c.count(now);
  uint32_t r;
  switch (c.access) {
    case 1: r = val & 0xff; c.latched = false; break;
    case 2: r = (val >> 8) & 0xff; c.latched = false; break;
    default:
      if (!c.readHigh) { r = val & 0xff; c.readHigh = true; }
      else { r = (val >> 8) & 0xff; c.readHigh = false; c.latched = false; }
  }
  return r;
}

void Pit::setGate2(bool g, double now) {
  PitChannel &c = ch[2];
  // a falling gate stops modes 2 and 3 where they are (the count stays readable); a rising one reloads
  if (!g && c.gate) c.held = c.counting ? int32_t(c.count(now)) : -1;
  if (g) c.held = -1;
  if (g && !c.gate && (c.mode == 1 || c.mode == 2 || c.mode == 3 || c.mode == 5) && c.counting) c.start = __builtin_ceil(now); // rising gate restarts
  if (g != c.gate) changed2 = true;
  c.gate = g;
}

} // namespace pa
