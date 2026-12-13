// midisynth.cpp - General MIDI on an OPL2
#include "midisynth.h"
#include "genmidi_data.h"
#include <cmath>

namespace pa {

namespace {
const uint8_t OP[9] = {0x00, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x10, 0x11, 0x12}; // modulator operator of each channel; carrier = +3
constexpr double OPL_RATE = 3579545.0 / 72;
} // namespace

void MidiSynth::reset() {
  opl.reset();
  for (auto &c : ch) c = Channel();
  for (auto &v : voice) v = Voice();
  status = 0; dataHave = 0; sysex = false; clock = 0;
  now = 0;
  reg(0x01, 0x20); // enable waveform select
  reg(0xbd, 0x00); // melodic mode
  for (int i = 0; i < 9; i++) reg(uint8_t(0xb0 + i), 0);
}

void MidiSynth::write(double t, uint8_t b) {
  now = t;
  if (b >= 0xf8) return;                        // realtime messages: ignored
  if (b == 0xf0) { sysex = true; return; }
  if (sysex) { if (b == 0xf7 || b >= 0x80) sysex = false; if (b < 0x80 || b == 0xf7) return; }
  if (b >= 0x80) {
    if (b >= 0xf0) { status = 0; return; }       // system common: cancels running status
    status = b; dataHave = 0;
    return;
  }
  if (!status) return;
  data[dataHave++] = b;
  const int need = (status & 0xf0) == 0xc0 || (status & 0xf0) == 0xd0 ? 1 : 2;
  if (dataHave < need) return;
  dataHave = 0;
  message(status, data[0], need > 1 ? data[1] : 0);
}

void MidiSynth::message(uint8_t st, uint8_t d1, uint8_t d2) {
  const int c = st & 15;
  switch (st & 0xf0) {
    case 0x80: noteOff(c, d1); break;
    case 0x90: if (d2) noteOn(c, d1, d2); else noteOff(c, d1); break;
    case 0xb0:
      switch (d1) {
        case 7: ch[c].volume = d2; for (int i = 0; i < 9; i++) if (voice[i].on && voice[i].channel == c) setVolume(i); break;
        case 11: ch[c].expression = d2; for (int i = 0; i < 9; i++) if (voice[i].on && voice[i].channel == c) setVolume(i); break;
        case 64:
          ch[c].sustain = d2 >= 64;
          if (!ch[c].sustain) for (auto &v : voice) if (v.held && v.channel == c) release(v);
          break;
        case 120: case 123: // all sound off / all notes off
          for (auto &v : voice) if (v.channel == c && (v.on || v.held)) release(v);
          break;
        case 121: ch[c].volume = 100; ch[c].expression = 127; ch[c].bend = 8192; ch[c].sustain = false; break;
        default: break;
      }
      break;
    case 0xc0: ch[c].program = d1; break;
    case 0xe0:
      ch[c].bend = uint16_t(d1 | (d2 << 7));
      for (int i = 0; i < 9; i++) if (voice[i].on && voice[i].channel == c) setFrequency(i, true);
      break;
    default: break; // aftertouch: ignored
  }
}

int MidiSynth::allocate() {
  int best = -1;
  for (int i = 0; i < 9; i++) if (!voice[i].on && !voice[i].held && (best < 0 || voice[i].age < voice[best].age)) best = i;
  if (best >= 0) return best;
  for (int i = 0; i < 9; i++) if (best < 0 || voice[i].age < voice[best].age) best = i; // steal the oldest
  release(voice[best]);
  return best;
}

void MidiSynth::program(int vi, const GenmidiInstrument &ins, int part) {
  const GenmidiVoice &g = ins.voice[part];
  const uint8_t m = OP[vi], cr = uint8_t(m + 3);
  reg(uint8_t(0x20 + m), g.reg[0]); reg(uint8_t(0x20 + cr), g.reg[1]);
  reg(uint8_t(0x60 + m), g.reg[4]); reg(uint8_t(0x60 + cr), g.reg[5]);
  reg(uint8_t(0x80 + m), g.reg[6]); reg(uint8_t(0x80 + cr), g.reg[7]);
  reg(uint8_t(0xe0 + m), g.reg[8] & 3); reg(uint8_t(0xe0 + cr), g.reg[9] & 3);
  reg(uint8_t(0xc0 + vi), g.reg[10] & 0x0f);
  Voice &v = voice[vi];
  v.modTl = g.reg[2]; v.carTl = g.reg[3]; v.conn = g.reg[10] & 1;
}

void MidiSynth::setVolume(int vi) {
  Voice &v = voice[vi];
  const Channel &c = ch[v.channel];
  // MIDI volume curve: 40 * log10 of the product of velocity, volume and expression (in 0.75 dB steps)
  const double f = (v.velocity / 127.0) * (c.volume / 127.0) * (c.expression / 127.0);
  const int att = f <= 0 ? 63 : int(-40 * std::log10(f) / 0.75 + 0.5);
  auto tl = [att](uint8_t kslTl) { int t = (kslTl & 63) + att; return uint8_t((kslTl & 0xc0) | (t > 63 ? 63 : t)); };
  const uint8_t m = OP[vi];
  reg(uint8_t(0x43 + m), tl(v.carTl));
  reg(uint8_t(0x40 + m), v.conn ? tl(v.modTl) : v.modTl); // additive synthesis: the modulator is heard too
}

void MidiSynth::setFrequency(int vi, bool key) {
  const Voice &v = voice[vi];
  const GenmidiInstrument &ins = *v.instr;
  const GenmidiVoice &g = ins.voice[v.part];
  double note = ((ins.flags & 1) ? ins.fixedNote : v.note) + g.noteOffset;
  note += (ch[v.channel].bend - 8192) / 8192.0 * 2;     // pitch bend range: +-2 semitones
  if (v.part == 1) note += ins.fineTune / 64.0;         // detune of the second voice
  const double hz = 440.0 * std::pow(2.0, (note - 69) / 12.0);
  int block = 0;
  double fnum = hz * (1 << 20) / OPL_RATE;
  while (fnum >= 1024 && block < 7) { block++; fnum /= 2; }
  int fn = int(fnum + 0.5);
  if (fn > 1023) fn = 1023;
  reg(uint8_t(0xa0 + vi), uint8_t(fn & 0xff));
  reg(uint8_t(0xb0 + vi), uint8_t((key ? 0x20 : 0) | (block << 2) | (fn >> 8)));
}

void MidiSynth::noteOn(int c, int note, int vel) {
  const GenmidiInstrument *ins;
  if (c == 9) {
    if (note < 35 || note > 81) return;
    ins = &GENMIDI[128 + note - 35];
  } else ins = &GENMIDI[ch[c].program];
  const int parts = (ins->flags & 4) ? 2 : 1;
  for (int p = 0; p < parts; p++) {
    // re-use the voice that last played this note on this channel (still sounding, or fading out): starting the
    // same pitch on a second voice next to it makes the two oscillators interfere, and the note gets quieter
    int vi = -1;
    for (int i = 0; i < 9; i++) {
      const Voice &o = voice[i];
      if (o.instr == ins && o.part == p && o.channel == c && o.note == note && (!o.on || c == 9)) { vi = i; break; }
    }
    if (vi < 0) vi = allocate();
    Voice &v = voice[vi];
    if (v.on) { v.on = false; setFrequency(vi, false); }
    v.on = true; v.held = false;
    v.channel = uint8_t(c); v.note = uint8_t(note); v.velocity = uint8_t(vel);
    v.instr = ins; v.part = p; v.age = ++clock;
    program(vi, *ins, p);
    setVolume(vi);
    setFrequency(vi, true);
  }
}

void MidiSynth::noteOff(int c, int note) {
  for (auto &v : voice) {
    if (!v.on || v.channel != c || v.note != note) continue;
    if (ch[c].sustain) { v.held = true; continue; }
    release(v);
  }
}

void MidiSynth::release(Voice &v) {
  const int vi = int(&v - voice);
  v.held = false;
  if (!v.on) return;
  v.on = false;
  setFrequency(vi, false);
}

bool MidiSynth::render(float *out, int n, double t0, double step, float gain) {
  // Opl::render adds into out; report sound by comparing a copy is overkill: the mixer checks the sum
  opl.render(out, n, t0, step, gain);
  return true;
}

} // namespace pa
