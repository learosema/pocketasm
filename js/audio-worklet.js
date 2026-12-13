// audio-worklet.js - plays the PC speaker samples that the emulator worker sends (mono, at the context's rate).
// The worker posts Float32Array chunks on a MessagePort it shares with this processor. A small pre-buffer smooths out
// the worker's time slices; when the queue runs dry (silence, pause) it waits for a new pre-buffer.

const PREBUFFER = 0.03; // seconds
const MAX_QUEUE = 0.2;  // seconds; older samples are dropped to keep the latency low

class PcSpeaker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;  // read position in queue[0]
    this.queued = 0;  // samples waiting
    this.playing = false;
    this.underruns = 0; // times the queue ran dry while playing (audible gaps)
    this.port.onmessage = (e) => {
      if (e.data && e.data.port) e.data.port.onmessage = (m) => this.push(m.data);
      if (e.data && e.data.stats) this.port.postMessage({ underruns: this.underruns, queued: this.queued });
    };
  }

  push(chunk) {
    this.queue.push(chunk);
    this.queued += chunk.length;
    while (this.queued > sampleRate * MAX_QUEUE && this.queue.length > 1) {
      this.queued -= this.queue.shift().length - this.offset;
      this.offset = 0;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!this.playing && this.queued < sampleRate * PREBUFFER) { out.fill(0); return true; }
    this.playing = true;
    let i = 0;
    while (i < out.length && this.queue.length) {
      const a = this.queue[0];
      const n = Math.min(out.length - i, a.length - this.offset);
      out.set(a.subarray(this.offset, this.offset + n), i);
      i += n; this.offset += n; this.queued -= n;
      if (this.offset >= a.length) { this.queue.shift(); this.offset = 0; }
    }
    if (i < out.length) { out.fill(0, i); this.playing = false; this.underruns++; } // ran dry
    return true;
  }
}

registerProcessor('pc-speaker', PcSpeaker);
