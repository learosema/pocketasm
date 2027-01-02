// core/worker.js - runs the emulated PC in a Web Worker, so the UI stays responsive at any speed.
//
// Time: the machine is paced by real time. `ipf` instructions are one virtual video frame (70 Hz), so the core runs
// ipf × 70 / frameDiv instructions per second, independent of the display's refresh rate. When the host can't keep up,
// the machine runs slower instead of piling up debt.
//
// State goes to the UI as snapshots: registers, flags, video state, new stdout text and a copy of the 1 MiB memory.
// The memory buffers are transferred, and the UI sends each one back once it has a newer one (ping-pong, no copies
// on the UI side, no SharedArrayBuffer needed).
//
// Messages from the UI: {cmd, id?, ...}. Replies: {type: 'reply', id, result, error}. Unprompted: {type: 'snap'}, {type: 'stop', result}.

import { adaptIpf, AUTO_START, AUTO_WINDOW_MS } from './pace.js';
import { Machine } from './machine.js';
import { Drive, ATTR } from './dosfs.js';
import { DiskDrive } from './diskdrive.js';
import { MEM_SIZE } from '../x86.js';
import { collectPrograms } from '../collect.js';
import { createLoops } from './loops/app.js';

const m = new Machine();
m.jitEnabled = true; // (compiled hot code: on by default, Settings can turn it off)
m.jitDeferred = true; // (compiled between frames, a few ms at a time: a burst of new code doesn't stall a frame)

// DOS drives: the project's drives (C: and pasm.json "drives") come from the UI, which owns the project; what a program
// changes on them goes back to the UI ({type: 'fs'}), which saves it.
// Folders of the device (disks) are read here, when a program needs something (diskdrive.js).
let fsVersion = 0;
const disks = new Map(); // drive letter -> DiskDrive
let disksChanged = false; // the UI doesn't know yet how many files programs changed on them
let uiChange = false; // changes the UI makes aren't reported back
const pendingFs = new Map();
const written = new Map(); // what the program changed since it was loaded (goes into a saved state)
m.dos.onChange = (letter, path) => {
  fsVersion++;
  const d = m.dos.drives[letter];
  if (d?.lazy) { d.touched.add(path); disksChanged = true; written.set(`${letter}:${path}`, { letter, path }); return; }
  if (!uiChange) { pendingFs.set(`${letter}:${path}`, { letter, path }); written.set(`${letter}:${path}`, { letter, path }); }
};
/**
 * A program renames a folder: the UI does the same with the project's folder, which can have files that DOS doesn't see
 * (long names). Everything before it is sent first. In a saved state, it's the files that went and the ones that came.
 */
