// core/machine.js - the emulated PC. A thin JavaScript facade over the C++ core compiled to WebAssembly
// (core/src/*.cpp -> js/core/pocketasm-core.wasm). Works in Node, in workers and on the main thread.
//
// Registers, memory and the palette are typed-array views straight into the wasm memory, so
// `machine.cpu.r[0]`, `machine.mem[0xa0000]` etc. read and write the core's state without copying.

import { Batch } from './batch.js';
import { MEM_SIZE, DOS_SEG, DOS_SEG_MIN, DOS_SEG_MAX, keyToScancode, keyToAscii } from '../x86.js';
import { DosFs, isExe } from './dosfs.js';
import { Jit } from './jit/jit.js';

const WASM_URL = new URL('./pocketasm-core.wasm', import.meta.url);

async function loadBytes() {
  if (WASM_URL.protocol === 'file:' && typeof process !== 'undefined' && process.versions?.node) {
    const { readFile } = await import('node:fs/promises');
    return readFile(WASM_URL);
  }
  const res = await fetch(WASM_URL);
  if (!res.ok) throw new Error(`Could not load the emulator core (${res.status})`);
  return res.arrayBuffer();
}

// compiled once; every Machine gets its own instance (and memory)
const wasmBytes = await loadBytes();
const wasmModule = await WebAssembly.compile(wasmBytes);
/** Identifies this build of the core (SHA-256 of the wasm): a saved state only fits the build that saved it. */
export const coreId = [...new Uint8Array(await crypto.subtle.digest('SHA-256', wasmBytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

const LOAD_WAIT_MS = 15000; // how long loading waits for a disk that doesn't answer
const RESULTS = ['ok', 'breakpoint', 'until', 'exit', 'error', 'halt', 'wait', 'running', 'start', 'loop'];
const DEFAULT_XMS = 11200, DEFAULT_EMS = 4096; // KB (16 MB of RAM in all)
const DOS_ERRORS = { 2: 'file not found', 3: 'path not found', 4: 'too many programs started', 7: 'memory blocks destroyed', 8: 'not enough memory', 11: 'not a valid program (bad format)' };

function cString(buf, ptr) {
  const b = new Uint8Array(buf, ptr, 256);
  let s = '';
  for (let i = 0; i < b.length && b[i]; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** Breakpoints by linear address. A Set whose changes go to the core's breakpoint bitmap. */
class Breakpoints extends Set {
  constructor(x) { super(); this.x = x; }
  add(a) { if (this.x) this.x.pa_bp_set(a, 1); return super.add(a); }
  delete(a) { if (this.x) this.x.pa_bp_set(a, 0); return super.delete(a); }
  clear() { if (this.x) this.x.pa_bp_clear(); super.clear(); }
}

class CPU {
  constructor(x) {
    this.x = x;
    const buf = x.memory.buffer;
    this.r = new Uint32Array(buf, x.pa_regs(), 8); // eax ecx edx ebx esp ebp esi edi
    this.s = new Uint16Array(buf, x.pa_segs(), 6); // es cs ss ds fs gs
  }
  get ip() { return this.x.pa_get_ip(); }
  set ip(v) { this.x.pa_set_ip(v); }
  get fl() { return this.x.pa_get_fl(); }
  set fl(v) { this.x.pa_set_fl(v); }
  get icount() { return this.x.pa_get_icount(); }
  set icount(v) { this.x.pa_set_icount(v); }
  get halted() { return !!this.x.pa_get_halted(); }
  set halted(v) { this.x.pa_set_halted(v ? 1 : 0); }
  get waiting() { return !!this.x.pa_get_waiting(); }
  /** A BIOS/DOS service waits for a key (not for a timed delay). */
  get waitingForKey() { return this.x.pa_get_waiting() === 1; }
  get error() { return this.x.pa_get_has_error() ? cString(this.x.memory.buffer, this.x.pa_error()) : null; }
  get sp() { return this.r[4] & 0xffff; }
  set sp(v) { this.r[4] = (this.r[4] & 0xffff0000) | (v & 0xffff); }
  linIP() { return ((this.s[1] << 4) + this.ip) & 0xfffff; }
  reset() { this.x.pa_cpu_reset(); }
  /** Executes one instruction, without the machine around it (interrupt stubs are not handled). */
  exec() { this.x.pa_cpu_exec(); }
  step() { this.x.pa_cpu_step(); }
  intr(n) { this.x.pa_cpu_intr(n); }
}

/**
 * What DOS loads of a program file: an .exe (MZ or ZM header) up to the end of the load image its header gives; data
 * appended to it (Second Reality: 1.4 MB of music and pictures after a 27 KB program) stays in the file. Other files as
 * they are.
 */
export function loadImage(bytes) {
  if (bytes.length < 0x1c || !((bytes[0] === 0x4d && bytes[1] === 0x5a) || (bytes[0] === 0x5a && bytes[1] === 0x4d))) return bytes;
  const pages = bytes[4] | (bytes[5] << 8), last = bytes[2] | (bytes[3] << 8);
  const end = pages * 512 - (last ? 512 - last : 0);
  return end > 0 && end < bytes.length ? bytes.subarray(0, end) : bytes;
}

export class Machine {
  constructor() {
    let x = null;
    const hostTime = (ptr) => {
      const d = new Date();
      new Int32Array(x.memory.buffer, ptr, 8).set([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getDay(),
        d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]);
    };
    const hostDos = (ah) => {
      const d = this.dos, r = d.int21(ah, this);
      if (d.wroteHi >= d.wroteLo) { x.pa_jit_written(d.wroteLo, d.wroteHi - d.wroteLo + 1); d.wroteLo = 0x100000; d.wroteHi = -1; }
      return r;
    };
    // the JIT (js/core/jit/): made when the core first asks for compiled code
    const hostJit = (cs, ip) => {
      const j = (this.jit ??= new Jit(x));
      j.loop = this._loop; j.onRegion = this.onRegion;
      j.track = this.tracked && { read: this.tracked.read.byteOffset, written: this.tracked.written.byteOffset };
      return this.jitDeferred ? j.defer(cs, ip) : j.compile(cs, ip);
    };
    const hostJitSmc = (lin, len) => this.jit?.invalidate(lin, len);
    x = new WebAssembly.Instance(wasmModule, { env: { host_time: hostTime, host_dos: hostDos, host_jit: hostJit, host_jit_smc: hostJitSmc } }).exports;
    x._initialize?.();
    this.x = x;
    const buf = x.memory.buffer;
    this.mem = new Uint8Array(buf, x.pa_mem(), MEM_SIZE);
    /** All of physical memory: the first MB, the HMA, extended memory (XMS blocks, EMS pages). */
    this.physMem = new Uint8Array(buf, x.pa_mem(), x.pa_mem_total());
    this.pal = new Uint8Array(buf, x.pa_pal(), 768);
    /** Character generator RAM: 8 font blocks of 256 glyphs × 32 bytes (INT 10h AH=11h). */
    this.fontRam = new Uint8Array(buf, x.pa_font_ram(), 0x10000);
    this.cpu = new CPU(x);
    this.breakpoints = new Breakpoints(x);
    this.output = '';
    this.onOutput = null;
    this._out = new Uint8Array(buf, x.pa_out(), 65536);
    /** The DOS file system (drive C:, mounted drives, handles). Can be replaced to share drives. */
    this.dos = new DosFs();
    /** The batch file that runs (batch.js), or null. */
    this.batch = null;
    /** Called when a batch file has loaded a program, before its first instruction (the worker sets breakpoints then). */
    this.onProgram = null;
    /** How many instructions an autoexec program may run before it must have ended or stayed resident. */
    this.autoexecBudget = 100e6;
  }

  /** Sets the carry flag that the current INT returns (for the DOS functions in dosfs.js). */
  setCarry(on) { this.x.pa_set_cf(on ? 1 : 0); }
  /** Whether a program pointed standard input and output somewhere else than the console (dosfs.js). */
  redirect(stdin, stdout) { this.x.pa_stdin_redirect(stdin ? 1 : 0); this.x.pa_stdout_redirect(stdout ? 1 : 0); }

  /** Standard input for the program: a string or bytes (read like a redirected file, EOF at the end), or null for the keyboard. */
  setStdin(data) {
    if (data == null) { this.x.pa_stdin_set(-1); return; }
    const bytes = typeof data === 'string' ? Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff) : data;
    const n = Math.min(bytes.length, 65536);
    new Uint8Array(this.x.memory.buffer, this.x.pa_stdin_buf(), n).set(bytes.subarray(0, n));
    this.x.pa_stdin_set(n);
  }

  /** Characters the program wrote to stdout since the last call move from the core into `output`. */
  _drain() {
    const n = this.x.pa_get_out_len();
    if (!n) return '';
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this._out[i]);
    this.x.pa_clear_out();
    this.output += s;
    if (this.onOutput) for (let i = 0; i < n; i++) this.onOutput(this._out[i]);
    return s;
  }

  reset() { this.x.pa_reset(); this.output = ''; }

  /** Compiles hot code to WebAssembly (plain real mode, not while debugging); off by default. */
  get jitEnabled() { return !!this._jitOn; }
  set jitEnabled(on) { this._jitOn = !!on; this.x.pa_jit_enable(on ? 1 : 0); }
  /**
   * To run a loop a few iterations at a time (#227): { cs, head, exit } (offsets in the segment; exit: where the loop
   * goes when it's done), or null. With it set, run() returns 'loop' on arriving at the exit, and on arriving at the head
   * when `loopLeft` iterations have run. Compiled code is made anew for it. The head must be an ordinary instruction,
   * not a rep string instruction or an int. Plain real mode.
   * contain: for a helper machine: run() also returns 'loop' before anything only the real machine may do (see
   * Machine::forbidden) and on an exception.
   */
  setLoop(loop) {
    // (the same loop again: the compiled code stays)
    const id = loop ? `${loop.cs}:${loop.head}:${loop.exit}:${!!loop.contain}` : '';
    if (id === (this._loopId ?? '')) return;
    this._loopId = id;
    const key = (ip) => ((loop.cs << 16) | ip) >>> 0;
    this.x.pa_loop(loop ? key(loop.head) : 0xffffffff, loop ? key(loop.exit) : 0xffffffff, loop?.contain ? 1 : 0);
    this._loopLeft = new Uint32Array(this.x.memory.buffer, this.x.pa_loop_left(), 1);
    const old = this._loop;
    this._loop = loop ? { head: loop.cs * 0x10000 + loop.head, exit: loop.cs * 0x10000 + loop.exit, left: this._loopLeft.byteOffset, contain: !!loop.contain } : null;
    if (this.jit) this.jit.loop = this._loop; // (code queued to be compiled is compiled for the loop as it is then)
    // only compiled code with a head or an exit in it is different with and without the loop: that goes
    for (const l of [old, this._loop]) {
      for (const at of l ? [l.head, l.exit] : []) {
        if (at < 0) continue;
        const cs = Math.floor(at / 0x10000), ip = at % 0x10000;
        this.jit?.invalidate(((cs << 4) + ip) & 0xfffff, 1);
        this.x.pa_jit_forget(((cs << 16) | ip) >>> 0);
      }
    }
  }
  /** Standing at the loop's exit: the next run() goes on from there. */
  passLoopExit() { this.x.pa_loop_pass(); }
  /** How many more iterations may start (see setLoop). */
  get loopLeft() { return this._loopLeft[0]; }
  set loopLeft(n) { this._loopLeft[0] = n; }
  /**
   * Read tracking (the worker experiment, #227): on, the machine records in `tracked` which bytes of the first MB it
   * writes, and which it reads before writing them ({ read, written }: a bit per byte). Compiled code is made anew.
   */
  set tracking(on) {
    this.x.pa_track(on ? 1 : 0);
    const buf = this.x.memory.buffer;
    this.tracked = on ? { read: new Uint8Array(buf, this.x.pa_track_read(), 0x20000), written: new Uint8Array(buf, this.x.pa_track_written(), 0x20000) } : null;
    this.flushJit();
  }
  /** Drops all compiled code (it's compiled again when it gets hot). */
  flushJit() { this.jit?.reset(); this.x.pa_jit_flush(); this.jitEnabled = this._jitOn; }
  /** Skips the rounds of loops that only wait (for the retrace, the timer, a key): the same result with less work. On by default. */
  set idleSkip(on) { this.x.pa_idle_skip(on ? 1 : 0); }
  /**
   * Deferred compiling (jitDeferred = true): hot code waits in a queue until jitDrain(ms) compiles it, between time
   * slices; else it's compiled the moment it gets hot. Returns the milliseconds it took.
   */
  jitDrain(ms) { return this.jit?.drain(ms) ?? 0; }
  /** { compiled, failed, dropped, ms, instrs (compiled instructions), regions (compiled now), runs (calls into compiled code), ran (instructions they ran) } */
  jitStats() {
    const v = new Float64Array(this.x.memory.buffer, this.x.pa_jit_stats(), 2);
    return { compiled: 0, failed: 0, dropped: 0, ms: 0, instrs: 0, ...this.jit?.stats, regions: this.jit?.regions.size ?? 0, runs: v[0], ran: v[1] };
  }

  /**
   * The whole machine as it is now: { coreId, mem (a copy of the core's memory: CPU, RAM, video, sound chips, BIOS and
   * DOS data), dos (handles, DTA, … from dosfs.js), output }. Only call it between run()/step calls.
   */
  saveState() {
    return { coreId, mem: new Uint8Array(this.x.memory.buffer).slice(), dos: this.dos.saveState(), output: this.output.slice(-65536), batch: this.batch?.save() ?? null };
  }

  /**
   * Restores saveState()'s machine. Settings of the host stay as they are: the speed, the breakpoints, the audio
   * sample rate, where MIDI goes. Throws if the state comes from another build of the core.
   */
  loadState(s) {
    if (s.coreId !== coreId || s.mem.length !== this.x.memory.buffer.byteLength) throw new Error('This state was saved by another version of PocketASM');
    const ipf = this.ipf, bps = [...this.breakpoints];
    new Uint8Array(this.x.memory.buffer).set(s.mem);
    this.jit?.reset(); this.x.pa_jit_flush(); this.jitEnabled = this._jitOn; // (compiled code isn't part of a state)
    this._loopId = undefined; this.setLoop(null); // (nor is a loop's range)
    this.ipf = ipf;
    this.breakpoints.clear(); for (const a of bps) this.breakpoints.add(a);
    if (this._audioRate) this.audioRate = this._audioRate;
    if (this._midiMode) this.midiMode = this._midiMode;
    this.x.pa_collect(this._onStart ? 1 : 0);
    if (this._stopOnInt3 !== undefined) this.stopOnInt3 = this._stopOnInt3;
    this.dos.loadState(s.dos);
    this.output = s.output;
    this.batch = s.batch ? Batch.restore(this, s.batch) : null;
  }

  /**
   * Load a program. org 0x100 -> .COM style, 0x7C00 -> boot sector style, anything else: raw at 1000:org.
   * exe: an .exe (MZ) file, loaded like DOS does (PSP at 01A2:0000, the image at 01B2:0000, relocated).
   * cwd: the current drive and directory the program starts in (e.g. 'C:\\GAMES'; default C:\\, also when it doesn't exist).
   * path: the program's own full path, which DOS puts after the environment (programs look for their files next to it).
   * autoexec: DOS programs that run first, one after the other, like AUTOEXEC.BAT: [{ bytes, cmdline, path, cwd }]. Each
   * must end or stay resident (a TSR, INT 21h/31h) within `autoexecBudget` instructions; the program runs after them.
   * memory: { xms, ems } in KB (0 = no XMS / EMS driver); default 12 MB XMS and 4 MB EMS, together at most 16 MB.
   * segment: the PSP's segment for a DOS program (default 01A2h; autoexec programs come first and push it up), or the
   * segment of a boot sector (default 0) or raw program (default 1000h).
   * batch: run a batch file instead of a program ({ path, args, sources }, see batch.js; `bytes` and `org` don't matter).
   */
  load(bytes, org, options) {
    if (!this._load(bytes, org, options).next().done) throw new Error(`${this.dos.waiting.path} isn't read yet (loadFromDisks() waits for it)`);
  }
  /** load(), when a disk may have to be read for it: the start folder, a batch file, what autoexec programs use. */
  async loadFromDisks(bytes, org, options = {}) {
    for (const at of [options.batch?.path, options.cwd && options.cwd.replace(/\\?$/, '\\X')]) {
      const m = /^([A-Z]):\\(.*)$/i.exec(at || ''), d = m && this.dos.drives[m[1].toUpperCase()];
      if (d?.lazy) await d.ready(m[2].toUpperCase());
    }
    const steps = this._load(bytes, org, options);
    while (!steps.next().done) {
      const { path } = this.dos.waiting;
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${path} can't be read`)), LOAD_WAIT_MS); });
      try { await Promise.race([this.dos.settled(), late]); } finally { clearTimeout(timer); }
    }
  }
  /** load(), step by step: it stops where a disk has to be read first. */
  *_load(bytes, org, { cmdline = '', exe = false, cwd = '', path = '', autoexec = [], memory = {}, batch = null, segment = null, mouse = true } = {}) {
    const dosProgram = org === 0x100 || exe;
    if (segment !== null && (dosProgram || batch) && !(segment >= DOS_SEG_MIN && segment <= DOS_SEG_MAX)) throw new Error('Load segment: a DOS program can be loaded from 00A0h to 9000h');
    if (this._loop) this.setLoop(null); // (the loop belonged to the program before)
    this.x.pa_set_dos_segment(dosProgram || batch ? segment ?? DOS_SEG : DOS_SEG);
    this.output = '';
    this.batch = null;
    if (batch) {
      this.setExtMemory(memory.xms ?? DEFAULT_XMS, memory.ems ?? DEFAULT_EMS);
      this.x.pa_reset();
      if (!mouse) this._removeMouse();
      this.dos.reset(0);
      this.autoexecInfo = [];
      for (const a of autoexec) this.autoexecInfo.push(yield* this._runFirst(a));
      this.dos.chdir('C:\\');
      const b = new Batch(this, batch); // (resolves its path from C:\)
      if (cwd) this.dos.chdir(cwd);
      this.batch = b;
      return;
    }
    if (exe) bytes = loadImage(bytes); // (what DOS loads: data appended to an .exe stays in the file)
    if (bytes.length > 0xa0000) throw new Error('Program does not fit into conventional memory');
    this.setExtMemory(memory.xms ?? DEFAULT_XMS, memory.ems ?? DEFAULT_EMS);
    /** Where the autoexec programs ended up: [{ psp, resident }] (a resident program's code stays at its PSP). */
    this.autoexecInfo = [];
    if (dosProgram && autoexec.length) {
      this.x.pa_reset();
      if (!mouse) this._removeMouse();
      this.dos.reset(0);
      for (const a of autoexec) this.autoexecInfo.push(yield* this._runFirst(a));
      this.dos.chdir('C:\\');
      const e = this._exec(bytes, exe);
      if (e) throw new Error(e === 8 ? 'Program does not fit into the memory the autoexec programs left' : `Program: ${DOS_ERRORS[e] || 'error ' + e}`);
      this.dos.dta = { seg: this.loadSeg, off: 0x80 };
    } else {
      const n = this.toLoadBuf(bytes);
      if (exe) { if (!this.x.pa_load_exe(n)) throw new Error('Not a valid .exe file, or it does not fit into conventional memory'); }
      else if (!this.x.pa_load(n, org, segment ?? -1)) throw new Error('Program does not fit into conventional memory');
      if (!mouse) this._removeMouse();
      this.dos.reset(this.loadSeg);
    }
    if (cwd) this.dos.chdir(cwd);
    if (dosProgram) {
      if (path) this.setProgramPath(path);
      this.setCommandLine(cmdline);
    }
  }

  /**
   * No mouse driver: INT 33h points at a plain IRET (F000:FF60, the handler of an unused interrupt), which is how a PC
   * without one looks. For games that ignore the keyboard's cursor keys while there is a mouse (#243). A driver that a
   * program installs itself still works.
   */
  _removeMouse() { this.mem.set([0x60, 0xff, 0x00, 0xf0], 0x33 * 4); }

  /** XMS and EMS sizes in KB (0 = none), from the next load on. Together at most 16 MB (EMS in steps of 16 KB). */
  setExtMemory(xms, ems) {
    this.x.pa_set_ext_memory(Math.max(0, xms | 0), Math.max(0, ems | 0));
    this.dos.emsDevice = this.x.pa_get_ems_size() > 0;
  }
  get xmsSize() { return this.x.pa_get_xms_size(); }
  get emsSize() { return this.x.pa_get_ems_size(); }

  /** Starts a DOS program from `bytes` (a .COM, or an .exe by its signature) at load time. Returns 0 or a DOS error code. */
  _exec(bytes, exe = isExe(bytes)) {
    return this.x.pa_exec_top(this.toLoadBuf(bytes), exe ? 1 : 0);
  }

  /** Runs an autoexec program until it ends or stays resident ({ psp, resident }); throws if it doesn't. */
  *_runFirst({ bytes, cmdline = '', path = '', cwd = '' }) {
    const name = path || 'autoexec program';
    const e = this._exec(bytes);
    if (e) throw new Error(`${name}: ${DOS_ERRORS[e] || 'error ' + e}`);
    const psp = this.x.pa_get_psp();
    if (path) this.setProgramPath(path, psp);
    this.setCommandLine(cmdline, psp);
    this.dos.dta = { seg: psp, off: 0x80 };
    this.dos.chdir(cwd || 'C:\\');
    let res = 'ok';
    for (let done = 0; (res === 'ok' || res === 'breakpoint') && done < this.autoexecBudget; done += 1e6) {
      res = this.run(1e6);
      while (res === 'wait' && this.dos.waiting) { yield; res = this.run(1e6); } // (for a disk)
    }
    if (res === 'exit') {
      this.x.pa_continue();
      return { psp, resident: this._resident(psp) };
    }
    if (res === 'error') throw new Error(`${name}: ${this.cpu.error}`);
    if (res === 'wait') throw new Error(`${name} waits for a key (autoexec programs must end or stay resident by themselves)`);
    throw new Error(`${name} is still running after ${this.autoexecBudget / 1e6} million instructions (autoexec programs must end or stay resident)`);
  }

  /** Did the program that ended stay resident? (Then its memory block still belongs to it.) */
  _resident(psp) {
    const mcb = (psp - 1) << 4;
    return (this.mem[mcb + 1] | (this.mem[mcb + 2] << 8)) === psp;
  }

  /** The batch file goes on to its next program: 'ok' (it started, or more lines wait), or 'exit' (the batch file ended). */
  _batchNext() {
    this.x.pa_continue();
    const r = this.batch.next();
    return r === 'done' ? 'exit' : r === 'wait' ? 'wait' : 'ok';
  }
  /** Runs `f` (run, a step), with the batch file around it: when its program ends, the next one starts. */
  _withBatch(f) {
    const b = this.batch;
    if (b && !b.running) {
      if (b.done) return 'exit';
      const r = this._batchNext();
      if (r !== 'ok' || !b.running) return r;
      if (f === null) return r;
    }
    const r = RESULTS[(f ?? (() => this.x.pa_step_one()))()];
    this._drain();
    if (r !== 'exit' || !b) return r;
    b.ended(this.x.pa_get_exit_code(), this._resident(b.s.program.psp));
    return this._batchNext();
  }

  /** The command line in the PSP: length at 80h, the text (starting with a space) from 81h, ended by CR. */
  setCommandLine(cmdline, pspSeg = this.loadSeg) {
    const psp = pspSeg << 4;
    const text = cmdline ? (' ' + cmdline.trim()).slice(0, 126) : '';
    this.mem[psp + 0x80] = text.length;
    for (let i = 0; i < text.length; i++) this.mem[psp + 0x81 + i] = text.charCodeAt(i) & 0xff;
    this.mem[psp + 0x81 + text.length] = 0x0d;
  }

  /**
   * Copies a program into the core's load buffer (for pa_load, pa_exec …): an .exe up to the end of its load image (data
   * appended to the file stays there, like DOS does it). Returns the number of bytes copied.
   */
  toLoadBuf(bytes) {
    bytes = loadImage(bytes);
    if (bytes.length > 0xa0000) throw new Error('Program does not fit into conventional memory');
    new Uint8Array(this.x.memory.buffer, this.x.pa_load_buf(), bytes.length).set(bytes);
    return bytes.length;
  }
  /** The command line for INT 21h/4Bh (length byte, text, CR). */
  tailBuf() { return new Uint8Array(this.x.memory.buffer, this.x.pa_tail_buf(), 128); }

  /** Writes the program's path after the environment variables (the environment block: vars, 0, word 1, path, 0). */
  setProgramPath(path, pspSeg = this.loadSeg) {
    const mem = this.mem, psp = pspSeg << 4;
    const env = (mem[psp + 0x2c] | (mem[psp + 0x2d] << 8)) << 4;
    let i = env;
    while (i < env + 0x400 && !(mem[i] === 0 && mem[i + 1] === 0)) i++;
    i += 2;
    mem[i] = 1; mem[i + 1] = 0;
    const text = path.toUpperCase().slice(0, 127);
    for (let k = 0; k < text.length; k++) mem[i + 2 + k] = text.charCodeAt(k) & 0xff;
    mem[i + 2 + text.length] = 0;
    // DOS 4+: the program's name in its memory block (MEM and friends show it)
    const name = text.slice(text.lastIndexOf('\\') + 1).split('.')[0].slice(0, 8);
    const mcb = (pspSeg - 1) << 4;
    for (let k = 0; k < 8; k++) mem[mcb + 8 + k] = k < name.length ? name.charCodeAt(k) : 0;
  }

  /* the mouse (INT 33h driver) */
  /** Moves the mouse to a point of the screen: fx, fy from 0 to 1 (left/top to right/bottom). */
  mouseTo(fx, fy) { this.x.pa_mouse_to(fx, fy); }
  /** Moves the mouse by dx, dy mickeys (Pointer Lock movement). */
  mouseBy(dx, dy) { this.x.pa_mouse_by(dx, dy); }
  /** The buttons held: bit 0 left, 1 right, 2 middle. */
  mouseButtons(b) { this.x.pa_mouse_buttons(b); }
  /** { installed, visible, x, y, width, height, hotX, hotY, textScreen, textCursor, buttons, masks (32 words) } */
  get mouse() {
    const v = new Int32Array(this.x.memory.buffer, this.x.pa_mouse_info(), 48);
    return { installed: !!v[0], visible: !!v[1], x: v[2], y: v[3], width: v[4], height: v[5], hotX: v[6], hotY: v[7],
      textScreen: v[8] & 0xffff, textCursor: v[9] & 0xffff, buttons: v[10], masks: Array.from(v.subarray(11, 43), (w) => w & 0xffff) };
  }

  /**
   * The FPU: { used (an FPU instruction ran since the load), st: [ST0..ST7 values], empty: [8 booleans], sw, cw, tw }.
   */
  get fpu() {
    const v = new Float64Array(this.x.memory.buffer, this.x.pa_fpu_state(), 12);
    const sw = v[8], tw = v[10], top = (sw >> 11) & 7;
    return { used: !!v[11], st: Array.from(v.subarray(0, 8)), empty: Array.from({ length: 8 }, (_, i) => ((tw >> (((top + i) & 7) * 2)) & 3) === 3), sw, cw: v[9], tw };
  }

  /**
   * The debugger changes the machine (paused): { reg: 0-7 (eax…edi), 8-13 (es…gs, real mode), 14 (eip), value } or
   * { fl } or { poke: { lin, bytes, linear } } (linear: through paging; else an address in the first megabyte).
   */
  edit({ reg, value, fl, poke }) {
    if (reg !== undefined) {
      if (reg < 8) this.cpu.r[reg] = value >>> 0;
      else if (reg < 14) this.x.pa_set_seg(reg - 8, value);
      else this.x.pa_set_ip(value >>> 0);
    }
    if (fl !== undefined) this.x.pa_set_fl((fl & 0x3d7fd5) | 2); // (the defined bits but VM; bit 1 is always set)
    if (poke) poke.bytes.forEach((b, i) => {
      if (poke.linear) this.x.pa_poke((poke.lin + i) >>> 0, b);
      else this.x.pa_poke_phys(poke.lin + i, b);
    });
  }

  /** `n` bytes (at most 256) at a linear address, through paging: { bytes, mapped } (the debugger's memory view). */
  peekLinear(lin, n) {
    n = this.x.pa_peek(lin >>> 0, n);
    const v = new Uint8Array(this.x.memory.buffer, this.x.pa_peek_buf(), 512);
    return { bytes: v.slice(0, n), mapped: v.slice(256, 256 + n) };
  }

  /** SSE: { used (an SSE instruction ran since the reset), xmm: [8 × [4 dwords, the lowest first]], mxcsr, cr4 }. */
  get sse() {
    const v = new Uint32Array(this.x.memory.buffer, this.x.pa_sse_state(), 35);
    return { used: !!v[33], xmm: Array.from({ length: 8 }, (_, i) => Array.from(v.subarray(4 * i, 4 * i + 4))), mxcsr: v[32], cr4: v[34] };
  }

  /**
   * Protected mode for the debugger: { active (PE, or a segment with a protected-mode base or limit), cr0, gdt, idt
   * ({ base, limit }), csD, ssB, segs: [{ base, limit, big }] (ES CS SS DS FS GS) }.
   */
  get pm() {
    const v = new Uint32Array(this.x.memory.buffer, this.x.pa_pm_state(), 36);
    const segs = Array.from({ length: 6 }, (_, i) => ({ base: v[8 + 3 * i], limit: v[9 + 3 * i], big: v[10 + 3 * i] !== 0xffff }));
    const active = !!(v[0] & 1) || v[5] !== 0 || segs.some((s) => s.big) || !!v[6] || !!v[7]; // (also 32-bit real mode)
    return { active, cr0: v[0], gdt: { base: v[1], limit: v[2] }, idt: { base: v[3], limit: v[4] },
      csD: !!v[6], ssB: !!v[7], segs, cpl: v[26], tr: v[27], ldtr: v[28], cr2: v[29], cr3: v[30],
      trBase: v[31], trLimit: v[32], ldt: { base: v[33], limit: v[34] }, iopl: (v[35] >> 12) & 3,
      // the descriptor tables (8 bytes an entry, at most 256), only in protected mode
      tables: v[0] & 1 ? { gdt: this._table(0), idt: this._table(1), ldt: this._table(2) } : null };
  }
  _table(kind) {
    const n = this.x.pa_pm_table(kind, 256);
    return new Uint8Array(this.x.memory.buffer, this.x.pa_pm_table_buf(), n * 8).slice();
  }

  /** Called by the UI on key events. `code` is KeyboardEvent.code, `key` KeyboardEvent.key. */
  key(code, key, down) { this.x.pa_key(keyToScancode(code), keyToAscii(key), down ? 1 : 0); }
  /** Key event with a scan code and ASCII value (used by the worker). */
  keyRaw(scancode, ascii, down) { this.x.pa_key(scancode, ascii, down ? 1 : 0); }

  /**
   * Executes up to `budget` instructions. Returns 'ok' | 'breakpoint' | 'until' | 'exit' | 'error' | 'halt' | 'wait'.
   * After stopping in front of a breakpoint (or a step-over target), the next run() executes that instruction
   * instead of stopping at the same address again, so "continue" works directly.
   */
  run(budget) {
    for (const end = this.cpu.icount + budget; ;) {
      const r = this._withBatch(() => this.x.pa_run(budget));
      if (r !== 'start') return r;
      this._onStart?.();
      if ((budget = end - this.cpu.icount) <= 0) return 'ok';
    }
  }
  /**
   * Called when the running program starts another one that it loaded into memory itself (not with INT 21h/4Bh), before
   * that one's first instruction: collect.js makes a file of it. null: off, the default.
   */
  set onStart(f) { this._onStart = f; this.x.pa_collect(f ? 1 : 0); }
  /** Executes exactly one instruction (a `rep` string instruction counts as one). */
  stepOne() { return this._step(null); } // (before a batch file's first program: goes to its first instruction)
  _step(f) {
    const r = this._withBatch(f);
    if (r !== 'start') return r;
    this._onStart?.();
    return 'ok';
  }
  /** Step over calls and interrupts. Returns 'running' if a subroutine was entered: run() then stops with 'until' after it. */
  stepOver(nextAddr) { return this.batch && !this.batch.running ? this.stepOne() : this._step(() => this.x.pa_step_over(nextAddr)); }

  /* PC speaker audio: set the output sample rate, then call renderAudio() after running to get the new samples. */
  set audioRate(v) { this._audioRate = v; this.x.pa_audio_set_rate(v); }
  /**
   * The samples since the last call (a view into the core's buffer: copy it before running again), or null if there
   * are none or they are all silent (unless `keepSilence`). `audioSilent` tells whether the last samples were silent.
   */
  renderAudio(keepSilence = false) {
    const n = this.x.pa_audio_render();
    this.audioSilent = !n || !!this.x.pa_audio_silent();
    if (!n || (this.audioSilent && !keepSilence)) return null;
    return new Float32Array(this.x.memory.buffer, this.x.pa_audio_buf(), n);
  }
  /** Skip the samples not rendered yet (after a pause). */
  syncAudio() { this.x.pa_audio_sync(); }
  /* MIDI: the MPU-401 (330h) and the DSP's MIDI commands write to MIDI out. */
  static MIDI_MODES = ['off', 'synth', 'external'];
  /** Where MIDI out goes: 'synth' (built-in OPL2 General MIDI, the default), 'external' (takeMidiOut()) or 'off'. */
  get midiMode() { return this._midiMode || 'synth'; }
  set midiMode(v) { const i = Machine.MIDI_MODES.indexOf(v); this._midiMode = i < 0 ? 'synth' : v; this.x.pa_midi_mode(i < 0 ? 1 : i); }
  /** A byte from a MIDI input device (read by the program from 330h, or with the DSP's MIDI read commands). */
  midiIn(b) { this.x.pa_midi_in(b & 0xff); }
  /** In 'external' mode: the MIDI bytes written since the last call, as [{ t: PIT time, b: byte }]. */
  takeMidiOut() {
    const n = this.x.pa_midi_out_len();
    if (!n) return [];
    const buf = this.x.memory.buffer;
    const bytes = new Uint8Array(buf, this.x.pa_midi_out_bytes(), n), times = new Float64Array(buf, this.x.pa_midi_out_times(), n);
    const out = [];
    for (let i = 0; i < n; i++) out.push({ t: times[i], b: bytes[i] });
    this.x.pa_midi_out_clear();
    return out;
  }

  /** PIT time in PIT clocks (1.193182 MHz). */
  get pitTime() { return this.x.pa_pit_now(); }

  get until() { return this.x.pa_until_active() ? true : null; }
  set until(v) { if (v) this.x.pa_set_until(v.cs, v.ip, v.sp); else this.x.pa_clear_until(); }

  /** Instructions' worth of virtual time skipped while halted or waiting (not executed). */
  get idled() { return this.x.pa_idled(); }
  get ipf() { return this.x.pa_get_ipf(); }
  /** Instructions per virtual video frame. Changing it rescales the pending timer tick, so it applies at once. */
  set ipf(v) { this.x.pa_set_ipf(v); }
  get ticks() { return this.x.pa_get_ticks(); }
  get nextTick() { return this.x.pa_get_next_tick(); }
  get mode() { return this.x.pa_get_mode(); }
  get cursorX() { return this.x.pa_get_cursor() & 0xff; }
  get cursorY() { return this.x.pa_get_cursor() >> 8; }
  get paletteVersion() { return this.x.pa_get_palette_version(); }
  get pelMask() { return this.x.pa_get_pel_mask(); }
  get fontVersion() { return this.x.pa_get_font_version(); }
  /** Text rows (25, 28 or 50), scan lines per character, character map select (sequencer register 3). */
  get textRows() { return (this.x.pa_get_text_geom() >> 8) & 0xff; }
  get charHeight() { return this.x.pa_get_text_geom() & 0xff; }
  get charMapSel() { return this.x.pa_get_text_geom() >>> 16; }
  /** Text cursor: CRTC 0Ah (first line, bit 5 = off) << 8 | 0Bh (last line). */
  get cursorShape() { return this.x.pa_get_cursor_shape(); }

  /**
   * Renders the graphics picture (any mode: CGA, EGA, VGA, Mode X …) from the VGA memory and registers. live: with the
   * start address as it is now (else as latched at the last vertical retrace). Returns { width, height, pixels, pal }
   * (colour indices and their RGB colours with palBits bits, 6 or in VESA modes also 8; views into the core's memory, valid until the next call) and bits: 8,
   * or 15, 16 or 32 in VESA's modes without a palette, where `pixels` are the colours (5:5:5, 5:6:5 or x:8:8:8).
   */
  renderFrame(live = true) {
    this.x.pa_render_frame(live ? 1 : 0);
    const s = this.x.pa_frame_size(), width = s >>> 16, height = s & 0xffff, bits = this.x.pa_frame_bits();
    return { width, height, bits, palBits: this.x.pa_frame_pal_bits(), pixels: new (bits > 16 ? Uint32Array : bits > 8 ? Uint16Array : Uint8Array)(this.x.memory.buffer, this.x.pa_frame(), width * height),
      pal: new Uint8Array(this.x.memory.buffer, this.x.pa_frame_pal(), 768) };
  }
  /**
   * The video state the screen needs: graphics (else text), and for text: columns, 8- or 9-dot cells, blinking (else
   * bright backgrounds), monochrome underlines (and their scan line), where the characters are (base + start) and
   * the 16 colours' DAC indices (through the attribute controller).
   */
  get video() {
    const b = new Uint8Array(this.x.memory.buffer, this.x.pa_video_info(), 32);
    return { graphics: !!(b[0] & 1), cell: b[0] & 2 ? 8 : 9, blink: !!(b[0] & 4), mono: !!(b[0] & 8), cols: b[1],
      start: b[2] | (b[3] << 8), base: b[4] << 12, underline: b[5], mode: b[6], attrDac: [...b.subarray(8, 24)],
      stride: b[24] | (b[25] << 8), lineCompare: b[26] | (b[27] << 8), presetRow: b[28], pan: b[29] & 15, panSplit: !(b[29] & 0x80),
      scanLines: b[30] & 0x3f || 16, doubleScan: !!(b[30] & 0x80), lines: b[31] * 2 };
  }
  /** VGA plane 0-3 (64 KB each). */
  vgaPlane(p) { return new Uint8Array(this.x.memory.buffer, this.x.pa_vga_plane(p), 0x10000); }
  /** VGA register: group 'seq' | 'gc' | 'crtc' | 'attr', index. */
  vgaReg(group, i) { return this.x.pa_vga_reg(['seq', 'gc', 'crtc', 'attr'].indexOf(group), i); }
  get exited() { return this.batch ? this.batch.done : !!this.x.pa_get_exited(); }
  get exitCode() { return this.batch ? this.batch.s.level : this.x.pa_get_exit_code(); }
  get stopReason() {
    if (this.batch?.done) return this.batch.s.reason || 'Batch file ended';
    return cString(this.x.memory.buffer, this.x.pa_stop_reason());
  }
  get loadSeg() { return this.x.pa_get_load_seg(); }
  get loadBase() { return this.x.pa_get_load_base(); }
  get skipBreakpointOnce() { return !!this.x.pa_get_skip_bp(); }
  set skipBreakpointOnce(v) { this.x.pa_set_skip_bp(v ? 1 : 0); }
  set stopOnInt3(v) { this._stopOnInt3 = !!v; this.x.pa_set_stop_on_int3(v ? 1 : 0); }
  get running() { return !this.exited && !this.cpu.error; }
}
