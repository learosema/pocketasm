// opl.cpp - YM3812 (OPL2) on top of ymfm
#include "opl.h"
#include "pit.h"

namespace pa {

namespace {
constexpr uint32_t OPL_CLOCK = 3579545;
constexpr double T1_UNIT = 80e-6 * PIT_HZ;  // timer 1 counts in 80 µs steps
constexpr double T2_UNIT = 320e-6 * PIT_HZ; // timer 2 counts in 320 µs steps
} // namespace

Opl::Opl() : chip(intf) {
  nativeRate = chip.sample_rate(OPL_CLOCK);
  reset();
}

void Opl::reset() {
  chip.reset();
  head = len = 0;
  index = 0;
  active = false;
  silentRun = 0;
  phase = 0; prev = cur = 0;
  t1 = t2 = mask = flags = 0;
  run1 = run2 = false;
  for (uint8_t &b : bx) b = 0;
  bd = 0; keyed = 0;
}

/** The keys that a register write switches on or off (bits as in `keyed`). */
uint32_t Opl::keyChanges(const Ev &e) const {
  if (e.reg >= 0xb0 && e.reg <= 0xb8) return ((bx[e.reg - 0xb0] ^ e.val) & 0x20) ? 1u << (e.reg - 0xb0) : 0;
  if (e.reg != 0xbd) return 0;
  const uint32_t a = bd & 0x20 ? bd & 0x1f : 0, b = e.val & 0x20 ? e.val & 0x1f : 0; // (the drums' keys count in rhythm mode)
  return (a ^ b) << 9;
}

void Opl::apply(const Ev &e) {
  keyed |= keyChanges(e);
  if (e.reg >= 0xb0 && e.reg <= 0xb8) bx[e.reg - 0xb0] = e.val;
  else if (e.reg == 0xbd) bd = e.val;
  chip.write(0, e.reg); chip.write(1, e.val);
}

void Opl::setLive(bool on) {
  if (!on) while (len) { apply(ring[head]); head = (head + 1) % RING; len--; }
  live = on;
}

void Opl::writeReg(double t, uint8_t reg, uint8_t v) {
  switch (reg) {
    case 0x02: updateFlags(t); t1 = v; break;
    case 0x03: updateFlags(t); t2 = v; break;
    case 0x04:
      updateFlags(t);
      if (v & 0x80) { flags = 0; break; } // IRQ reset: clears the flags, the other bits are ignored
      mask = v & 0x60;
      if ((v & 1) && !run1) start1 = t;
      if ((v & 2) && !run2) start2 = t;
      run1 = v & 1; run2 = v & 2;
      break;
    default: break;
  }
  const Ev e{t, reg, v};
  if (!live) { apply(e); active = true; silentRun = 0; return; }
  if (len == RING) { apply(ring[head]); head = (head + 1) % RING; len--; } // queue full: apply the oldest now
  ring[(head + len) % RING] = e;
  len++;
}

/** Sets the timer flags of the timers that overflowed by time t (the counters run from the preset to 255). */
void Opl::updateFlags(double t) {
  if (run1 && !(mask & 0x40) && t >= start1 + (256 - t1) * T1_UNIT) flags |= 0x40;
  if (run2 && !(mask & 0x20) && t >= start2 + (256 - t2) * T2_UNIT) flags |= 0x20;
}

uint8_t Opl::status(double t) {
  updateFlags(t);
  return uint8_t((flags ? 0x80 : 0) | flags | 0x06); // bits 1-2 read as 1 on an OPL2
}

/**
 * A write that switches a key which already changed since the chip's last sample waits for the next sample. Drivers
 * switch a note off and on to start it again, with a delay made of port reads: on a real bus these take 30 µs and more,
 * here less than a sample (20 µs) when the CPU is fast, and the note would go on instead (Dune II's credits: a "boop"
 * instead of a "tick").
 */
void Opl::render(float *out, int n, double t0, double step, float gain) {
  // writes from before this window (skipped audio) take effect without sound
  ymfm::ym3812::output_data o;
  while (len && ring[head].t < t0) {
    if (held(ring[head])) { if (n) break; clock(o); } // (with sound: the loop below goes on with it)
    apply(ring[head]); head = (head + 1) % RING; len--; active = true; silentRun = 0;
  }
  if (!active && !len) return;
  const double ratio = nativeRate * step / PIT_HZ; // chip samples per output sample
  const float scale = gain / 32768.0f;
  for (int i = 0; i < n; i++) {
    const double ts = t0 + i * step;
    while (len && ring[head].t <= ts && !held(ring[head])) { apply(ring[head]); head = (head + 1) % RING; len--; active = true; silentRun = 0; }
    phase += ratio;
    while (phase >= 1) {
      clock(o);
      prev = cur; cur = o.data[0];
      phase -= 1;
    }
    out[i] += scale * float(prev + (cur - prev) * phase);
    if (prev == 0 && cur == 0) silentRun++; else silentRun = 0;
  }
  // stop generating after two seconds of silence with no pending writes
  if (!len && silentRun > 2 * 48000) active = false;
}

} // namespace pa
