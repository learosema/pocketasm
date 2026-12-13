// midisynth.h - General MIDI on an OPL2 ("OPL2 (built-in)" MIDI output)
//
// Parses the MIDI byte stream (running status, notes, programs, controllers, pitch bend, channel 10 drums) and
// plays it on its own OPL2 instance with Freedoom's GENMIDI instrument bank. The OPL2 has 9 voices; two-voice
// instruments use two of them; when all are busy, the oldest note is stolen.
#pragma once
#include "opl.h"

namespace pa {

struct GenmidiInstrument;

class MidiSynth {
public:
  void reset();
  /** A MIDI byte at PIT time t. */
  void write(double t, uint8_t b);
  bool render(float *out, int n, double t0, double step, float gain);
  void setLive(bool on) { opl.setLive(on); }

private:
  struct Channel { uint8_t program = 0, volume = 100, expression = 127; uint16_t bend = 8192; bool sustain = false; };
  struct Voice {
    bool on = false;       // key on
    bool held = false;     // released while the sustain pedal is down
    uint8_t channel = 0, note = 0, velocity = 0;
    const GenmidiInstrument *instr = nullptr;
    int part = 0;          // which of the instrument's two voices
    uint32_t age = 0;
    uint8_t carTl = 0, modTl = 0, conn = 0;
  };

  Opl opl;
  Channel ch[16];
  Voice voice[9];
  uint32_t clock = 0;
  uint8_t status = 0, data[2]; int dataHave = 0;
  bool sysex = false;
  double now = 0;

  void message(uint8_t st, uint8_t d1, uint8_t d2);
  void noteOn(int c, int note, int vel);
  void noteOff(int c, int note);
  void release(Voice &v);
  int allocate();
  void program(int vi, const GenmidiInstrument &ins, int part);
  void setFrequency(int vi, bool key);
  void setVolume(int vi);
  void reg(uint8_t r, uint8_t v) { opl.writeReg(now, r, v); }
};

} // namespace pa