m.dos.onRenameDir = (letter, from, to) => {
  const d = m.dos.drives[letter];
  if (uiChange) return;
  if (!d.lazy) {
    sendFsChanges();
    postMessage({ type: 'fs', changes: [{ letter, path: to, from }] });
  }
  const inside = [...d.dirs, ...d.files.keys()].filter((p) => p.startsWith(from + '\\'));
  for (const p of [from, ...inside]) for (const path of [p, to + p.slice(from.length)]) written.set(`${letter}:${path}`, { letter, path });
};
function sendFsChanges() {
  if (disksChanged) {
    disksChanged = false;
    postMessage({ type: 'disks', changed: Object.fromEntries([...disks.values()].map((d) => [d.id, d.changes().length])) });
  }
  if (!pendingFs.size) return;
  const changes = [];
  for (const { letter, path } of pendingFs.values()) {
    const c = fileChange(letter, path);
    if (c) changes.push(c);
  }
  pendingFs.clear();
  if (changes.length) postMessage({ type: 'fs', changes });
}
/** A file or directory as it is now: { letter, path, data } / { dir: true } / { deleted: true }; null if the drive is gone. */
function fileChange(letter, path) {
  const d = m.dos.drives[letter];
  if (!d) return null;
  const f = d.files.get(path);
  if (f && !f.data) return null; // (a file of a disk that only got another time)
  return f ? { letter, path, data: f.data.slice(0, f.size) } : d.dirs.has(path) ? { letter, path, dir: true } : { letter, path, deleted: true };
}
/** Applies a change from the UI: { letter, path, data } (write), { dir: true } (mkdir) or { deleted: true }; { letter, hidden }: see Drive.hidden. */
function applyFs({ letter, path, data, dir, deleted, hidden }) {
  const d = m.dos.drives[letter];
  if (!d) return;
  if (hidden) { d.hidden = new Set(hidden); return; }
  if (!deleted) for (let p = d.parent(path); p && !d.dirs.has(p); p = d.parent(p)) d.dirs.add(p);
  if (deleted) {
    d.files.delete(path);
    d.forgetHidden(path);
    for (const k of [...d.files.keys()]) if (k.startsWith(path + '\\')) d.files.delete(k);
    for (const k of [...d.dirs]) if (k === path || k.startsWith(path + '\\')) d.dirs.delete(k);
  } else if (dir) d.dirs.add(path);
  else d.put(path, new Uint8Array(data), ATTR.ARCHIVE);
}
let frameDiv = 1;
let running = false;
let last = 0, lastSnap = 0, timer = 0;
// While running, the UI asks for a picture at each display refresh ('frame'), so what it draws is as fresh as the
// time slices allow and evenly spaced. Without those requests (a hidden tab, a test) snapshots follow the clock.
const FRAME_MIN_MS = 8; // at most this often (a 144 Hz display doesn't need every refresh)
const PULL_TIMEOUT_MS = 100; // no request for this long: back to the clock
let lastPull = -1e9, snapWanted = false;
let outSent = 0;
const free = []; // memory buffers the UI gave back
let audioPort = null, muted = false, audioSent = 0; // PC speaker samples go straight to the AudioWorklet
let lastSound = -1e9; // performance.now() of the last non-silent samples
const SILENCE_HOLD_MS = 1000;
const MIDI_LATENCY_MS = 40; // external MIDI is sent this far ahead, so the bytes of a time slice keep their relative timing
const PIT_HZ = 1193182; // keep streaming (silence too) this long after the last sound, so short gaps don't drain the worklet

const STEP_WAIT_MS = 2000;
const DISK_SHOWN_MS = 300; // the UI hears of a DOS call that waits for a disk after this long
const MAX_SLICE_MS = 25; // stop a time slice after this long, so messages (pause, keys) get through

let fontSent = -1; // font RAM version the UI has

/** How many workers are helping right now (0: none lately). */
function loopsBusy() {
  if (!loops) return 0;
  const n = loops.runner.stats.iterations;
  if (n !== loopsSeen) { loopsSeen = n; loopsAt = performance.now(); }
  return performance.now() - loopsAt < LOOPS_SHOWN_MS ? loops.count : 0;
}

function snapshot() {
  sendFsChanges();
  const buf = free.pop() || new ArrayBuffer(MEM_SIZE);
  new Uint8Array(buf).set(m.mem);
  const c = m.cpu;
  const out = m.output.slice(outSent);
  const fontVersion = m.fontVersion;
  // graphics: the picture as the monitor shows it (while running: with the start address latched at the retrace)
  let frame = null;
  const video = m.video;
  if (video.graphics) { const f = m.renderFrame(!running); frame = { width: f.width, height: f.height, bits: f.bits, palBits: f.palBits, pixels: f.pixels.slice(), pal: f.pal.slice() }; }
  const font = fontVersion !== fontSent ? m.fontRam.slice() : null; // only when it changed
  fontSent = fontVersion;
  outSent = m.output.length;
  if (outSent > 1 << 20) { m.output = m.output.slice(-4096); outSent = m.output.length; }
  postMessage({
    type: 'snap',
    mem: buf,
    snap: {
      r: [...c.r], s: [...c.s], ip: c.ip, fl: c.fl, icount: c.icount, halted: c.halted, waiting: c.waitingForKey, error: c.error,
      mode: m.mode, cursorX: m.cursorX, cursorY: m.cursorY, paletteVersion: m.paletteVersion, pelMask: m.pelMask,
      pal: m.pal.slice(), exited: m.exited, exitCode: m.exitCode, stopReason: m.stopReason, loadSeg: m.loadSeg, missing: m.dos.missing,
      ipf: m.ipf, ticks: m.ticks, out, running, audioSent, fsVersion,
      font, fontVersion, textRows: m.textRows, charHeight: m.charHeight, charMapSel: m.charMapSel, cursorShape: m.cursorShape, frame, video,
      batch: m.batch?.info ?? null,
      loops: loopsBusy(),
      reading: m.dos.waiting && performance.now() - m.dos.waiting.since > DISK_SHOWN_MS ? m.dos.waiting.path : null,
      mouse: m.mouse, fpu: m.fpu, sse: m.sse, pm: m.pm,
      memWin: memWin ? { addr: memWin.addr, ...m.peekLinear(memWin.addr, memWin.len) } : null,
    },
  }, [buf]);
  lastSnap = performance.now();
  snapWanted = false;
}

