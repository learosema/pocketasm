// app.js - PocketASM user interface

import { assemble, MNEMONICS } from './asm.js';
import { HELP_PAGES, renderMarkdown, helpTopic } from './help.js';
import { RemoteMachine } from './remote.js';
import { CS, SS, DS, ES, FS, GS, CF, PF, AF, ZF, SF, TF, IF, DF, OF, hex4 } from './x86.js';
import { CP437 } from './cp437.js';
import { TextRenderer, TEXT_W, TEXT_H } from './screen.js';
import { themePreference, setTheme } from './theme.js';
import { Editor, highlightLine } from './editor.js';
import { FORMATS } from './export.js';
import { EXAMPLES } from './examples.js';
import { BUILTIN_SNIPPETS, loadUserSnippets, saveUserSnippets, newSnippetId, snippetText } from './snippets.js';
import { nasmToFasm } from './nasm.js';
import { openFile, saveFile, download, rememberHandle, recallHandle, hasFileSystemAccess } from './files.js';
import { Midi, midiSupported } from './midi.js';
import { isDosName } from './core/dosfs.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d = '') { try { return localStorage.getItem('pocketasm.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pocketasm.' + k, v); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem('pocketasm.' + k); } catch { /* ignore */ } },
};
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hex = (n, w) => (n >>> 0).toString(16).toUpperCase().padStart(w, '0');
let syntax = store.get('syntax', 'nasm') === 'fasm' ? 'fasm' : 'nasm';
const dialect = (nasmText) => (syntax === 'fasm' ? nasmToFasm(nasmText) : nasmText);

/* ------------------------------------------------------------------ state */

// the emulated PC runs in a Web Worker; `machine` mirrors its state (see remote.js)
const machine = new RemoteMachine();
let result = null; // last assemble() result
let running = false;
let loaded = false; // machine holds a program
let rafId = 0;
let prevRegs = null;
let lastDbg = 0;

/** Button content: a decorative symbol hidden from screen readers plus a text label (visible or visually hidden). */
function iconLabel(el, icon, label, showLabel = false) {
  el.textContent = '';
  const i = document.createElement('span');
  i.setAttribute('aria-hidden', 'true'); i.textContent = icon;
  const t = document.createElement('span');
  t.textContent = showLabel ? ' ' + label : label;
  if (!showLabel) t.className = 'visually-hidden';
  el.append(i, t);
}
const setRunning = (on) => { running = on; iconLabel($('btn-pause'), on ? '⏸' : '▶', on ? 'Pause' : 'Continue'); };

const status = (msg, cls = '') => { const s = $('status'); s.textContent = msg; s.className = cls; };

/* ------------------------------------------------------------------ tabs */

const wide = () => matchMedia('(min-width: 900px)').matches;
function showTab(name) {
  if (wide() && name === 'code') name = 'run';
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  if (name === 'export') refreshExport();
  if (name === 'files') fsRefresh();
  if (name === 'run') updateDebug(true);
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });
matchMedia('(min-width: 900px)').addEventListener('change', () => showTab(document.querySelector('#tabs .active')?.dataset.tab || 'code'));

/* ------------------------------------------------------------------ editor */

let saveTimer = 0, asmTimer = 0;
const editor = new Editor($('editor'), {
  onChange: () => {
    clearTimeout(saveTimer); saveTimer = setTimeout(() => store.set('src', editor.value), 300);
    clearTimeout(asmTimer); asmTimer = setTimeout(() => doAssemble(false), 600);
  },
  onBreakpoint: (bps) => { store.set('bps', JSON.stringify([...bps])); applyBreakpoints(); },
});

const DEFAULT_SRC = EXAMPLES[0].code;
const isDefault = (v) => v === DEFAULT_SRC || v === nasmToFasm(DEFAULT_SRC);
editor.value = store.get('src') || dialect(DEFAULT_SRC);
$('filename').value = store.get('name', 'program.asm');
try { for (const n of JSON.parse(store.get('bps', '[]'))) editor.breakpoints.add(n); editor.render(); } catch { /* ignore */ }

$('syntax').value = syntax;
$('syntax').addEventListener('change', () => {
  const next = $('syntax').value === 'fasm' ? 'fasm' : 'nasm';
  if (next === syntax) return;
  if (next === 'fasm' && editor.value.trim() && confirm('Convert the current source from NASM to FASM syntax?\n\nOK converts it, Cancel only switches the assembler.')) {
    editor.breakpoints.clear();
    editor.value = nasmToFasm(editor.value);
    store.set('src', editor.value);
  }
  syntax = next; store.set('syntax', syntax);
  renderSnippets();
  stopRun(); loaded = false; editor.setCurrent(0);
  doAssemble(false);
});
$('filename').addEventListener('input', () => store.set('name', $('filename').value));

for (const ex of EXAMPLES) { const o = document.createElement('option'); o.value = ex.id; o.textContent = ex.name; $('examples').append(o); }
$('examples').addEventListener('change', (e) => {
  const ex = EXAMPLES.find((x) => x.id === e.target.value);
  e.target.value = '';
  if (!ex) return;
  if (editor.value.trim() && !isDefault(editor.value) && !confirm('Replace the current program with this example?')) return;
  setSource(dialect(ex.code), ex.file);
});
$('btn-new').addEventListener('click', () => {
  if (editor.value.trim() && !confirm('Discard the current program?')) return;
  setSource(dialect('bits 16\norg 100h\n\nstart:\n        \n        ret\n'), 'program.asm');
});

