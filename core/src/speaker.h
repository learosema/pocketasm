// speaker.h - PC speaker: PIT channel 2 output AND port 61h bit 1, rendered to audio samples
//
// Every change of port 61h or channel 2 is recorded with its PIT time. render() turns the recorded states into
// samples (4x oversampled, then a DC-blocking high-pass), so tones from the PIT and bit-banged PWM via port 61h
// both work. The machine's mixer decides which window of time is rendered.
#pragma once
#include "pit.h"

namespace pa {

class Speaker {
public:
  void reset(double now, uint8_t p61, const PitChannel &ch2);
  void change(double now, uint8_t p61, const PitChannel &ch2);
  /** Forget the changes before `now` (keeps the state in effect then). */
  void sync(double now);
  /** Adds n samples at PIT times t0, t0 + step, ... to out. Returns false if they are all silent. */
  bool render(float *out, int n, double t0, double step);

private:
  struct State { double t; uint8_t p61; PitChannel ch; };
  static constexpr int RING = 4096;
  State ring[RING];
  int head = 0, len = 0; // ring[head] is the state in effect at the start of the next render
  float xPrev = 0, yPrev = 0;
  static bool level(const State &s, double t) { return (s.p61 & 2) && s.ch.out(t); }
};

} // namespace pa