// the Max speed (pace.js): busy time and length of the current measuring window, and whether work was dropped
let autoSpeed = false, paceBusy = 0, paceSpan = 0, paceDropped = false, paceRan = 0;
const paceHistory = [];
function pace(busy, span, dropped, idle, ran) {
  // (a machine waiting for a key or halted isn't measured: it would race ahead, and programs that time hardware with
  // counted loops, like Second Reality's Sound Blaster detection, then fail on the faster CPU)
  if (!autoSpeed || idle) return;
  paceBusy += busy; paceSpan += span; paceDropped ||= dropped; paceRan += ran;
  if (paceSpan < AUTO_WINDOW_MS) return;
  m.ipf = adaptIpf(m.ipf, paceBusy, paceSpan, paceDropped, paceRan, paceHistory);
  paceBusy = paceSpan = paceRan = 0; paceDropped = false;
}

// Loops on several cores (experimental, a setting on the DEV channel; Max speed only, where faster is what's asked):
// the finder stands in for m.run(). A slice with it waits for helpers, so it holds the command queue: a command that
// comes meanwhile asks for the machine (`wanted`) and gets it at the end of the running batch.
let loops = null, loopsStarting = null, wanted = false, debt = 0, loopsSeen = 0, loopsAt = -1e9;
const LOOPS_SHOWN_MS = 2000;
function setLoops(on) {
  if (!on) {
    loopsStarting = null;
    loops?.close();
    loops = null;
    return;
  }
  const mine = createLoops(m, (text) => console.log(`loops: ${text}`)).then((made) => {
    if (loopsStarting !== mine) { made?.close(); return; } // (turned off meanwhile)
    loops = made;
    if (!made) console.log('loops: not on this device');
  }).catch((err) => console.error(err));
  loopsStarting = mine; // (the program goes on while the workers start)
}
/** The debugger takes over: nothing may stay armed. */
function disarmLoops() { loops?.runner.disarm(); }
const useLoops = () => loops && autoSpeed && frameDiv === 1 && !m.breakpoints.size && !m.batch;

async function sliceWithHelpers(now, dt) {
  const ic0 = m.cpu.icount - m.idled, before = m.cpu.icount, budget = dt * (m.ipf * 70 / 1000) - debt;
  let res = 'ok';
  try {
    if (budget > 0) res = await loops.runner.run(Math.ceil(budget), () => wanted);
  } catch (err) { // (a helper failed: the machine is in a correct state, and goes on alone)
    console.error(err);
    setLoops(false);
  }
  checkPrograms();
  // a loop's visit can be much more than the slice: the next ones make up for it, up to a fifth of a second
  debt = Math.min(Math.max(0, m.cpu.icount - before - budget), m.ipf * 14);
  finishSlice(res, now, dt, false, ic0);
}