// handle of the file that Save writes to (File System Access API only); null for examples, New, uploads
let fileHandle = null, fileHandleSet = false;
recallHandle().then((h) => { if (h && !fileHandleSet) fileHandle = h; });

function setSource(text, name, handle = null) {
  editor.breakpoints.clear();
  editor.value = text;
  store.set('src', text);
  if (name) { $('filename').value = name; store.set('name', name); }
  fileHandle = handle; fileHandleSet = true; rememberHandle(handle);
  stopRun(); loaded = false; editor.setCurrent(0);
  doAssemble(false);
}

/* ------------------------------------------------------------------ files */

async function openSource() {
  if (editor.value.trim() && !isDefault(editor.value) && !confirm('Replace the current program with a file?')) return;
  try {
    const f = await openFile();
    if (!f) return;
    setSource(f.text, f.name, f.handle);
    status(`Opened ${f.name}`, 'ok');
  } catch (e) { status('Open failed: ' + e.message, 'err'); }
}

async function saveSource(saveAs = false) {
  const name = $('filename').value.trim() || 'program.asm';
  try {
    const r = await saveFile({ text: editor.value, name, handle: fileHandle, saveAs });
    if (!r) return;
    if (r.handle) { fileHandle = r.handle; fileHandleSet = true; rememberHandle(r.handle); }
    if (r.name !== $('filename').value) { $('filename').value = r.name; store.set('name', r.name); }
    status(r.downloaded ? `Downloaded ${r.name}` : `Saved ${r.name}`, 'ok');
  } catch (e) { status('Save failed: ' + e.message, 'err'); }
}

$('btn-open').addEventListener('click', openSource);
$('btn-save').addEventListener('click', (e) => saveSource(e.shiftKey));
if (!hasFileSystemAccess()) $('btn-save').title = 'Download the source file (Ctrl+S)';

// the installed PWA can be opened with .asm files from the OS (manifest file_handlers)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    const h = params.files?.[0];
    if (!h) return;
    const file = await h.getFile();
    setSource(await file.text(), file.name, h);
    status(`Opened ${file.name}`, 'ok');
  });
}

// soft save: the source is stored 300 ms after each edit; also flush when the app goes to the background or closes
const flushSource = () => { clearTimeout(saveTimer); store.set('src', editor.value); };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSource(); });
addEventListener('pagehide', flushSource);

// quick keys for phone keyboards
const QUICK = [['Tab', '        '], ['[', '['], [']', ']'], [':', ':'], [',', ','], [';', ';'], ['+', '+'], ['$', '$'], ["'", "'"], ['.', '.'], ['0x', '0x'], ['h', 'h']];
for (const [label, text] of QUICK) {
  const b = document.createElement('button');
  b.textContent = label; b.type = 'button';
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  b.addEventListener('click', () => { editor.insert(text); editor.ta.focus(); });
  $('quick').append(b);
}

/* ------------------------------------------------------------------ assemble */

function doAssemble(toast = true, refresh = true) {
  let r;
  try { r = assemble(editor.value, { syntax }); } catch (e) { r = { ok: false, errors: [{ line: 1, msg: 'internal error: ' + e.message }], bytes: new Uint8Array(0) }; }
  result = r;
  editor.setErrors(r.errors);
  const ul = $('errors');
  ul.textContent = '';
  for (const er of r.errors.slice(0, 50)) {
    const li = document.createElement('li');
    li.textContent = `Line ${er.line}: ${er.msg}`;
    li.addEventListener('click', () => { showTab('code'); editor.goto(er.line); });
    ul.append(li);
  }
  if (r.ok) status(`OK · ${r.bytes.length} bytes · org 0x${hex(r.org, 4)}`, 'ok');
  else status(`${r.errors.length} error${r.errors.length > 1 ? 's' : ''} — line ${r.errors[0].line}: ${r.errors[0].msg}`, 'err');
  if (refresh && document.querySelector('.panel.active')?.dataset.panel === 'export') refreshExport();
  return r;
}
$('btn-asm').addEventListener('click', () => doAssemble());

/* ------------------------------------------------------------------ running */

function lineToAddrs(line) {
  const out = [];
  if (!result) return out;
  for (const s of result.stmts) if (s.line === line && s.bytes.length) { out.push(s.addr); break; }
  return out;
}
function applyBreakpoints() {
  machine.breakpoints.clear();
  if (!result || !result.ok) return;
  for (const line of editor.breakpoints) for (const a of lineToAddrs(line)) machine.breakpoints.add((machine.loadSeg << 4) + a);
}

async function start() {
  clearTimeout(asmTimer); // assembling now; a pending background assemble would overwrite the status
  const r = doAssemble();
  if (!r.ok) { showTab('code'); editor.goto(r.errors[0].line); return false; }
  if (!r.bytes.length) { status('Nothing to run', 'err'); return false; }
  stopRun();
  try { await machine.load(r.bytes, r.org, { cmdline: $('cmdline').value, stdin: $('stdin').value }); } catch (e) { status(e.message, 'err'); return false; }
  applySpeed();
  // the memory view starts at the entry point (cs:100h for a COM file) unless the user typed an address
  if (!memAddrEdited) $('memaddr').value = 'cs:' + hex(r.org, 4);
  loaded = true;
  prevRegs = null;
  applyBreakpoints();
  textRenderer.state = '';
  return true;
}

/** Stop running (the worker pauses; the promise resolves once its state has arrived). */
function stopRun() {
  const was = running;
  setRunning(false); cancelAnimationFrame(rafId); rafId = 0;
  midi.panic(); // no hanging notes on an external MIDI device
  return was ? machine.pause() : Promise.resolve();
}

