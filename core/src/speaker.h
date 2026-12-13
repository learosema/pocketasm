// speaker.h - PC speaker: PIT channel 2 output AND port 61h bit 1, rendered to audio samples
//
// Every change of port 61h or channel 2 is recorded with its PIT time. render() turns the recorded states into
// samples up to "now" (4x oversampled, then a DC-blocking high-pass), so tones from the PIT and bit-banged
// PWM via port 61h both work.
#pragma once
#include "pit.h"

namespace pa {

class Speaker {
public:
  static constexpr int BUF = 8192;
  float buf[BUF];

  void reset(double now, uint8_t p61, const PitChannel &ch2);
  void setRate(double sampleRate);
  double rate() const { return rate_; }
  void change(double now, uint8_t p61, const PitChannel &ch2);
  /** Drop everything not rendered yet and continue from `now` (after a pause, in slow motion). */
  void sync(double now);
  /** Renders the samples up to `now` into buf. Returns the number of samples; `silent` tells if they are all ~0. */
  int render(double now, bool &silent);

private:
  struct State { double t; uint8_t p61; PitChannel ch; };
  static constexpr int RING = 4096;
  State ring[RING];
  int head = 0, len = 0; // ring[head] is the state in effect at `pos`
  double pos = 0;        // PIT time of the next sample
  double step = 0;       // PIT clocks per sample
  double rate_ = 0;
  float xPrev = 0, yPrev = 0;
  static bool level(const State &s, double t) { return (s.p61 & 2) && s.ch.out(t); }
};

} // namespace pa
