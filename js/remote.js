// remote.js - the UI's view of the emulated PC, which runs in a Web Worker (js/core/worker.js).
//
// Reading state is synchronous: `machine.cpu.r`, `machine.mem`, `machine.mode`, … mirror the latest snapshot from the
// worker. Commands are messages; the ones with a result (load, step, stepOver, pause) return Promises that resolve
// after the snapshot that reflects them has arrived. `onStop(result)` fires when the running program stops on its own
// (breakpoint, exit, halt, error, end of a step over); `onSnapshot()` after every snapshot.

import { MEM_SIZE, DOS_SEG, keyToScancode, keyToAscii } from './x86.js';
import { drawHighColour } from './screen.js';

class RemoteCPU {
  constructor() {
    this.r = new Uint32Array(8);
    this.s = new Uint16Array(6);
    this.ip = 0; this.fl = 2; this.icount = 0;
    this.halted = false; this.error = null;
    this.waiting = false; // waiting for a key
  }
  get sp() { return this.r[4] & 0xffff; }
}

/** Breakpoints by linear address; changes are sent to the worker in one message per task. */
class RemoteBreakpoints extends Set {
  constructor(sync) { super(); this.sync = sync; }
  add(a) { super.add(a); this.sync?.(); return this; }
  delete(a) { const r = super.delete(a); this.sync?.(); return r; }
  clear() { super.clear(); this.sync?.(); }
}

export class RemoteMachine {
  constructor() {
    this.worker = new Worker(new URL('./core/worker.js', import.meta.url), { type: 'module' });
    this.cpu = new RemoteCPU();
    this.mem = new Uint8Array(MEM_SIZE);
    this.pal = new Uint8Array(768);
    this.fontRam = new Uint8Array(0x10000); this.fontVersion = 0; this.textRows = 25; this.charHeight = 16; this.charMapSel = 0;
    this.mouse = null;
    this.fpu = null;
    this.sse = null;
    this.memWin = null;
    this.pm = null;
    this.cursorShape = 0x0d0e; this.frame = { width: 320, height: 200, pixels: new Uint8Array(64000) };
    this.video = { graphics: false, cell: 9, blink: true, mono: false, cols: 80, start: 0, base: 0xb8000, underline: 31, mode: 3, attrDac: [0, 1, 2, 3, 4, 5, 20, 7, 56, 57, 58, 59, 60, 61, 62, 63] };
    this.mode = 3; this.cursorX = 0; this.cursorY = 0; this.paletteVersion = 0; this.pelMask = 0xff;
    this.exited = false; this.exitCode = 0; this.stopReason = ''; this.missing = null; this.loadSeg = DOS_SEG; this.ticks = 0;
    this.output = '';
    this.version = 0; // increases with every snapshot
    this.onStop = null;
    this.onSnapshot = null;
    this._ipf = 20000;
    this._frameDiv = 1;
    this._id = 0;
    this._pending = new Map();
    this._waiting = []; // messages for the worker until it has started, then null
    let bpQueued = false;
    this.breakpoints = new RemoteBreakpoints(() => {
      if (bpQueued) return;
      bpQueued = true;
      queueMicrotask(() => { bpQueued = false; this._post({ cmd: 'breakpoints', list: [...this.breakpoints], sources: this.batchBreakpoints }); });
    });
    /** Breakpoints in programs that a batch file starts from source: { file: [offsets] }, sent along with `breakpoints`. */
    this.batchBreakpoints = {};
    /** The batch file that runs: { file, line, program, done, programs: [{ key, base }] } or null (see core/batch.js). */
    this.batch = null;
    /** What a DOS call of the program is waiting for ('D:\\GAMES'), if it takes a while, else null. */
    this.reading = null;
    this.ready = new Promise((resolve) => { this._readyResolve = resolve; });
    this.worker.onmessage = (e) => this._message(e.data);
    this.worker.onerror = (e) => { console.error('emulator worker:', e.message); };
  }