// Speed: Slow…Turbo set the CPU speed (instructions per video frame), so programs that sync to the retrace or the
// timer look the same at every setting, like on a faster PC. Slow-mo keeps the Normal CPU speed but advances the
// whole machine (video frames and timer too) 20 times slower, to watch the code execute.
// The worker paces the machine by real time (70 virtual frames per second), independent of the display's refresh rate.
const SLOWMO = 20;
function applySpeed() {
  const v = $('speed').value;
  machine.frameDiv = v === 'slowmo' ? SLOWMO : 1;
  machine.ipf = v === 'slowmo' ? 20000 : +v;
}
$('speed').value = store.get('speed', '20000');
if (!$('speed').value) $('speed').value = '20000';

// While running, the display follows the worker's snapshots: draw the newest one once per display frame.
let drawnVersion = -1, waitShown = false;
function renderLoop() {
  if (!running) return;
  if (machine.version !== drawnVersion) { drawnVersion = machine.version; render(); }
  const now = performance.now();
  if (now - lastDbg > 250) { updateDebug(); lastDbg = now; }
  if (machine.cpu.waiting !== waitShown) {
    waitShown = machine.cpu.waiting;
    status(waitShown ? 'Waiting for a key… (click the screen first)' : 'Running…');
  }
  rafId = requestAnimationFrame(renderLoop);
}
function startRenderLoop() { cancelAnimationFrame(rafId); waitShown = false; rafId = requestAnimationFrame(renderLoop); }
machine.onStop = (res) => { if (running) handleStop(res); };

function handleStop(res) {
  setRunning(false);
  midi.panic();
  render(); updateDebug(true, true);
  const cpu = machine.cpu;
  switch (res) {
    case 'breakpoint': status(`Paused at ${hex4(cpu.s[CS])}:${hex4(cpu.ip)}`); break;
    case 'until': status('Stepped over'); break;
    case 'exit': status(machine.stopReason || 'Program ended', 'ok'); break;
    case 'halt': status('CPU halted (HLT)', 'ok'); break;
    case 'error': status(cpu.error || 'CPU error', 'err'); break;
    default: status(res);
  }
}

async function go() {
  machine.enableAudio();
  if (!loaded && !(await start())) return;
  if (machine.exited || machine.cpu.error) { if (!(await start())) return; }
  setRunning(true);
  status('Running…');
  $('screen').focus({ preventScroll: true });
  machine.go();
  startRenderLoop();
}

async function runFresh() {
  await stopRun();
  loaded = false;
  if (!(await start())) return;
  showTab('run');
  await go();
}
$('btn-run').addEventListener('click', runFresh);
$('btn-reset').addEventListener('click', async () => {
  await stopRun(); loaded = false;
  if (await start()) { render(); updateDebug(true, true); status('Reset — ready at ' + hex4(machine.cpu.s[CS]) + ':' + hex4(machine.cpu.ip)); }
});
$('btn-pause').addEventListener('click', async () => {
  if (running) { await stopRun(); render(); status('Paused'); updateDebug(true, true); } else go();
});
$('speed').addEventListener('change', () => { store.set('speed', $('speed').value); applySpeed(); });

// sound (PC speaker): the audio output starts with the first run or step (browsers require a user gesture)
function applySound(on) {
  machine.muted = !on;
  const b = $('btn-sound');
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  iconLabel(b, on ? '🔊' : '🔇', 'Sound');
}
applySound(store.get('sound', 'on') !== 'off');
// MIDI: the device lists are filled (and access requested) only when the user opens a list, or a device was chosen before
const midi = new Midi(machine);
function fillMidiLists() {
  const fill = (sel, fixed, ports, stored) => {
    const cur = sel.value || stored;
    sel.textContent = '';
    for (const [v, t] of fixed) { const o = document.createElement('option'); o.value = v; o.textContent = t; sel.append(o); }
    for (const p of ports) { const o = document.createElement('option'); o.value = 'dev:' + p.id; o.textContent = (p.name || p.id) + (p.state === 'disconnected' ? ' (disconnected)' : ''); sel.append(o); }
    if (cur.startsWith('dev:') && ![...sel.options].some((o) => o.value === cur)) { const o = document.createElement('option'); o.value = cur; o.textContent = 'Device not connected'; sel.append(o); }
    sel.value = cur;
  };
  fill($('midiout'), [['synth', 'MIDI: OPL2'], ['off', 'MIDI: off']], midi.outputs(), store.get('midiout', 'synth'));
  fill($('midiin'), [['', 'MIDI in: none']], midi.inputs(), store.get('midiin', ''));
}
midi.onDevices = fillMidiLists;
midi.outChoice = store.get('midiout', 'synth');
midi.inChoice = store.get('midiin', '');
fillMidiLists();
midi.apply();
if (midi.outChoice.startsWith('dev:') || midi.inChoice.startsWith('dev:')) midi.request();
if (!midiSupported()) { $('midiout').title += ' (MIDI devices are not supported in this browser.)'; $('midiin').disabled = true; }
for (const id of ['midiout', 'midiin']) $(id).addEventListener('pointerdown', () => { midi.request(); }, { once: true });
$('midiout').addEventListener('focus', () => { midi.request(); }, { once: true });
$('midiout').addEventListener('change', () => { store.set('midiout', $('midiout').value); midi.setOutput($('midiout').value); });
$('midiin').addEventListener('change', () => { store.set('midiin', $('midiin').value); midi.setInput($('midiin').value); });

