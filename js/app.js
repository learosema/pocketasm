// app.js - PocketASM user interface

import { assemble } from './asm.js';
import { Machine } from './machine.js';
import { CS, SS, DS, ES, FS, GS, CF, PF, AF, ZF, SF, TF, IF, DF, OF, hex4 } from './cpu.js';
import { CP437 } from './cp437.js';
import { Editor } from './editor.js';
import { FORMATS } from './export.js';
import { EXAMPLES } from './examples.js';
import { BUILTIN_SNIPPETS, loadUserSnippets, saveUserSnippets, newSnippetId } from './snippets.js';
import { nasmToFasm } from './nasm.js';
import { loadGist, listGists, saveGist, parseGistId, isAsmFile } from './gist.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d = '') { try { return localStorage.getItem('pocketasm.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pocketasm.' + k, v); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem('pocketasm.' + k); } catch { /* ignore */ } },
};
const hex = (n, w) => (n >>> 0).toString(16).toUpperCase().padStart(w, '0');
let syntax = store.get('syntax', 'nasm') === 'fasm' ? 'fasm' : 'nasm';
const dialect = (nasmText) => (syntax === 'fasm' ? nasmToFasm(nasmText) : nasmText);

/* ------------------------------------------------------------------ state */

const machine = new Machine();
let result = null; // last assemble() result
let running = false;
let loaded = false; // machine holds a program
let rafId = 0;
let prevRegs = null;
let lastDbg = 0;
let gistState = { id: null, filename: null };

const status = (msg, cls = '') => { const s = $('status'); s.textContent = msg; s.className = cls; };

/* ------------------------------------------------------------------ tabs */

const wide = () => matchMedia('(min-width: 900px)').matches;
function showTab(name) {
  if (wide() && name === 'code') name = 'run';
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  if (name === 'export') refreshExport();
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
  stopRun(); loaded = false;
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
  setSource(dialect('bits 16\norg 100h\n\nstart:\n        \n        mov     ax, 4C00h\n        int     21h\n'), 'program.asm');
});

function setSource(text, name) {
  editor.breakpoints.clear();
  editor.value = text;
  store.set('src', text);
  if (name) { $('filename').value = name; store.set('name', name); }
  gistState = { id: null, filename: null };
  stopRun(); loaded = false;
  doAssemble(false);
}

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

function start() {
  const r = doAssemble();
  if (!r.ok) { showTab('code'); editor.goto(r.errors[0].line); return false; }
  if (!r.bytes.length) { status('Nothing to run', 'err'); return false; }
  try { machine.load(r.bytes, r.org); } catch (e) { status(e.message, 'err'); return false; }
  machine.ipf = +$('speed').value;
  loaded = true;
  prevRegs = null;
  applyBreakpoints();
  textCache = null;
  return true;
}

function stopRun() { running = false; cancelAnimationFrame(rafId); $('btn-pause').textContent = '▶'; }

function runLoop() {
  if (!running) return;
  const res = machine.run(machine.ipf);
  render();
  const now = performance.now();
  if (now - lastDbg > 250) { updateDebug(); lastDbg = now; }
  if (res === 'ok' || res === 'wait') {
    if (res === 'wait') status('Waiting for a key… (click the screen first)');
    rafId = requestAnimationFrame(runLoop);
    return;
  }
  handleStop(res);
}