const JIT_DRAIN_MS = 4;
function tick() {
  timer = 0;
  if (!running) return;
  const now = performance.now();
  let dropped = false;
  const dt = Math.min(now - last, 100);
  last = now;
  if (useLoops()) {
    timer = -1; // (no other tick while this one is in the queue)
    queue = queue.then(() => { wanted = false; return sliceWithHelpers(now, dt); }).catch((err) => console.error(err));
    return;
  }
  let budget = dt * (m.ipf * 70 / frameDiv / 1000);
  const ic0 = m.cpu.icount - m.idled; // (instructions executed, not time skipped in hlt)
  let res = 'ok';
  const chunk = Math.max(1000, m.ipf / 4);
  while (budget > 0) {
    const n = Math.min(budget, chunk);
    res = m.run(Math.ceil(n));
    checkPrograms();
    budget -= n;
    // 'wait' (a BIOS service waiting for a key or a delay) lets virtual time pass like 'ok': keep going, or the
    // machine falls behind real time (and the sound runs dry)
    if (res !== 'ok' && res !== 'wait') break;
    if (performance.now() - now > MAX_SLICE_MS) { dropped = budget > 0; break; } // too slow for real time: drop the rest
  }
  finishSlice(res, now, dt, dropped, ic0);
}

/** What follows a time slice: sound, the picture, the pace and the next slice. */
function finishSlice(res, now, dt, dropped, ic0) {
  timer = 0;
  sendAudio();
  sendMidi();
  if (res !== 'ok' && res !== 'wait') {
    running = false;
    disarmLoops();
    snapshot();
    postMessage({ type: 'stop', result: res });
    return;
  }
  const jitMs = m.jitDrain(JIT_DRAIN_MS);
  const t = performance.now();
  if (snapWanted ? t - lastSnap >= FRAME_MIN_MS : t - lastPull > PULL_TIMEOUT_MS && t - lastSnap > 15) snapshot();
  pace(performance.now() - now - jitMs, dt, dropped, res === 'wait' || !!m.cpu.halted, m.cpu.icount - m.idled - ic0); // (compiling isn't the program's speed)
  if (running) timer = setTimeout(tick, 1);
}

/** Passes the speaker samples of the last time slice to the AudioWorklet (not in slow motion, not when muted). */
function sendAudio() {
  if (!audioPort || muted || frameDiv !== 1) { m.syncAudio(); return; }
  const streaming = performance.now() - lastSound < SILENCE_HOLD_MS;
  const a = m.renderAudio(streaming);
  if (!m.audioSilent) lastSound = performance.now();
  if (!a) return;
  const copy = a.slice();
  audioSent += copy.length;
  audioPort.postMessage(copy, [copy.buffer]);
}

/* MIDI out ('external' mode): split the byte stream into complete messages (Web MIDI rejects running status) */
const midiParse = { status: 0, data: [], need: 0, sysex: null };
function midiMessages(events, sliceEndPit) {
  const out = [];
  const base = performance.timeOrigin + performance.now() + MIDI_LATENCY_MS;
  const at = (t) => base + (t - sliceEndPit) / PIT_HZ * 1000 * frameDiv;
  const p = midiParse;
  for (const { t, b } of events) {
    if (b >= 0xf8) { out.push({ data: [b], at: at(t) }); continue; }          // realtime
    if (p.sysex) {
      if (b === 0xf7) { p.sysex.push(b); out.push({ data: p.sysex, at: at(t) }); p.sysex = null; continue; }
      if (b < 0x80) { p.sysex.push(b); continue; }
      p.sysex = null; // aborted by a status byte, which is handled below
    }
    if (b === 0xf0) { p.sysex = [b]; continue; }
    if (b >= 0x80) {
      p.status = b; p.data = [];
      const hi = b & 0xf0;
      p.need = b >= 0xf0 ? ({ 0xf1: 1, 0xf2: 2, 0xf3: 1 }[b] ?? 0) : (hi === 0xc0 || hi === 0xd0) ? 1 : 2;
      if (p.need === 0) { out.push({ data: [b], at: at(t) }); if (b >= 0xf0) p.status = 0; }
      continue;
    }
    if (!p.status) continue;
    p.data.push(b);
    if (p.data.length === p.need) {
      out.push({ data: [p.status, ...p.data], at: at(t) });
      p.data = [];
      if (p.status >= 0xf0) p.status = 0; // system common messages don't set running status
    }
  }
  return out;
}