$('btn-sound').addEventListener('click', () => {
  const on = machine.muted;
  store.set('sound', on ? 'on' : 'off');
  applySound(on);
  if (on) machine.enableAudio();
});

async function stepInto() {
  machine.enableAudio();
  if (!loaded && !(await start())) return;
  if (machine.exited || machine.cpu.error) return;
  await stopRun();
  finishStep(await machine.stepOne());
}

async function stepOver() {
  if (!loaded && !(await start())) return;
  if (machine.exited || machine.cpu.error) return;
  await stopRun();
  const cpu = machine.cpu;
  const cur = cpu.s[CS] === machine.loadSeg && result ? result.stmts.find((s) => s.addr === cpu.ip && s.bytes.length) : null;
  if (!cur) return finishStep(await machine.stepOne());
  const res = await machine.stepOver(cur.addr + cur.bytes.length);
  if (res === 'running') {
    setRunning(true); startRenderLoop();
    return;
  }
  finishStep(res);
}

function finishStep(res) {
  render();
  updateDebug(true, true);
  if (res === 'ok') status(`Step · ${hex4(machine.cpu.s[CS])}:${hex4(machine.cpu.ip)}`);
  else if (res === 'wait') status('Waiting for a key (press one, then step again)');
  else handleStop(res);
}
$('btn-step').addEventListener('click', stepInto);
$('btn-over').addEventListener('click', stepOver);

/* ------------------------------------------------------------------ screen */

const canvas = $('screen');
const ctx = canvas.getContext('2d', { alpha: false });
// nearest-neighbour scaling drops pixel rows/columns when the screen is shown below 2x its size: scale smoothly then
const updateSmoothing = () => canvas.classList.toggle('smooth', canvas.clientWidth > 0 && canvas.clientWidth < canvas.width * 2);
new ResizeObserver(updateSmoothing).observe(canvas);
let img13 = null, imgText = null;
const textRenderer = new TextRenderer();
let curMode = 0;

function render() {
  const mode = machine.mode;
  if (mode === 0x13) {
    if (curMode !== 0x13) { canvas.width = 320; canvas.height = 200; img13 = ctx.createImageData(320, 200); curMode = 0x13; updateSmoothing(); }
    machine.renderMode13(img13);
    ctx.putImageData(img13, 0, 0);
  } else {
    if (curMode !== 3) {
      canvas.width = TEXT_W; canvas.height = TEXT_H; curMode = 3; updateSmoothing();
      imgText = ctx.createImageData(TEXT_W, TEXT_H); textRenderer.state = '';
    }
    const blink = (performance.now() >> 9) & 1;
    const m = machine;
    if (textRenderer.render(imgText, { mem: m.mem, pal: m.pal, fontRam: m.fontRam, rows: m.textRows, charHeight: m.charHeight,
      charMapSel: m.charMapSel, cursorX: m.cursorX, cursorY: m.cursorY, cursorOn: blink, fontVersion: m.fontVersion,
      paletteVersion: m.paletteVersion })) ctx.putImageData(imgText, 0, 0);
  }
  const out = $('console');
  // standard output (INT 21h) also goes to a console box, which keeps more than the screen and can be copied
  if (machine.output) {
    out.hidden = false;
    const tail = machine.output.slice(-4000);
    if (out.textContent !== tail) { out.textContent = tail; out.scrollTop = out.scrollHeight; }
  } else out.hidden = true;
}
setInterval(() => { if (!running && curMode === 3 && document.querySelector('.panel.active')?.dataset.panel === 'run') render(); }, 500);

/* keyboard input for the emulated machine */
const CAPTURE = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab', 'Backspace', 'Enter', 'Escape']);
function guestKey(e, down) {
  if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
  if (e.target instanceof HTMLElement && e.target.closest('button') && e.code === 'Space') return;
  if (DEBUG_KEYS.has(e.key)) return;
  if (!(running || (loaded && !machine.exited))) return;
  if (document.querySelector('.panel.active')?.dataset.panel !== 'run' && !wide()) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  machine.key(e.code, e.key, down);
  if (CAPTURE.has(e.code) || e.key.length === 1) e.preventDefault();
}
// Debugger keys: Turbo Debugger style (F7/F8/F9/F2/Ctrl+F2), with the Visual Studio keys F10/F11 as aliases.
function toggleBreakpointAtCursor() {
  const line = editor.cursorLine();
  editor.toggleBreakpoint(line);
  status(`${editor.breakpoints.has(line) ? 'Breakpoint set on' : 'Breakpoint removed from'} line ${line}`);
}
function resetProgram() { $('btn-reset').click(); }
function toggleRun() { $('btn-pause').click(); }
const DEBUG_KEYS = new Map([['F7', stepInto], ['F11', stepInto], ['F8', stepOver], ['F10', stepOver], ['F9', toggleRun], ['F2', toggleBreakpointAtCursor]]);
document.addEventListener('keydown', (e) => {
  // F1: help (context-sensitive in the editor); a running program gets F1 while the screen has the focus
  if (e.key === 'F1' && !(running && document.activeElement === canvas)) {
    e.preventDefault();
    const inEditor = document.activeElement === editor.ta;
    const lines = editor.value.split('\n'), n = editor.cursorLine();
    openHelp(inEditor ? helpTopic(lines[n - 1] || '', lines.slice(Math.max(0, n - 16), n - 1), MNEMONICS) : { page: 'index.md' });
    return;
  }
  if (e.key === 'F2' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); resetProgram(); return; }
  const action = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && DEBUG_KEYS.get(e.key);
  if (action) { e.preventDefault(); action(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runFresh(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyS') { e.preventDefault(); saveSource(e.shiftKey); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyO') { e.preventDefault(); openSource(); return; }
  guestKey(e, true);
});
document.addEventListener('keyup', (e) => guestKey(e, false));
canvas.addEventListener('pointerdown', () => canvas.focus());

// on-screen keys for touch devices
const PAD_NAMES = { ArrowLeft: 'Left arrow', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', ArrowRight: 'Right arrow' };
const PAD = [['←', 'ArrowLeft', 'ArrowLeft'], ['↑', 'ArrowUp', 'ArrowUp'], ['↓', 'ArrowDown', 'ArrowDown'], ['→', 'ArrowRight', 'ArrowRight'],
  ['Space', 'Space', ' '], ['Enter', 'Enter', 'Enter'], ['Esc', 'Escape', 'Escape'], ['Y', 'KeyY', 'y'], ['N', 'KeyN', 'n']];
for (const [label, code, key] of PAD) {
  const b = document.createElement('button');
  if (PAD_NAMES[code]) iconLabel(b, label, PAD_NAMES[code]); else b.textContent = label;
  b.type = 'button';
  const down = (e) => { e.preventDefault(); machine.key(code, key, true); };
  const up = (e) => { e.preventDefault(); machine.key(code, key, false); };
  b.addEventListener('pointerdown', down); b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);
  $('pad').append(b);
}

/* ------------------------------------------------------------------ debug view */

const REGN = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const SEGN = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];
const FLAGS = [['O', OF], ['D', DF], ['I', IF], ['T', TF], ['S', SF], ['Z', ZF], ['A', AF], ['P', PF], ['C', CF]];