function handleStop(res) {
  running = false; $('btn-pause').textContent = '▶';
  render(); updateDebug(true);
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

function go() {
  if (!loaded && !start()) return;
  if (machine.exited || machine.cpu.error) { if (!start()) return; }
  running = true;
  $('btn-pause').textContent = '⏸';
  status('Running…');
  $('screen').focus({ preventScroll: true });
  rafId = requestAnimationFrame(runLoop);
}

function runFresh() {
  stopRun();
  loaded = false;
  if (!start()) return;
  showTab('run');
  go();
}
$('btn-run').addEventListener('click', runFresh);
$('btn-reset').addEventListener('click', () => { stopRun(); loaded = false; if (start()) { render(); updateDebug(true); status('Reset — ready at ' + hex4(machine.cpu.s[CS]) + ':' + hex4(machine.cpu.ip)); } });
$('btn-pause').addEventListener('click', () => { if (running) { stopRun(); status('Paused'); updateDebug(true); } else go(); });
$('speed').addEventListener('change', () => { machine.ipf = +$('speed').value; });

function stepInto() {
  if (!loaded && !start()) return;
  if (machine.exited || machine.cpu.error) return;
  stopRun();
  const res = machine.stepOne();
  finishStep(res);
}

function stepOver() {
  if (!loaded && !start()) return;
  if (machine.exited || machine.cpu.error) return;
  stopRun();
  const cpu = machine.cpu;
  const cur = cpu.s[CS] === machine.loadSeg && result ? result.stmts.find((s) => s.addr === cpu.ip && s.bytes.length) : null;
  if (!cur) return finishStep(machine.stepOne());
  const res = machine.stepOver(cur.addr + cur.bytes.length);
  if (res === 'running') {
    running = true; $('btn-pause').textContent = '⏸'; rafId = requestAnimationFrame(runLoop);
    return;
  }
  finishStep(res);
}

function finishStep(res) {
  render();
  updateDebug(true);
  if (res === 'ok') status(`Step · ${hex4(machine.cpu.s[CS])}:${hex4(machine.cpu.ip)}`);
  else if (res === 'wait') status('Waiting for a key (press one, then step again)');
  else handleStop(res);
}
$('btn-step').addEventListener('click', stepInto);
$('btn-over').addEventListener('click', stepOver);

/* ------------------------------------------------------------------ screen */

const canvas = $('screen');
const ctx = canvas.getContext('2d', { alpha: false });
let img13 = null;
let textCache = null;
let curMode = 0;
const GLYPH_FONT = '16px "DejaVu Sans Mono", Menlo, Consolas, "Courier New", monospace';

function render() {
  const mode = machine.mode;
  if (mode === 0x13) {
    if (curMode !== 0x13) { canvas.width = 320; canvas.height = 200; img13 = ctx.createImageData(320, 200); curMode = 0x13; }
    machine.renderMode13(img13);
    ctx.putImageData(img13, 0, 0);
  } else {
    if (curMode !== 3 || !textCache) { canvas.width = 640; canvas.height = 400; curMode = 3; textCache = new Int32Array(2000 * 2).fill(-1); ctx.font = GLYPH_FONT; ctx.textBaseline = 'top'; }
    const m = machine.mem;
    const pv = machine.paletteVersion;
    const force = textCache.pv !== pv;
    textCache.pv = pv;
    const cx = machine.cursorX | 0, cy = machine.cursorY | 0;
    const blink = (performance.now() >> 9) & 1;
    ctx.font = GLYPH_FONT; ctx.textBaseline = 'top';
    for (let i = 0; i < 2000; i++) {
      const ch = m[0xb8000 + i * 2], at = m[0xb8000 + i * 2 + 1];
      const cur = blink && i === cy * 80 + cx ? 1 : 0;
      if (!force && textCache[i * 2] === ch && textCache[i * 2 + 1] === (at | (cur << 8))) continue;
      textCache[i * 2] = ch; textCache[i * 2 + 1] = at | (cur << 8);
      const x = (i % 80) * 8, y = Math.floor(i / 80) * 16;
      ctx.fillStyle = machine.textColor((at >> 4) & 7);
      ctx.fillRect(x, y, 8, 16);
      if (ch !== 0x20 && ch !== 0) {
        ctx.fillStyle = machine.textColor(at & 15);
        ctx.fillText(CP437[ch], x, y, 8);
      }
      if (cur) { ctx.fillStyle = machine.textColor(at & 15); ctx.fillRect(x, y + 14, 8, 2); }
    }
  }
  const out = $('console');
  if (machine.output && machine.mode === 0x13) { out.hidden = false; out.textContent = machine.output.slice(-2000); } else out.hidden = true;
}
setInterval(() => { if (!running && curMode === 3 && document.querySelector('.panel.active')?.dataset.panel === 'run') render(); }, 500);

/* keyboard input for the emulated machine */
const CAPTURE = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab', 'Backspace', 'Enter', 'Escape']);
function guestKey(e, down) {
  if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return;
  if (e.target instanceof HTMLElement && e.target.closest('button') && e.code === 'Space') return;
  if (e.key === 'F10' || e.key === 'F11') return;
  if (!(running || (loaded && !machine.exited))) return;
  if (document.querySelector('.panel.active')?.dataset.panel !== 'run' && !wide()) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  machine.key(e.code, e.key, down);
  if (CAPTURE.has(e.code) || e.key.length === 1) e.preventDefault();
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'F11') { e.preventDefault(); stepInto(); return; }
  if (e.key === 'F10') { e.preventDefault(); stepOver(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runFresh(); return; }
  guestKey(e, true);
});
document.addEventListener('keyup', (e) => guestKey(e, false));
canvas.addEventListener('pointerdown', () => canvas.focus());