function sendMidi() {
  if (m.midiMode !== 'external') return;
  const ev = m.takeMidiOut();
  if (!ev.length) return;
  const msgs = midiMessages(ev, m.pitTime);
  if (msgs.length) postMessage({ type: 'midi', messages: msgs });
}

function startRunning() {
  if (running) return;
  m.syncAudio(); // no catching up on what "played" while paused
  running = true;
  last = performance.now();
  if (!timer) timer = setTimeout(tick, 0);
}

// Breakpoints: linear addresses, and offsets in the programs a batch file starts from source ({ key: [offset] }): those
// are set the moment such a program starts, before its first instruction.
let bpList = [], bpSources = {}, bpPrograms = '';
function setBreakpoints() {
  const programs = m.batch?.info.programs ?? [];
  bpPrograms = JSON.stringify(programs);
  m.breakpoints.clear();
  for (const a of bpList) m.breakpoints.add(a);
  for (const { key, base } of programs) for (const o of bpSources[key] ?? []) m.breakpoints.add(base + o);
}
m.onProgram = setBreakpoints;
/** After running: has a batch file's program made from source ended? */
function checkPrograms() { if (m.batch && JSON.stringify(m.batch.info.programs) !== bpPrograms) setBreakpoints(); }

let stopCollecting = null;
function diskById(id) {
  const d = [...disks.values()].find((x) => x.id === id);
  if (!d) throw new Error('The disk isn\'t there any more');
  return d;
}
const COMMANDS = {
  async load({ bytes, org, cmdline = '', stdin = null, exe = false, cwd = '', path = '', autoexec = [], memory = {}, batch = null, segment = null, mouse = true, collect = false }) {
    running = false;
    COMMANDS.collectStop();
    loops?.runner.reset();
    debt = 0;
    await m.loadFromDisks(bytes, org, { cmdline, exe, cwd, path, autoexec, memory, batch, segment, mouse });
    setBreakpoints();
    m.setStdin(stdin === '' ? null : stdin); // an empty stdin box: the keyboard
    outSent = 0;
    written.clear();
    // each program this one loads and starts itself goes to the UI: {type: 'program'}
    if (collect) stopCollecting = collectPrograms(m, (program) => postMessage({ type: 'program', program }));
    return { autoexec: m.autoexecInfo };
  },
  collectStop() { stopCollecting?.(); stopCollecting = null; },
  /**
   * The whole machine, for a saved state: { coreId, mem (a copy of the core's memory, transferred), dos, output, files
   * (what the program wrote since it was loaded) }. Taken between two time slices: a running program goes on.
   */
  saveState() {
    const st = m.saveState();
    const files = [...written.values()].map(({ letter, path }) => fileChange(letter, path)).filter(Boolean);
    // the disks it needs: with open files or its own changes, or where it is, or that the rest of a batch file names
    const used = new Set([...files.map((c) => c.letter), ...st.dos.entries.map((e) => e.letter), st.dos.drive, ...Object.keys(st.dos.cwd).filter((l) => st.dos.cwd[l]), ...(m.batch?.letters ?? [])]);
    return { ...st, files, disks: Object.fromEntries([...disks].filter(([l, d]) => used.has(l) && m.dos.drives[l] === d).map(([l, d]) => [l, d.id])) };
  },
  /** Restores saveState()'s machine (paused); the files it wrote are written again (and reported to the UI like a program's writes). */
  async loadState({ state }) {
    running = false;
    COMMANDS.collectStop();
    // its folders and files on disks have to be known first
    const lazy = (l) => (m.dos.drives[l]?.lazy ? m.dos.drives[l] : null);
    for (const [l, dir] of Object.entries(state.dos.cwd)) await lazy(l)?.ready(dir ? dir + '\\X' : 'X');
    for (const { letter, path } of state.files || []) await lazy(letter)?.ready(path);
    loops?.runner.reset();
    m.loadState(state);
    written.clear();
    for (const c of state.files || []) {
      applyFs(c);
      m.dos.changed(c.letter, c.path);
    }
    outSent = 0;
    m.syncAudio();
  },
  // the project's drives: { C: { files: [{ path, data, mtime }], dirs: [path], hidden: [path] }, D: … } replaces all of them
  setDrives({ letters }) {
    sendFsChanges(); // a program's last changes still go to the UI first
    for (const l of Object.keys(m.dos.drives)) m.dos.unmount(l);
    for (const [letter, v] of Object.entries(letters)) {
      const d = new Drive();
      for (const p of v.dirs) d.dirs.add(p);
      d.hidden = new Set(v.hidden);
      for (const f of v.files) d.put(f.path, f.data, ATTR.ARCHIVE, f.mtime);
      m.dos.mount(letter, d);
    }
    if (!m.dos.drives.C) m.dos.mount('C', new Drive());
    for (const [letter, d] of disks) if (!m.dos.drives[letter]) m.dos.mount(letter, d); // (the project's own letters come first)
    fsVersion++;
  },
  /** The folders of the device that are drives: [{ letter, id, handle }] replaces all of them. One with the same id goes on with what programs wrote to it. */
  setDisks({ list }) {
    const old = new Map([...disks.values()].map((d) => [d.id, d]));
    for (const [l, d] of disks) if (m.dos.drives[l] === d) m.dos.unmount(l);
    disks.clear();
    for (const { letter, id, handle } of list) {
      const d = old.get(id) ?? Object.assign(new DiskDrive(handle), { id });
      disks.set(letter, d);
      if (!m.dos.drives[letter]) m.dos.mount(letter, d);
    }
    fsVersion++;
  },
  /** Writes what programs changed on a disk to its folder (see DiskDrive.apply). It doesn't hold up other commands. */
  async applyDisk({ disk, force }) {
    const d = [...disks.values()].find((x) => x.id === disk);
    try { return await d?.apply({ force }); } finally { disksChanged = true; sendFsChanges(); }
  },
  /** A folder of a disk for the explorer (DiskDrive.explore), and the start of a file (DiskDrive.peek). */
  listDisk({ disk, path }) { return diskById(disk).explore(path); },
  readDisk({ disk, path, max }) { return diskById(disk).peek(path, max); },
  /** What the user does with files on a disk, or a look for changes from outside: one of EDITS, a method of DiskDrive. */
  async editDisk({ disk, what, args }) {
    if (!EDITS.has(what)) throw new Error(`editDisk: ${what}`);
    const d = diskById(disk);
    let r;
    try { return (r = await d[what](...args)); } finally {
      if (what !== 'edit' && what !== 'count' && !(what === 'refresh' && !r?.length)) { disksChanged = true; fsVersion++; sendFsChanges(); }
    }
  },
  async discardDisk({ disk }) {
    await [...disks.values()].find((x) => x.id === disk)?.discard();
    disksChanged = true; fsVersion++;
  },
  fsApply({ changes }) { uiChange = true; try { for (const c of changes) applyFs(c); } finally { uiChange = false; } fsVersion++; },
  speed({ ipf, frameDiv: fd, auto = false }) {
    if (!(auto && autoSpeed)) m.ipf = auto ? AUTO_START : ipf; // (Max keeps the speed it found)
    autoSpeed = auto; frameDiv = fd; paceBusy = paceSpan = paceRan = 0; paceDropped = false; paceHistory.length = 0;
  },
  breakpoints({ list, sources = {} }) { bpList = list; bpSources = sources; disarmLoops(); setBreakpoints(); },
  key({ scancode, ascii, down }) { m.keyRaw(scancode, ascii, down); },
  mouse({ to, by, buttons }) {
    if (to) m.mouseTo(to[0], to[1]);
    if (by) m.mouseBy(by[0], by[1]);
    if (buttons !== undefined) m.mouseButtons(buttons);
  },
  go() { startRunning(); },
  pause() { running = false; m.until = null; disarmLoops(); },
  async step() {
    running = false;
    disarmLoops();
    let r = m.stepOne();
    // a DOS call that reads a disk is one step (if the disk doesn't answer for a while, the next step goes on waiting)
    for (const end = performance.now() + STEP_WAIT_MS; r === 'wait' && m.dos.waiting && performance.now() < end; r = m.stepOne()) {
      await Promise.race([m.dos.settled(), new Promise((resolve) => setTimeout(resolve, STEP_WAIT_MS))]);
    }
    checkPrograms(); sendMidi(); return r;
  },
  stepOver({ nextAddr }) {
    running = false;
    disarmLoops();
    const r = m.stepOver(nextAddr);
    checkPrograms();
    if (r === 'running') startRunning();
    return r;
  },
  audio({ port, rate }) { audioPort = port; m.audioRate = rate; },
  mute({ on }) { muted = !!on; },
  midiMode({ mode }) { m.midiMode = mode; },
  jit({ on }) { m.jitEnabled = on; },
  multicore({ on }) { setLoops(on); },
  loopStats() { return loops ? { count: loops.count, ...loops.runner.stats } : null; },
  jitStats() { return { on: m.jitEnabled, ...m.jitStats() }; },
  midiIn({ bytes }) { for (const b of bytes) m.midiIn(b); },
  buffer({ buf }) { if (buf && buf.byteLength === MEM_SIZE) free.push(buf); },
  /** The debugger's memory view at a linear address (beyond 1 MB, protected mode): sent with every snapshot. null: none. */
  /** The debugger edits a register, the flags or memory (see Machine.edit). */
  edit({ change }) { m.edit(change); },
  /** The UI is about to draw: a snapshot now (between two time slices), or after the next slice if the last was very recent. */
  frame() {
    lastPull = performance.now();
    if (!running || lastPull - lastSnap >= FRAME_MIN_MS) snapshot(); else snapWanted = true;
  },
  memWindow({ addr, len }) { memWin = addr == null ? null : { addr: addr >>> 0, len: Math.min(len | 0, 256) }; },
};
let memWin = null;

