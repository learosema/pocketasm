// pit.h - 8253/8254 programmable interval timer (ports 40h-43h)
//
// Time is measured in PIT clocks (1.193182 MHz) as a double; the machine derives it from the instruction counter.
// Counter values and output levels are computed from the time a count was loaded, so nothing ticks per clock.
#pragma once
#include <cstdint>

namespace pa {

constexpr double PIT_HZ = 1193182.0;
constexpr double PIT_NEVER = 1e300;

struct PitChannel {
  uint8_t mode = 3;      // 0..5
  uint8_t access = 3;    // 1 = low byte, 2 = high byte, 3 = low then high
  uint8_t bcd = 0;
  bool gate = true;      // channel 2: port 61h bit 0; channels 0 and 1: always high
  bool counting = false; // a count was loaded
  bool nullCount = true; // a count was written but not loaded yet (read-back status bit 6)
  uint32_t reload = 0x10000;
  double start = 0;      // PIT time when the count was loaded (or the gate rose)
  int32_t held = -1;     // modes 2/3 with the gate low: the count it stopped at (-1: none yet, the reload value)
  uint16_t frozen = 0;   // not counting (after a control word, until the count is loaded): the count it stopped at

  // register access state
  bool writeHigh = false; // lohi: next byte written is the high byte
  uint8_t lowByte = 0;
  bool readHigh = false;  // lohi: next byte read is the high byte
  bool latched = false;
  uint16_t latch = 0;
  bool statusLatched = false;
  uint8_t status = 0;

  /** Counter value at PIT time `t`. */
  uint32_t count(double t) const;
  /** Output level at PIT time `t`. */
  bool out(double t) const;
  /** The first rising edge of the output after time `after` (for IRQ 0), or PIT_NEVER. */
  double nextRise(double after) const;
};

class Pit {
public:
  PitChannel ch[3];

  void reset();
  void write(uint32_t port, uint32_t v, double now);
  uint32_t read(uint32_t port, double now);
  void setGate2(bool g, double now);

  /** Set when channel 0 or 2 was reprogrammed (the machine reschedules IRQ 0 / records a speaker change). */
  bool changed0 = false, changed2 = false;

private:
  void load(PitChannel &c, uint32_t v, double now);
};

} // namespace pa
