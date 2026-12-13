// midi.js - MIDI devices through the Web MIDI API (main thread; the API isn't available in workers).
//
// MIDI out choices: 'synth' (the built-in OPL2 General MIDI synth, in the emulator core), 'off', or 'dev:<id>' for a
// Web MIDI output port. MIDI in: '' (none) or 'dev:<id>' of an input port. Access is requested only when the user
// asks for the device list (or a device was chosen before), because browsers show a permission prompt.

export const midiSupported = () => typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';

export class Midi {
  constructor(machine) {
    this.machine = machine;
    this.access = null;
    this.output = null;
    this.input = null;
    this.outChoice = 'synth';
    this.inChoice = '';
    this.onDevices = null; // called when the device lists change
    machine.onMidi = (messages) => this.send(messages);
  }

  /** Requests Web MIDI access (may show a permission prompt). Resolves to true on success. */
  async request() {
    if (this.access) return true;
    if (!midiSupported()) return false;
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch {
      return false;
    }
    this.access.onstatechange = () => { this.apply(); this.onDevices?.(); };
    this.apply();
    this.onDevices?.();
    return true;
  }

  outputs() { return this.access ? [...this.access.outputs.values()] : []; }
  inputs() { return this.access ? [...this.access.inputs.values()] : []; }

  setOutput(choice) { this.panic(); this.outChoice = choice; this.apply(); }
  setInput(choice) { this.inChoice = choice; this.apply(); }

  /** Connects the chosen ports (if they exist) and tells the machine where MIDI out goes. */
  apply() {
    const dev = this.outChoice.startsWith('dev:') ? this.access?.outputs.get(this.outChoice.slice(4)) : null;
    this.output = dev || null;
    this.machine.midiMode = this.outChoice === 'off' ? 'off' : dev ? 'external' : 'synth';
    const inDev = this.inChoice.startsWith('dev:') ? this.access?.inputs.get(this.inChoice.slice(4)) : null;
    if (this.input && this.input !== inDev) this.input.onmidimessage = null;
    this.input = inDev || null;
    if (this.input) this.input.onmidimessage = (e) => this.machine.midiIn(e.data);
  }

  /** Messages from the emulator: [{ data: [bytes], at: epoch ms }]. */
  send(messages) {
    if (!this.output) return;
    for (const m of messages) {
      try { this.output.send(m.data, Math.max(0, m.at - performance.timeOrigin)); } catch { /* invalid message: skip */ }
    }
  }

  /** All notes off on every channel of the external device (when the program stops, so no notes hang). */
  panic() {
    if (!this.output) return;
    for (let c = 0; c < 16; c++) {
      try { this.output.send([0xb0 | c, 123, 0]); this.output.send([0xb0 | c, 64, 0]); } catch { /* port closed */ }
    }
  }
}