// reveal: scroll the editor to the current line. Only done when execution stops, so the code can be scrolled while it runs.
function updateDebug(force = false, reveal = false) {
  const cpu = machine.cpu;
  // the statement that is about to execute (only inside the loaded program)
  const inProg = loaded && result && cpu.s[CS] === machine.loadSeg && !machine.exited;
  const stmt = inProg ? result.stmts.find((st) => st.addr === cpu.ip && st.bytes.length) : null;
  const line = inProg ? result.addrLine.get(cpu.ip) || 0 : 0;
  editor.setCurrent(line, reveal);

  if (!force && document.querySelector('.panel.active')?.dataset.panel !== 'run') return;
  const cur = [...cpu.r, ...cpu.s, cpu.ip, cpu.fl];
  const parts = [];
  const add = (name, val, w, i) => {
    const chg = prevRegs && prevRegs[i] !== val ? ' class="chg"' : '';
    parts.push(`<span${chg}><b>${name}</b> ${hex(val, w)}</span>`);
  };
  REGN.forEach((n, i) => add(n, cpu.r[i], 8, i));
  add('eip', cpu.ip, 8, 14);
  SEGN.forEach((n, i) => add(n, cpu.s[i], 4, 8 + i));
  $('regs').innerHTML = parts.join('');
  $('flags').innerHTML = FLAGS.map(([n, m]) => `<span class="${cpu.fl & m ? 'on' : ''}">${n}${cpu.fl & m ? 1 : 0}</span>`).join('') + `<span>fl ${hex(cpu.fl, 4)}</span>`;
  prevRegs = cur;

  renderSourcePane(line);

  // stack
  const ss = cpu.s[SS] << 4, sp = cpu.r[4] & 0xffff;
  const lines = [];
  for (let i = 0; i < 8; i++) {
    const o = (sp + i * 2) & 0xffff;
    const v = machine.mem[ss + o] | (machine.mem[ss + o + 1] << 8);
    lines.push(`${hex4(o)}${i === 0 ? '>' : ' '}${hex4(v)}`);
  }
  $('stack').textContent = lines.join('\n');

  // memory, with the bytes of the instruction at cs:ip highlighted
  const a = parseAddr($('memaddr').value);
  const ipLin = ((cpu.s[CS] << 4) + cpu.ip) & 0xfffff;
  const ipLen = machine.exited ? 0 : stmt ? stmt.bytes.length : 1;
  const isIp = (lin) => lin >= ipLin && lin < ipLin + ipLen;
  const rows = [];
  for (let r = 0; r < 8; r++) {
    const off = (a.off + r * 16) & 0xffff;
    let h = '', t = '';
    for (let c = 0; c < 16; c++) {
      const lin = ((a.seg << 4) + ((off + c) & 0xffff)) & 0xfffff;
      const b = machine.mem[lin];
      const ch = b >= 32 && b < 127 ? esc(String.fromCharCode(b)) : '.';
      if (isIp(lin)) { h += `<mark>${hex(b, 2)}</mark> `; t += `<mark>${ch}</mark>`; } else { h += hex(b, 2) + ' '; t += ch; }
    }
    rows.push(`${hex4(off)} ${h}${t}`);
  }
  $('mem').innerHTML = rows.join('\n');
}

// mini source view in the run panel (for phones, where the editor is on another tab)
const SRC_CONTEXT = 2; // lines above and below the current one
function renderSourcePane(line) {
  const pane = $('srcpane');
  if (!line) { pane.hidden = true; return; }
  pane.hidden = false;
  const src = editor.value.split('\n');
  const from = Math.max(1, line - SRC_CONTEXT), to = Math.min(src.length, line + SRC_CONTEXT);
  let html = '';
  for (let n = from; n <= to; n++) {
    const cls = (n === line ? ' cur' : '') + (editor.breakpoints.has(n) ? ' bp' : '');
    html += `<div class="sl${cls}"><span class="ln">${n}</span>${highlightLine(src[n - 1]) || ' '}</div>`;
  }
  pane.innerHTML = html;
}