  /**
   * The worker loads the core with `await` first, and messages that arrive meanwhile can be lost (the project's files,
   * sent when it opens: programs then found an empty drive C:). So they wait for its first message.
   */
  _post(msg, transfer = []) {
    if (this._waiting) this._waiting.push([msg, transfer]); else this.worker.postMessage(msg, transfer);
  }
  _call(cmd, args = {}) {
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._post({ cmd, id, ...args });
    });
  }

  _message(msg) {
    if (this._waiting) { const w = this._waiting; this._waiting = null; for (const [m, transfer] of w) this._post(m, transfer); }
    if (msg.type === 'snap') {
      const s = msg.snap, c = this.cpu;
      this._post({ cmd: 'buffer', buf: this.mem.buffer }, [this.mem.buffer]); // give the old buffer back
      this.mem = new Uint8Array(msg.mem);
      c.r.set(s.r); c.s.set(s.s);
      c.ip = s.ip; c.fl = s.fl; c.icount = s.icount; c.halted = s.halted; c.waiting = s.waiting; c.error = s.error;
      this.pal = s.pal;
      for (const k of ['mode', 'cursorX', 'cursorY', 'paletteVersion', 'pelMask', 'exited', 'exitCode', 'stopReason', 'missing', 'loadSeg', 'ticks', 'fontVersion', 'textRows', 'charHeight', 'charMapSel', 'cursorShape']) this[k] = s[k];
      if (s.frame) this.frame = s.frame;
      if (s.video) this.video = s.video;
      this.batch = s.batch;
      this.reading = s.reading;
      this.mouse = s.mouse;
      this.fpu = s.fpu;
      this.sse = s.sse;
      this.liveIpf = s.ipf;
      this.helpers = s.loops;
      this.memWin = s.memWin;
      this.pm = s.pm;
      if (s.font) this.fontRam = s.font;
      if (s.out) { this.output += s.out; if (this.output.length > 65536) this.output = this.output.slice(-32768); }
      this.coreRunning = s.running;
      this.audioSent = s.audioSent;
      if (s.fsVersion !== this.fsVersion) { this.fsVersion = s.fsVersion; this.onFsChange?.(); }
      this.version++;
      this._readyResolve?.(); this._readyResolve = null;
      this.onSnapshot?.();
    } else if (msg.type === 'reply') {
      const p = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error)); else p?.resolve(msg.result);
    } else if (msg.type === 'fs') {
      this.onFsChanges?.(msg.changes); // what the program changed on the project's drives
    } else if (msg.type === 'disks') {
      this.onDiskChanges?.(msg.changed); // { disk id: how many files and folders programs changed }
    } else if (msg.type === 'midi') {
      this.onMidi?.(msg.messages);
    } else if (msg.type === 'program') {
      this.onProgram?.(msg.program);
    } else if (msg.type === 'stop') {
      this.onStop?.(msg.result);
    }
  }

  /**
   * Load a program (resets the machine). Rejects if it doesn't fit into memory. Options: cmdline (the PSP command
   * line), stdin (text read as standard input, like `prog < file`; empty or null = the keyboard), exe (an MZ file),
   * cwd (the current directory it starts in, e.g. 'C:\\GAMES'), path (its own full DOS path, after the environment),
   * autoexec (programs that run first and may stay resident: [{ bytes, cmdline, path, cwd }]), memory ({ xms, ems } in KB), segment (see Machine.load),
   * batch (a batch file instead of a program: { path, args, sources }),
   * collect (onProgram(program) gets each program that this one loads and starts itself, see collect.js, until collectStop()).
   */
  async load(bytes, org, { cmdline = '', stdin = null, exe = false, cwd = '', path = '', autoexec = [], memory = {}, batch = null, segment = null, mouse = true, collect = false } = {}) {
    this.output = '';
    const copy = new Uint8Array(bytes);
    const res = await this._call('load', { bytes: copy, org, cmdline, stdin, exe, cwd, path, autoexec, memory, batch, segment, mouse, collect });
    /** Where the autoexec programs ended up: [{ psp, resident }]. */
    this.autoexecInfo = res?.autoexec || [];
  }

  collectStop() { return this._call('collectStop'); }

  /** The whole machine (see Machine.saveState, plus the files the program wrote). A running program goes on. */
  saveState() { return this._call('saveState'); }
  /** Restores a saveState() result (paused; its memory is transferred). Rejects if it comes from another version of the core. */
  async loadState(state) {
    this.output = '';
    this._post({ cmd: 'loadState', id: ++this._id, state }, [state.mem.buffer]);
    await new Promise((resolve, reject) => this._pending.set(this._id, { resolve, reject }));
  }

  /* ------------------------------------------------------------ DOS drives */

  /** Replaces the project's drives: { C: { files: [{ path, data, mtime }], dirs: [path], hidden: [folders with files DOS can't see] }, D: … } (DOS paths). */
  setDrives(letters) { return this._call('setDrives', { letters }); }
  /** Folders of the device as drives: [{ letter, id, handle (a FileSystemDirectoryHandle) }] replaces all of them. A project's drive with the same letter hides one. */
  setDisks(list) { return this._call('setDisks', { list }); }
  /** Writes what programs changed on a disk to its folder: { written, conflicts, errors, denied } (see DiskDrive.apply). */
  applyDisk(disk, force = false) { return this._call('applyDisk', { disk, force }); }
  /** A folder of a disk (a DOS path, '' = the root): [{ name, path, dir, size, changed } | { name, dir, hidden: true }]. */
  listDisk(disk, path) { return this._call('listDisk', { disk, path }); }
  /** The first `max` bytes of a file on a disk: { data, size }, or null. */
  readDisk(disk, path, max) { return this._call('readDisk', { disk, path, max }); }
  /** What the user does with a disk's files: 'edit', 'save', 'make', 'rename', 'remove', 'count', 'refresh' with DiskDrive's arguments. */
  editDisk(disk, what, ...args) { return this._call('editDisk', { disk, what, args }); }
  /** Forgets what programs changed on a disk. */
  discardDisk(disk) { return this._call('discardDisk', { disk }); }
  /** Changes from the UI: [{ letter, path, data } | { letter, path, dir: true } | { letter, path, deleted: true } | { letter, hidden: [path] }]. */
  fsApply(changes) { if (changes.length) this._post({ cmd: 'fsApply', changes }); }

  /** Instructions per virtual video frame (the CPU speed). */
  get ipf() { return this._ipf; }
  set ipf(v) { this._ipf = v; this._postSpeed(); }
  /** Max speed: the worker finds the instructions per frame this device can run in real time (liveIpf: what it uses). */
  get autoSpeed() { return !!this._auto; }
  set autoSpeed(v) { this._auto = !!v; this._postSpeed(); }
  /** Asks for a fresh snapshot for the next display refresh (the worker leaves out requests that come too close). */
  requestFrame() { this._post({ cmd: 'frame' }); }
  _postSpeed() { this._post({ cmd: 'speed', ipf: this._ipf, frameDiv: this._frameDiv, auto: !!this._auto }); }
  /** Slow-mo: the whole machine (CPU, video, timer) runs this many times slower. */
  get frameDiv() { return this._frameDiv; }
  set frameDiv(v) { this._frameDiv = v; this._postSpeed(); }

  /** Key event: `code` is KeyboardEvent.code, `key` KeyboardEvent.key. */
  key(code, key, down) { this._post({ cmd: 'key', scancode: keyToScancode(code), ascii: keyToAscii(key), down }); }

  /** Run freely until paused or until the program stops (then onStop fires). */
  go() { return this._call('go'); }
  pause() { return this._call('pause'); }
  /** Execute one instruction. Resolves to 'ok' | 'wait' | 'exit' | 'error' | 'halt' | 'breakpoint'. */
  stepOne() { return this._call('step'); }
  /** Step over calls. Resolves to 'running' if the worker continues until the call returns (onStop('until') follows). */
  stepOver(nextAddr) { return this._call('stepOver', { nextAddr }); }

  /* ------------------------------------------------------------ sound */

  /**
   * Starts the audio output (PC speaker). Browsers allow this only after a user gesture, so the UI calls it when the
   * user runs or steps a program: right in the click, before anything is awaited, or Safari keeps it silent (#245).
   * Safe to call repeatedly.
   */
  async enableAudio() {
    if (this.audioCtx) { await this.wakeAudio(); return; }
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx || this._audioFailed) return;
    try {
      // (iPhone and iPad: without this, web audio is silent in silent mode)
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
      const ctx = new Ctx();
      this.audioCtx = ctx;
      if (!this._muted) ctx.resume().catch(() => {});
      await ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
      const node = new AudioWorkletNode(ctx, 'pc-speaker', { numberOfInputs: 0, outputChannelCount: [1] });
      node.connect(ctx.destination);
      this._audioNode = node;
      const ch = new MessageChannel();
      node.port.postMessage({ port: ch.port2 }, [ch.port2]);
      this._post({ cmd: 'audio', port: ch.port1, rate: ctx.sampleRate }, [ch.port1]);
      if (this._muted) await ctx.suspend();
    } catch (e) {
      this._audioFailed = true;
      console.warn('No sound:', e.message);
    }
  }

  /** Resumes the audio output if the browser has stopped it (iOS does when the app is left). Call from a user gesture. */
  async wakeAudio() {
    const ctx = this.audioCtx;
    if (ctx && !this._muted && ctx.state !== 'running') await ctx.resume().catch(() => {}); // ('suspended', Safari: also 'interrupted')
  }

  /** Playback statistics from the audio worklet: { underruns, queued } (for tests and diagnostics). */
  audioStats() {
    if (!this._audioNode) return Promise.resolve(null);
    return new Promise((resolve) => {
      setTimeout(() => resolve(null), 5000); // (a worklet of a stopped audio output may never answer)
      this._audioNode.port.onmessage = (e) => resolve(e.data);
      this._audioNode.port.postMessage({ stats: true });
    });
  }

  /** MIDI out: 'synth' (built-in OPL2 General MIDI), 'external' (messages go to onMidi(messages)) or 'off'. */
  /** Compile hot code to WebAssembly (the worker's machine: on unless turned off). */
  get jit() { return this._jit ?? true; }
  set jit(v) { this._jit = !!v; this._post({ cmd: 'jit', on: !!v }); }
  /** Run hot loops on several cores (experimental). helpers: how many workers are helping right now. */
  set multicore(v) { this._post({ cmd: 'multicore', on: !!v }); }
  loopStats() { return this._call('loopStats'); }
  /** The JIT's counters (see Machine.jitStats). */
  jitStats() { return this._call('jitStats'); }
  get midiMode() { return this._midiMode || 'synth'; }
  set midiMode(v) { this._midiMode = v; this._post({ cmd: 'midiMode', mode: v }); }
  /** Bytes from a MIDI input device. */
  midiIn(bytes) { this._post({ cmd: 'midiIn', bytes: [...bytes] }); }

  get muted() { return !!this._muted; }
  set muted(v) {
    this._muted = !!v;
    this._post({ cmd: 'mute', on: this._muted });
    if (this.audioCtx) (this._muted ? this.audioCtx.suspend() : this.audioCtx.resume()).catch(() => {});
  }

  /* ------------------------------------------------------------ rendering (from the mirrored state) */

  /* the mouse: to a point of the screen (0..1), by mickeys (Pointer Lock), the buttons (bit 0 left, 1 right, 2 middle) */
  /**
   * The memory view shows `len` bytes at linear address `addr` (null: the first megabyte's mirror is enough); resolves once
   * a snapshot with them has arrived (then every snapshot brings them).
   */
  memWindow(addr, len) { return this._call('memWindow', { addr, len }); }
  /** The debugger changes a register, the flags or memory; resolves once the new state has arrived. */
  edit(change) { return this._call('edit', { change }); }
  mouseTo(fx, fy) { this._post({ cmd: 'mouse', to: [fx, fy] }); }
  mouseBy(dx, dy) { this._post({ cmd: 'mouse', by: [dx, dy] }); }
  mouseButtons(b) { this._post({ cmd: 'mouse', buttons: b }); }

  size() {
    if (this.video.graphics) return { width: this.frame.width, height: this.frame.height };
    return { width: this.video.cols * this.video.cell, height: 400 };
  }

  /** Draws the graphics picture (any mode and size: 320x200, 640x480, Mode X …) into `img` (ImageData of size()). */
  renderMode13(img) {
    const d = new Uint32Array(img.data.buffer);
    if (this.frame.bits > 8) { drawHighColour(d, this.frame.pixels, this.frame.bits); return; }
    const pal = this.frame.pal || this.pal;
    if (pal !== this.lastPal || !this.pal32) {
      const e = this.frame.palBits === 8 ? (v) => v : (v) => (v << 2) | (v >> 4);
      this.pal32 = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        const r = pal[i * 3], g = pal[i * 3 + 1], b = pal[i * 3 + 2];
        this.pal32[i] = (255 << 24) | (e(b) << 16) | (e(g) << 8) | e(r);
      }
      this.lastPal = pal;
    }
    const p = this.pal32, px = this.frame.pixels, n = Math.min(px.length, d.length);
    for (let i = 0; i < n; i++) d[i] = p[px[i]]; // (the core applied the PEL mask to the frame's colours)
  }
}
