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

import { Machine } from './machine.js';
import { MEM_SIZE } from '../x86.js';

const m = new Machine();
let frameDiv = 1;
let running = false;
let last = 0, lastSnap = 0, timer = 0;
let outSent = 0;
const free = []; // memory buffers the UI gave back
let audioPort = null, muted = false, audioSent = 0; // PC speaker samples go straight to the AudioWorklet
let lastSound = -1e9; // performance.now() of the last non-silent samples
const SILENCE_HOLD_MS = 1000; // keep streaming (silence too) this long after the last sound, so short gaps don't drain the worklet

const MAX_SLICE_MS = 25; // stop a time slice after this long, so messages (pause, keys) get through

function snapshot() {
  const buf = free.pop() || new ArrayBuffer(MEM_SIZE);
  new Uint8Array(buf).set(m.mem);
  const c = m.cpu;
  const out = m.output.slice(outSent);
  outSent = m.output.length;
  if (outSent > 1 << 20) { m.output = m.output.slice(-4096); outSent = m.output.length; }
  postMessage({
    type: 'snap',
    mem: buf,
    snap: {
      r: [...c.r], s: [...c.s], ip: c.ip, fl: c.fl, icount: c.icount, halted: c.halted, waiting: c.waitingForKey, error: c.error,
      mode: m.mode, cursorX: m.cursorX, cursorY: m.cursorY, paletteVersion: m.paletteVersion, pelMask: m.pelMask,
      pal: m.pal.slice(), exited: m.exited, exitCode: m.exitCode, stopReason: m.stopReason, loadSeg: m.loadSeg,
      ipf: m.ipf, ticks: m.ticks, out, running, audioSent,
    },
  }, [buf]);
  lastSnap = performance.now();
}

function tick() {
  timer = 0;
  if (!running) return;
  const now = performance.now();
  const dt = Math.min(now - last, 100);
  last = now;
  let budget = dt * (m.ipf * 70 / frameDiv / 1000);
  let res = 'ok';
  const chunk = Math.max(1000, m.ipf / 4);
  while (budget > 0) {
    const n = Math.min(budget, chunk);
    res = m.run(Math.ceil(n));
    budget -= n;
    // 'wait' (a BIOS service waiting for a key or a delay) lets virtual time pass like 'ok': keep going, or the
    // machine falls behind real time (and the sound runs dry)
    if (res !== 'ok' && res !== 'wait') break;
    if (performance.now() - now > MAX_SLICE_MS) break; // too slow for real time: drop the rest
  }
  sendAudio();
  if (res !== 'ok' && res !== 'wait') {
    running = false;
    snapshot();
    postMessage({ type: 'stop', result: res });
    return;
  }
  if (performance.now() - lastSnap > 15) snapshot();
  timer = setTimeout(tick, 1);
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

function startRunning() {
  if (running) return;
  m.syncAudio(); // no catching up on what "played" while paused
  running = true;
  last = performance.now();
  if (!timer) timer = setTimeout(tick, 0);
}

const COMMANDS = {
  load({ bytes, org }) { running = false; m.load(bytes, org); outSent = 0; },
  speed({ ipf, frameDiv: fd }) { m.ipf = ipf; frameDiv = fd; },
  breakpoints({ list }) { m.breakpoints.clear(); for (const a of list) m.breakpoints.add(a); },
  key({ scancode, ascii, down }) { m.keyRaw(scancode, ascii, down); },
  go() { startRunning(); },
  pause() { running = false; m.until = null; },
  step() { running = false; return m.stepOne(); },
  stepOver({ nextAddr }) {
    running = false;
    const r = m.stepOver(nextAddr);
    if (r === 'running') startRunning();
    return r;
  },
  audio({ port, rate }) { audioPort = port; m.audioRate = rate; },
  mute({ on }) { muted = !!on; },
  buffer({ buf }) { if (buf && buf.byteLength === MEM_SIZE) free.push(buf); },
};

const QUIET = new Set(['key', 'buffer', 'speed', 'breakpoints', 'audio', 'mute']); // no snapshot needed afterwards

onmessage = (e) => {
  const msg = e.data;
  const fn = COMMANDS[msg.cmd];
  let result, error = null;
  try { result = fn ? fn(msg) : undefined; } catch (err) { error = err.message; }
  if (!QUIET.has(msg.cmd)) snapshot();
  if (msg.id !== undefined) postMessage({ type: 'reply', id: msg.id, result, error });
};

snapshot();