function parseAddr(text) {
  const t = text.trim().toLowerCase();
  const segs = { es: ES, cs: CS, ss: SS, ds: DS, fs: FS, gs: GS };
  const m = /^([a-z0-9]+)\s*:\s*([0-9a-fx]+|[a-z]{2,3})$/.exec(t);
  const num = (s) => { const v = parseInt(s.replace(/^0x/, ''), 16); return Number.isFinite(v) ? v & 0xffff : 0; };
  const reg = (s) => {
    if (s in segs) return machine.cpu.s[segs[s]];
    const i = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].indexOf(s);
    return i >= 0 ? machine.cpu.r[i] & 0xffff : null;
  };
  if (!m) { const r = reg(t); return { seg: machine.cpu.s[DS], off: r ?? num(t) }; }
  const seg = reg(m[1]) ?? num(m[1]);
  const off = reg(m[2]) ?? num(m[2]);
  return { seg, off };
}
let memAddrEdited = false;
$('memaddr').addEventListener('input', () => { memAddrEdited = $('memaddr').value.trim() !== ''; updateDebug(true); });

/* ------------------------------------------------------------------ snippets */

let userSnippets = loadUserSnippets();

function renderSnippets() {
  const q = $('snipsearch').value.trim().toLowerCase();
  const ul = $('sniplist');
  ul.textContent = '';
  const all = [...userSnippets.map((s) => ({ ...s, user: true })), ...BUILTIN_SNIPPETS];
  for (const s of all) {
    const code = snippetCode(s);
    if (q && !(s.name + ' ' + (s.tags || '')).toLowerCase().includes(q) && !code.toLowerCase().includes(q)) continue;
    const li = document.createElement('li');
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.innerHTML = '<span></span><small></small>';
    nm.firstChild.textContent = s.name;
    nm.lastChild.textContent = (s.user ? 'yours · ' : '') + code.split('\n').find((l) => l.trim())?.trim().slice(0, 60);
    li.append(nm);
    li.addEventListener('click', () => { editor.insertSnippet(snippetText(code, editor.value)); showTab('code'); status(`Inserted “${s.name}”`); });
    if (s.user) {
      const d = document.createElement('button');
      d.className = 'del'; iconLabel(d, '✕', `Delete snippet “${s.name}”`); d.title = 'Delete snippet';
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm(`Delete snippet “${s.name}”?`)) { userSnippets = userSnippets.filter((u) => u.id !== s.id); saveUserSnippets(userSnippets); renderSnippets(); }
      });
      li.append(d);
    }
    ul.append(li);
  }
  if (!ul.children.length) ul.innerHTML = '<li>No snippets found.</li>';
}
$('snipsearch').addEventListener('input', renderSnippets);
/**
 * A snippet's code in the selected syntax. Built-in snippets are NASM and converted for FASM mode; your own snippets
 * remember the syntax they were saved in (NASM ones are converted in FASM mode; there is no FASM -> NASM conversion).
 */
function snippetCode(s) {
  if (!s.user) return dialect(s.code);
  return s.syntax === 'nasm' && syntax === 'fasm' ? nasmToFasm(s.code) : s.code;
}
$('btn-snip-save').addEventListener('click', () => {
  const ta = editor.ta;
  const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
  const code = sel.trim() ? sel : editor.value;
  if (!code.trim()) return;
  const name = prompt(sel.trim() ? 'Name for the selected code:' : 'No selection — save the whole program as a snippet. Name:');
  if (!name) return;
  userSnippets.unshift({ id: newSnippetId(), name: name.trim(), tags: '', code: code.replace(/\n+$/, '') + '\n', syntax });
  saveUserSnippets(userSnippets);
  renderSnippets();
});
$('btn-snip-export').addEventListener('click', () => download('pocketasm-snippets.json', JSON.stringify(userSnippets, null, 2), 'application/json'));
$('btn-snip-import').addEventListener('click', () => $('snipfile').click());
$('snipfile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const list = JSON.parse(await f.text());
    if (!Array.isArray(list)) throw new Error('not a list');
    let n = 0;
    for (const s of list) if (s && typeof s.name === 'string' && typeof s.code === 'string') { userSnippets.push({ id: newSnippetId(), name: s.name, tags: s.tags || '', code: s.code, ...(s.syntax === 'nasm' || s.syntax === 'fasm' ? { syntax: s.syntax } : {}) }); n++; }
    saveUserSnippets(userSnippets); renderSnippets(); status(`Imported ${n} snippet${n === 1 ? '' : 's'}`, 'ok');
  } catch (err) { status('Import failed: ' + err.message, 'err'); }
});
renderSnippets();

/* ------------------------------------------------------------------ help */

const helpCache = new Map();
let helpPage = 'index.md';
for (const [file, title] of HELP_PAGES) { const o = document.createElement('option'); o.value = file; o.textContent = title; $('help-page').append(o); }

