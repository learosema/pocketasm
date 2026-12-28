// opl.h - YM3812 (OPL2, AdLib) on top of ymfm
//
// Register writes are recorded with their PIT time and applied during rendering at that exact sample, so the
// music keeps its timing although the machine runs in time slices. The two timers and the status register
// (AdLib detection) are emulated here at once, independent of rendering.
#pragma once
#include "../third_party/ymfm/ymfm_opl.h"
#include <cstdint>

namespace pa {

class Opl {
public:
  Opl();
  void reset();
  /** Port interface: index (388h) and data (389h) writes at PIT time t; status read (388h). */
  void writeIndex(uint8_t v) { index = v; }
  void writeData(double t, uint8_t v) { writeReg(t, index, v); }
  void writeReg(double t, uint8_t reg, uint8_t v);
  uint8_t status(double t);
  /** Adds n samples at PIT times t0, t0 + step, ... to out. With `live` false (no audio output), writes apply at once. */
  void render(float *out, int n, double t0, double step, float gain);
  void setLive(bool on);

private:
  struct Interface : ymfm::ymfm_interface {};
  struct Ev { double t; uint8_t reg, val; };
  static constexpr int RING = 8192;

  Interface intf;
  ymfm::ym3812 chip;
  Ev ring[RING];
  int head = 0, len = 0;
  uint8_t index = 0;
  bool live = false;
  bool active = false;  // generating samples (after a write, until it has been silent for a while)
  int silentRun = 0;
  double nativeRate;    // the chip's own sample rate (3.579545 MHz / 72)
  double phase = 0;     // fractional position between prev and cur
  int32_t prev = 0, cur = 0;

  // timers: presets, running state, start times (PIT clocks), flags
  uint8_t t1 = 0, t2 = 0, mask = 0, flags = 0;
  bool run1 = false, run2 = false;
  double start1 = 0, start2 = 0;

  // Notes switched on or off since the chip's last sample: bit 0-8 the channels (B0h-B8h), 9-13 the drums (BDh). The chip
  // sees a key only once per sample, so off and on again within one sample would be lost (see held()).
  uint8_t bx[9] = {}, bd = 0;
  uint32_t keyed = 0;

  uint32_t keyChanges(const Ev &e) const;
  bool held(const Ev &e) const { return (keyChanges(e) & keyed) != 0; }
  void apply(const Ev &e);
  void clock(ymfm::ym3812::output_data &o) { chip.generate(&o); keyed = 0; }
  void updateFlags(double t);
};

} // namespace pa