// on-screen keys for touch devices
const PAD = [['←', 'ArrowLeft', 'ArrowLeft'], ['↑', 'ArrowUp', 'ArrowUp'], ['↓', 'ArrowDown', 'ArrowDown'], ['→', 'ArrowRight', 'ArrowRight'],
  ['Space', 'Space', ' '], ['Enter', 'Enter', 'Enter'], ['Esc', 'Escape', 'Escape'], ['Y', 'KeyY', 'y'], ['N', 'KeyN', 'n']];
for (const [label, code, key] of PAD) {
  const b = document.createElement('button');
  b.textContent = label; b.type = 'button';
  const down = (e) => { e.preventDefault(); machine.key(code, key, true); };
  const up = (e) => { e.preventDefault(); machine.key(code, key, false); };
  b.addEventListener('pointerdown', down); b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);
  $('pad').append(b);
}

/* ------------------------------------------------------------------ debug view */

const REGN = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const SEGN = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];
const FLAGS = [['O', OF], ['D', DF], ['I', IF], ['T', TF], ['S', SF], ['Z', ZF], ['A', AF], ['P', PF], ['C', CF]];

function updateDebug(force = false) {
  if (!force && document.querySelector('.panel.active')?.dataset.panel !== 'run') return;
  const cpu = machine.cpu;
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

  // source line highlight
  let line = 0;
  if (loaded && result && cpu.s[CS] === machine.loadSeg && !machine.exited) line = result.addrLine.get(cpu.ip) || 0;
  editor.setCurrent(line);

  // stack
  const ss = cpu.s[SS] << 4, sp = cpu.r[4] & 0xffff;
  const lines = [];
  for (let i = 0; i < 8; i++) {
    const o = (sp + i * 2) & 0xffff;
    const v = machine.mem[ss + o] | (machine.mem[ss + o + 1] << 8);
    lines.push(`${hex4(o)}${i === 0 ? '>' : ' '}${hex4(v)}`);
  }
  $('stack').textContent = lines.join('\n');

  // memory
  const a = parseAddr($('memaddr').value);
  const rows = [];
  for (let r = 0; r < 8; r++) {
    const off = (a.off + r * 16) & 0xffff;
    let h = '', t = '';
    for (let c = 0; c < 16; c++) {
      const b = machine.mem[((a.seg << 4) + ((off + c) & 0xffff)) & 0xfffff];
      h += hex(b, 2) + ' ';
      t += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
    }
    rows.push(`${hex4(off)} ${h}${t}`);
  }
  $('mem').textContent = rows.join('\n');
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
$('memaddr').addEventListener('input', () => updateDebug(true));

/* ------------------------------------------------------------------ snippets */

let userSnippets = loadUserSnippets();

function renderSnippets() {
  const q = $('snipsearch').value.trim().toLowerCase();
  const ul = $('sniplist');
  ul.textContent = '';
  const all = [...userSnippets.map((s) => ({ ...s, user: true })), ...BUILTIN_SNIPPETS];
  for (const s of all) {
    if (q && !(s.name + ' ' + (s.tags || '')).toLowerCase().includes(q) && !s.code.toLowerCase().includes(q)) continue;
    const li = document.createElement('li');
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.innerHTML = '<span></span><small></small>';
    nm.firstChild.textContent = s.name;
    nm.lastChild.textContent = (s.user ? 'yours · ' : '') + s.code.split('\n').find((l) => l.trim()) ?.trim().slice(0, 60);
    li.append(nm);
    li.addEventListener('click', () => { editor.insertSnippet(s.user ? s.code : dialect(s.code)); showTab('code'); status(`Inserted “${s.name}”`); });
    if (s.user) {
      const d = document.createElement('button');
      d.className = 'del'; d.textContent = '✕'; d.title = 'Delete snippet'; d.setAttribute('aria-label', 'Delete snippet');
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
$('btn-snip-save').addEventListener('click', () => {
  const ta = editor.ta;
  const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
  const code = sel.trim() ? sel : editor.value;
  if (!code.trim()) return;
  const name = prompt(sel.trim() ? 'Name for the selected code:' : 'No selection — save the whole program as a snippet. Name:');
  if (!name) return;
  userSnippets.unshift({ id: newSnippetId(), name: name.trim(), tags: '', code: code.replace(/\n+$/, '') + '\n' });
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
    for (const s of list) if (s && typeof s.name === 'string' && typeof s.code === 'string') { userSnippets.push({ id: newSnippetId(), name: s.name, tags: s.tags || '', code: s.code }); n++; }
    saveUserSnippets(userSnippets); renderSnippets(); status(`Imported ${n} snippet${n === 1 ? '' : 's'}`, 'ok');
  } catch (err) { status('Import failed: ' + err.message, 'err'); }
});
renderSnippets();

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
function download(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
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

/* ------------------------------------------------------------------ gist */

$('token').value = store.get('token');
$('remember').checked = !!store.get('token');
const token = () => $('token').value.trim();
$('token').addEventListener('input', () => { if ($('remember').checked) store.set('token', token()); });
$('remember').addEventListener('change', () => { if ($('remember').checked) store.set('token', token()); else store.del('token'); });

const gistMsg = (m, cls = '') => { const e = $('gistinfo'); e.textContent = m; e.style.color = cls === 'err' ? 'var(--err)' : cls === 'ok' ? 'var(--ok)' : ''; };

function applyGist(g, file) {
  setSource(file.content, file.name);
  gistState = { id: g.id, filename: file.name };
  $('gistdesc').value = g.description;
  $('gistpublic').checked = !!g.public;
  $('gistid').value = g.url || g.id;
  gistMsg(`Loaded ${file.name} from gist ${g.id.slice(0, 8)}…`, 'ok');
}

$('btn-gist-load').addEventListener('click', async () => {
  if (!parseGistId($('gistid').value)) { gistMsg('Enter a gist URL or id', 'err'); return; }
  gistMsg('Loading…');
  try {
    const g = await loadGist($('gistid').value, token());
    const asm = g.files.filter((f) => isAsmFile(f.name));
    const files = asm.length ? asm : g.files;
    if (files.length === 1) { applyGist(g, files[0]); showTab('code'); return; }
    const ul = $('gistlist'); ul.textContent = '';
    for (const f of files) {
      const li = document.createElement('li');
      li.innerHTML = '<div class="nm"><span></span><small>file in this gist</small></div>';
      li.querySelector('span').textContent = f.name;
      li.addEventListener('click', () => { applyGist(g, f); showTab('code'); });
      ul.append(li);
    }
    gistMsg(`This gist has ${files.length} files — pick one.`);
  } catch (e) { gistMsg(e.message, 'err'); }
});

$('btn-gist-list').addEventListener('click', async () => {
  gistMsg('Loading your gists…');
  try {
    const list = await listGists(token());
    const ul = $('gistlist'); ul.textContent = '';
    for (const g of list) {
      const li = document.createElement('li');
      li.innerHTML = '<div class="nm"><span></span><small></small></div>';
      li.querySelector('span').textContent = g.description || g.files[0];
      li.querySelector('small').textContent = `${g.files.join(', ')} · ${g.public ? 'public' : 'secret'} · ${g.updated.slice(0, 10)}`;
      li.addEventListener('click', () => { $('gistid').value = g.id; $('btn-gist-load').click(); });
      ul.append(li);
    }
    gistMsg(`${list.length} gist${list.length === 1 ? '' : 's'}`, 'ok');
  } catch (e) { gistMsg(e.message, 'err'); }
});

async function saveToGist(asNew) {
  const filename = $('filename').value.trim() || 'program.asm';
  gistMsg('Saving…');
  try {
    const update = !asNew && gistState.id;
    const r = await saveGist({
      token: token(), id: update ? gistState.id : undefined,
      description: $('gistdesc').value || 'PocketASM program', filename,
      content: editor.value, isPublic: $('gistpublic').checked,
    });
    gistState = { id: r.id, filename };
    $('gistid').value = r.url;
    gistMsg(`${update ? 'Updated' : 'Created'} ${r.url}`, 'ok');
  } catch (e) { gistMsg(e.message, 'err'); }
}
$('btn-gist-save').addEventListener('click', () => saveToGist(false));
$('btn-gist-new').addEventListener('click', () => saveToGist(true));

// ?gist=<id or url> opens a gist directly
const qg = new URLSearchParams(location.search).get('gist');
if (qg) { $('gistid').value = qg; $('btn-gist-load').click(); }

/* ------------------------------------------------------------------ start up */

doAssemble(false);
render();
updateDebug(true);
showTab('code');
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
}
window.__pocketasm = { machine, editor, get result() { return result; }, runFresh, stepInto, stepOver };
