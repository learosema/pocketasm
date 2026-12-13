// speaker.cpp - PC speaker rendering
#include "speaker.h"

namespace pa {

namespace {
constexpr float AMPLITUDE = 0.25f;
constexpr int OVERSAMPLE = 4;
} // namespace

void Speaker::reset(double now, uint8_t p61, const PitChannel &ch2) {
  head = 0; len = 1;
  ring[0] = State{now, p61, ch2};
  pos = now;
  xPrev = yPrev = 0;
}

void Speaker::setRate(double sampleRate) {
  rate_ = sampleRate;
  step = sampleRate > 0 ? PIT_HZ / sampleRate : 0;
}

void Speaker::change(double now, uint8_t p61, const PitChannel &ch2) {
  if (len == RING) { head = (head + 1) % RING; len--; } // too many changes in one render window: drop the oldest
  ring[(head + len) % RING] = State{now, p61, ch2};
  len++;
}

void Speaker::sync(double now) {
  const State last = ring[(head + len - 1) % RING];
  head = 0; len = 1;
  ring[0] = last;
  ring[0].t = now;
  pos = now;
}

int Speaker::render(double now, bool &silent) {
  silent = true;
  if (step <= 0 || now <= pos) return 0;
  int n = int((now - pos) / step);
  if (n > BUF) { pos = now - BUF * step; n = BUF; } // fell behind (or a long pause): skip ahead
  const double sub = step / OVERSAMPLE;
  for (int i = 0; i < n; i++) {
    const double t0 = pos + i * step;
    int hi = 0;
    for (int k = 0; k < OVERSAMPLE; k++) {
      const double ts = t0 + (k + 0.5) * sub;
      while (len > 1 && ring[(head + 1) % RING].t <= ts) { head = (head + 1) % RING; len--; }
      hi += level(ring[head], ts);
    }
    const float x = AMPLITUDE * float(hi) / OVERSAMPLE;
    const float y = x - xPrev + 0.995f * yPrev; // DC blocker
    xPrev = x; yPrev = y;
    buf[i] = y;
    if (y > 1e-4f || y < -1e-4f) silent = false;
  }
  pos += n * step;
  return n;
}

} // namespace pa