/** Opens a help page; topic: { page, section?, key?, anchor? } (see help.js). */
async function openHelp(topic = { page: 'index.md' }) {
  const page = HELP_PAGES.some(([f]) => f === topic.page) ? topic.page : 'index.md';
  let md = helpCache.get(page);
  if (!md) {
    try { const r = await fetch('docs/' + page); md = r.ok ? await r.text() : '# Not found'; } catch { md = '# The help isn\'t available offline yet\n\nOpen PocketASM once while online.'; }
    helpCache.set(page, md);
  }
  helpPage = page;
  const body = $('help-body');
  body.innerHTML = renderMarkdown(md);
  $('help-page').value = page;
  if (!$('help').open) $('help').showModal();
  let target = null;
  if (topic.key) target = [...body.querySelectorAll('tr[data-keys]')].find((r) => (!topic.section || r.dataset.section.startsWith(topic.section)) && r.dataset.keys.split(' ').includes(topic.key));
  if (!target && topic.anchor) target = body.querySelector(`[id="${CSS.escape(topic.anchor)}"]`);
  if (!target && topic.section) target = body.querySelector(`h1[id^="${topic.section}"], h2[id^="${topic.section}"], h3[id^="${topic.section}"]`);
  if (target) { target.classList.add('found'); target.scrollIntoView({ block: 'center' }); } else body.scrollTop = 0;
}
$('btn-help').addEventListener('click', () => openHelp({ page: helpPage }));
$('help-close').addEventListener('click', () => $('help').close());

/* ------------------------------------------------------------------ settings */

function openSettings() {
  const pref = themePreference();
  for (const r of document.querySelectorAll('#theme-choice input')) r.checked = r.value === pref;
  if (!$('settings').open) $('settings').showModal();
}
$('btn-settings').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', () => $('settings').close());
$('theme-choice').addEventListener('change', (e) => { if (e.target.name === 'theme') setTheme(e.target.value); });
// a click on the backdrop closes the dialog
$('settings').addEventListener('click', (e) => { if (e.target === $('settings')) $('settings').close(); });
$('help-page').addEventListener('change', () => openHelp({ page: $('help-page').value }));
$('help-body').addEventListener('click', (e) => {
  const a = e.target.closest('a[href]');
  if (!a || /^https?:/.test(a.getAttribute('href'))) return;
  e.preventDefault();
  const [file, anchor] = a.getAttribute('href').split('#');
  openHelp({ page: file || helpPage, anchor });
});

/* ------------------------------------------------------------------ files (DOS drives) */

// command line and standard input for the program are remembered
$('cmdline').value = store.get('cmdline', '');
$('stdin').value = store.get('stdin', '');
if ($('stdin').value) $('stdinbox').open = true;
$('cmdline').addEventListener('input', () => store.set('cmdline', $('cmdline').value));
$('stdin').addEventListener('input', () => store.set('stdin', $('stdin').value));

let fsDrive = 'C', fsDir = '', fsSel = null;
const fsJoin = (dir, name) => (dir ? dir + '\\' + name : name);
const fsSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

async function fsRefresh() {
  const res = await machine.fsList(fsDrive, fsDir);
  if (!res.drives.includes(fsDrive)) { fsDrive = 'C'; fsDir = ''; return fsRefresh(); }
  if (!res.entries) { fsDir = ''; return fsRefresh(); }
  const sel = $('fs-drive');
  sel.textContent = '';
  for (const d of res.drives) { const o = document.createElement('option'); o.value = d; o.textContent = d + ':'; sel.append(o); }
  sel.value = fsDrive;
  $('fs-path').textContent = `${fsDrive}:\\${fsDir}`;
  $('fs-up').disabled = !fsDir;
  $('fs-mount').textContent = res.drives.includes('D') ? 'Unmount D:' : 'Mount folder…';
  const ul = $('fs-list');
  ul.textContent = '';
  if (!res.entries.length) ul.innerHTML = '<li class="empty">This folder is empty.</li>';
  for (const e of res.entries) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const path = fsJoin(fsDir, e.name);
    if (path === fsSel) b.className = 'sel';
    const date = e.mtime ? new Date(e.mtime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
    b.innerHTML = '<span aria-hidden="true"></span><span class="fn"></span><span class="fs"></span><span class="fd"></span>';
    b.children[0].textContent = e.dir ? '📁' : '📄';
    b.children[1].textContent = e.name;
    b.children[2].textContent = e.dir ? '' : fsSize(e.size);
    b.children[3].textContent = date;
    b.setAttribute('aria-label', e.dir ? `Folder ${e.name}` : `${e.name}, ${fsSize(e.size)}`);
    b.addEventListener('click', () => { if (e.dir) { fsDir = path; fsSel = null; $('fs-view').hidden = true; fsRefresh(); } else fsShow(path); });
    li.append(b);
    ul.append(li);
  }
  if (fsSel && !res.entries.some((e) => fsJoin(fsDir, e.name) === fsSel)) { fsSel = null; $('fs-view').hidden = true; }
}

async function fsShow(path) {
  fsSel = path;
  const data = await machine.fsRead(fsDrive, path);
  if (!data) { fsRefresh(); return; }
  $('fs-view').hidden = false;
  $('fs-name').textContent = `${path.split('\\').pop()} · ${fsSize(data.length)}`;
  // text (CP437) when it looks like text, else a hex dump of the start
  const head = data.subarray(0, 8192);
  const binary = head.some((b) => b < 9 || (b > 13 && b < 32 && b !== 26));
  let text = '';
  if (!binary) for (const b of head) text += b === 13 ? '' : b === 10 || b === 9 ? String.fromCharCode(b) : CP437[b];
  else for (let i = 0; i < Math.min(data.length, 512); i += 16) {
    const row = [...data.subarray(i, i + 16)];
    text += hex(i, 4) + '  ' + row.map((b) => hex(b, 2)).join(' ').padEnd(48) + ' ' + row.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('') + '\n';
  }
  $('fs-preview').textContent = text + (data.length > head.length && !binary ? '\n…' : '');
  fsRefresh();
}