const QUIET = new Set(['saveState', 'collectStop', 'key', 'mouse', 'buffer', 'speed', 'breakpoints', 'audio', 'mute', 'midiMode', 'midiIn', 'fsApply', 'jit', 'jitStats', 'multicore', 'loopStats', 'frame']); // no snapshot needed afterwards

const EDITS = new Set(['edit', 'save', 'make', 'rename', 'remove', 'count', 'refresh']);
const ASIDE = new Set(['applyDisk', 'listDisk', 'readDisk', 'editDisk']);
// Commands run in order (a command may be async: it's awaited before the next one runs).
let queue = Promise.resolve();
onmessage = (e) => {
  const msg = e.data;
  if (ASIDE.has(msg.cmd)) { // (can take a while: the program and its keys go on)
    (async () => COMMANDS[msg.cmd](msg))().then((result) => postMessage({ type: 'reply', id: msg.id, result, error: null }), (err) => postMessage({ type: 'reply', id: msg.id, error: err.message }));
    return;
  }
  if (msg.cmd !== 'frame' && msg.cmd !== 'buffer') wanted = true;
  queue = queue.then(async () => {
    const fn = COMMANDS[msg.cmd];
    let result, error = null;
    try { result = fn ? await fn(msg) : undefined; } catch (err) { error = err.message; }
    if (!QUIET.has(msg.cmd)) snapshot();
    // a saved state's memory copy is transferred, not copied again
    if (msg.id !== undefined) postMessage({ type: 'reply', id: msg.id, result, error }, result?.mem instanceof Uint8Array ? [result.mem.buffer] : []);
  });
};

snapshot();