$('fs-drive').addEventListener('change', () => { fsDrive = $('fs-drive').value; fsDir = ''; fsSel = null; $('fs-view').hidden = true; fsRefresh(); });
$('fs-up').addEventListener('click', () => { fsDir = fsDir.includes('\\') ? fsDir.slice(0, fsDir.lastIndexOf('\\')) : ''; fsSel = null; $('fs-view').hidden = true; fsRefresh(); });
$('fs-upload').addEventListener('click', () => $('fs-file').click());
$('fs-file').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  const bad = [];
  let n = 0;
  for (const f of files) {
    const name = f.name.toUpperCase();
    if (!isDosName(name)) { bad.push(f.name); continue; }
    if (f.size > 16 << 20) { bad.push(f.name + ' (over 16 MB)'); continue; }
    if (await machine.fsWrite(fsDrive, fsJoin(fsDir, name), new Uint8Array(await f.arrayBuffer()))) n++;
  }
  status(bad.length ? `Not copied (DOS needs 8.3 names): ${bad.join(', ')}` : `Copied ${n} file${n === 1 ? '' : 's'} to ${fsDrive}:`, bad.length ? 'err' : 'ok');
  fsRefresh();
});
$('fs-mkdir').addEventListener('click', async () => {
  const name = (prompt('Name of the new folder (up to 8 characters):') || '').trim().toUpperCase();
  if (!name) return;
  if (!isDosName(name) || name.includes('.')) { status(`“${name}” is not a DOS folder name`, 'err'); return; }
  if (!(await machine.fsMkdir(fsDrive, fsJoin(fsDir, name)))) status(`${name} exists already`, 'err');
  fsRefresh();
});
$('fs-download').addEventListener('click', async () => {
  if (!fsSel) return;
  const data = await machine.fsRead(fsDrive, fsSel);
  if (data) download(fsSel.split('\\').pop(), data);
});
$('fs-delete').addEventListener('click', async () => {
  if (!fsSel || !confirm(`Delete ${fsDrive}:\\${fsSel}?`)) return;
  await machine.fsDelete(fsDrive, fsSel);
  fsSel = null; $('fs-view').hidden = true;
  fsRefresh();
});
// mount a folder of this device as D: (File System Access API: Chromium-based browsers)
if ('showDirectoryPicker' in window) $('fs-mount').hidden = false;
$('fs-mount').addEventListener('click', async () => {
  const res = await machine.fsList('C', '');
  if (res.drives.includes('D')) { await machine.unmount(); fsDrive = 'C'; fsDir = ''; status('Unmounted D:'); fsRefresh(); return; }
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch { return; } // cancelled
  status('Reading the folder…');
  try {
    const r = await machine.mount(handle);
    fsDrive = 'D'; fsDir = '';
    status(`Mounted “${r.name}” as D:` + (r.skipped ? ` (${r.skipped} entries without a DOS 8.3 name are not visible)` : ''), 'ok');
  } catch (err) { status('Mount failed: ' + err.message, 'err'); }
  fsRefresh();
});
let fsTimer = 0;
machine.onFsChange = () => {
  if (document.querySelector('.panel.active')?.dataset.panel !== 'files') return;
  clearTimeout(fsTimer); fsTimer = setTimeout(fsRefresh, 300);
};

/* ------------------------------------------------------------------ export */

for (const f of FORMATS) { const o = document.createElement('option'); o.value = f.id; o.textContent = f.label; $('fmt').append(o); }
$('fmt').value = store.get('fmt', 'listing');
if (!$('fmt').value) $('fmt').value = 'listing';
$('fmt').addEventListener('change', () => { store.set('fmt', $('fmt').value); refreshExport(); });

function refreshExport() {
  const r = doAssemble(false, false);
  const out = $('exportout');
  if (!r.ok) { out.value = r.errors.map((e) => `Line ${e.line}: ${e.msg}`).join('\n'); $('exportinfo').textContent = 'Fix the errors first.'; return; }
  const f = FORMATS.find((x) => x.id === $('fmt').value) || FORMATS[0];
  out.value = f.make(r);
  const com = r.org === 0x100;
  $('exportinfo').textContent = `${r.bytes.length} bytes, org 0x${hex(r.org, 4)}. ${com ? 'Downloads as a DOS .COM program.' : 'Downloads as a raw .BIN.'}`;
  $('btn-dl-bin').textContent = com ? 'Download .COM' : 'Download .BIN';
}
$('btn-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('exportout').value); status('Copied', 'ok'); }
  catch { $('exportout').select(); document.execCommand && document.execCommand('copy'); status('Copied', 'ok'); }
});
const baseName = () => ($('filename').value.replace(/\.[^.]*$/, '') || 'program').replace(/[^\w.-]+/g, '_').slice(0, 8) || 'program';
$('btn-dl-bin').addEventListener('click', () => {
  const r = doAssemble(false);
  if (!r.ok) return;
  download(baseName() + (r.org === 0x100 ? '.com' : '.bin'), r.bytes);
});
$('btn-dl-txt').addEventListener('click', () => {
  const f = FORMATS.find((x) => x.id === $('fmt').value) || FORMATS[0];
  download(baseName() + '-' + f.id + '.txt', $('exportout').value, 'text/plain');
});

/* ------------------------------------------------------------------ start up */

store.del('token'); // remove a GitHub token remembered by the former gist feature
doAssemble(false);
render();
updateDebug(true);
showTab('code');
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
}
window.__pocketasm = { machine, editor, midi, openHelp, get result() { return result; }, runFresh, stepInto, stepOver };
