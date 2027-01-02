// app.js - PocketASM user interface

import { assemble, MNEMONICS } from './asm.js';
import { HELP_PAGES, renderMarkdown, helpTopic } from './help.js';
import { RemoteMachine } from './remote.js';
import { CS, SS, DS, ES, FS, GS, CF, PF, AF, ZF, SF, TF, IF, DF, OF, hex4, DOS_SEG, DOS_SEG_MIN, DOS_SEG_MAX, parseSegment } from './x86.js';
import { TextRenderer, drawGraphicsCursor } from './screen.js';
import { icon, iconEl, fillIcons } from './icons.js';
import { menuBar } from './menubar.js';
import { themePreference, setTheme } from './theme.js';
import { Editor, highlightLine } from './editor.js';
import { FORMATS } from './export.js';
import { EXAMPLES } from './examples.js';
import { disasmMem } from './disasm.js';
import { packerOf, unpackedName, dataBehind, partsFolder } from './packers.js';
import { Display } from './display.js';
import { decodeTable } from './descriptors.js';
import { SLOTS, putState, getState, deleteState, listStates, deleteProjectStates, thumbnail, gzip, gunzip } from './states.js';
import { openUrl, pickMain } from './openurl.js';
import { FILLER, Typist, typedText } from './typing.js';
import { sections, sectionAt } from './sections.js';
import { GamepadInput, resolveMap, BUTTONS, BUTTON_LABELS, DEFAULT_MAP, KEY_CHOICES } from './gamepad.js';
import { BUILTIN_SNIPPETS, loadUserSnippets, saveUserSnippets, newSnippetId } from './snippets.js';
import { SNIPPET_DOCS, firstSentence } from './snippet-docs.js';
import { nasmToFasm } from './nasm.js';
import { download } from './files.js';
import { Midi, midiSupported } from './midi.js';
import { isDosName } from './core/dosfs.js';
import { canAddDisks, projectLetters, placeDisks, freeLetter, allowed, askFor } from './disks.js';
import { Project, tooBig, openFolderAccess, CONFIG_FILE, listProjects, createBrowserProject, addFolderProject, removeProject, saveMeta, needsPermission,
  readOldDriveC, isTextFile, isValidName, baseOf, parentOf, joinPath, normalize } from './project.js';
import { Explorer } from './explorer.js';
import { renderLanding } from './landing.js';
import { makeZip, readZip, projectEntries } from './zip.js';
import { BLOCKED_ZIP } from './core/blocked.js';
import { checkForUpdate, takeWaitingUpdate } from './sw-update.js';
import { VERSION } from './version.js';
import { aboutVersion, REPO } from './about.js';

const $ = (id) => document.getElementById(id);
fillIcons(); // the SVG icons of the static markup (index.html)
// these move into the screen window (desktop), out of this document: keep references, don't look them up by id
const SCREENWRAP = $('screenwrap'), CONSOLE = $('console'), SRCPANE = $('srcpane'), PAD_KEYS = $('pad');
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
let captured = false, hintTimer = 0, mouseWasInstalled = false; // input capture (see setCapture)
let loaded = false; // machine holds a program
let loadedBytes = new Uint8Array(0), loadedOrg = 0, loadedMain = null, loadedFormat = null; // what start() loaded (runOrContinue compares)
let pendingResume = null; // the project's 'resume' state (its list entry), continued by the first Run
let rafId = 0;
let prevRegs = null;
let lastDbg = 0;

/** Button content: an SVG icon (js/icons.js, hidden from screen readers) plus a text label (visible or visually hidden). */
function iconLabel(el, name, label, showLabel = false, size = 16) {
  el.textContent = '';
  const t = document.createElement('span');
  t.textContent = showLabel ? ' ' + label : label;
  if (!showLabel) t.className = 'visually-hidden';
  el.append(iconEl(name, size), t);
}
const setRunning = (on) => {
  running = on;
  $('screenpane').classList.toggle('running', on);
  if (!on) { setCapture(false); stopTyping(); releaseHeld(); }
  updateCaptureHint();
  updateRunButton();
  const b = screenWin && !screenWin.closed && screenWin.document.getElementById('sw-pause');
  if (b) { iconLabel(b, on ? 'pause' : 'play', on ? 'Pause' : 'Continue'); b.title = on ? 'Pause' : 'Continue'; }
};
// The ▶/⏸ button. On desktop it is the only run button (no separate Run): stopped, it says Run (a fresh start) or
// Continue (a paused program whose code hasn't changed); see runOrContinue().
const paused = () => loaded && !machine.exited && !machine.cpu.error;
function updateRunButton() {
  const label = running ? 'Pause' : wide() && !paused() ? 'Run' : 'Continue';
  const b = $('btn-pause');
  iconLabel(b, running ? 'pause' : 'play', label, wide(), 14);
  b.classList.toggle('primary', wide());
  b.title = (wide() ? 'Run / continue / pause' : 'Continue / pause') + ' (F9)';
}

const status = (msg, cls = '') => {
  for (const s of [$('status'), $('run-status'), $('sb-status'), $('large-status')]) { s.textContent = msg; s.className = cls; } // run screen, status bar
  const sw = screenWin && !screenWin.closed && screenWin.document.getElementById('sw-status');
  if (sw) { sw.textContent = msg; sw.className = 'screenwin-status ' + cls; }
};

/* ------------------------------------------------------------------ tabs */

const wide = () => matchMedia('(min-width: 900px)').matches;
const touchDevice = () => matchMedia('(pointer: coarse)').matches; // (the main pointer: a laptop with a touch screen isn't one)
/** Tablets with the desktop layout: the screen is a tab next to the files, with the on-screen keys, not a window (#163). */
const screenInPage = () => wide() && touchDevice();
let backTab = 'code'; // phones: where the run screen's back arrow goes
function showTab(name) {
  if (wide()) {
    // desktop: no tabs. Files, Snippets and Debug are sidebar views, Export is an editor tab, Run shows the screen
    document.body.classList.remove('runscreen');
    if (name === 'files' || name === 'snippets' || name === 'debug' || name === 'sections') setView(name);
    else if (name === 'export') showExportPane();
    else if (name === 'run') { showScreen(); updateDebug(true); }
    else showEditorPane();
    return;
  }
  if (name === 'debug') name = 'run';
  // phones: Run is a screen of its own; the system back button leaves it too (one history entry while it's open)
  const runScreen = !wide() && name === 'run';
  if (runScreen && !document.body.classList.contains('runscreen')) {
    backTab = document.querySelector('#tabs .active')?.dataset.tab || 'code';
    if (backTab === 'run') backTab = 'code';
    history.pushState({ pocketasmRun: true }, '');
  }
  document.body.classList.toggle('runscreen', runScreen);
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  if (name === 'export') refreshExport();
  if (name === 'files') explorer.render();
  if (name === 'run') updateDebug(true);
}
$('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.tab); });

/** Phones: leave the run screen (the program pauses, like closing the screen window on a desktop). */
async function leaveRunScreen() {
  if (!document.body.classList.contains('runscreen')) return;
  closeLarge();
  if (running) { await stopRun(); render(); status('Paused'); }
  showTab(backTab);
}
$('run-back').addEventListener('click', () => { if (history.state?.pocketasmRun) history.back(); else leaveRunScreen(); });
addEventListener('popstate', () => leaveRunScreen());
$('run-full').addEventListener('click', () => { if (touchDevice() || !document.fullscreenEnabled) openLarge(); else SCREENWRAP.requestFullscreen().catch(() => {}); });
matchMedia('(min-width: 900px)').addEventListener('change', () => {
  stopTyping(); // (the device's keyboard is the phone layout's)
  // (a tablet that is turned changes the layout: the screen stays in view, or a program that runs would be out of sight)
  const onScreen = screenOpen && (running || $('codemain').dataset.pane === 'screen');
  placeLayout(); updateRunButton(); renderSnippetPage();
  const tab = document.querySelector('#tabs .active')?.dataset.tab || 'code';
  showTab(onScreen ? 'run' : tab === 'run' && !wide() ? 'code' : tab);
  if (snipOpen && wide() && tab === 'snippets' && !onScreen) showSnippet(snipOpen); else renderTabs();
});
matchMedia('(pointer: coarse)').addEventListener('change', () => {
  const onScreen = $('codemain').dataset.pane === 'screen';
  placeLayout();
  if (onScreen && wide()) showScreen();
});

/* ------------------------------------------------------------------ desktop: sidebar views, export tab, screen panel */

// The phone layout and the desktop layout use the same elements: placeLayout() moves them, and a comment node marks
// each one's place in the phone layout, so it can go back.
const anchors = new Map();
function moveTo(el, target) {
  if (!anchors.has(el)) { const c = document.createComment(el.id); el.before(c); anchors.set(el, c); }
  target.append(el);
}
const moveHome = (el) => anchors.get(el)?.after(el);
function placeLayout() {
  const places = [['explorer', 'side'], ['sections', 'side'], ['panel-snippets', 'side'], ['debugview', 'side'], ['panel-export', 'codemain'], ['snippage', 'codemain'],
    ['runbar', 'runslot']];
  for (const [id, target] of places) {
    if (wide()) moveTo($(id), $(target)); else moveHome($(id));
  }
  placeScreen();
  if (large) placeLarge(); // (a tablet that is turned stays in full screen)
}
/** The screen's place: the run screen (phones), its tab (tablets), or parked until its window opens (desktop). */
function placeScreen() {
  const inPage = screenInPage();
  if (!wide() || inPage) closeScreen();
  if (!inPage) {
    screenOpen = false;
    if ($('codemain').dataset.pane === 'screen') $('codemain').dataset.pane = 'editor';
    renderTabs();
  }
  const inWindow = screenWin && !screenWin.closed;
  for (const el of [SCREENWRAP, PAD_KEYS, SRCPANE, CONSOLE]) {
    if (inPage) moveTo(el, $('screenpane'));
    else if (!wide() || !screenParts().includes(el)) moveHome(el);
    else if (!inWindow) moveTo(el, $('screenpark'));
  }
}

/** The activity bar marks the open sidebar view (and Export while its tab shows). */
function updateActivity() {
  const side = $('side'), pane = $('codemain').dataset.pane;
  for (const b of $('activity').querySelectorAll('button')) {
    const on = b.dataset.view === 'export' ? pane === 'export' : !side.hidden && side.dataset.view === b.dataset.view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}
function setView(name) {
  $('side').dataset.view = name;
  $('side').hidden = false;
  store.set('view', name);
  updateActivity();
  if (name === 'files') explorer.render();
  if (name === 'sections') renderSections();
  if (name === 'debug') { renderBreakpoints(); updateDebug(true); }
}
$('activity').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.view === 'export') { showExportPane(); return; }
  // a click on the open view closes the sidebar (VS Code style)
  if (!$('side').hidden && $('side').dataset.view === b.dataset.view) { $('side').hidden = true; updateActivity(); return; }
  setView(b.dataset.view);
});

/*
 * Full screen on phones and tablets (#163): the picture with the on-screen keys at its sides (upright: below it). Real full
 * screen where the browser allows it; elsewhere (iPhones, some installed apps) the same view fills the page.
 */
const LARGE = $('large');
// (Safari before 16.4 has it under names of its own)
const canFullscreen = () => !!(document.fullscreenEnabled ?? document.webkitFullscreenEnabled);
const fullscreenEl = (d) => d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
let large = false;
function placeLarge() {
  moveTo($('runbar'), $('large-bar'));
  $('large-status').before($('runbar'));
  for (const el of [SCREENWRAP, PAD_KEYS]) moveTo(el, $('large-main'));
  if (running) canvas.focus({ preventScroll: true }); // (moving it lost the focus)
}
function openLarge() {
  if (large) return;
  stopTyping(); padPage(false);
  large = true;
  LARGE.hidden = false;
  placeLarge();
  if (!canFullscreen()) return;
  if (LARGE.requestFullscreen) LARGE.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); // (refused: it fills the page)
  else LARGE.webkitRequestFullscreen?.();
}
function closeLarge() {
  if (!large) return;
  large = false;
  padPage(false);
  LARGE.hidden = true;
  placeLayout();
  if (fullscreenEl(document) === LARGE) {
    if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
    else document.webkitExitFullscreen?.();
  }
  if (running) canvas.focus({ preventScroll: true });
}
$('btn-large').addEventListener('click', openLarge);
$('large-close').addEventListener('click', closeLarge);
$('large-sound').addEventListener('click', () => $('btn-sound').click());
// Esc, a gesture or the browser's own button left the real full screen: back to the page
for (const t of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(t, () => { if (fullscreenEl(document) !== LARGE) closeLarge(); });

let screenOpen = false; // tablets: the Screen tab is open
function showScreenPane() {
  screenOpen = true;
  $('codemain').dataset.pane = 'screen';
  renderTabs(); updateActivity();
}
/** Closing the Screen tab pauses the program, like closing the screen window on a desktop. */
async function closeScreenPane() {
  screenOpen = false;
  if ($('codemain').dataset.pane === 'screen') $('codemain').dataset.pane = 'editor';
  renderTabs(); updateActivity();
  if (running) { await stopRun(); render(); status('Paused (the screen was closed)'); updateDebug(true, true); }
}
let exportOpen = false;
function showExportPane() {
  exportOpen = true;
  $('codemain').dataset.pane = 'export';
  renderTabs(); updateActivity(); refreshExport();
}
// A snippet's page: an editor tab on the desktop (one, for the snippet clicked last), in place of the list on phones.
let snipOpen = null; // the snippet's id
function showSnippet(id) {
  snipOpen = id;
  if (wide()) { $('codemain').dataset.pane = 'snippet'; updateActivity(); }
  renderTabs(); renderSnippetPage();
  $('snippage').scrollTop = 0;
}
function closeSnippet() {
  snipOpen = null;
  if ($('codemain').dataset.pane === 'snippet') $('codemain').dataset.pane = 'editor';
  renderTabs(); updateActivity(); renderSnippetPage();
}
// Disassembly tabs: one per executable (.COM/.EXE/.IMG) opened, named after the file, plus RUN_TAB for an assembled
// program that stopped outside its source (named after its output file).
const RUN_TAB = '#run';
let exeTabs = [];      // the executables' paths, in tab order
let disasmOpen = false; // RUN_TAB is open
let disasmKey = null;   // the disassembly tab shown
const runKey = () => (result?.binary ? result.main : RUN_TAB);
function showDisasmPane(key = runKey()) {
  if (key === RUN_TAB) disasmOpen = true;
  else if (!exeTabs.includes(key)) exeTabs.push(key);
  disasmKey = key;
  $('codemain').dataset.pane = 'disasm';
  renderTabs(); updateActivity(); renderDisasm();
}
function closeDisasmTab(key) {
  if (key === RUN_TAB) disasmOpen = false; else exeTabs = exeTabs.filter((p) => p !== key);
  if (disasmKey === key) { disasmKey = null; if ($('codemain').dataset.pane === 'disasm') $('codemain').dataset.pane = 'editor'; }
  renderTabs(); updateActivity();
}
/** The name of the assembled program's output (HELLO.COM), for its disassembly tab. */
function runTabName() {
  const out = String(project?.config.output || '').trim();
  if (out) return baseOf(out.replace(/\\/g, '/'));
  if (result?.batch) return machine.batch?.program || 'PROGRAM';
  const stem = baseOf(result?.main || 'program').replace(/\.[^.]*$/, '').toUpperCase().slice(0, 8) || 'PROGRAM';
  return stem + (result?.format === 'mz' ? '.EXE' : result?.org === 0x100 ? '.COM' : '.BIN');
}
function showEditorPane() {
  if ($('codemain').dataset.pane === 'editor') return;
  $('codemain').dataset.pane = 'editor';
  renderTabs(); updateActivity();
}

/*
 * The screen on the desktop: a window of its own (so it can go on another display). The page moves its screen and
 * output elements into that window, so drawing, keys and the debugger work as before; the window gets a small
 * toolbar. Closing it pauses the program. Blocked pop-ups: the status line says so (no in-page substitute).
 */
let screenWin = null;
const screenParts = () => [SCREENWRAP, CONSOLE];
const SCALES = ['fit', '1', '2'];
let screenScale = SCALES.includes(store.get('screenscale')) ? store.get('screenscale') : 'fit';

function applyScale() {
  // Fit: as large as the window; 1×/2×: one/two screen pixels per pixel (and 4:3, like a VGA monitor)
  canvas.style.width = screenScale === 'fit' ? '' : `${display.width * +screenScale}px`;
  canvas.style.maxWidth = screenScale === 'fit' ? '' : 'none';
  canvas.style.flex = screenScale === 'fit' ? '' : 'none'; // bigger than the window: it scrolls
  const d = canvas.ownerDocument;
  for (const b of d.querySelectorAll('[data-scale]')) b.setAttribute('aria-pressed', b.dataset.scale === screenScale ? 'true' : 'false');
}

function showScreen() {
  if (!wide()) { showTab('run'); return; }
  if (screenInPage()) { showScreenPane(); return; }
  if (screenWin && !screenWin.closed) { screenWin.focus(); return; }
  if (!openScreenWindow()) status('The screen opens in a window of its own: allow pop-ups for this site, then click Run or Screen again.', 'err');
}

function openScreenWindow() {
  let w = null;
  try { w = window.open('', 'pocketasm-screen', 'popup=yes,width=760,height=700'); } catch { w = null; }
  if (!w) return false;
  const d = w.document;
  d.title = 'Screen · PocketASM';
  d.documentElement.dataset.theme = document.documentElement.dataset.theme;
  d.head.innerHTML = '';
  const meta = d.createElement('meta'); meta.setAttribute('charset', 'utf-8');
  const css = d.createElement('link'); css.rel = 'stylesheet'; css.href = new URL('style.css', location).href;
  d.head.append(meta, css);
  d.body.textContent = '';
  d.body.className = 'screenwin';
  // toolbar
  const bar = d.createElement('div');
  bar.className = 'bar screenwin-bar';
  const btn = (iconName, label, onClick, showLabel = false) => {
    const b = d.createElement('button');
    b.type = 'button'; b.title = label;
    iconLabel(b, iconName, label, showLabel);
    b.addEventListener('click', onClick);
    bar.append(b);
    return b;
  };
  const pause = btn(running ? 'pause' : 'play', running ? 'Pause' : 'Continue', toggleRun);
  pause.id = 'sw-pause';
  btn('stepInto', 'Step', stepInto, true);
  btn('stepOver', 'Over', stepOver, true);
  btn('restart', 'Restart', resetProgram);
  const speed = d.createElement('select');
  speed.id = 'sw-speed';
  speed.setAttribute('aria-label', 'Speed');
  for (const o of $('speed').options) speed.append(new Option(o.text, o.value));
  speed.value = $('speed').value;
  speed.id = 'sw-speed';
  speed.addEventListener('change', () => { $('speed').value = speed.value; $('speed').dispatchEvent(new Event('change')); });
  bar.append(speed);
  const grow = d.createElement('span'); grow.className = 'grow'; bar.append(grow);
  const seg = d.createElement('div'); seg.className = 'seg'; seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Size');
  for (const [k, text] of [['fit', 'Fit'], ['1', '1×'], ['2', '2×']]) {
    const b = d.createElement('button'); b.type = 'button'; b.textContent = text; b.dataset.scale = k;
    b.addEventListener('click', () => { screenScale = k; store.set('screenscale', k); applyScale(); });
    seg.append(b);
  }
  bar.append(seg);
  const cap = btn('keyboard', 'Capture the keyboard (Ctrl+Alt releases it)', () => { setCapture(!captured); canvas.focus(); });
  cap.id = 'sw-capture'; cap.dataset.captureToggle = ''; cap.setAttribute('aria-pressed', captured ? 'true' : 'false');
  bar.insertBefore(cap, seg);
  const sound = btn(machine.muted ? 'mute' : 'sound', 'Sound', () => $('btn-sound').click());
  sound.id = 'sw-sound';
  if (d.fullscreenEnabled) btn('fullscreen', 'Full screen', () => SCREENWRAP.requestFullscreen().catch(() => {}));
  const body = d.createElement('div'); body.className = 'screenwin-body';
  const sb = d.createElement('div'); sb.className = 'screenwin-status'; sb.id = 'sw-status'; sb.textContent = $('status').textContent;
  const sbHint = d.createElement('div'); sbHint.className = 'screenwin-hint'; sbHint.id = 'sw-hint';
  const sbRow = d.createElement('div'); sbRow.className = 'screenwin-statusbar'; sbRow.append(sb, sbHint);
  d.body.append(bar, body, sbRow);
  for (const el of screenParts()) body.append(el);
  // the keys go to the program (and F7/F8/F9 to the debugger), as in the main window
  w.addEventListener('keydown', onKeyDown);
  w.addEventListener('keyup', onKeyUp);
  watchCapture(w);
  display.observe(w);
  screenWin = w;
  applyScale();
  updateCaptureHint();
  if (running) startRenderLoop(); // draw with the new window's display frames
  // closed (or reloaded): take the screen back and pause
  const gone = () => {
    if (screenWin !== w) return;
    screenWin = null;
    clearInterval(watch);
    placeScreen();
    display.observe(window);
    canvas.style.width = ''; canvas.style.maxWidth = ''; canvas.style.flex = '';
    if (running) { stopRun().then(() => { render(); status('Paused (the screen window was closed)'); updateDebug(true, true); }); }
  };
  w.addEventListener('pagehide', gone);
  const watch = setInterval(() => { if (w.closed) gone(); }, 500);
  w.focus();
  return true;
}
function closeScreen() { if (screenWin && !screenWin.closed) screenWin.close(); }
$('btn-screen').addEventListener('click', showScreen);

/** Debug view: the breakpoints of all files (click: go there; x: remove). */
function renderBreakpoints() {
  const ul = $('bplist');
  ul.textContent = '';
  const items = [...bpsByFile].flatMap(([f, set]) => [...set].sort((a, b) => a - b).map((l) => [f, l]));
  if (!items.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'None. Click a line number to set one.'; ul.append(li); return; }
  for (const [f, l] of items) {
    const li = document.createElement('li');
    const go = document.createElement('button');
    go.type = 'button'; go.textContent = `${baseOf(f)}, line ${l}`;
    go.addEventListener('click', () => openFile(f, { line: l }));
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'bpx'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', `Remove the breakpoint in ${baseOf(f)}, line ${l}`);
    x.addEventListener('click', () => { bpsOf(f).delete(l); if (f === activePath) editor.render(); saveSession(); applyBreakpoints(); renderBreakpoints(); });
    li.append(go, x);
    ul.append(li);
  }
}

/* ------------------------------------------------------------------ editor */

let saveTimer = 0, asmTimer = 0;
const editor = new Editor($('editor'), {
  onChange: () => {
    sectionsSoon();
    clearTimeout(saveTimer); saveTimer = setTimeout(commitEditor, 300);
    clearTimeout(asmTimer); asmTimer = setTimeout(() => doAssemble(false), 600);
  },
  onBreakpoint: () => { saveSession(); applyBreakpoints(); renderBreakpoints(); },
});

/** The project's syntax (Settings). Switching to FASM offers to convert the open file. */
function setSyntax(next) {
  next = next === 'fasm' ? 'fasm' : 'nasm';
  if (next === syntax) return;
  if (next === 'fasm' && activePath && editor.value.trim() && confirm(`Convert ${baseOf(activePath)} from NASM to FASM syntax?\n\nOK converts it, Cancel only switches the assembler.`)) {
    let fasm;
    try { fasm = nasmToFasm(editor.value); } catch (e) {
      if (!e.macroLine) throw e;
      for (const r of document.querySelectorAll('#set-syntax input')) r.checked = r.value === syntax;
      alert(`${baseOf(activePath)} can't be converted. Line ${e.macroLine}: ${e.message}`);
      return;
    }
    editor.breakpoints.clear();
    editor.value = fasm;
    commitEditor();
  }
  syntax = next; store.set('syntax', syntax);
  project?.setConfig({ syntax });
  renderSnippets(); renderSnippetPage();
  stopRun(); loaded = false; editor.setCurrent(0);
  doAssemble(false);
}

/* ------------------------------------------------------------------ projects */

let project = null;     // the open project (js/project.js)
let activePath = null;  // the file in the editor
let openTabs = [];      // paths of the open files, in tab order
const bpsByFile = new Map(); // path -> Set of breakpoint lines
let driveRoots = {};    // DOS drive letter -> project folder ('' = the project)
const TEMPLATE = 'bits 16\norg 100h\n\nstart:\n        \n        ret\n';

/** The open file as the editor has it now. The editor works with \n; a file with Windows line ends (\r\n) keeps them. */
function editorText() {
  const saved = textOf(activePath) ?? '', text = editor.value;
  if (saved === text || !saved.includes('\r')) return text;
  if (saved.replace(/\r\n?/g, '\n') === text) return saved; // not edited
  return /^[^\n]*\r\n/.test(saved) ? text.replace(/\n/g, '\r\n') : text;
}

/** Writes the editor's text into the project (autosave). */
function commitEditor() {
  clearTimeout(saveTimer);
  if (!project || !activePath || !hasText(activePath)) return;
  const path = activePath, text = editorText();
  if (diskTexts.has(path)) { if (textOf(path) !== text) { diskTexts.get(path).text = text; saveDiskText(path); } return; }
  if (project.readText(path) === text) return;
  // the project is saved asynchronously (IndexedDB, the folder); a synchronous draft covers the app closing meanwhile
  const p = project, key = 'draft.' + p.id;
  store.set(key, JSON.stringify({ path, text, base: diskStamp(p, path) }));
  p.write(path, text, 'editor');
  p.flush().then(() => { if (!p.dirty.size && !p.conflicts.size) store.del(key); });
}
/** Which version of a file the folder had when we last looked (undefined: a project in the browser, or a new file). */
const diskStamp = (p, path) => { const d = p.disk.get(path); return d && `${d.mtime} ${d.size}`; };

/** A draft that didn't reach the project before the app closed. */
function applyDraft(p) {
  try {
    const d = JSON.parse(store.get('draft.' + p.id, 'null'));
    if (d && p.files.has(d.path) && p.readText(d.path) !== d.text) {
      if (d.base !== diskStamp(p, d.path)) p.conflict(d.path); // the folder has a newer version than the draft: ask
      p.write(d.path, d.text, 'editor');
    }
  } catch { /* ignore */ }
  store.del('draft.' + p.id);
}

/** Per-project session (open tabs, breakpoints) in this browser. */
function saveSession() {
  if (!project) return;
  const bps = {};
  for (const [p, set] of bpsByFile) if (set.size && project.files.has(p)) bps[p] = [...set];
  // (files on disks aren't opened again: the browser may have to ask for the disk first)
  store.set('session.' + project.id, JSON.stringify({ tabs: openTabs.filter((p) => !diskTexts.has(p)), active: diskTexts.has(activePath) ? null : activePath, bps }));
}

function bpsOf(path) {
  if (!bpsByFile.has(path)) bpsByFile.set(path, new Set());
  return bpsByFile.get(path);
}

/** Shows a file in the editor (opening a tab for it). Non-text files are shown in the explorer instead. */
function openFile(path, { line = 0 } = {}) {
  if (!hasText(path)) return;
  if (BINARY_RE.test(path)) { showDisasmPane(path); return; } // an executable: its disassembly
  if (!diskTexts.has(path) && !isTextFile(path, project.read(path))) { showTab('files'); explorer.select(path); return; }
  showEditorPane();
  if (path !== activePath) {
    commitEditor();
    if (activePath) editorState.set(activePath, { sel: editor.selection.start, top: editor.top });
    activePath = path;
    if (!openTabs.includes(path)) openTabs.push(path);
    editor.breakpoints = bpsOf(path);
    editor.value = textOf(path) ?? '';
    editor.setCurrent(0);
    const st = editorState.get(path);
    if (st) { editor.select(st.sel); editor.top = st.top; }
    syncSyntax();
    renderTabs();
    saveSession();
    explorer.render();
    doAssemble(false);
  }
  if (line) editor.goto(line);
}
const editorState = new Map();

function closeTab(path) {
  const i = openTabs.indexOf(path);
  if (i < 0) return;
  if (path === activePath) commitEditor();
  openTabs.splice(i, 1);
  if (path === activePath) {
    activePath = null;
    const next = openTabs[Math.min(i, openTabs.length - 1)];
    if (next) openFile(next);
    else { editor.value = ''; renderTabs(); doAssemble(false); }
  } else renderTabs();
  if (diskTexts.has(path)) diskSaved.then(() => forgetDiskText(path));
  saveSession();
}

function renderTabs() {
  sectionsSoon(0);
  const box = $('edtabs');
  box.textContent = '';
  const main = project?.mainFile(activePath);
  for (const path of openTabs) {
    const tab = document.createElement('div');
    tab.className = 'edtab' + (path === activePath && $('codemain').dataset.pane === 'editor' ? ' active' : '');
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', path === activePath ? 'true' : 'false');
    b.title = diskTexts.has(path) ? dosKey(path) : path;
    if (path === main) { const m = document.createElement('span'); m.className = 'main'; m.title = 'Run assembles this file'; m.append(iconEl('play', 10)); b.append(m); }
    b.append(baseOf(path));
    b.addEventListener('click', () => openFile(path));
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'x'; x.title = 'Close'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', `Close ${baseOf(path)}`);
    x.addEventListener('click', () => closeTab(path));
    tab.append(b, x);
    box.append(tab);
  }
  if (exportOpen && wide()) {
    // desktop: Export is a read-only editor tab
    const tab = document.createElement('div');
    tab.className = 'edtab' + ($('codemain').dataset.pane === 'export' ? ' active' : '');
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.append(iconEl('export', 12), ' Export');
    b.addEventListener('click', showExportPane);
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'x'; x.title = 'Close'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', 'Close Export');
    x.addEventListener('click', () => { exportOpen = false; $('codemain').dataset.pane = 'editor'; renderTabs(); updateActivity(); });
    tab.append(b, x);
    box.append(tab);
  }
  if (snipOpen && wide()) {
    const s = snippetById(snipOpen), tab = document.createElement('div');
    tab.className = 'edtab' + ($('codemain').dataset.pane === 'snippet' ? ' active' : '');
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.title = 'Snippet'; b.append(iconEl('snippets', 12), ` ${s.name}`);
    b.addEventListener('click', () => showSnippet(snipOpen));
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'x'; x.title = 'Close'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', `Close ${s.name}`);
    x.addEventListener('click', closeSnippet);
    tab.append(b, x);
    box.append(tab);
  }
  if (screenOpen && screenInPage()) {
    const tab = document.createElement('div');
    tab.className = 'edtab' + ($('codemain').dataset.pane === 'screen' ? ' active' : '');
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.append(iconEl('screen', 12), ' Screen');
    b.addEventListener('click', showScreenPane);
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'x'; x.title = 'Close (pauses the program)'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', 'Close Screen');
    x.addEventListener('click', closeScreenPane);
    tab.append(b, x);
    box.append(tab);
  }
  // disassembly tabs: the executables', named in italics, and the assembled program's (desktop)
  for (const key of [...exeTabs, ...(disasmOpen && wide() ? [RUN_TAB] : [])]) {
    const name = key === RUN_TAB ? runTabName() : baseOf(key);
    const tab = document.createElement('div');
    tab.className = 'edtab exe' + ($('codemain').dataset.pane === 'disasm' && disasmKey === key ? ' active' : '');
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.title = `${key === RUN_TAB ? name : key}: disassembly`;
    const i = document.createElement('i'); i.textContent = name;
    b.append(iconEl('chip', 12), i);
    b.addEventListener('click', () => showDisasmPane(key));
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'x'; x.title = 'Close'; x.append(iconEl('close', 12));
    x.setAttribute('aria-label', `Close ${name}`);
    x.addEventListener('click', () => closeDisasmTab(key));
    tab.append(b, x);
    box.append(tab);
  }
  editor.ta.readOnly = !activePath;
  $('win-title').textContent = project ? `${project.name}${activePath ? ' · ' + baseOf(activePath) : ''}` : '';
  $('proj-name').textContent = project ? project.name : '';
  $('proj-menu').hidden = !project;
  renderPairBar();
}

/** The syntax is the one of the file Run assembles. */
function syncSyntax() {
  if (!project) return;
  syntax = project.syntaxOf(project.mainFile(activePath) || activePath, syntax);
  for (const r of document.querySelectorAll('#set-syntax input')) r.checked = r.value === syntax;
  $('sb-syntax').textContent = syntax.toUpperCase();
}

/** Sends the project's drives to the emulated PC (C: = the project, plus pasm.json "drives"). */
function syncDrives() {
  if (!project) return;
  const { letters, problems } = project.dosDrives();
  driveRoots = Object.fromEntries(Object.entries(letters).map(([l, v]) => [l, v.root]));
  machine.setDrives(Object.fromEntries(Object.entries(letters).map(([l, v]) => [l, { files: v.files, dirs: v.dirs, hidden: v.hidden }])));
  if (problems.length) status(problems.join('; '), 'err');
  syncDisks();
}

/* disks: folders of this device as drives (js/disks.js) */
let disksReady = Promise.resolve(); // the emulated PC has the disks (Run waits for it)
let diskLetters = new Map();        // disk -> its letter now
let lockedDisks = [], disksLater = false; // disks that need the permission; the bar was answered with "Not now"
/** Gives the project's disks that may be read to the emulated PC; the bar asks for the others. */
function syncDisks() {
  const p = project;
  disksReady = disksReady.then(async () => {
    if (project !== p) return;
    const placed = placeDisks(p?.meta.disks ?? [], projectLetters(p?.config ?? {}));
    const open = await Promise.all(placed.map(({ disk }) => allowed(disk)));
    if (project !== p) return;
    const moved = placed.filter(({ disk, letter }) => letter !== disk.letter && letter !== diskLetters.get(disk));
    diskLetters = new Map(placed.map(({ disk, letter }) => [disk, letter]));
    lockedDisks = placed.filter((_, i) => !open[i]).map(({ disk }) => disk);
    updateDiskBar();
    for (const [key, { id }] of diskFiles) if (!key.startsWith(`${diskLetters.get(p?.meta.disks?.find((d) => d.id === id))}:`)) { diskFiles.delete(key); if (exeTabs.includes(key)) closeDisasmTab(key); }
    if ($('settings').open) renderDrives();
    moveDiskTexts();
    for (const { disk, letter } of moved) status(letter ? `The project uses ${disk.letter}: itself, so the disk ${disk.handle.name} is ${letter}: now` : `No drive letter is free for the disk ${disk.handle.name}`, letter ? '' : 'err');
    await machine.setDisks(placed.filter(({ letter }, i) => letter && open[i]).map(({ disk: { id, handle }, letter }) => ({ letter, id, handle })));
    explorer.disksChanged();
  }).catch((e) => status(`Disks: ${e.message}`, 'err'));
  return disksReady;
}
function updateDiskBar() {
  const [disk] = lockedDisks, more = lockedDisks.length - 1;
  $('diskbar').hidden = !disk || disksLater;
  if (disk) $('disk-text').textContent = `This project uses the disk ${diskLetters.get(disk) ?? disk.letter}: ${disk.handle.name}. The browser needs your permission to read it again.${more ? ` (${more} more)` : ''}`;
}
async function allowDisk(disk) {
  const yes = await askFor(disk);
  await syncDisks();
  if (yes) status(`${diskLetters.get(disk)}: is ${disk.handle.name}`, 'ok');
}
$('disk-allow').addEventListener('click', () => { if (lockedDisks[0]) allowDisk(lockedDisks[0]); });
$('disk-later').addEventListener('click', () => { disksLater = true; updateDiskBar(); });
const nextDiskLetter = () => freeLetter(new Set([...projectLetters(project.config), ...diskLetters.values()]));
/** Lets the user pick a folder and makes it a disk of the project. Resolves to why it didn't work, or ''. */
async function addDisk() {
  const p = project;
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'read' }); } catch (e) { return e.name === 'AbortError' ? '' : `The browser can't open this folder: ${e.message}`; } // (AbortError: cancelled)
  return project === p ? useAsDisk(handle) : '';
}
/** Makes a folder a disk of the open project. Resolves to why it didn't work, or ''. */
async function useAsDisk(handle) {
  const p = project;
  const same = async (h) => { try { return !!h && await h.isSameEntry(handle); } catch { return false; } };
  if (p.kind === 'folder' && await same(p.meta.handle)) return `${handle.name} is the project itself (C:)`;
  for (const d of p.meta.disks ?? []) if (await same(d.handle)) return `${handle.name} is ${diskLetters.get(d) ?? d.letter}: already`;
  const letter = nextDiskLetter();
  if (!letter) return 'No drive letter is free';
  await changeDisks([...(p.meta.disks ?? []), { id: crypto.randomUUID(), letter, handle }]);
  status(`${letter}: is ${handle.name}`, 'ok');
  return '';
}
/** The project's disks are these now: remembered in this browser. */
async function changeDisks(disks) {
  commitEditor();
  await diskSaved;
  project.meta.disks = disks;
  await saveMeta(project.meta).catch((e) => status(`Couldn't remember the disks: ${e.message}`, 'err'));
  await syncDisks();
}

/** For the emulated PC: which folders have files that DOS can't see. */
const hiddenChanges = () => Object.entries(driveRoots).map(([letter, root]) => ({ letter, hidden: project.hiddenIn(root) }));

/** The DOS drives and paths a project path is visible as: [{ letter, path }]. */
function dosPathsOf(path) {
  const out = [];
  for (const [letter, root] of Object.entries(driveRoots)) {
    if (root && path !== root && !path.startsWith(root + '/')) continue;
    const rel = root ? path.slice(root.length + 1) : path;
    if (!rel) continue;
    const parts = rel.split('/');
    if (parts.every(isDosName)) out.push({ letter, path: parts.map((x) => x.toUpperCase()).join('\\') });
  }
  return out;
}

/** A project change from the editor or the explorer: tell the emulated PC (program changes come from there). */
function projectChanged(path, source) {
  if (path === CONFIG_FILE || source === 'config') {
    if (project.configError) status(project.configError, 'err');
    syncDrives(); syncSyntax(); renderTabs(); if ($('settings').open) fillProjectSettings();
  } else if (source !== 'program') {
    const changes = [];
    for (const v of dosPathsOf(path)) {
      const f = project.files.get(path);
      changes.push(f ? { ...v, data: f.data } : project.dirs.has(path) ? { ...v, dir: true } : { ...v, deleted: true });
    }
    if (!path.split('/').every(isDosName)) changes.push(...hiddenChanges());
    machine.fsApply(changes);
  }
  if (source === 'disk' && path === activePath && project.files.has(path)) showNewText();
  // a file that was deleted or renamed (in the explorer or outside): close its tab
  if (!project.files.has(path) && openTabs.includes(path)) closeTab(path);
  if (!project.files.has(path) && exeTabs.includes(path)) closeDisasmTab(path);
  explorer.refreshSoon();
}

/** The open file changed on disk: show its new text, at the same place. */
function showNewText() {
  const sel = editor.selection.start, top = editor.top;
  editor.value = textOf(activePath);
  editor.select(Math.min(sel, editor.value.length)); editor.top = top;
  sectionsSoon(0);
}

// what a running program changed on its drives goes into the project (and to the other drive letters showing it)
machine.onFsChanges = (changes) => {
  if (!project) return;
  const echo = [];
  for (const c of changes) {
    const root = driveRoots[c.letter];
    if (root === undefined) continue;
    const path = project.hostPath(root, c.path);
    if (c.from !== undefined) { // a folder was renamed: with everything in it
      const old = project.hostPath(root, c.from), gone = dosPathsOf(old);
      try { project.rename(old, path, 'program'); } catch (e) { status(`Couldn't rename ${old}: ${e.message}`, 'err'); continue; }
      const inside = [...project.dirs, ...project.files.keys()].filter((p) => p === path || p.startsWith(path + '/'));
      for (const v of gone) if (v.letter !== c.letter) echo.push({ ...v, deleted: true });
      for (const p of inside) for (const v of dosPathsOf(p)) if (v.letter !== c.letter) echo.push(project.dirs.has(p) ? { ...v, dir: true } : { ...v, data: project.read(p) });
      continue;
    }
    if (c.deleted) {
      if (!project.removeForDos(path)) { echo.push({ letter: c.letter, path: c.path, dir: true }, ...hiddenChanges()); continue; } // (it stayed)
    }
    else if (c.dir) project.mkdir(path, 'program');
    else project.write(path, c.data, 'program');
    for (const v of dosPathsOf(path)) if (v.letter !== c.letter) echo.push(c.deleted ? { ...v, deleted: true } : c.dir ? { ...v, dir: true } : { ...v, data: c.data });
    // the open file changed on disk: show the new text
    if (path === activePath && !c.deleted && !c.dir) showNewText();
  }
  machine.fsApply(echo);
  if (project.untrusted) updateTrustBar();
};

let opening = 0, started = false; // for the tests: the app is settled when started && !opening
/* untrusted folders: programs work on a copy; the bar shows what they changed */
let barDisk = null; // the bar is about this disk; null: the project's folder (it comes first)
function updateTrustBar() {
  const own = project?.untrusted ? project.overlay.size : 0;
  const waiting = (project?.meta.disks ?? []).filter((d) => diskChanges[d.id] && (!d.trusted || diskStuck.has(d.id)));
  barDisk = own ? null : waiting[0] ?? null;
  const n = barDisk ? diskChanges[barDisk.id] : own, more = waiting.length - (barDisk ? 1 : 0);
  $('trustbar').hidden = !n;
  if (n) {
    const what = `${n} file${n === 1 ? '' : 's'} or folder${n === 1 ? '' : 's'}`;
    const text = (barDisk ? `Programs changed ${what} on ${diskName(barDisk)}, in a copy (the folder itself is unchanged).`
      : `Programs changed ${what} in a copy of this folder (the folder itself is unchanged).`) + (more ? ` (${more} more)` : '');
    // (only a new text: a program that writes all the time would have the browser draw the page again each time)
    if ($('trust-text').textContent !== text) $('trust-text').textContent = text;
    const allow = barDisk ? 'Trust this disk' : 'Trust this folder';
    if ($('trust-allow').textContent !== allow) $('trust-allow').textContent = allow;
    $('trust-allow').title = `Let programs write to this ${barDisk ? 'disk' : 'folder'} directly from now on`;
    $('trust-allow').hidden = !!barDisk?.trusted;
  }
  explorer.refreshSoon();
}

/* what programs changed on disks: the worker has it (core/diskdrive.js) until it's applied or discarded */
let diskChanges = {};         // disk id -> how many files and folders
const diskStuck = new Set();  // trusted disks whose changes couldn't be written: the bar asks
const diskTimers = new Map(); // trusted disks: written a moment after a change
const diskName = (d) => `${diskLetters.get(d) ?? d.letter}: ${d.handle.name}`;
machine.onDiskChanges = (changed) => {
  diskChanges = project ? changed : {};
  explorer.disksChanged();
  for (const d of project?.meta.disks ?? []) {
    if (!changed[d.id]) { diskStuck.delete(d.id); continue; }
    if (!d.trusted || diskStuck.has(d.id) || diskTimers.has(d.id)) continue;
    diskTimers.set(d.id, setTimeout(() => {
      diskTimers.delete(d.id);
      const now = project?.meta.disks?.find((x) => x.id === d.id);
      if (now?.trusted) applyDisk(now, { ask: false }); else updateTrustBar(); // (not trusted any more: the bar asks)
    }, 300));
  }
  updateTrustBar();
  if (diskTexts.size) { clearTimeout(textsTimer); textsTimer = setTimeout(updateDiskTexts, 200); }
};
/** Says which files went into the .zip, as the browser refuses their names (core/blocked.js). */
function sayZipped(where, paths) {
  const list = paths.slice(0, 3).join(', ') + (paths.length > 3 ? ', …' : '');
  status(`${where}: ${list} saved in ${BLOCKED_ZIP} (the browser doesn't let pages write ${paths.length === 1 ? 'this file' : 'these files'})`, 'ok');
}
/** Writes what programs changed on a disk to its folder. ask: after a click, so it may ask for the permission and about newer files. */
async function applyDisk(disk, { ask = true } = {}) {
  const name = diskName(disk), stuck = () => { if (disk.trusted) diskStuck.add(disk.id); updateTrustBar(); return false; };
  if (!(await (ask ? askFor : allowed)(disk, 'readwrite'))) {
    if (ask) status(`The browser may not write to ${name}: nothing was written`, 'err');
    return stuck();
  }
  let r = await machine.applyDisk(disk.id);
  if (!r) return false;
  let { written } = r;
  const zipped = new Set(r.zipped);
  if (ask && r.conflicts.length) {
    const n = r.conflicts.length;
    if (confirm(`${n === 1 ? `${r.conflicts[0]} was` : `${n} files (${r.conflicts.slice(0, 3).join(', ')}${n > 3 ? ', …' : ''}) were`} changed on ${name} by something else meanwhile. Replace ${n === 1 ? 'it' : 'them'} with what your programs wrote?`)) {
      r = await machine.applyDisk(disk.id, true);
      written += r.written;
      for (const p of r.zipped) zipped.add(p);
    }
  }
  const left = r.conflicts.length + r.errors.length;
  if (r.denied) status(`The browser may not write to ${name}`, 'err');
  else if (r.errors.length) status(`${name}: couldn't write ${r.errors[0]}${r.errors.length > 1 ? ` (${r.errors.length - 1} more)` : ''}`, 'err');
  else if (r.conflicts.length) status(`${name}: ${written} written, ${r.conflicts.length} left (changed in the folder, too)`);
  else if (ask && !zipped.size) status(`Changes written to ${name}`, 'ok');
  if (zipped.size && !r.denied && !left) sayZipped(name, [...zipped]);
  if (r.denied || left) return stuck();
  diskStuck.delete(disk.id);
  updateTrustBar();
  return true;
}
/** Lets programs change a disk's folder from now on (and writes what they changed so far), or not any more. */
async function trustDisk(disk, on) {
  if (on && !(await askFor(disk, 'readwrite'))) { status(`The browser may not write to ${diskName(disk)}`, 'err'); return; }
  await changeDisks(project.meta.disks.map((d) => (d.id === disk.id ? { ...d, trusted: on } : d)));
  const now = project?.meta.disks?.find((d) => d.id === disk.id);
  if (!on || !now?.trusted) { updateTrustBar(); return; } // (or it was turned off again meanwhile)
  status(`Programs can now write to ${diskName(now)}`, 'ok');
  if (diskChanges[now.id]) await applyDisk(now);
}
/** Changes on disks that nobody applied: " 2 files on D: dos", or ''. */
const unwritten = (disks) => disks.filter((d) => diskChanges[d.id]).map((d) => `${diskChanges[d.id]} on ${diskName(d)}`).join(', ');

$('trust-apply').addEventListener('click', async () => {
  if (barDisk) { await applyDisk(barDisk); return; }
  await project.applyOverlay(); updateTrustBar(); status('Changes written to the folder', 'ok');
});
$('trust-discard').addEventListener('click', async () => {
  if (barDisk) { const name = diskName(barDisk); await machine.discardDisk(barDisk.id); status(`Changes on ${name} discarded`); return; }
  project.discardOverlay();
  syncDrives(); // the emulated PC sees the folder as it is again
  if (activePath && project.files.has(activePath)) editor.value = project.readText(activePath);
  updateTrustBar();
  status('Changes discarded');
});
$('trust-allow').addEventListener('click', async () => { if (barDisk) { await trustDisk(barDisk, true); return; } await project.trust(true); updateTrustBar(); status(`Programs can now write to ${project.name}`, 'ok'); });

/* an opened folder can change from outside (git, another editor): look at it when the app gets the focus, and when the
   browser reports a change */
let syncTimer = 0, lastSync = 0, syncError = '';
function syncSoon(delay = 0) {
  if (project?.kind !== 'folder' || document.visibilityState === 'hidden') return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncFolder, Math.max(delay, lastSync + 1000 - performance.now()));
}
async function syncFolder() {
  const p = project;
  if (p?.kind !== 'folder') return;
  let changed;
  try { changed = await p.sync(); syncError = ''; } catch (e) {
    // (say it once, not at every look)
    if (project === p && syncError !== e.message) { syncError = e.message; status(`Can't read the folder ${p.name}: ${e.message}`, 'err'); }
    return;
  } finally { lastSync = performance.now(); }
  if (project !== p) return;
  updateTrustBar();
  if (!changed.length) return;
  doAssemble(false);
  const names = changed.slice(0, 3).join(', ') + (changed.length > 3 ? ', …' : '');
  status(p.configError || `${changed.length} file${changed.length === 1 ? '' : 's'} changed in the folder: ${names}`, p.configError ? 'err' : 'ok');
}
/** The same for the disks, as far as they were read (when the app gets the focus). */
let lastLook = 0;
async function lookAtDisks() {
  if (document.visibilityState === 'hidden' || performance.now() - lastLook < 1000) return;
  lastLook = performance.now();
  await disksReady;
  // (a folder that can't be read now: the explorer and programs say so when they need it)
  for (const d of project?.meta.disks ?? []) if (diskLetters.get(d) && !lockedDisks.includes(d)) machine.editDisk(d.id, 'refresh').catch(() => {});
}
for (const [target, event] of [[window, 'focus'], [document, 'visibilitychange']]) target.addEventListener(event, () => { syncSoon(); lookAtDisks(); });

/* changed here and in the folder: the bar asks which version to keep, one file at a time */
function updateConflictBar() {
  const onDisks = [...diskTexts].filter(([, e]) => e.conflict).map(([key]) => key);
  const [path = onDisks[0]] = project?.conflicts ?? [], n = (project?.conflicts.size ?? 0) + onDisks.length;
  $('conflictbar').hidden = !n;
  if (!n) return;
  $('conflictbar').dataset.path = path;
  if (path === onDisks[0]) {
    $('conflict-text').textContent = `${dosKey(path)} was changed here and in the folder.${n > 1 ? ` (${n - 1} more)` : ''}`;
    $('conflict-mine').textContent = 'Keep mine'; $('conflict-folder').textContent = 'Take the one from the folder';
    return;
  }
  const here = !!project.own(path)?.file, there = project.disk.has(path);
  $('conflict-text').textContent = (!there ? `${path} was deleted in the folder, but changed here.`
    : !here ? `${path} was deleted here, but changed in the folder.`
      : `${path} was changed here and in the folder.`) + (n > 1 ? ` (${n - 1} more)` : '');
  $('conflict-mine').textContent = here ? 'Keep mine' : 'Delete it';
  $('conflict-folder').textContent = there ? 'Take the one from the folder' : 'Delete it';
}
function resolveConflict(mine) {
  const p = project, { path } = $('conflictbar').dataset;
  if (diskTexts.get(path)?.conflict) { resolveDiskConflict(path, mine); return; }
  if (!p?.conflicts.has(path)) return;
  if (mine) commitEditor(); else if (path === activePath) clearTimeout(saveTimer);
  p.resolve(path, mine);
  p.flush().then(() => { if (!p.dirty.size && !p.conflicts.size) store.del('draft.' + p.id); });
  updateTrustBar();
  if (!mine) doAssemble(false);
  status(mine ? `${path}: kept your version` : `${path}: took the version from the folder`, 'ok');
}
$('conflict-mine').addEventListener('click', () => resolveConflict(true));
$('conflict-folder').addEventListener('click', () => resolveConflict(false));
addEventListener('beforeunload', (e) => { commitEditor(); if (project?.conflicts.size || unsavedTexts().length) e.preventDefault(); });

/** Round 3 replaced the standard input box with a file (pasm.json "run.stdin"): an old box's text becomes STDIN.TXT. */
function migrateStdin() {
  const text = store.get('stdin', '');
  if (!text || project.config.run?.stdin) return;
  let name = 'STDIN.TXT';
  for (let i = 2; project.exists(name); i++) name = `STDIN${i}.TXT`;
  project.write(name, text, 'ui');
  project.setConfig({ run: { stdin: name } });
  store.del('stdin');
}

async function openProject(meta, opts) {
  opening++;
  try { return await openProjectNow(meta, opts); } finally { opening--; }
}
async function openProjectNow(meta, { ask = true } = {}) {
  if (meta.kind === 'folder' && project?.id !== meta.id) {
    // (before the open project is closed: the folder can become a disk of it)
    status(`Looking at ${meta.name}…`);
    try {
      await openFolderAccess(meta, { ask });
      if (await tooBig(meta.handle)) { folderTooBig(meta.handle); return false; }
    } catch (e) { status(`Can't open ${meta.name}: ${e.message}`, 'err'); if (!project) await showLanding(); return false; }
  }
  if (project && !(await closeProject({ toLanding: false }))) return false;
  status(`Opening ${meta.name}…`);
  let p;
  try { p = await Project.open(meta, { ask }); } catch (e) { status(e.message, 'err'); await showLanding(); return false; }
  applyDraft(p);
  project = p;
  project.onChange = projectChanged;
  project.onError = (msg) => status(msg, 'err');
  const zipped = new Set(), opened = project;
  project.onZipped = (path) => {
    if (!zipped.size) setTimeout(() => { sayZipped(opened.meta.name, [...zipped]); zipped.clear(); });
    zipped.add(path);
  };
  project.onConflict = updateConflictBar;
  project.beforeSync = commitEditor;
  project.watch(() => { if (project === p) syncSoon(300); }); // (several changes in a row: one look)
  store.set('lastProject', project.id);
  bpsByFile.clear(); editorState.clear(); openTabs = []; activePath = null; exeTabs = []; disasmOpen = false; disasmKey = null;
  let session = {};
  try { session = JSON.parse(store.get('session.' + project.id, '{}')); } catch { /* ignore */ }
  for (const [f, lines] of Object.entries(session.bps || {})) bpsByFile.set(f, new Set(lines));
  syncDrives();
  migrateStdin();
  for (const f of session.tabs || []) if (project.files.has(f) && isTextFile(f, project.read(f))) openTabs.push(f);
  const first = (session.active && project.files.has(session.active) && session.active) || project.mainFile() || openTabs[0];
  stopRun(); loaded = false;
  hideLanding();
  explorer.reset();
  if (first) openFile(first); else { editor.value = ''; renderTabs(); doAssemble(false); }
  updateTrustBar(); updateConflictBar();
  pendingResume = (await listStates(project.id).catch(() => [])).find((x) => x.slot === 'resume') || null;
  const notes = [];
  if (project.skipped) notes.push(`${project.skipped} hidden or very large entries not loaded`);
  if (project.untrusted) notes.push('programs work on a copy of the folder; Settings can let them write to it');
  if (pendingResume) notes.push(`Run continues where you left off, ${when(pendingResume.savedAt)}`);
  status(`Opened ${project.name}${notes.length ? ` (${notes.join('; ')})` : ''}`, 'ok');
  if (project.configError) status(project.configError, 'err');
  return true;
}

async function closeProject({ toLanding = true } = {}) {
  if (diskTexts.size) {
    commitEditor();
    await diskSaved;
    const left = unsavedTexts();
    if (left.length && !confirm(`${left.map(dosKey).join(', ')}: your changes couldn't be saved. Close without them?`)) return false;
  }
  for (const d of project?.meta.disks ?? []) if (d.trusted && diskChanges[d.id]) await applyDisk(d, { ask: false });
  const lost = unwritten(project?.meta.disks ?? []);
  if (lost && !confirm(`Programs changed files in a copy (${lost}). Close without writing them to the folder?`)) return false;
  if (project?.untrusted && project.overlay.size && !confirm(`Programs changed ${project.overlay.size} files in a copy of ${project.name}. Close without writing them to the folder?`)) return false;
  if (project) {
    commitEditor(); saveSession();
    await project.flush(); // (finds out what changed in the folder meanwhile)
    const n = project.conflicts.size;
    if (n && !confirm(`${n === 1 ? `${[...project.conflicts][0]} was` : `${n} files were`} changed here and in the folder ${project.name}. Close without saving your version?`)) return false;
    if (n) store.del('draft.' + project.id);
    await stopRun();
    await saveResume();
    closeScreen();
    await project.flush();
    project.onChange = project.onConflict = project.beforeSync = null;
    project.close();
  }
  finishCollecting();
  project = null; activePath = null; openTabs = []; loaded = false; exeTabs = []; disasmOpen = false; disasmKey = null;
  screenOpen = false;
  if ($('codemain').dataset.pane === 'screen') $('codemain').dataset.pane = 'editor';
  $('trustbar').hidden = $('conflictbar').hidden = $('diskbar').hidden = true;
  lockedDisks = []; diskLetters = new Map(); disksLater = false;
  for (const t of diskTimers.values()) clearTimeout(t);
  diskRun = null; diskFiles.clear(); diskTexts.clear(); clearTimeout(textsTimer);
  diskChanges = {}; diskStuck.clear(); diskTimers.clear(); barDisk = null;
  machine.setDisks([]);
  $('proj-menu').hidden = true;
  $('win-title').textContent = '';
  if (toLanding) { store.del('lastProject'); await showLanding(); }
  return true;
}

/* ------------------------------------------------------------------ landing screen */

function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} (${i})`)) return `${base} (${i})`;
}

async function newBrowserProject(name, files) {
  const taken = new Set((await listProjects()).map((p) => p.name));
  const meta = await createBrowserProject(uniqueName(name, taken), files);
  return openProject(meta);
}

const landingActions = {
  open: (meta) => (project?.id === meta.id ? hideLanding() : openProject(meta)),
  async rename(meta) {
    const name = (prompt('New name of the project:', meta.name) || '').trim();
    if (!name || name === meta.name) return;
    meta.name = name; await saveMeta(meta);
    if (project?.id === meta.id) { project.meta.name = name; renderTabs(); explorer.render(); }
    if (!$('landing').hidden) showLanding();
  },
  async download(meta) {
    const open = async () => {
      await openFolderAccess(meta);
      if (meta.kind === 'folder' && await tooBig(meta.handle)) throw new Error(`${meta.name} is too big for a project: it can't be downloaded`);
      return Project.open(meta);
    };
    const p = project?.id === meta.id ? project : await open().catch((e) => { status(e.message, 'err'); return null; });
    if (!p) return;
    if (p === project) commitEditor();
    download(`${meta.name.replace(/[^\w.-]+/g, '_') || 'project'}.zip`, makeZip(p.allFiles().map((f) => ({ path: f, data: p.read(f), mtime: p.files.get(f).mtime }))), 'application/zip');
  },
  async forget(meta) { await removeProject(meta.id); store.del('session.' + meta.id); store.del('built.' + meta.id); await deleteProjectStates(meta.id).catch(() => {}); showLanding(); },
  async remove(meta) {
    if (!confirm(`Delete the project “${meta.name}” and all its files from this browser?`)) return;
    if (project?.id === meta.id) await closeProject({ toLanding: false });
    await removeProject(meta.id); store.del('session.' + meta.id); store.del('built.' + meta.id); await deleteProjectStates(meta.id).catch(() => {});
    showLanding();
  },
};

async function showLanding() {
  opening++;
  try {
    // render the list first, then show the screen (no flash of an empty list)
    await renderLanding({ actions: landingActions, examples: EXAMPLES, current: project?.id, onExample: (ex) => newBrowserProject(ex.name, exampleFiles(ex)) });
    document.body.classList.add('landing');
    $('landing').hidden = false;
    $('proj-menu').open = false;
    if (!project) status('Choose a project');
  } finally { opening--; }
}
function hideLanding() { document.body.classList.remove('landing'); $('landing').hidden = true; }

function exampleFiles(ex) {
  const name = ex.file || 'main.asm';
  return { [name]: dialect(ex.code), [CONFIG_FILE]: JSON.stringify({ main: name, syntax }, null, 2) + '\n' };
}

// the logo shows the list of projects (the open one stays open: click it, or the logo again, to go back)
$('btn-home').addEventListener('click', () => {
  if (document.body.classList.contains('landing')) { if (project) hideLanding(); return; }
  showLanding();
});
// the project menu (the project's name in the header)
const pmenu = (fn) => () => { $('proj-menu').open = false; if (project) fn(project.meta); };
$('pm-all').addEventListener('click', pmenu(() => showLanding()));
$('pm-rename').addEventListener('click', pmenu((meta) => landingActions.rename(meta)));
$('pm-download').addEventListener('click', pmenu((meta) => landingActions.download(meta)));
$('pm-close').addEventListener('click', pmenu(() => closeProject()));
document.addEventListener('click', (e) => { if (!$('proj-menu').contains(e.target)) $('proj-menu').open = false; });
$('proj-menu').addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('proj-menu').open = false; $('proj-menu').querySelector('summary').focus(); } });
const newProjectFiles = () => ({ 'main.asm': dialect(TEMPLATE), [CONFIG_FILE]: JSON.stringify({ main: 'main.asm', syntax }, null, 2) + '\n' });
$('ld-new').addEventListener('click', () => {
  const name = (prompt('Name of the new project:', 'My program') || '').trim();
  if (name) newBrowserProject(name, newProjectFiles());
});
if ('showDirectoryPicker' in window) $('ld-folder').hidden = false;
/** Opens a folder of the device as a project. startIn: the folder the picker shows first. */
async function openFolder(startIn) {
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'readwrite', ...(startIn && { startIn }) }); } catch { return; } // cancelled
  // (one that is too big doesn't get into the list of projects)
  try { if (await tooBig(handle)) { folderTooBig(handle); return; } } catch (e) { status(`Can't open ${handle.name}: ${e.message}`, 'err'); return; }
  openProject(await addFolderProject(handle));
}
$('ld-folder').addEventListener('click', () => openFolder());

/* a folder that is too big for a project: it can be a disk */
let bigFolder = null;
function folderTooBig(handle) {
  bigFolder = handle;
  const letter = project && nextDiskLetter();
  status(`${handle.name} is too big for a project`);
  $('toobig-title').textContent = `“${handle.name}” is too big for a project`;
  $('toobig-add').hidden = !letter;
  $('toobig-new').classList.toggle('primary', !letter);
  if (letter) {
    $('toobig-add-name').textContent = `Add it to “${project.name}” as a disk`;
    $('toobig-add-letter').textContent = `The open project stays as it is; the folder becomes ${letter}:`;
  }
  if (!$('toobig').open) $('toobig').showModal();
}
const bigFolderAs = (id, use) => $(id).addEventListener('click', () => { const handle = bigFolder; $('toobig').close(); use(handle); });
bigFolderAs('toobig-add', async (handle) => {
  if (!project) return;
  hideLanding();
  const problem = await useAsDisk(handle);
  if (problem) status(problem, 'err'); else showTab('files');
});
bigFolderAs('toobig-new', async (handle) => {
  const taken = new Set((await listProjects()).map((p) => p.name));
  const meta = await createBrowserProject(uniqueName(handle.name, taken), newProjectFiles());
  meta.disks = [{ id: crypto.randomUUID(), letter: 'D', handle }];
  await saveMeta(meta);
  if (await openProject(meta)) showTab('files');
});
bigFolderAs('toobig-smaller', (handle) => openFolder(handle));
$('toobig').addEventListener('close', () => { bigFolder = null; });
for (const id of ['toobig-close', 'toobig-cancel']) $(id).addEventListener('click', () => $('toobig').close());
$('toobig').addEventListener('click', (e) => { if (e.target === $('toobig')) $('toobig').close(); });

/**
 * A new browser project from files ({ name, data }; a .zip is unpacked, a zip of one folder: that folder is the
 * project). A program in it (.exe, .com, .img), or its RUNME.BAT or START.BAT, becomes the main file, so Run starts it.
 */
async function newProjectFrom(list, name = null) {
  const files = {};
  for (const f of list) {
    if (/\.zip$/i.test(f.name) || (f.data[0] === 0x50 && f.data[1] === 0x4b && f.data[2] === 3 && f.data[3] === 4)) {
      name ??= f.name.replace(/\.zip$/i, '');
      for (const x of projectEntries(await readZip(f.data))) { const p = normalize(x.path); if (p) files[p] = x.data; }
    } else { const p = normalize(f.name); if (p) files[p] = f.data; }
  }
  if (!Object.keys(files).length) throw new Error('no files');
  if (list.length === 1 && !name) name = list[0].name.replace(/\.[^.]*$/, '');
  const main = pickMain(Object.keys(files));
  if (main && !files[CONFIG_FILE]) files[CONFIG_FILE] = new TextEncoder().encode(JSON.stringify({ main }, null, 2) + '\n');
  await newBrowserProject(name || 'Imported', files);
  if (main) status(`${main} is the main file: Run starts it`, 'ok');
}
const readFiles = (list) => Promise.all(list.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));

$('ld-import').addEventListener('click', () => $('ld-file').click());
$('ld-file').addEventListener('change', async (e) => {
  const list = [...e.target.files]; e.target.value = '';
  if (!list.length) return;
  try { await newProjectFrom(await readFiles(list), list.length > 1 && !list.some((f) => /\.zip$/i.test(f.name)) ? 'Imported' : null); } catch (err) { status('Import failed: ' + err.message, 'err'); }
});

/** Open URL: a GitHub repository, folder or file, or any file its site lets other pages download. */
async function openFromUrl(url) {
  url = (url ?? prompt('Address of a GitHub repository or folder, or of a .zip, .com or .exe file:') ?? '').trim();
  if (!url) return;
  status('Downloading…');
  try {
    const got = await openUrl(url, { progress: (n, of) => status(`Downloading… ${n} of ${of} files`) });
    const list = Object.entries(got.files).map(([name, data]) => ({ name, data }));
    if (got.zip) list.push({ name: got.name + '.zip', data: got.zip });
    await newProjectFrom(list, got.name);
    if (got.skipped) status(`Opened ${got.name}; ${got.skipped} large file${got.skipped > 1 ? 's were' : ' was'} left out`, 'ok');
  } catch (err) { status(err.message, 'err'); }
}
$('ld-url').addEventListener('click', () => openFromUrl());

// the installed PWA can be opened with files from the OS (manifest file_handlers)
let bootDone;
const booted = new Promise((resolve) => { bootDone = resolve; });
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    const handles = params.files || [];
    if (!handles.length) return;
    await booted; // (or the project of last time would open over what's opened here)
    // a program or a .zip ("Open with PocketASM"): a new project with it
    if (handles.some((h) => /\.(zip|com|exe|img)$/i.test(h.name))) {
      try { await newProjectFrom(await readFiles(await Promise.all(handles.map((h) => h.getFile())))); } catch (err) { status('Could not open it: ' + err.message, 'err'); }
      return;
    }
    await openSources(handles);
  });
}

/*
 * Source files from the OS. A page gets just these files, not their folder, and could not write a program next to them.
 * So the folder is opened: right away if it's a project already, else the user picks it (the picker starts there).
 */
let launched = []; // the files the dialog is about
async function openSources(handles) {
  launched = handles;
  const known = await folderOf(handles[0]);
  if (known && (!known.meta.handle.queryPermission || (await known.meta.handle.queryPermission({ mode: 'readwrite' })) === 'granted')) { await openLaunched(known.meta); return; }
  const into = project?.name ?? (await listProjects())[0]?.name;
  $('openfile-title').textContent = `Open ${handles[0].name}`;
  $('openfile-folder-name').textContent = known ? `Open the folder ${known.meta.name}` : 'Open its folder';
  $('openfile-copy').hidden = !into;
  $('openfile-copy-name').textContent = into ? `Only copy it into “${into}”` : '';
  $('openfile').dataset.known = known ? known.meta.id : '';
  if (!$('openfile').open) $('openfile').showModal();
}
/** The folder project that has this file, the nearest one: { meta, path } or null. */
async function folderOf(handle) {
  let best = null;
  for (const meta of await listProjects()) {
    if (meta.kind !== 'folder' || !meta.handle.resolve) continue;
    let parts = null;
    try { parts = await meta.handle.resolve(handle); } catch { /* the folder is gone */ }
    if (parts && (!best || parts.length < best.parts)) best = { meta, path: parts.join('/'), parts: parts.length };
  }
  return best;
}
/** Opens a folder project (call from a click when it may need the permission) and the files from the OS in it. */
async function openLaunched(meta) {
  hideLanding();
  if (project?.id !== meta.id && !(await openProject(meta))) return;
  for (const h of launched) {
    const parts = await meta.handle.resolve(h);
    const path = parts && project.findPath(parts.join('/'));
    if (path && project.files.has(path)) openFile(path);
  }
}
$('openfile-close').addEventListener('click', () => $('openfile').close());
$('openfile-folder').addEventListener('click', async () => {
  const id = $('openfile').dataset.known;
  $('openfile').close();
  if (id) { await openLaunched((await listProjects()).find((m) => m.id === id)); return; }
  let dir;
  try { dir = await window.showDirectoryPicker({ mode: 'readwrite', startIn: launched[0] }); } catch { return; } // cancelled
  try {
    if (!(await dir.resolve(launched[0]))) { status(`${launched[0].name} isn’t in ${dir.name}`, 'err'); return; }
    if (await tooBig(dir)) { folderTooBig(dir); return; }
  } catch (e) { status(`Can't open ${dir.name}: ${e.message}`, 'err'); return; }
  await openLaunched(await addFolderProject(dir));
});
$('openfile-copy').addEventListener('click', async () => {
  $('openfile').close();
  if (!project) { const m = (await listProjects())[0]; if (!m || !(await openProject(m))) return; }
  for (const h of launched) {
    const file = await h.getFile();
    let path = file.name;
    for (let i = 2; project.exists(path); i++) path = file.name.replace(/(\.[^.]*)?$/, ` (${i})$1`);
    project.write(path, new Uint8Array(await file.arrayBuffer()), 'ui');
    openFile(path);
  }
});

// Android share target (manifest share_target): the service worker keeps the shared files in a cache and opens
// ./?share-target; they become a new project.
const SHARED_CACHE = 'pocketasm-shared';
async function openShared() {
  if (!new URLSearchParams(location.search).has('share-target') || !('caches' in window)) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open(SHARED_CACHE);
    const list = [];
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      list.push({ name: decodeURIComponent(new URL(req.url).pathname.split('/').pop()), data: new Uint8Array(await res.arrayBuffer()) });
      await cache.delete(req);
    }
    if (list.length) await newProjectFrom(list);
  } catch (err) { status('Could not open the shared files: ' + err.message, 'err'); }
}

// drag and drop: files dropped on the landing screen become a new project; on an open project they're added to it
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (++dragDepth === 1) {
    $('dropzone').hidden = false;
    $('dropzone-text').textContent = project && $('landing').hidden ? `Drop to add the files to ${project.name}` : 'Drop to open the files as a new project';
  }
});
addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('dropzone').hidden = true; } });
addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0; $('dropzone').hidden = true;
  const list = [...e.dataTransfer.files];
  if (!list.length) return;
  try {
    if (project && $('landing').hidden) { await explorer.upload(list); status(`Added ${list.length} file${list.length > 1 ? 's' : ''} to ${project.name}`, 'ok'); }
    else await newProjectFrom(await readFiles(list));
  } catch (err) { status('Could not open the files: ' + err.message, 'err'); }
});

// the project is saved shortly after each change; also flush when the app goes to the background or closes
const flushAll = () => { commitEditor(); saveSession(); project?.flush(); };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });
addEventListener('pagehide', flushAll);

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

/** The file Run assembles, with its text (the editor's when it's open). */
function mainSource() {
  const main = project?.mainFile(activePath);
  if (!main) return null;
  if (BINARY_RE.test(main)) return { main, binary: true };
  if (BATCH_RE.test(main)) {
    const text = main === activePath ? editorText() : null; // (perhaps not saved yet)
    return { main, batch: true, bytes: text !== null && text !== project.readText(main) ? new TextEncoder().encode(text) : project.read(main) };
  }
  return { main, text: main === activePath ? editor.value : project.readText(main) };
}

// A program without source: .EXE (by its MZ signature), .IMG (a boot sector at 0000:7C00), otherwise a .COM
const BINARY_RE = /\.(com|exe|img)$/i;
const BATCH_RE = /\.bat$/i; // (its programs run one after the other: js/core/batch.js)
function binaryResult(path) {
  const bytes = programBytes(path) || new Uint8Array(0);
  const exe = bytes.length >= 2 && ((bytes[0] === 0x4d && bytes[1] === 0x5a) || (bytes[0] === 0x5a && bytes[1] === 0x4d));
  const boot = !exe && /\.img$/i.test(path);
  const r = { ...EMPTY, ok: true, bytes, org: exe ? 0 : boot ? 0x7c00 : 0x100, main: path, binary: true };
  if (exe) r.format = 'mz', r.mz = { headerSize: (bytes[8] | (bytes[9] << 8)) * 16, relocs: bytes[6] | (bytes[7] << 8) };
  const fail = (msg) => Object.assign(r, { ok: false, errors: [{ line: 1, msg }] });
  if (!bytes.length) fail('the file is empty');
  else if (!exe && !boot && bytes.length > 0xff00) fail('a .COM program can be at most 65,280 bytes (FF00h)');
  return r;
}
const fileOf = (s) => s.file || result?.main;
const EMPTY = { ok: false, errors: [], org: 0, bytes: new Uint8Array(0), stmts: [], symbols: new Map(), addrLine: new Map(), listing: '' };

/**
 * A program on a disk that was started instead of the main file ({ id: the disk, path: DOS path on it }), until Run
 * starts the main file. The main file stays what it is: the editor, Build and Export go on with it (`ownResult`).
 */
let diskRun = null;
let ownResult = null; // what the main file makes, while `result` is what runs
const diskFiles = new Map(); // 'D:/GAMES/RACER.EXE' -> { id, data (its start), size }: programs on disks that were opened
const PROGRAM_MAX = 1 << 20; // (as much of a program as DOS could load)
const diskKey = (id, path) => { const d = project?.meta.disks?.find((x) => x.id === id), l = d && diskLetters.get(d); return l ? `${l}:/${path.replace(/\\/g, '/')}` : null; };
const dosKey = (key) => key.replace(/\//g, '\\');
const programBytes = (path) => diskFiles.get(path)?.data ?? project?.read(path);
/** Reads a program on a disk (again). Resolves to its key, or null (the status says why). */
async function readDiskProgram(id, path) {
  const key = diskKey(id, path);
  try {
    const f = key && await machine.readDisk(id, path, PROGRAM_MAX);
    if (f) { diskFiles.set(key, { id, ...f }); return key; }
    status(`${key ? dosKey(key) : path} isn’t there any more`, 'err');
  } catch (e) { status(`${key ? dosKey(key) : path}: ${e.message}`, 'err'); }
  return null;
}

/* text files on disks, in the editor: saved to the folder (the worker writes them, core/diskdrive.js) */
/** 'D:/SRC/MAIN.C' -> { id: the disk, path: DOS path on it, saved: the text there, base: the version it's from, text: a newer one that isn't there yet, or null, conflict } */
const diskTexts = new Map();
const TEXT_MAX = 4 << 20;
let diskSaved = Promise.resolve(); // everything is written, or its status says why not
let textsTimer = 0;
const hasText = (path) => !!project?.files.has(path) || diskTexts.has(path);
const textOf = (path) => { const e = diskTexts.get(path); return e ? e.text ?? e.saved : project?.readText(path); };
const unsavedTexts = () => [...diskTexts].filter(([, e]) => e.text !== null).map(([key]) => key);
/** The text of a file; null if it isn't UTF-8 (old DOS texts often have other characters: the editor would destroy them). */
function strictText(data) { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { return null; } }

/** Opens a text file on a disk in the editor. Resolves to false if it can't be edited (the explorer shows its start). */
async function openDiskText(id, path) {
  const key = diskKey(id, path), p = project;
  if (!key) return false;
  if (!diskTexts.has(key)) {
    let f;
    try { f = await machine.editDisk(id, 'edit', path, TEXT_MAX); } catch (e) { status(`${dosKey(key)}: ${e.message}`, 'err'); return false; }
    if (project !== p) return false;
    if (!f) { status(`${dosKey(key)} isn’t there any more`, 'err'); return false; }
    if (!f.data) { status(`${dosKey(key)} is too big for the editor`); return false; }
    if (!isTextFile(path, f.data)) return false;
    const saved = strictText(f.data);
    if (saved === null) { status(`${dosKey(key)} has characters that the editor can’t save (it isn’t UTF-8): it’s only shown`); return false; }
    if (!diskTexts.has(key)) diskTexts.set(key, { id, path, saved, base: f.base, text: null, conflict: false });
  }
  openFile(key);
  return true;
}
/** Writes the text of a file on a disk that isn't there yet. ask: the browser may ask for the permission (once, then only for Ctrl+S). */
function saveDiskText(key, { ask = null, force = false } = {}) {
  const entry = diskTexts.get(key);
  // (asked for right away: the browser only does that shortly after a key or a click)
  const disk = project?.meta.disks?.find((d) => d.id === entry?.id), may = disk && (ask ?? !entry.denied ? askFor : allowed)(disk, 'readwrite');
  return (diskSaved = diskSaved.then(async () => {
    if (!entry || entry.text === null || (entry.conflict && !force)) return;
    const { text } = entry, name = dosKey(key);
    if (!(await may)) { entry.denied = true; status(`The browser may not write to ${disk ? diskName(disk) : 'the disk'}: ${name} isn’t saved. Ctrl+S asks again`, 'err'); return; }
    entry.denied = false;
    const r = await machine.editDisk(entry.id, 'save', entry.path, new TextEncoder().encode(text), { base: entry.base, force });
    entry.conflict = !!r.conflict;
    if (!r.conflict) { entry.saved = text; entry.base = r.base; if (entry.text === text) entry.text = null; }
    updateConflictBar();
  }).catch((e) => status(`${dosKey(key)} isn’t saved: ${e.message}`, 'err')));
}
/** A file whose tab was closed; one that couldn't be saved stays, with the text, until it's opened again. */
function forgetDiskText(key) { const e = diskTexts.get(key); if (e?.text === null && !openTabs.includes(key)) diskTexts.delete(key); }
/** Changed here and in the folder: keeps this one, or takes the folder's. */
async function resolveDiskConflict(key, mine) {
  const e = diskTexts.get(key);
  if (mine) { if (key === activePath) commitEditor(); await saveDiskText(key, { ask: true, force: true }); } else {
    if (key === activePath) clearTimeout(saveTimer);
    let f;
    try { f = await machine.editDisk(e.id, 'edit', e.path, TEXT_MAX); } catch (err) { status(`${dosKey(key)}: ${err.message}`, 'err'); return; }
    const saved = f?.data && strictText(f.data);
    e.text = null; e.conflict = false;
    if (typeof saved === 'string') { e.saved = saved; e.base = f.base; if (key === activePath) showNewText(); } else dropDiskText(key);
  }
  updateConflictBar();
  if (!e.conflict && e.text === null) status(mine ? `${dosKey(key)}: kept your version` : `${dosKey(key)}: took the version from the folder`, 'ok');
}
/** A file is gone, or can't be shown any more: its tab, too. Its text isn't saved. */
function dropDiskText(key) {
  const e = diskTexts.get(key);
  if (e) { e.text = null; e.conflict = false; }
  if (key === activePath) { clearTimeout(saveTimer); editor.value = textOf(key) ?? ''; } // (so closing it saves nothing)
  if (openTabs.includes(key)) closeTab(key);
  diskTexts.delete(key);
  updateConflictBar();
}
/** Programs, or something else, changed files on disks: the open ones show their new text, unless there's an unsaved one here. */
async function updateDiskTexts() {
  if (diskTexts.has(activePath)) commitEditor();
  await diskSaved;
  for (const [key, e] of [...diskTexts]) {
    if (e.text !== null) continue;
    let f;
    try { f = await machine.editDisk(e.id, 'edit', e.path, TEXT_MAX); } catch { continue; } // (the disk is gone or locked: syncDisks() closes it)
    if (diskTexts.get(key) !== e || e.text !== null || (key === activePath && editorText() !== e.saved)) continue; // (edited meanwhile: saving finds out)
    const saved = f?.data ? strictText(f.data) : null;
    if (saved === null) { status(f ? `${dosKey(key)} can’t be shown in the editor any more` : `${dosKey(key)} was deleted`); dropDiskText(key); continue; }
    e.base = f.base;
    if (saved === e.saved) continue;
    e.saved = saved;
    if (key === activePath) showNewText();
  }
}
/** Gives an open file on a disk another name: its tab stays. */
function renameDiskText(from, to, path) {
  const e = diskTexts.get(from);
  if (!e || from === to) return;
  diskTexts.delete(from); diskTexts.set(to, Object.assign(e, { path }));
  openTabs = openTabs.map((p) => (p === from ? to : p));
  if (activePath === from) activePath = to;
  for (const map of [editorState, bpsByFile]) if (map.has(from)) { map.set(to, map.get(from)); map.delete(from); }
}
/** The disks have other letters, or one is gone. */
function moveDiskTexts() {
  const all = [...diskTexts], now = new Map(all.map(([key, e]) => [key, diskKey(e.id, e.path)]));
  if (all.every(([key]) => now.get(key) === key)) return;
  for (const [key] of all) if (!now.get(key)) dropDiskText(key);
  // (two disks can swap their letters: through names that nobody has)
  for (const [key, e] of all) if (now.get(key)) renameDiskText(key, `#${key}`, e.path);
  for (const [key, e] of all) if (now.get(key)) renameDiskText(`#${key}`, now.get(key), e.path);
  renderTabs();
}
/** The explorer changes something on a disk ('make', 'rename', 'remove'). Resolves to { r }, or null (the status says why). */
async function changeOnDisk(id, what, path, ...args) {
  const disk = project?.meta.disks?.find((d) => d.id === id);
  if (!disk) return null;
  if (!(await askFor(disk, 'readwrite'))) { status(`The browser may not write to ${diskName(disk)}`, 'err'); return null; }
  commitEditor();
  await diskSaved;
  const key = diskKey(id, path);
  try {
    const r = await machine.editDisk(id, what, path, ...args);
    if (what === 'rename' && !BINARY_RE.test(r)) renameDiskText(key, diskKey(id, r), r);
    if (what !== 'make') {
      for (const k of [...diskTexts.keys()]) if (k === key || k.startsWith(key + '/')) dropDiskText(k);
      for (const k of [...diskFiles.keys()]) if (k === key || k.startsWith(key + '/')) { if (exeTabs.includes(k)) closeDisasmTab(k); if (diskRun?.id !== id) diskFiles.delete(k); }
      renderTabs();
    }
    return { r };
  } catch (e) { status(`${dosKey(key)}: ${e.message}`, 'err'); return null; }
}

/** Starts a program on a disk. */
async function runDisk(id, path) {
  machine.enableAudio();
  pendingResume = null;
  await stopRun();
  loaded = false;
  diskRun = { id, path };
  if (!(await start())) return;
  renderTabs();
  showTab('run');
  await go();
}

/** A batch file as `result`. */
const batchResult = (main, bytes) => ({ ...EMPTY, ok: true, bytes, main, batch: true });

/** Assembles the main file; `result` is what runs (a program on a disk, or that). own: returns the main file's in any case. */
function doAssemble(toast = true, refresh = true, own = false) {
  const src = mainSource();
  let r;
  if (!src) r = { ...EMPTY, main: null };
  else if (src.binary) r = binaryResult(src.main);
  else if (src.batch) r = batchResult(src.main, src.bytes);
  else {
    const include = (name, from) => {
      const got = project.resolveInclude(name, from, src.main);
      if (got && got.file === activePath) got.text = editor.value; // the editor's text, even before it's saved
      return got;
    };
    const binary = (name, from) => project.resolveBinary(name, from, src.main);
    try { r = assemble(src.text, { syntax: project.syntaxOf(src.main, syntax, src.text), include, binary, format: project.formatOf(src.main) }); } catch (e) { r = { ...EMPTY, errors: [{ line: 1, msg: 'internal error: ' + e.message }] }; }
    r.main = src.main;
  }
  ownResult = r;
  const key = diskRun && diskKey(diskRun.id, diskRun.path);
  result = !key || !diskFiles.has(key) ? r : BATCH_RE.test(key) ? batchResult(key, programBytes(key)) : binaryResult(key);
  if (refresh) renderPairBar(); // the source changed: does it still build its executable?
  $('run-file').textContent = result.main ? baseOf(result.main) : '';
  const where = (er) => er.file || r.main;
  editor.setErrors(r.errors.filter((er) => where(er) === activePath));
  const ul = $('errors');
  ul.textContent = '';
  const label = (er) => (where(er) === activePath ? `Line ${er.line}` : `${where(er)}, line ${er.line}`);
  for (const er of r.errors.slice(0, 50)) {
    const li = document.createElement('li');
    li.textContent = `${label(er)}: ${er.msg}`;
    li.addEventListener('click', () => { showTab('code'); openFile(where(er), { line: er.line }); });
    ul.append(li);
  }
  // desktop: the status bar counts the problems; a click goes to the first
  const n = r.errors.length, sp = $('sb-problems');
  sp.textContent = n ? `${n} problem${n > 1 ? 's' : ''}` : 'No problems';
  sp.disabled = !n;
  sp.onclick = n ? () => openFile(where(r.errors[0]), { line: r.errors[0].line }) : null;
  if (result !== r) { /* (the status is about the program on the disk) */ }
  else if (!src) status(project ? 'No .asm file to run yet: create one with + File' : 'No project open', project ? 'err' : '');
  else if (r.ok && r.binary) status(`${baseOf(r.main)} · ${r.bytes.length} bytes · ${r.format === 'mz' ? '.EXE' : r.org === 0x7c00 ? 'boot sector' : '.COM'}, no source: the debugger shows the disassembly`, 'ok');
  else if (r.batch) status(`${baseOf(r.main)}: a batch file`, 'ok');
  else if (r.ok) status(`OK · ${baseOf(r.main)} · ${r.bytes.length} bytes · org 0x${hex(r.org, 4)}`, 'ok');
  else status(`${r.errors.length} error${r.errors.length > 1 ? 's' : ''} — ${label(r.errors[0]).toLowerCase()}: ${r.errors[0].msg}`, 'err');
  if (refresh && (wide() ? $('codemain').dataset.pane === 'export' : document.querySelector('.panel.active')?.dataset.panel === 'export')) refreshExport();
  return own ? r : result;
}

/** Status bar: line and column; on a line with an error, its message. */
function caretMoved() {
  const line = editor.cursorLine();
  $('sb-pos').textContent = `Ln ${line}, Col ${editor.cursorColumn()}`;
  if (editor.errors.has(line)) status(`Line ${line}: ${editor.errors.get(line)}`, 'err');
}
for (const ev of ['keyup', 'click', 'select', 'focus']) editor.ta.addEventListener(ev, caretMoved);

/* ------------------------------------------------------------------ running */

// Where the program's statements are in memory: a .COM (or raw binary) from the load segment on (its addresses include
// the org), an .exe's image one paragraph block (100h bytes) after the PSP; s.lin is a statement's place in the image.
const codeBase = () => (machine.loadSeg + (result?.format === 'mz' ? 0x10 : 0)) << 4;
const stmtLin = (s) => codeBase() + (s.lin ?? s.addr);
/** The protected mode section: while PE is on or a segment keeps a protected-mode base or limit (unreal mode). */
function renderPm() {
  const pm = machine.pm, show = !!(pm?.active && loaded && !machine.exited);
  $('pm').hidden = $('pm-h').hidden = !show;
  if (!show) return;
  const bit = (n, on) => `<span class="${on ? 'on' : ''}">${n}${on ? 1 : 0}</span>`;
  const segName = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];
  const rows = [0, 1, 2, 3, 4, 5].map((i) => [1, 2, 3, 0, 4, 5][i]).map((i) => {
    const sg = pm.segs[i], big = (i === CS && pm.csD) || (i === SS && pm.ssB);
    return `<span><b>${segName[i]}</b> ${hex4(machine.cpu.s[i])} ${hex(sg.base >>> 0, 8)} ${hex(sg.limit >>> 0, 8)}${big ? ' 32' : ''}</span>`;
  });
  const pe = pm.cr0 & 1, pg = (pm.cr0 >>> 31) & 1;
  let html = `<div class="fsw"><span class="val">cr0 ${hex(pm.cr0 >>> 0, 8)}</span>${bit('PE', pe)}${bit('PG', pg)}${bit('TS', pm.cr0 & 8)}${bit('WP', (pm.cr0 >> 16) & 1)}</div>`;
  if (pe) html += `<div class="fsw"><span class="val">cpl ${pm.cpl}  iopl ${pm.iopl}</span></div>`;
  if (pg) html += `<div class="fsw"><span class="val">cr3 ${hex(pm.cr3 >>> 0, 8)}  cr2 ${hex(pm.cr2 >>> 0, 8)}</span></div>`;
  html += `<div class="fsw"><span class="val">gdt ${hex(pm.gdt.base >>> 0, 8)}  limit ${hex4(pm.gdt.limit)}</span></div>`
    + `<div class="fsw"><span class="val">idt ${hex(pm.idt.base >>> 0, 8)}  limit ${hex4(pm.idt.limit)}</span></div>`;
  if (pe && (pm.tr & ~3)) html += `<div class="fsw"><span class="val">tr  ${hex4(pm.tr)} ${hex(pm.trBase >>> 0, 8)} ${hex(pm.trLimit >>> 0, 8)}</span></div>`;
  if (pe && (pm.ldtr & ~3)) html += `<div class="fsw"><span class="val">ldt ${hex4(pm.ldtr)} ${hex(pm.ldt.base >>> 0, 8)} ${hex(pm.ldt.limit >>> 0, 8)}</span></div>`;
  html += `<div class="fst pmseg"><span class="empty">     sel  base     limit</span>${rows.join('')}</div>`;
  // the descriptor tables, each entry decoded (open ones stay open while the debugger updates)
  if (pm.tables) {
    for (const [key, name, idt] of [['gdt', 'GDT', false], ['ldt', 'LDT', false], ['idt', 'IDT', true]]) {
      const bytes = pm.tables[key];
      if (!bytes?.length) continue;
      const list = decodeTable(bytes, { idt });
      const label = (e) => (idt ? `${hex(e.index, 2)}h` : hex4(e.sel | (key === 'ldt' ? 4 : 0)));
      const lines = list.map((e) => `<div class="pmd${e.empty ? ' empty' : ''}${e.present === false ? ' np' : ''}"><b>${label(e)}</b> ${esc(e.text)}</div>`).join('');
      html += `<details class="pmtab" data-tab="${key}"${pmOpen.has(key) ? ' open' : ''}><summary>${name} · ${list.length} ${list.length === 1 ? 'entry' : 'entries'}</summary>${lines}</details>`;
    }
  }
  $('pm').innerHTML = html;
}
const pmOpen = new Set(); // the descriptor tables shown open
$('pm').addEventListener('toggle', (e) => { const t = e.target.closest?.('details.pmtab'); if (t) { if (t.open) pmOpen.add(t.dataset.tab); else pmOpen.delete(t.dataset.tab); } }, true);

/** The FPU section of the debugger: shown once the program has used the FPU. */
let prevFpu = null;
function renderFpu() {
  const f = machine.fpu, show = !!(f?.used && loaded);
  $('fpu').hidden = $('fpu-h').hidden = !show;
  if (!show) { prevFpu = null; return; }
  const fmt = (v) => (Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : Object.is(v, -0) ? '-0' : String(v));
  const st = f.st.map((v, i) => {
    const text = f.empty[i] ? 'empty' : fmt(v);
    const cls = f.empty[i] ? 'empty' : prevFpu && prevFpu[i] !== text ? 'chg' : '';
    return `<span class="${cls}" title="${f.empty[i] ? 'empty' : 'as 80 bits: ' + f80Hex(v)}"><b>st${i}</b> ${text}</span>`;
  });
  prevFpu = f.st.map((v, i) => (f.empty[i] ? 'empty' : fmt(v)));
  const sw = f.sw, bit = (b) => (sw >> b) & 1;
  const flag = (n, b) => `<span class="${bit(b) ? 'on' : ''}">${n}${bit(b)}</span>`;
  const round = ['nearest', 'down', 'up', 'zero'][(f.cw >> 10) & 3];
  $('fpu').innerHTML = `<div class="fst">${st.join('')}</div>`
    + `<div class="fsw"><span class="val">top ${(sw >> 11) & 7}</span>${flag('C3 ', 14)}${flag('C2 ', 10)}${flag('C1 ', 9)}${flag('C0 ', 8)}</div>`
    + `<div class="fsw">${flag('IE', 0)}${flag('ZE', 2)}${flag('OE', 3)}${flag('UE', 4)}${flag('PE', 5)}${flag('SF', 6)}<span class="val">sw ${hex(sw, 4)}</span></div>`
    + `<div class="fsw"><span class="val">round: ${round}</span><span class="val">cw ${hex(f.cw, 4)}</span></div>`;
}
/** The SSE section of the debugger: shown once the program has used SSE. Lanes as hex, floats (ps) or doubles (pd). */
let prevSse = null, sseFmt = 'ps';
try { sseFmt = localStorage.getItem('pocketasm.sseFmt') || 'ps'; } catch { /* (no storage: the default) */ }
const sseNum = (v, digits) => (Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : Object.is(v, -0) ? '-0' : String(Number(v.toPrecision(digits))));
function sseLanes(q, fmt) {
  const dv = new DataView(new ArrayBuffer(16));
  q.forEach((d, i) => dv.setUint32(4 * i, d, true));
  if (fmt === 'hex') return q.map((d) => hex(d >>> 0, 8));
  if (fmt === 'pd') return [0, 8].map((o) => sseNum(dv.getFloat64(o, true), 15));
  return [0, 4, 8, 12].map((o) => sseNum(dv.getFloat32(o, true), 7));
}
function renderSse() {
  const x = machine.sse, show = !!(x?.used && loaded);
  $('sse').hidden = $('sse-h').hidden = !show;
  if (!show) { prevSse = null; return; }
  for (const b of $('sse-h').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.fmt === sseFmt));
  const rows = x.xmm.map((q, i) => {
    const key = q.join(','), chg = prevSse && prevSse[i] !== key;
    const title = `xmm${i}, lane 0 first: ${sseLanes(q, 'hex').join(' ')} · ${sseLanes(q, 'ps').join(', ')} · ${sseLanes(q, 'pd').join(', ')}`;
    return `<div class="xr${chg ? ' chg' : ''}" title="${esc(title)}"><b>xmm${i}</b><span class="lanes${sseFmt === 'pd' ? ' l2' : ''}">${sseLanes(q, sseFmt).map((t) => `<span>${esc(t)}</span>`).join('')}</span></div>`;
  });
  prevSse = x.xmm.map((q) => q.join(','));
  const mx = x.mxcsr, bit = (b) => (mx >> b) & 1;
  const flag = (n, b) => `<span class="${bit(b) ? 'on' : ''}">${n}${bit(b)}</span>`;
  const masked = ['IM', 'DM', 'ZM', 'OM', 'UM', 'PM'].filter((n, k) => !bit(7 + k));
  $('sse').innerHTML = rows.join('')
    + `<div class="fsw">${flag('IE', 0)}${flag('DE', 1)}${flag('ZE', 2)}${flag('OE', 3)}${flag('UE', 4)}${flag('PE', 5)}<span class="val">mxcsr ${hex(mx, 8)}</span></div>`
    + `<div class="fsw"><span class="val">round: ${['nearest', 'down', 'up', 'zero'][(mx >> 13) & 3]}</span>${flag('DAZ ', 6)}${flag('FTZ ', 15)}<span class="val">${masked.length ? 'unmasked: ' + masked.map((n) => n[0] + 'E').join(' ') : 'all masked'}</span></div>`;
}
$('sse-h').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-fmt]');
  if (!b) return;
  sseFmt = b.dataset.fmt;
  try { localStorage.setItem('pocketasm.sseFmt', sseFmt); } catch { /* (not remembered) */ }
  prevSse = null;
  renderSse();
});

/** A double as the FPU's 80-bit format, in hex (sign+exponent, then the 64-bit mantissa). */
function f80Hex(v) {
  const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, v);
  const hi = d.getUint32(0), lo = d.getUint32(4), sign = hi >>> 31, e = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo), exp;
  if (e === 0 && m === 0n) { exp = 0; }
  else if (e === 0x7ff) { exp = 0x7fff; m = (1n << 63n) | (m << 11n); }
  else if (e === 0) { let k = 0; while (!(m & (1n << 52n))) { m <<= 1n; k++; } exp = 1 - 1023 - k + 16383; m <<= 11n; }
  else { exp = e - 1023 + 16383; m = ((1n << 52n) | m) << 11n; }
  return ((sign << 15) | exp).toString(16).toUpperCase().padStart(4, '0') + ' ' + m.toString(16).toUpperCase().padStart(16, '0');
}

/**
 * The code segment as the CPU sees it: { base, bits, mask }. In real mode CS * 16 and 16 bits; in protected (or
 * unreal) mode the base and size from its descriptor.
 */
function codeView() {
  const pm = machine.pm;
  if (pm?.active) return { base: pm.segs[CS].base >>> 0, bits: pm.csD ? 32 : 16, mask: pm.csD ? 0xffffffff : 0xffff };
  return { base: machine.cpu.s[CS] << 4, bits: 16, mask: 0xffff };
}
/** The linear address of cs:ip (with the current code segment's base when cs is CS). */
function linOf(cs, ip) {
  if (cs !== machine.cpu.s[CS]) return ((cs << 4) + ip) & 0xfffff;
  const v = codeView();
  return ((v.base + (ip & v.mask)) >>> 0) & (v.bits === 32 || v.base > 0xfffff ? 0xffffff : 0xfffff);
}
const ipText = (ip) => (codeView().bits === 32 ? hex(ip >>> 0, 8) : hex4(ip));

/**
 * Resident autoexec programs assembled from source: [{ file, r (their assembly), base (linear address of address 0) }].
 * Their code is debugged like the program's: breakpoints, the current line, step over.
 */
let autoexecProgs = [];
/** The source files a batch file can start, assembled when it was loaded: file -> their assembly. */
let batchSources = new Map();
/** Where the programs a batch file started from source are now, like autoexecProgs. */
const batchProgs = () => (machine.batch?.programs ?? []).flatMap(({ key, base }) => (batchSources.has(key) ? [{ file: key, r: batchSources.get(key), base }] : []));
/** The statement at CS:IP, if it's in the loaded program (or in a resident autoexec program made from source: then a copy with `file`). */
function stmtAt(cs, ip) {
  if (!loaded || !result || machine.exited) return null;
  const lin = linOf(cs, ip);
  const s = result.stmts.find((st) => st.bytes.length && stmtLin(st) === lin);
  if (s) return s;
  for (const a of [...autoexecProgs, ...batchProgs()]) {
    const t = a.r.stmts.find((st) => st.bytes.length && a.base + (st.lin ?? st.addr) === lin);
    if (t) return { ...t, file: t.file || a.file };
  }
  return null;
}

const addrBps = new Set(); // breakpoints set in the disassembly (linear addresses)
function applyBreakpoints() {
  machine.batchBreakpoints = {};
  machine.breakpoints.clear();
  for (const lin of addrBps) machine.breakpoints.add(lin);
  if (!result || !result.ok) return;
  for (const [file, lines] of bpsByFile) {
    for (const line of lines) {
      const s = result.stmts.find((st) => st.line === line && st.bytes.length && fileOf(st) === file);
      if (s) machine.breakpoints.add(stmtLin(s));
      for (const a of autoexecProgs) {
        const t = a.r.stmts.find((st) => st.line === line && st.bytes.length && (st.file || a.file) === file);
        if (t) machine.breakpoints.add(a.base + (t.lin ?? t.addr));
      }
      for (const [key, r] of batchSources) {
        const t = r.stmts.find((st) => st.line === line && st.bytes.length && (st.file || key) === file);
        if (t) (machine.batchBreakpoints[key] ??= []).push(t.lin ?? t.addr);
      }
    }
  }
}

async function start({ collect = false } = {}) {
  if (!collect) finishCollecting(); // (another run)
  clearTimeout(asmTimer); // assembling now; a pending background assemble would overwrite the status
  commitEditor();
  flushSettings();
  await disksReady;
  await diskSaved; // (programs find what the editor has)
  if (diskRun && !(await readDiskProgram(diskRun.id, diskRun.path))) { diskRun = null; return false; }
  const r = doAssemble();
  if (diskRun && !r.ok) { status(`${dosKey(r.main)}: ${r.errors[0].msg}`, 'err'); return false; }
  if (!r.main) return false;
  if (!r.ok) { showTab('code'); openFile(r.errors[0].file || r.main, { line: r.errors[0].line }); return false; }
  if (!r.bytes.length) { status('Nothing to run', 'err'); return false; }
  stopRun();
  if (!r.binary && !r.batch) writeOutput(r);
  const run = diskRun ? {} : project.config.run || {}; // (the command line and so on are the main file's)
  let stdin = null;
  if (run.stdin) {
    const f = project.findPath(String(run.stdin));
    if (!f || !project.files.has(f)) { status(`Standard input: ${run.stdin} not found (Settings)`, 'err'); return false; }
    stdin = project.read(f);
  }
  const where = programLocation(r);
  if (where.error) { status(where.error, 'err'); return false; }
  const segment = parseSegment(run.segment);
  if (Number.isNaN(segment)) { status(`Load segment: “${run.segment}” is not a segment, e.g. 1000h (pasm.json run.segment)`, 'err'); return false; }
  const autoexec = autoexecPrograms();
  if (autoexec.error) { status(autoexec.error, 'err'); return false; }
  const batch = r.batch ? batchFile(r, where, String(run.args ?? '')) : null;
  if (batch?.error) {
    if (batch.file) { showTab('code'); openFile(batch.file, { line: batch.line }); }
    status(batch.error, 'err');
    return false;
  }
  try {
    await machine.load(r.bytes, r.org, { cmdline: String(run.args ?? ''), stdin, exe: r.format === 'mz', cwd: where.cwd, path: where.path,
      autoexec: autoexec.list.map(({ src, ...a }) => a), memory: extMemory(), batch: batch?.load ?? null, segment, mouse: project.config.mouse !== false, collect });
  } catch (e) { status(e.message, 'err'); return false; }
  batchSources = batch?.assembled ?? new Map();
  // resident autoexec programs made from source: where their code is (for breakpoints and source lines)
  autoexecProgs = autoexec.list.flatMap((a, i) => {
    const at = machine.autoexecInfo?.[i];
    return a.src && at?.resident ? [{ file: a.src.file, r: a.src.r, base: (at.psp + (a.src.r.format === 'mz' ? 0x10 : 0)) << 4 }] : [];
  });
  applySpeed();
  // the memory view starts at the entry point (cs:100h for a COM file) unless the user typed an address
  if (!memAddrEdited) $('memaddr').value = 'cs:' + hex(r.batch ? 0x100 : r.org, 4);
  loaded = true;
  runHint = hiddenFromDos(r);
  loadedBytes = r.bytes; loadedOrg = r.org; loadedMain = r.main; loadedFormat = r.format || null;
  knownStarts.clear();
  knownStarts.add(linOf(machine.cpu.s[CS], machine.cpu.ip)); // the entry point
  updateRunButton();
  prevRegs = null;
  applyBreakpoints();
  textRenderer.state = '';
  return true;
}

/**
 * Where a program runs from, as DOS sees it: { path } its own file (a .COM/.EXE of the project, the pasm.json "output", or
 * the assembled main file's name with .COM/.EXE), { cwd } the folder it starts in (pasm.json run.cwd, else its own folder).
 */
function programLocation(r) {
  if (diskRun) return { path: dosKey(r.main), cwd: dosKey(r.main).replace(/[^\\]*$/, '').replace(/([^:])\\$/, '$1') };
  const out = String(project.config.output || '').trim();
  let file = r.main;
  if (!r.binary && !r.batch) {
    if (out) file = project.findPath(out) ?? normalize(out.replace(/\\/g, '/'));
    else {
      const stem = baseOf(r.main).replace(/\.[^.]*$/, '').toUpperCase().replace(/[^A-Z0-9_$~!#%&\-{}()@'`^]/g, '').slice(0, 8) || 'PROGRAM';
      file = joinPath(parentOf(r.main), stem + (r.format === 'mz' ? '.EXE' : r.org === 0x100 ? '.COM' : '.BIN'));
    }
  }
  const path = project.dosPathOf(file) ?? '', folder = parentOf(file) || '';
  const want = String(project.config.run?.cwd ?? '').trim();
  if (want) {
    const dir = project.findPath(normalize(want.replace(/\\/g, '/')));
    const cwd = dir !== null && project.dirs.has(dir) ? project.dosPathOf(dir) : null;
    if (!cwd) return { error: `Current directory: folder “${want}” not found, or not an 8.3 name (pasm.json run.cwd)` };
    return { path, cwd };
  }
  return { path, cwd: project.dosPathOf(folder) ?? '' }; // (the folder can be visible when the file's own name isn't)
}

/** A program without source that DOS can't see (its name or a folder isn't 8.3) runs, but often fails: says why, or ''. */
function hiddenFromDos(r) {
  if (diskRun || !r.binary || project.dosPathOf(r.main) !== null) return '';
  const folder = parentOf(r.main) || '';
  if (project.dosPathOf(folder) !== null) return `DOS can't see “${baseOf(r.main)}” (not an 8.3 name). Rename it if the program fails`;
  const name = folder.split('/').find((x) => !isDosName(x)) ?? folder;
  return `DOS can't see the folder “${name}” (not an 8.3 name). Rename it if the program doesn't find its files`;
}

/**
 * pasm.json "autoexec": programs of the project that run before the program, e.g. ["drivers/SOUND.COM /A220"] (a path, then
 * the command line). Returns { list: [{ bytes, cmdline, path, cwd }] } or { error }.
 */
function autoexecPrograms() {
  const cfg = project.config.autoexec;
  if (cfg == null) return { list: [] };
  if (!Array.isArray(cfg)) return { error: 'autoexec (pasm.json): a list of programs, e.g. ["SOUND.COM /A220"]' };
  const list = [];
  for (const entry of cfg) {
    const [name = '', ...args] = String(entry).trim().split(/\s+/);
    const file = project.findPath(normalize(name.replace(/\\/g, '/')));
    if (!file || !project.files.has(file)) return { error: `autoexec (pasm.json): “${name}” not found` };
    if (SOURCE_RE.test(file)) {
      // a source file: assembled now; its code can be debugged while it stays resident (breakpoints, source lines)
      const r = assembleFile(file);
      if (!r.ok) return { error: `autoexec (pasm.json): ${baseOf(file)}, line ${r.errors[0].line}: ${r.errors[0].msg}` };
      if (r.format !== 'mz' && r.org !== 0x100) return { error: `autoexec (pasm.json): ${baseOf(file)} must be a .COM (org 100h) or an .EXE program` };
      const dir = project.dosPathOf(parentOf(file) || '') ?? 'C:\\';
      const stem = baseOf(file).replace(/\.[^.]*$/, '').toUpperCase().replace(/[^A-Z0-9_$~!#%&\-{}()@'`^]/g, '').slice(0, 8) || 'PROGRAM';
      const path = (dir.endsWith('\\') ? dir : dir + '\\') + stem + (r.format === 'mz' ? '.EXE' : '.COM');
      list.push({ bytes: r.bytes, cmdline: args.join(' '), path, cwd: path.slice(0, path.lastIndexOf('\\') + 1), src: { file, r } });
      continue;
    }
    if (!/\.(com|exe)$/i.test(file)) return { error: `autoexec (pasm.json): “${name}” is not a .COM or .EXE program (or a source file)` };
    const path = project.dosPathOf(file) ?? '';
    list.push({ bytes: project.read(file), cmdline: args.join(' '), path, cwd: path.slice(0, path.lastIndexOf('\\') + 1) });
  }
  return { list };
}

/**
 * A batch file (the main file, or one on a disk): assembles the source files it and the project's other batch files name.
 * Returns { load (for machine.load), assembled: Map of file -> assembly }, or { error, file, line } if one that it names
 * itself has errors (those of the others only matter once they're called).
 */
function batchFile(r, where, args) {
  if (!where.path) return { error: `DOS can't see “${baseOf(r.main)}” (its name or a folder isn't 8.3): rename it` };
  const base = (w) => w.slice(Math.max(w.lastIndexOf('\\'), w.lastIndexOf(':')) + 1);
  const words = (text) => (text ?? '').toUpperCase().split(/[\s,;=()<>|@"]+/).map(base);
  const own = new Set(words(new TextDecoder().decode(r.bytes))), all = new Set(own);
  for (const f of project.allFiles()) if (BATCH_RE.test(f) && f !== r.main) for (const w of words(project.readText(f))) all.add(w);
  const sources = [], assembled = new Map();
  for (const f of project.allFiles()) {
    const name = baseOf(f).toUpperCase(), path = SOURCE_RE.test(f) && all.has(name) ? project.dosPathOf(f) : null;
    if (!path) continue;
    const a = assembleFile(f), e = a.errors[0];
    const error = !a.ok ? `${e.file || f}, line ${e.line}: ${e.msg}`
      : a.format !== 'mz' && a.org !== 0x100 ? `${f} must be a .COM (org 100h) or an .EXE program` : null;
    if (error && own.has(name)) return { error, file: e?.file || f, line: e?.line ?? 1 };
    if (!error) assembled.set(f, a);
    sources.push({ path, key: f, bytes: error ? null : a.bytes, exe: a.format === 'mz', error });
  }
  return { load: { path: where.path, args, sources }, assembled };
}

/** pasm.json "memory": { "xms": KB, "ems": KB } (0 = no driver); missing ones keep the default. */
function extMemory() {
  const m = project.config.memory, out = {};
  if (m && typeof m === 'object') for (const k of ['xms', 'ems']) if (Number.isFinite(+m[k]) && m[k] !== '') out[k] = +m[k];
  return out;
}

let runHint = ''; // why the loaded program may fail (hiddenFromDos), shown while it runs and when it ends
const withHint = (msg) => (runHint ? `${msg} · ${runHint}` : msg);
/** The line of the batch file that runs, for the status line: " · START.BAT, line 3". */
const batchLine = () => (machine.batch?.line && !machine.batch.done ? ` · ${machine.batch.file}, line ${machine.batch.line}` : '');
/** The programs collected so far, for the status line: " · 5 programs collected". */
const collectLine = () => (collecting && !collecting.ended ? ` · ${count(collecting.found, 'program')} collected` : '');
const count = (n, what) => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;
const progressLine = () => batchLine() + collectLine();
const readingLine = () => (machine.reading ? ` · reading ${machine.reading}…` : '') + (machine.helpers ? ` · on ${machine.helpers} more cores` : '');
const runningText = () => withHint(`Running${diskRun && result?.main ? ` ${dosKey(result.main)}` : '…'}${progressLine()}${readingLine()}`);

/** Stop running (the worker pauses; the promise resolves once its state has arrived). */
function stopRun() {
  const was = running;
  setRunning(false); cancelRaf(); rafId = 0;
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
  machine.autoSpeed = v === 'max';
  machine.ipf = v === 'slowmo' ? 20000 : v === 'max' ? 300000 : +v;
  showMaxSpeed();
}
/** Max: the speed list says what this device runs now (millions of instructions per second). */
function showMaxSpeed() {
  const live = $('speed').value === 'max' && running && machine.liveIpf ? ` (${Math.round(machine.liveIpf * 70 / 1e6)} M/s)` : '';
  for (const sel of [$('speed'), screenWin && !screenWin.closed && screenWin.document.getElementById('sw-speed')]) {
    const o = sel && [...sel.options].find((x) => x.value === 'max');
    if (o && o.textContent !== 'Max' + live) o.textContent = 'Max' + live;
  }
}
$('speed').value = store.get('speed', '20000');
if (!$('speed').value) $('speed').value = '20000';

// While running, the display follows the worker's snapshots: draw the newest one once per display frame, and ask
// for the next (so the pictures come at the display's pace, not the worker's clock).
let drawnVersion = -1, waitShown = false, progressShown = '';
function renderLoop() {
  if (!running) return;
  machine.requestFrame?.();
  if (machine.version !== drawnVersion) { drawnVersion = machine.version; render(); if ($('speed').value === 'max') showMaxSpeed(); }
  const now = performance.now();
  if (now - lastDbg > 250) { updateDebug(); lastDbg = now; }
  if (machine.cpu.waiting !== waitShown || progressLine() + readingLine() !== progressShown) {
    waitShown = machine.cpu.waiting; progressShown = progressLine() + readingLine();
    status(waitShown ? `Waiting for a key…${matchMedia('(pointer: coarse)').matches ? '' : ' (click the screen first)'}${progressShown}` : runningText());
  }
  rafId = raf(renderLoop);
}
function startRenderLoop() { cancelRaf(); waitShown = false; progressShown = ''; rafId = raf(renderLoop); }
machine.onStop = (res) => { if (running) handleStop(res); };

/**
 * For a program that ended: the file it looked for and didn't find, if it ended with an error code (#186). A .cfg file
 * that is in a folder of the device can't be found, because the browser doesn't even list it (#242): when a program ends
 * soon after it missed one there, say so, whatever its exit code (some only print "run setup first").
 */
const SOON = 5 * 18.2; // BIOS ticks
function missingHint() {
  const { missing, exitCode, ticks } = machine;
  if (!missing) return '';
  const { path, cwd, at } = missing;
  const real = [...diskLetters.values()].includes(path[0]) || (project?.kind === 'folder' && driveRoots[path[0]] !== undefined);
  const hidden = real && path.endsWith('.CFG') && ticks - at < SOON;
  if (!exitCode && !hidden) return '';
  return ` · it looked for ${path}, which isn't there (it ran in ${cwd}).${hidden ? ' If it is in the folder: the browser hides .cfg files; upload it in the explorer.' : ''}`;
}

function handleStop(res) {
  setRunning(false);
  midi.panic();
  render(); updateDebug(true, true);
  const cpu = machine.cpu;
  switch (res) {
    case 'breakpoint': status(`Paused at ${hex4(cpu.s[CS])}:${hex4(cpu.ip)}${batchLine()}`); break;
    case 'until': status('Stepped over'); break;
    case 'exit': status(withHint((machine.stopReason || 'Program ended') + missingHint()), 'ok'); break;
    case 'halt': status(withHint('CPU halted (HLT)'), 'ok'); break;
    case 'error': status(withHint(cpu.error || 'CPU error'), 'err'); break;
    default: status(res);
  }
  if (res === 'exit' || res === 'halt' || res === 'error') finishCollecting();
}

async function go() {
  machine.enableAudio();
  if (!loaded && !(await start())) return;
  if (machine.exited || machine.cpu.error) { if (!(await start())) return; }
  setRunning(true);
  status(runningText());
  canvas.focus({ preventScroll: true });
  machine.go();
  startRenderLoop();
}

async function runFresh() {
  machine.enableAudio(); // (first: still in the click)
  if (pendingResume && (await resumeState())) return;
  await stopRun();
  loaded = false;
  if (diskRun) { diskRun = null; explorer.render(); } // Run is the main file, Restart the program that ran
  if (!(await start())) return;
  showTab('run');
  await go();
}
$('btn-run').addEventListener('click', runFresh);
$('btn-reset').addEventListener('click', async () => {
  pendingResume = null;
  await stopRun(); loaded = false;
  if (await start()) { render(); updateDebug(true, true); status(result.batch ? `Reset — ready to run ${baseOf(result.main)}` : 'Reset — ready at ' + hex4(machine.cpu.s[CS]) + ':' + hex4(machine.cpu.ip)); }
});
$('btn-pause').addEventListener('click', async () => {
  if (running) { await stopRun(); render(); status('Paused'); updateDebug(true, true); } else runOrContinue();
});
/** Continue a paused program; start it over (assembled fresh) when there is none, it ended, or its code changed. */
function runOrContinue() {
  if (!paused()) return runFresh();
  clearTimeout(asmTimer);
  commitEditor();
  const r = doAssemble(false);
  const same = r.ok && r.org === loadedOrg && r.bytes.length === loadedBytes.length && r.bytes.every((b, i) => b === loadedBytes[i]);
  return same ? go() : runFresh();
}
$('speed').addEventListener('change', () => { store.set('speed', $('speed').value); applySpeed(); });

// sound (PC speaker): the audio output starts with the first run or step (browsers require a user gesture)
function applySound(on) {
  machine.muted = !on;
  const b = $('btn-sound');
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  iconLabel(b, on ? 'sound' : 'mute', 'Sound');
  const sws = screenWin && !screenWin.closed && screenWin.document.getElementById('sw-sound');
  if (sws) iconLabel(sws, on ? 'sound' : 'mute', 'Sound');
  $('run-sound').setAttribute('aria-pressed', on ? 'true' : 'false');
  iconLabel($('run-sound'), on ? 'sound' : 'mute', 'Sound');
  $('large-sound').setAttribute('aria-pressed', on ? 'true' : 'false');
  iconLabel($('large-sound'), on ? 'sound' : 'mute', 'Sound');
}
applySound(store.get('sound', 'on') !== 'off');
// (a tap or key while a program runs brings the sound back after the browser stopped it)
for (const type of ['pointerup', 'touchend', 'keydown']) document.addEventListener(type, () => machine.wakeAudio(), { capture: true, passive: true });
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
  fill($('midiout'), [['synth', 'Built-in synth (OPL2)'], ['off', 'Off']], midi.outputs(), store.get('midiout', 'synth'));
  fill($('midiin'), [['', 'None']], midi.inputs(), store.get('midiin', ''));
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
// the JIT (compiled hot code): on unless turned off on this device
$('set-jit').checked = store.get('jit', 'on') !== 'off';
machine.jit = $('set-jit').checked;
$('set-jit').addEventListener('change', () => { store.set('jit', $('set-jit').checked ? 'on' : 'off'); machine.jit = $('set-jit').checked; });
// an experiment (#227): only on the DEV site and in local copies, off unless turned on
$('set-multicore-row').hidden = VERSION.channel === 'release';
$('set-multicore').checked = VERSION.channel !== 'release' && store.get('multicore', 'off') === 'on';
machine.multicore = $('set-multicore').checked;
$('set-multicore').addEventListener('change', () => { store.set('multicore', $('set-multicore').checked ? 'on' : 'off'); machine.multicore = $('set-multicore').checked; });

$('run-sound').addEventListener('click', () => $('btn-sound').click());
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
  const cur = stmtAt(cpu.s[CS], cpu.ip);
  let len = cur?.bytes.length;
  if (!cur) {
    // no source here: the disassembler says whether the instruction calls something (call, int, loop, rep …)
    const v = codeView();
    const d = disasmMem(machine.mem, cpu.s[CS], cpu.ip, 1, v)[0];
    const calls = /^(?:(?:lock|[c-gs]s) )*(?:call|int|into|loop\w*)\b/.test(d.text) || /^rep/.test(d.text);
    if (!calls) return finishStep(await machine.stepOne());
    len = d.len;
  }
  const res = await machine.stepOver(((cpu.ip + len) & codeView().mask) >>> 0);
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
  else if (res === 'wait') status(machine.reading ? `Still reading ${machine.reading} (step again)` : 'Waiting for a key (press one, then step again)');
  else handleStop(res);
}
$('btn-step').addEventListener('click', stepInto);
$('btn-over').addEventListener('click', stepOver);

/* ------------------------------------------------------------------ saved states */

/** Is the program as it is now (assembled, or the executable) the one a saved state ran? */
async function sameProgram(rec) {
  const p = rec.program, before = diskRun;
  diskRun = p.disk ?? null;
  if (!p.disk || ((await disksFor(rec)) && (await readDiskProgram(p.disk.id, p.disk.path)))) { if (same(doAssemble(false), p)) return true; }
  diskRun = before;
  doAssemble(false);
  return false;
}
function same(r, p) {
  return !!r.ok && r.main === p.main && r.org === p.org && (r.format || null) === (p.format || null) && r.bytes.length === p.bytes.length && r.bytes.every((b, i) => b === p.bytes[i]);
}
/** Saves the machine into `slot` of the project (it keeps running if it ran). Returns true if it saved. */
let saving = null; // the save in progress (one at a time)
async function saveState(slot) {
  if (!project || !loaded || machine.exited || machine.cpu.error) return false;
  await saving;
  const proj = project.id, program = { main: loadedMain, org: loadedOrg, format: loadedFormat, bytes: loadedBytes, disk: diskRun,
    autoexec: autoexecProgs.map(({ file, base }) => ({ file, base })), batch: [...batchSources.keys()] };
  const job = (async () => {
    // the worker copies the machine between two time slices (a running program goes on); compressed here
    const state = await machine.saveState();
    const thumb = thumbnail(display.frame);
    state.mem = await gzip(state.mem);
    await putState({ project: proj, slot, savedAt: Date.now(), thumb, program, state });
  })();
  saving = job.catch(() => {});
  try { await job; } catch (e) { status(`Could not save the state: ${e.message}`, 'err'); return false; }
  return true;
}
/** Puts a saved state into the machine, paused. */
async function loadState(rec) {
  await stopRun();
  finishCollecting();
  try { await machine.loadState({ ...rec.state, mem: await gunzip(rec.state.mem) }); } catch (e) { status(e.message, 'err'); return false; }
  loaded = true;
  loadedBytes = rec.program.bytes; loadedOrg = rec.program.org; loadedMain = rec.program.main; loadedFormat = rec.program.format || null;
  autoexecProgs = (rec.program.autoexec || []).flatMap(({ file, base }) => { const r = project.files.has(file) && assembleFile(file); return r?.ok ? [{ file, r, base }] : []; });
  batchSources = new Map((rec.program.batch || []).flatMap((file) => { const r = project.files.has(file) && assembleFile(file); return r?.ok ? [[file, r]] : []; }));
  knownStarts.clear();
  knownStarts.add(linOf(machine.cpu.s[CS], machine.cpu.ip));
  applySpeed(); applyBreakpoints();
  prevRegs = null; textRenderer.state = '';
  updateRunButton(); render(); updateDebug(true, true);
  return true;
}
const when = (t) => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** The disks a saved state needs (open files, its own changes): there, at the same letter, and allowed? Asks for the permission. */
async function disksFor(rec) {
  await disksReady;
  const own = rec.program.disk?.id, need = Object.entries(rec.state.disks ?? {});
  if (own && !need.some(([, id]) => id === own)) need.push([null, own]);
  for (const [letter, id] of need) {
    const disk = project?.meta.disks?.find((d) => d.id === id);
    if (!disk || (letter && diskLetters.get(disk) !== letter)) return false;
    if (!lockedDisks.includes(disk)) continue;
    if (!(await askFor(disk))) return false;
    await syncDisks();
  }
  return true;
}
/** Run after opening a project: continue where it was left, if the program is still the same. Returns true if it did. */
async function resumeState() {
  const proj = project.id;
  pendingResume = null;
  const rec = await getState(proj, 'resume').catch(() => null);
  if (!rec || project?.id !== proj) return false;
  if (!(await sameProgram(rec)) || !(await disksFor(rec))) { deleteState(proj, 'resume').catch(() => {}); return false; }
  showTab('run');
  if (!(await loadState(rec))) { deleteState(proj, 'resume').catch(() => {}); return false; }
  await go();
  status(`Continued where you left off (${when(rec.savedAt)}) · Restart starts the program over`);
  return true;
}
/** Leaving the project or the app: remember the running or paused program (a program that ended: forget it). */
async function saveResume() {
  if (!project) return;
  if (loaded && (machine.exited || machine.cpu.error)) { await deleteState(project.id, 'resume').catch(() => {}); return; }
  if (loaded && machine.cpu.icount > 0) await saveState('resume');
}
// when: leaving the page or app (a phone switching apps), closing the project, and every 30 s while it runs (closing a
// desktop tab leaves no time to save)
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveResume(); });
setInterval(() => { if (running) saveResume(); }, 30000);

async function openStates() {
  await renderStates();
  if (!$('states').open) $('states').showModal();
}
async function renderStates() {
  const list = $('states-list');
  const have = new Map(project ? (await listStates(project.id).catch(() => [])).map((s) => [s.slot, s]) : []);
  const canSave = !!project && loaded && !machine.exited && !machine.cpu.error;
  list.textContent = '';
  const slots = [...(have.has('resume') ? ['resume'] : []), ...SLOTS];
  for (const slot of slots) {
    const s = have.get(slot);
    const li = document.createElement('li'); li.dataset.slot = slot;
    const img = document.createElement('img'); img.className = 'thumb'; img.alt = '';
    if (s?.thumb) img.src = s.thumb; else img.classList.add('empty');
    const what = document.createElement('div'); what.className = 'what';
    const b = document.createElement('b'); b.textContent = slot === 'resume' ? 'Where you left off' : `Slot ${slot}`;
    const sub = document.createElement('span'); sub.textContent = s ? `${when(s.savedAt)} · ${baseOf(s.program.main)}` : 'Empty';
    what.append(b, sub);
    const acts = document.createElement('div'); acts.className = 'acts';
    const btn = (label, act, disabled = false) => { const x = document.createElement('button'); x.type = 'button'; x.textContent = label; x.dataset.act = act; x.disabled = disabled; acts.append(x); };
    if (slot !== 'resume') btn(s ? 'Save here (replace)' : 'Save here', 'save', !canSave);
    btn('Load', 'load', !s);
    if (s) btn('Delete', 'delete');
    li.append(img, what, acts);
    list.append(li);
  }
  $('states-hint').textContent = !project ? 'Open a project first.' : canSave ? 'The whole machine: the program, its memory and screen, open files. Kept in this browser.'
    : 'Run the program (or step into it) to save its state. Kept in this browser.';
}
$('states-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b || !project) return;
  const li = b.closest('li'), slot = li.dataset.slot, proj = project.id;
  const note = (text) => { li.querySelector('.note')?.remove(); const n = document.createElement('div'); n.className = 'note'; n.textContent = text; li.append(n); };
  if (b.dataset.act === 'save') {
    b.disabled = true;
    if (await saveState(slot)) { status(`State saved in slot ${slot}`); await renderStates(); } else b.disabled = false;
  } else if (b.dataset.act === 'delete') {
    await deleteState(proj, slot); if (slot === 'resume') pendingResume = null; await renderStates();
  } else if (b.dataset.act === 'load') {
    const rec = await getState(proj, slot);
    if (!rec) { await renderStates(); return; }
    if (!(await disksFor(rec))) { note(`The program used ${Object.keys(rec.state.disks ?? {}).map((l) => `${l}:`).join(', ') || 'a disk'}, which isn’t there now or not allowed. Add or allow the disk in the settings, with the same letter.`); return; }
    if (!(await sameProgram(rec))) { note('The program changed since this state was saved, so it can’t continue it. Undo the changes, or start the program and save a new state.'); return; }
    if (slot === 'resume') pendingResume = null;
    if (await loadState(rec)) {
      $('states').close();
      showTab('run');
      status(`State loaded (${when(rec.savedAt)}) · paused: Continue (F9) runs it`);
    } else note('This state can’t be loaded: it was saved by another version of PocketASM.');
  }
});
$('states-close').addEventListener('click', () => $('states').close());
$('run-states').addEventListener('click', openStates);

/* ------------------------------------------------------------------ screen */

const canvas = $('screen');
// the picture goes through display.js (WebGL: even pixels at any size, scanlines/CRT); `frame` holds it at the mode's size
const display = new Display(canvas);
display.setOptions({ scaling: store.get('scaling', 'sharp'), effect: store.get('effect', 'none') });
// display frames come from the window the screen is in (the screen window keeps drawing while the main one is minimised)
let rafWin = window;
function raf(fn) { rafWin = screenWin && !screenWin.closed ? screenWin : window; return rafWin.requestAnimationFrame(fn); }
function cancelRaf() { try { rafWin.cancelAnimationFrame(rafId); } catch { /* that window is gone */ } }
let img13 = null, imgText = null;
const textRenderer = new TextRenderer();
let curMode = 0;

/**
 * The real pointer hides over the screen while the program shows its mouse cursor, and while the mouse is captured:
 * many programs draw a cursor of their own, and Pointer Lock (which hides it too) isn't always on then.
 */
function updatePointer() {
  const hide = running && !!(machine.mouse?.visible || (captured && machine.mouse?.installed));
  if ((canvas.style.cursor === 'none') !== hide) canvas.style.cursor = hide ? 'none' : '';
}

function render() {
  const video = machine.video;
  const mouseIn = !!machine.mouse?.installed;
  if (mouseIn !== mouseWasInstalled) { mouseWasInstalled = mouseIn; $('pad').classList.toggle('mouse', mouseIn); if (!hintTimer) updateCaptureHint(); } // the hints mention the mouse
  updatePointer();
  if (video.graphics) {
    const { width, height } = machine.size();
    if (curMode !== 0x13 || display.width !== width || display.height !== height) {
      display.setSize(width, height); img13 = display.createImageData(width, height); curMode = 0x13; if (screenWin) applyScale();
    }
    machine.renderMode13(img13);
    const ms = machine.mouse;
    if (ms?.visible && loaded && !machine.exited) drawGraphicsCursor(img13, machine.frame.pixels, width, height, machine.frame.bits > 8 ? null : machine.pal32, ms);
    display.present(img13);
  } else {
    const { width, height } = machine.size(); // 720 or 360 (9-dot cells; 8-dot: 640, 320) by 400
    if (curMode !== 3 || display.width !== width || display.height !== height) {
      display.setSize(width, height); curMode = 3; if (screenWin) applyScale();
      imgText = display.createImageData(width, height); textRenderer.state = '';
    }
    const now = performance.now(), blink = (now >> 9) & 1, blinkOn = !((now >> 10) & 1);
    const m = machine;
    const ms = m.mouse, cols = video.cols || 80;
    const mouse = ms?.visible && loaded && !m.exited ? { i: (ms.y >> 3) * cols + Math.floor(ms.x / (640 / cols)), and: ms.textScreen, xor: ms.textCursor } : null;
    if (textRenderer.render(imgText, { mem: m.mem, pal: m.pal, fontRam: m.fontRam, rows: m.textRows, charHeight: m.charHeight,
      charMapSel: m.charMapSel, cursorX: m.cursorX, cursorY: m.cursorY, cursorOn: blink, blinkOn, cursorShape: m.cursorShape, fontVersion: m.fontVersion,
      paletteVersion: m.paletteVersion, video, mouse })) display.present(imgText);
  }
  const out = CONSOLE;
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
  // (closest?.: the target may be an element of the screen window, a different document)
  if (e.target.closest?.('input, textarea, select')) return;
  if (e.target.closest?.('button') && e.code === 'Space') return;
  if (DEBUG_KEYS.has(e.key)) return;
  if (!(running || (loaded && !machine.exited))) return;
  if (document.querySelector('.panel.active')?.dataset.panel !== 'run' && !wide()) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (down) hardwareKey(e);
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
function onKeyDown(e) {
  // F1: help (context-sensitive in the editor); a running program gets F1 while the screen has the focus
  if (e.key === 'F1' && !(running && canvas.ownerDocument.activeElement === canvas)) {
    e.preventDefault();
    const inEditor = document.activeElement === editor.ta;
    const lines = editor.value.split('\n'), n = editor.cursorLine();
    openHelp(inEditor ? helpTopic(lines[n - 1] || '', lines.slice(Math.max(0, n - 16), n - 1), MNEMONICS) : { page: 'index.md' });
    return;
  }
  if (e.key === 'F2' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); resetProgram(); return; }
  const action = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && DEBUG_KEYS.get(e.key);
  if (action) { e.preventDefault(); action(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyF') editor.foldAll(false); // (the browser's search finds only what is in the text field)
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runFresh(); return; }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyB') { e.preventDefault(); build(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyS') { e.preventDefault(); saveNow(); return; }
  guestKey(e, true);
}
const onKeyUp = (e) => guestKey(e, false);
document.addEventListener('keydown', onKeyDown);
document.addEventListener('keyup', onKeyUp);
let captureClick = false; // this mouse click only captures: its button doesn't reach the program (it would skip an intro)
canvas.addEventListener('pointerdown', (e) => {
  if (typing()) return; // (the keyboard stays open, and what is typed goes to the program already)
  canvas.focus();
  captureClick = running && !captured && e.pointerType === 'mouse';
  if (running) setCapture(true);
});

/*
 * Input capture: while it's on, every key goes to the program (Ctrl, Alt, Esc, Tab, F1-F12 too); Ctrl+Alt releases it,
 * and so do a click outside the screen, leaving the window and pausing. In full screen, Keyboard Lock (Chromium) lets
 * Esc and the browser's shortcuts through as well; holding Esc leaves full screen.
 */
const screenDoc = () => canvas.ownerDocument;
const isFullscreen = () => { const el = fullscreenEl(screenDoc()); return !!el && (el === SCREENWRAP || el === LARGE); };
function setCapture(on) {
  on = !!on && running;
  if (captured === on) return;
  captured = on;
  const nav = screenDoc().defaultView.navigator;
  if (on) { if (isFullscreen()) nav.keyboard?.lock?.().catch(() => {}); }
  else {
    for (const code of ['ControlLeft', 'AltLeft']) machine.key(code, '', false); // nothing stays held in the program
    nav.keyboard?.unlock?.();
    if (screenDoc().pointerLockElement === canvas) screenDoc().exitPointerLock();
  }
  SCREENWRAP.classList.toggle('captured', on);
  updatePointer();
  const b = screenWin && !screenWin.closed && screenWin.document.getElementById('sw-capture');
  if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  updateCaptureHint(on && !isFullscreen() ? 'captured' : null);
}
/** The hint on the screen: `flash` = 'captured' / 'esc' shows that one for 3 s; otherwise the lasting one (if any). */
function updateCaptureHint(flash = null) {
  const el = SCREENWRAP.querySelector('.capturehint'), d = screenDoc();
  const texts = {
    captured: machine.mouse?.installed ? 'The keyboard and the mouse go to the program · Ctrl+Alt releases them' : 'The keyboard goes to the program · Ctrl+Alt releases it',
    esc: 'Esc went to the program · hold Esc to leave full screen · Ctrl+Alt releases',
    click: machine.mouse?.installed ? 'Click to send the keyboard and the mouse to the program' : 'Click to send the keyboard to the program',
  };
  clearTimeout(hintTimer);
  let kind = flash;
  if (!kind && running && !captured && !isFullscreen() && d.defaultView.matchMedia('(any-pointer: fine)').matches) kind = 'click';
  el.hidden = !kind;
  if (kind) { el.textContent = texts[kind]; el.dataset.kind = kind; }
  hintTimer = flash ? setTimeout(() => { hintTimer = 0; updateCaptureHint(); }, 3000) : 0;
  const sw = screenWin && !screenWin.closed && screenWin.document.getElementById('sw-hint');
  const what = machine.mouse?.installed ? 'the keyboard and the mouse' : 'the keyboard';
  if (sw) sw.textContent = captured ? `Ctrl+Alt releases ${what}` : running ? `Click the screen to capture ${what}` : '';
}
function capturedKey(e, down) {
  e.preventDefault();
  e.stopImmediatePropagation();
  // Ctrl+Alt: release (AltGr reports itself as AltGraph, so it doesn't count)
  if (down && ((e.key === 'Control' && e.altKey) || (e.key === 'Alt' && e.ctrlKey))) { setCapture(false); return; }
  if (down && e.key === 'Escape' && isFullscreen()) updateCaptureHint('esc');
  if (down) hardwareKey(e);
  machine.key(e.code, e.key, down);
}
/** Capture also works in the screen window: its keys, clicks and focus. */
function watchCapture(w) {
  w.addEventListener('keydown', (e) => { if (captured) capturedKey(e, true); }, true);
  w.addEventListener('keyup', (e) => { if (captured) capturedKey(e, false); }, true);
  w.addEventListener('pointerdown', (e) => { if (captured && e.target !== canvas && !e.target.closest?.('[data-capture-toggle]')) setCapture(false); }, true);
  w.addEventListener('blur', () => setCapture(false));
  w.document.addEventListener('visibilitychange', () => { if (w.document.hidden) setCapture(false); });
  w.document.addEventListener('fullscreenchange', () => {
    if (isFullscreen() && running) { setCapture(true); screenDoc().defaultView.navigator.keyboard?.lock?.().catch(() => {}); }
    else screenDoc().defaultView.navigator.keyboard?.unlock?.();
    updateCaptureHint();
  });
}
watchCapture(window);

/*
 * The mouse (INT 33h): the pointer over the screen moves it (absolute), or with Pointer Lock (while captured, once the
 * program has installed the driver) its movement does. Moves are sent to the machine once per display frame.
 *
 * Touch, 'trackpad' (the default): like a laptop's touchpad. A finger anywhere on the screen moves the cursor by its
 * movement (faster moves go further); a tap is a left click, a two-finger tap a right click; tap, then touch again
 * and move: a drag with the left button held. Touch, 'direct': the finger is the cursor and holds the left button;
 * a second finger makes it the right button.
 */
const TAP_MS = 250, TAP_MOVE = 10, CLICK_HOLD = 80, DRAG_GAP = 300; // a tap: shorter than TAP_MS, moved < TAP_MOVE px
let touchMode = 'trackpad';
// also a key among the on-screen keys, while the program uses the mouse (#194)
const mouseKey = padButton('', 'mousemode');
function setTouchMode(mode) {
  touchMode = mode === 'direct' ? 'direct' : 'trackpad';
  mouseKey.textContent = `Mouse: ${touchMode === 'direct' ? 'Direct' : 'Touchpad'}`;
  mouseKey.title = touchMode === 'direct' ? 'The finger is the cursor. Tap for Touchpad' : 'The finger moves the cursor, as on a laptop. Tap for Direct';
  $('set-touch').value = touchMode;
}
setTouchMode(store.get('touchmouse', 'trackpad'));
mouseKey.addEventListener('click', () => { setTouchMode(touchMode === 'direct' ? 'trackpad' : 'direct'); store.set('touchmouse', touchMode); });
const touches = new Map(); // pointerId -> { x, y, x0, y0, t0 }
let touchTimer = 0, mouseHeld = 0;
let gesture = null; // trackpad: { t0, fingers (most at once), moved, drag }
let lastTap = 0, lastTapX = 0, lastTapY = 0;
let pendingTo = null, pendingBy = [0, 0], flushQueued = false;
const pointerLocked = () => screenDoc().pointerLockElement === canvas;
function flushMouse() {
  flushQueued = false;
  if (pendingTo) { machine.mouseTo(pendingTo[0], pendingTo[1]); pendingTo = null; }
  const dx = Math.trunc(pendingBy[0]), dy = Math.trunc(pendingBy[1]);
  if (dx || dy) { machine.mouseBy(dx, dy); pendingBy[0] -= dx; pendingBy[1] -= dy; }
}
function queueFlush() { if (!flushQueued) { flushQueued = true; raf(flushMouse); } }
function mouseAt(e) {
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return;
  pendingTo = [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  pendingBy = [0, 0];
  queueFlush();
}
/** Relative movement by dx, dy mickeys (fractions add up). */
function mouseBy(dx, dy) { pendingBy[0] += dx; pendingBy[1] += dy; queueFlush(); }
const mouseLive = () => running;
function setMouseButtons(b) { if (b !== mouseHeld) { flushMouse(); mouseHeld = b; machine.mouseButtons(b); } }
// A tap on a touchpad can press and release at once. A program that looks at the buttons once per video frame would
// miss that, so a real mouse's button stays down for at least MIN_HOLD ms. (Timers of the screen's window: the page
// behind it may be hidden, and its timers slow.)
const MIN_HOLD = 40;
let pressedAt = 0, release = null; // release: one that waits, { win, timer, buttons }
function pointerButtons(b) {
  if (release) { release.win.clearTimeout(release.timer); setMouseButtons(release.buttons); release = null; }
  const wait = mouseHeld & ~b ? MIN_HOLD - (performance.now() - pressedAt) : 0;
  if (wait > 0) {
    const win = screenDoc().defaultView;
    release = { win, buttons: b, timer: win.setTimeout(() => { release = null; setMouseButtons(b); }, wait) };
    return;
  }
  if (b & ~mouseHeld) pressedAt = performance.now();
  setMouseButtons(b);
}
/** A click: pressed, then released after CLICK_HOLD ms (long enough for a program that polls the buttons per frame). */
function mouseClick(b) {
  setMouseButtons(b);
  setTimeout(() => { if (mouseHeld === b) setMouseButtons(0); }, CLICK_HOLD);
}
function lockPointer() {
  if (captured && machine.mouse?.installed && !pointerLocked()) { try { canvas.requestPointerLock()?.catch?.(() => {}); } catch { /* not allowed here */ } }
}
/** Trackpad: finger movement in CSS pixels -> mickeys: the mouse's range across the screen's width, faster = further. */
function trackpadMove(dx, dy) {
  const r = canvas.getBoundingClientRect();
  if (!r.width) return;
  const range = machine.mouse?.width || 640;
  const speed = Math.hypot(dx, dy);
  const gain = (range / r.width) * Math.min(2.5, 1 + Math.max(0, speed - 4) / 12);
  mouseBy(dx * gain, dy * gain);
}
function touchDown(e) {
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: e.timeStamp });
  if (touchMode === 'direct') {
    if (touches.size === 1) {
      mouseAt(e);
      clearTimeout(touchTimer);
      touchTimer = setTimeout(() => { touchTimer = 0; if (touches.size === 1) setMouseButtons(1); }, 60);
    } else { clearTimeout(touchTimer); touchTimer = 0; setMouseButtons(2); }
    return;
  }
  if (touches.size === 1) {
    // touched again right after a tap, near it: a drag (the left button stays down until the finger lifts)
    const drag = e.timeStamp - lastTap < DRAG_GAP && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 40;
    gesture = { t0: e.timeStamp, fingers: 1, moved: false, drag };
    if (drag) setMouseButtons(1);
  } else if (gesture) gesture.fingers = Math.max(gesture.fingers, touches.size);
}
function touchMove(e) {
  const t = touches.get(e.pointerId);
  if (!t) return;
  if (touchMode === 'direct') { mouseAt(e); t.x = e.clientX; t.y = e.clientY; return; }
  const dx = e.clientX - t.x, dy = e.clientY - t.y;
  t.x = e.clientX; t.y = e.clientY;
  if (gesture && Math.hypot(e.clientX - t.x0, e.clientY - t.y0) >= TAP_MOVE) gesture.moved = true;
  // the first finger moves the cursor; a second one only makes the gesture a right click
  if (e.pointerId === touches.keys().next().value) trackpadMove(dx, dy);
}
function touchUp(e) {
  if (!touches.delete(e.pointerId)) return;
  if (touchMode === 'direct') {
    if (touches.size) return;
    if (touchTimer) { clearTimeout(touchTimer); touchTimer = 0; if (mouseLive()) setMouseButtons(1); } // a quick tap: press, then release
    if (mouseLive()) setTimeout(() => setMouseButtons(0), mouseHeld === 1 ? CLICK_HOLD : 0);
    else mouseHeld = 0;
    return;
  }
  if (touches.size || !gesture) return;
  const g = gesture; gesture = null;
  if (g.drag) { setMouseButtons(0); return; }
  const tap = !g.moved && e.timeStamp - g.t0 < TAP_MS;
  if (!tap || !mouseLive()) return;
  if (g.fingers >= 2) { mouseClick(2); return; }
  mouseClick(1);
  lastTap = e.timeStamp; lastTapX = e.clientX; lastTapY = e.clientY;
}
canvas.addEventListener('pointermove', (e) => {
  if (!mouseLive()) return;
  if (e.pointerType === 'touch') { touchMove(e); return; }
  if (pointerLocked()) mouseBy(e.movementX, e.movementY);
  else mouseAt(e);
});
canvas.addEventListener('pointerdown', (e) => {
  if (!mouseLive()) return;
  if (e.pointerType === 'touch') { touchDown(e); return; }
  lockPointer();
  if (!pointerLocked()) mouseAt(e);
  if (!captureClick) pointerButtons(e.buttons & 7);
});
const pointerUp = (e) => {
  if (e.pointerType === 'touch') {
    if (!mouseLive()) { touches.delete(e.pointerId); gesture = null; mouseHeld = 0; return; }
    touchUp(e);
    return;
  }
  if (mouseLive()) pointerButtons(e.buttons & 7);
};
canvas.addEventListener('pointerup', pointerUp);
canvas.addEventListener('pointercancel', pointerUp);
canvas.addEventListener('contextmenu', (e) => { if (running || loaded) e.preventDefault(); }); // the right button is the program's


// on-screen keys for touch devices
let padKeys = 0; // how many were pressed (without Shift, Ctrl and Alt)
const PAD_NAMES = { ArrowLeft: 'Left arrow', ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', ArrowRight: 'Right arrow' };
const PAD = [['arrowLeft', 'ArrowLeft', 'ArrowLeft'], ['arrowUp', 'ArrowUp', 'ArrowUp'], ['arrowDown', 'ArrowDown', 'ArrowDown'], ['arrowRight', 'ArrowRight', 'ArrowRight'],
  ['Space', 'Space', ' '], ['Enter', 'Enter', 'Enter'], ['Esc', 'Escape', 'Escape'], ['Y', 'KeyY', 'y'], ['N', 'KeyN', 'n'],
  // held like the others while touched: many games read them as buttons (INT 16h AH=02h)
  ['Shift', 'ShiftLeft', ''], ['Ctrl', 'ControlLeft', ''], ['Alt', 'AltLeft', ''], ['R Shift', 'ShiftRight', '']];
// the second page (F1…): the same Shift, Ctrl, Alt and Esc, and the keys that a device's keyboard doesn't have
const PAD_F = [...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`, `F${i + 1}`]),
  ['Tab', 'Tab', 'Tab'], ['Esc', 'Escape', 'Escape'], ['Shift', 'ShiftLeft', ''], ['Ctrl', 'ControlLeft', ''], ['Alt', 'AltLeft', '']];
const HOLD_KEYS = { ShiftLeft: 'Shift', ControlLeft: 'Ctrl', AltLeft: 'Alt', ShiftRight: 'R Shift' };
const held = new Map(); // Shift, Ctrl, Alt from the on-screen keys: code -> 'touch' (a finger is on it) or 'tap' (down until the next key)
const shiftHeld = () => held.has('ShiftLeft') || held.has('ShiftRight');
function setHeld(code, how) {
  if (how) held.set(code, how); else held.delete(code);
  for (const b of $('pad').querySelectorAll(`[data-code=${code}]`)) b.classList.toggle('held', held.get(code) === 'tap');
  const waiting = Object.keys(HOLD_KEYS).filter((c) => held.get(c) === 'tap').map((c) => HOLD_KEYS[c]);
  $('run-held').textContent = waiting.length ? `${waiting.join(' + ')} + next key…` : '';
  $('run-held').hidden = !waiting.length;
}
/** The next key was pressed (or the program stopped): tapped Shift, Ctrl and Alt are released. */
function releaseHeld() {
  for (const [code, how] of [...held]) if (how === 'tap') { machine.key(code, '', false); setHeld(code, null); }
}
function padButton(label, page) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = page;
  if (label) b.textContent = label;
  $('pad').append(b);
  return b;
}
function padPage(f) {
  const h = $('pad').offsetHeight;
  $('pad').classList.toggle('fkeys', f);
  $('pad').style.minHeight = f ? h + 'px' : ''; // (what is below doesn't move)
}
for (const [page, keys] of [['p1', PAD], ['p2', PAD_F]]) {
  for (const [label, code, key] of keys) {
    const b = padButton(PAD_NAMES[code] ? '' : label, page);
    if (PAD_NAMES[code]) iconLabel(b, label, PAD_NAMES[code]);
    b.dataset.code = code;
    let pressed = false, since = 0, wasTapped = false, others = 0;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (pressed) return;
      pressed = true; since = e.timeStamp;
      if (HOLD_KEYS[code]) {
        wasTapped = held.get(code) === 'tap'; others = padKeys;
        if (wasTapped) machine.key(code, '', false); // (pressed anew: a game that takes it as a button sees each tap)
        setHeld(code, 'touch');
        machine.key(code, '', true);
      } else { padKeys++; machine.key(code, shiftHeld() ? key.length === 1 ? key.toUpperCase() : key : key, true); }
    });
    const up = (e) => {
      e.preventDefault();
      if (!pressed) return;
      pressed = false;
      // a short tap on Shift, Ctrl or Alt keeps it down until the next key; a second tap releases it
      if (HOLD_KEYS[code] && running && e.type === 'pointerup' && !wasTapped && padKeys === others && e.timeStamp - since < TAP_MS) { setHeld(code, 'tap'); return; }
      machine.key(code, key, false);
      if (HOLD_KEYS[code]) setHeld(code, null); else releaseHeld();
    };
    for (const t of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(t, up);
  }
  padButton(page === 'p1' ? 'F1…' : 'Back', page).addEventListener('click', () => padPage(page === 'p1'));
}

/*
 * Phones and tablets: the device's keyboard (#162). It opens for a text field only, so the button focuses a hidden one, and what
 * is typed there goes to the program. While it's open, the run screen takes the height that it leaves (visualViewport), and the
 * on-screen keys hide. The phone layout has the button above the picture, the desktop layout (a tablet held sideways, #244)
 * among the on-screen keys; there the whole page gets that height, as for the editor (placeEditing()).
 */
const typingField = $('typing');
const typist = new Typist({ send: (code, key, down) => machine.key(code, key, down), shiftHeld, onKey: releaseHeld });
let typed = '', tallest = 0; // the field's text so far; the page's height without the keyboard
const typing = () => document.body.classList.contains('typing');
function resetField() { typingField.value = typed = FILLER; typingField.setSelectionRange(typed.length, typed.length); }
function setTyping(on) {
  if (on === typing()) return;
  document.body.classList.toggle('typing', on);
  $('run-keys').setAttribute('aria-pressed', on ? 'true' : 'false');
  if (on) { setCapture(false); resetField(); tallest = 0; $('panel-run').scrollTop = 0; } else typist.clear();
  placeTyping();
}
const stopTyping = () => { typingField.blur(); setTyping(false); };
/** Fits the run screen into the height above the keyboard: without the Step bar when it's low, without both bars sideways. */
function placeTyping() {
  const vv = visualViewport, panel = $('panel-run'), cls = document.body.classList;
  if (!typing() || wide()) { cls.remove('typing-low', 'typing-side'); for (const p of ['top', 'height']) panel.style.removeProperty(p); return; }
  // Android's back button closes the keyboard, but the field keeps the focus
  const w = vv.width * vv.scale, h = vv.height * vv.scale;
  if (tallest && placeTyping.width === w && placeTyping.low && h > tallest - 80) { stopTyping(); return; }
  if (placeTyping.width !== w) { tallest = 0; placeTyping.low = false; }
  placeTyping.width = w;
  tallest = Math.max(tallest, h);
  if (h < tallest - 120) placeTyping.low = true;
  panel.style.top = vv.offsetTop + 'px'; panel.style.height = vv.height + 'px';
  cls.toggle('typing-side', w > h * 1.5);
  cls.remove('typing-low');
  cls.toggle('typing-low', !cls.contains('typing-side') && SCREENWRAP.clientHeight < Math.min(SCREENWRAP.clientWidth, 720) * 0.75 - 1);
}
visualViewport.addEventListener('resize', placeTyping);
visualViewport.addEventListener('scroll', placeTyping);
function toggleTyping() {
  if (typing()) stopTyping();
  else if (running) { placeTyping.width = 0; typingField.focus({ preventScroll: true }); } else status('Press Continue first, then type');
}
$('run-keys').addEventListener('click', toggleTyping);
{
  const b = padButton('', 'type'); // (first, and with its name: it was looked for after F1…, and taken for the on-screen keys' button)
  iconLabel(b, 'keyboard', 'Keyboard', true);
  b.addEventListener('click', toggleTyping);
  $('pad').prepend(b);
}
typingField.addEventListener('focus', () => { setTyping(true); placeEditing(); });
typingField.addEventListener('blur', () => { setTyping(false); placeEditing(); });
// (taps on the picture and the buttons keep the keyboard open)
for (const id of ['panel-run', 'screenpane']) $(id).addEventListener('mousedown', (e) => { if (typing() && !e.target.closest('select, #typing')) e.preventDefault(); });
typingField.addEventListener('input', (e) => {
  const now = typingField.value;
  typist.type(typedText(typed, now));
  typed = now;
  if (!e.isComposing) resetField(); // (changing the text would end a composition: Android's keyboards compose each word)
});
typingField.addEventListener('compositionend', resetField);
// keys without a character
const FIELD_KEYS = new Set(['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Escape', 'Tab', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete']);
typingField.addEventListener('keydown', (e) => {
  if (!FIELD_KEYS.has(e.key) || e.isComposing) return;
  e.preventDefault(); e.stopPropagation();
  typist.press(e.code || e.key, e.key);
});

/*
 * Phones and tablets: while the device's keyboard is open for the editor, the page is as high as the space above it (#169), so
 * the cursor's line stays in view. The browsers cover the page with the keyboard and only shrink the visual viewport.
 */
function placeEditing() {
  const vv = visualViewport, body = document.body, h = vv.height;
  const on = (document.activeElement === editor.ta || (wide() && document.activeElement === typingField)) && touchDevice() && document.documentElement.clientHeight - h * vv.scale > 120;
  body.classList.toggle('editing', on);
  body.classList.toggle('editing-low', on && h < 300); // (a phone sideways)
  body.style.height = on ? h + 'px' : '';
  body.style.top = on ? vv.offsetTop + 'px' : '';
  if (on && document.activeElement === editor.ta && placeEditing.height !== h) editor.follow();
  placeEditing.height = on ? h : 0;
}
visualViewport.addEventListener('resize', placeEditing);
visualViewport.addEventListener('scroll', placeEditing);
editor.ta.addEventListener('focus', placeEditing);
editor.ta.addEventListener('blur', placeEditing);

// The on-screen keys, shown or hidden on this device. No browser says whether a keyboard is connected, but the device's own
// one only opens for text fields: a key for the emulated screen comes from a real keyboard, and the on-screen keys hide.
// The button brings them back (a detached keyboard can't be noticed, and some tablet keyboards have no Esc).
function showPad(on) {
  document.body.classList.toggle('nopad', !on);
  $('btn-keys').setAttribute('aria-pressed', on ? 'true' : 'false');
  store.set('screenkeys', on ? '1' : '0');
}
/** A key press for the program (not the volume keys and the like). */
function hardwareKey(e) {
  if (touchDevice() && !document.body.classList.contains('nopad') && (CAPTURE.has(e.code) || e.key.length === 1)) showPad(false);
}
showPad(store.get('screenkeys', '1') !== '0');
$('btn-keys').addEventListener('click', () => { showPad(document.body.classList.contains('nopad')); canvas.focus({ preventScroll: true }); });

// game controllers (Gamepad API): polled once per frame while one is connected; the mapping is the project's
const gamepad = new GamepadInput((code, key, down) => machine.key(code, key, down));
let padCfg = null, padLoop = 0;
function pollPads() {
  padLoop = 0;
  if (project?.config !== padCfg) { padCfg = project?.config; gamepad.setMap(resolveMap(padCfg?.gamepad)); }
  gamepad.poll();
  if (gamepad.connected().length) padLoop = requestAnimationFrame(pollPads);
}
addEventListener('gamepadconnected', (e) => {
  status(`Game controller connected: ${e.gamepad.id}`, 'ok');
  if (!padLoop) padLoop = requestAnimationFrame(pollPads);
  if ($('settings').open) renderGamepad();
});
addEventListener('gamepaddisconnected', () => { gamepad.poll(); if ($('settings').open) renderGamepad(); });

/* ------------------------------------------------------------------ debug view */

const REGN = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const SEGN = ['es', 'cs', 'ss', 'ds', 'fs', 'gs'];
const FLAGS = [['O', OF], ['D', DF], ['I', IF], ['T', TF], ['S', SF], ['Z', ZF], ['A', AF], ['P', PF], ['C', CF]];

// reveal: scroll the editor to the current line. Only done when execution stops, so the code can be scrolled while it runs.
function updateDebug(force = false, reveal = false) {
  const cpu = machine.cpu;
  // the statement that is about to execute (only inside the loaded program)
  const stmt = stmtAt(cpu.s[CS], cpu.ip);
  const file = stmt ? fileOf(stmt) : null, line = stmt ? stmt.line : 0;
  // stopped in another file (an include): show that one
  const onScreen = $('codemain').dataset.pane === 'screen'; // (the Screen tab stays: it shows the source below the picture)
  if (file && file !== activePath && reveal && project?.files.has(file)) { openFile(file); if (onScreen) showScreenPane(); }
  editor.setCurrent(file === activePath ? line : 0, reveal);
  // a program without source (.COM/.EXE/.IMG): the disassembly opens by itself (desktop: a tab of its own). A source
  // program paused elsewhere (the BIOS waiting for a key, …) keeps the editor: View → Disassembly shows it.
  const noSource = !stmt && loaded && !running && !machine.exited;
  if (reveal) showCpu = false; // a new stop: back to the program's code
  if (reveal && noSource && !onScreen && (result?.binary || (result?.batch && machine.batch?.program))) showDisasmPane();
  else if (reveal && wide() && stmt && $('codemain').dataset.pane === 'disasm' && disasmKey === RUN_TAB) showEditorPane();
  if (!running) renderDisasm();

  const visible = wide() ? onScreen || (!$('side').hidden && $('side').dataset.view === 'debug') : document.querySelector('.panel.active')?.dataset.panel === 'run';
  if (!force && !visible) return;
  const cur = [...cpu.r, ...cpu.s, cpu.ip, cpu.fl];
  const parts = [];
  const editable = canEdit(), segRo = !!machine.pm?.active; // (protected mode: a segment register needs a descriptor)
  for (const id of ['regs', 'flags', 'mem']) $(id).classList.toggle('editable', editable);
  const add = (name, val, w, i) => {
    const chg = prevRegs && prevRegs[i] !== val ? ' class="chg"' : '';
    const ro = i >= 8 && i < 14 && segRo ? ' data-ro="1"' : '';
    parts.push(`<span${chg} data-reg="${i}" data-w="${w}"${ro}><b>${name}</b> <i class="rv">${hex(val, w)}</i></span>`);
  };
  REGN.forEach((n, i) => add(n, cpu.r[i], 8, i));
  add('eip', cpu.ip, 8, 14);
  SEGN.forEach((n, i) => add(n, cpu.s[i], 4, 8 + i));
  $('regs').innerHTML = parts.join('');
  $('flags').innerHTML = FLAGS.map(([n, m]) => `<span class="${cpu.fl & m ? 'on' : ''}" data-flag="${m}">${n}${cpu.fl & m ? 1 : 0}</span>`).join('') + `<span>fl ${hex(cpu.fl, 4)}</span>`;
  restoreEditor('reg');
  prevRegs = cur;
  renderPm();
  renderFpu();
  renderSse();

  if (!stmt && loaded && !running && !machine.exited) renderDisasmSrcPane(); else renderSourcePane(file, line);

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
  const ipLin = a.lin !== undefined ? linOf(cpu.s[CS], cpu.ip) : ((cpu.s[CS] << 4) + cpu.ip) & 0xfffff;
  const ipLen = machine.exited ? 0 : stmt ? stmt.bytes.length : 1;
  const isIp = (lin) => lin >= ipLin && lin < ipLin + ipLen;
  const rows = [];
  const per = wide() || innerWidth < 520 ? 8 : 16; // bytes per row: the sidebar and phones have room for 8
  if (a.lin !== undefined) {
    // a linear address (beyond 1 MB, protected mode): the worker reads it through paging and sends it along
    const want = a.lin >>> 0, win = machine.memWin;
    if (machine.memWindow && (!win || win.addr !== want || win.bytes.length < 8 * per) && memWinAsked !== want) {
      memWinAsked = want;
      machine.memWindow(want, 8 * 16).then(() => { memWinAsked = null; updateDebug(true); });
    }
    const ok = win && win.addr === want;
    const digits = want + 8 * per > 0x1000000 ? 8 : 6;
    for (let r = 0; r < 8; r++) {
      const at = (want + r * per) >>> 0;
      let h = '', t = '';
      for (let c = 0; c < per; c++) {
        const k = r * per + c, lin = (at + c) >>> 0;
        if (!ok || k >= win.bytes.length || !win.mapped[k]) { h += '?? '; t += ' '; continue; }
        const b = win.bytes[k], ch = b >= 32 && b < 127 ? esc(String.fromCharCode(b)) : '.';
        const cell = `<span class="mb" data-lin="${lin}" data-linear="1">${hex(b, 2)}</span>`;
        if (isIp(lin)) { h += `<mark>${cell}</mark> `; t += `<mark>${ch}</mark>`; } else { h += cell + ' '; t += ch; }
      }
      rows.push(`${hex(at, digits)} ${h}${t}`);
    }
    $('mem').innerHTML = rows.join('\n');
    restoreEditor('mem');
    return;
  }
  if (machine.memWin && machine.memWindow && memWinAsked !== -1) { memWinAsked = -1; machine.memWindow(null).then(() => { memWinAsked = null; }); }
  for (let r = 0; r < 8; r++) {
    const off = (a.off + r * per) & 0xffff;
    let h = '', t = '';
    for (let c = 0; c < per; c++) {
      const lin = ((a.seg << 4) + ((off + c) & 0xffff)) & 0xfffff;
      const b = machine.mem[lin];
      const ch = b >= 32 && b < 127 ? esc(String.fromCharCode(b)) : '.';
      const cell = `<span class="mb" data-lin="${lin}">${hex(b, 2)}</span>`;
      if (isIp(lin)) { h += `<mark>${cell}</mark> `; t += `<mark>${ch}</mark>`; } else { h += cell + ' '; t += ch; }
    }
    rows.push(`${hex4(off)} ${h}${t}`);
  }
  $('mem').innerHTML = rows.join('\n');
  restoreEditor('mem');
}

/*
 * Editing in the debugger (while paused): a click on a register's value or a memory byte opens a hex field there.
 * Registers: Enter or leaving the field applies, Esc cancels. Memory: two hex digits write the byte and move on to the
 * next one, like a hex editor; arrows move, Enter applies, Esc stops. A click on a flag toggles it.
 */
const canEdit = () => loaded && !running && !machine.exited && typeof machine.edit === 'function';
let editing = null; // { kind: 'reg' | 'mem', id (register number or linear address), linear, text }
function restoreEditor(kind) {
  if (!editing || editing.kind !== kind) return;
  if (!canEdit()) { editing = null; return; }
  const el = kind === 'reg' ? $('regs').querySelector(`[data-reg="${editing.id}"] .rv`) : $('mem').querySelector(`.mb[data-lin="${editing.id}"]`);
  if (el) mountEditor(el); else editing = null;
}
function mountEditor(el) {
  const reg = editing.kind === 'reg';
  const digits = reg ? +el.closest('[data-reg]').dataset.w : 2;
  const inp = document.createElement('input');
  inp.className = 'ed'; inp.spellcheck = false; inp.autocomplete = 'off'; inp.setAttribute('autocapitalize', 'off'); inp.inputMode = 'text';
  inp.maxLength = reg ? digits + 2 : 2; inp.style.width = `${reg ? digits + 1 : 2}ch`;
  inp.value = editing.text ?? el.textContent;
  inp.setAttribute('aria-label', reg ? `New value of ${el.closest('[data-reg]').querySelector('b').textContent}` : `New value of the byte at ${hex(editing.id, 5)}`);
  el.dataset.orig = el.textContent.toLowerCase();
  el.textContent = '';
  el.append(inp);
  inp.focus();
  if (editing.text === undefined) inp.select(); else inp.setSelectionRange(inp.value.length, inp.value.length); // (redrawn while typing: go on)
  const me = editing;
  let done = false;
  const finish = (apply, move = 0) => {
    if (done || editing !== me) return;
    done = true;
    const t = inp.value.trim().replace(/^0x/i, '').replace(/h$/i, '');
    const v = parseInt(t, 16);
    const ok = apply && /^[0-9a-f]+$/i.test(t) && Number.isFinite(v);
    if (reg) {
      editing = null;
      if (ok) machine.edit({ reg: me.id, value: me.id >= 8 && me.id < 14 ? v & 0xffff : v >>> 0 }).then(() => updateDebug(true));
      else updateDebug(true);
      return;
    }
    const cells = [...$('mem').querySelectorAll('.mb')], at = cells.findIndex((c) => +c.dataset.lin === me.id);
    const nextCell = move ? cells[at + move] : null;
    editing = nextCell ? { kind: 'mem', id: +nextCell.dataset.lin, linear: me.linear } : null;
    // right away (typing goes on into the next byte); the machine's answer redraws it the same
    el.textContent = ok ? hex(v & 0xff, 2) : el.dataset.orig.toUpperCase();
    if (nextCell) mountEditor(nextCell);
    if (ok) machine.edit({ poke: { lin: me.id, bytes: [v & 0xff], linear: me.linear } }).then(() => updateDebug(true));
    else if (!nextCell) updateDebug(true);
  };
  inp.addEventListener('input', () => { if (!reg) { me.text = inp.value; if (/^[0-9a-f]{2}$/i.test(inp.value)) finish(true, 1); } else me.text = inp.value; });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    else if (!reg && (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Tab')) {
      e.preventDefault();
      const changed = inp.value.toLowerCase() !== el.dataset.orig;
      finish(changed, e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1);
    }
  });
  // a register applies when the field is left, a byte waits for two digits; a re-render (the field replaced) is neither
  inp.addEventListener('blur', () => setTimeout(() => { if (inp.isConnected) finish(reg); }, 0));
}
$('regs').addEventListener('click', (e) => {
  const r = e.target.closest('[data-reg]');
  if (!r || r.dataset.ro || !canEdit() || e.target.closest('input')) return;
  editing = { kind: 'reg', id: +r.dataset.reg };
  mountEditor(r.querySelector('.rv'));
});
$('flags').addEventListener('click', (e) => {
  const f = e.target.closest('[data-flag]');
  if (!f || !canEdit()) return;
  machine.edit({ fl: machine.cpu.fl ^ +f.dataset.flag }).then(() => updateDebug(true));
});
$('mem').addEventListener('click', (e) => {
  const b = e.target.closest('.mb');
  if (!b || !canEdit() || e.target.closest('input')) return;
  editing = { kind: 'mem', id: +b.dataset.lin, linear: !!b.dataset.linear };
  mountEditor(b);
});

// mini source view in the run panel (for phones, where the editor is on another tab)
const SRC_CONTEXT = 2; // lines above and below the current one
function renderSourcePane(file, line) {
  const pane = $('srcpane');
  if (!line || !file) { pane.hidden = true; return; }
  pane.hidden = false;
  const src = (file === activePath ? editor.value : project?.readText(file) ?? '').split('\n');
  const bps = bpsOf(file);
  const from = Math.max(1, line - SRC_CONTEXT), to = Math.min(src.length, line + SRC_CONTEXT);
  let html = '';
  for (let n = from; n <= to; n++) {
    const cls = (n === line ? ' cur' : '') + (bps.has(n) ? ' bp' : '');
    html += `<div class="sl${cls}"><span class="ln">${n}</span>${highlightLine(src[n - 1]) || ' '}</div>`;
  }
  pane.innerHTML = html;
}

/**
 * Instructions around CS:IP: `before` earlier ones (found by decoding from up to 24 bytes back: the longest chain of valid
 * instructions that ends exactly at IP) and `after` from IP on.
 */
// linear addresses known to start an instruction: the entry point and every place the program stopped at. Decoding
// forward from one of them is reliable; guessing backwards from IP isn't (data or the PSP's zeros decode too).
const knownStarts = new Set();
/** at: { cs, ip } in real mode (else CS:IP with the code segment as the CPU sees it). */
function disasmWindow(before, after, at = null) {
  const mem = machine.mem;
  const cs = at ? at.cs : machine.cpu.s[CS], ip = at ? at.ip : machine.cpu.ip;
  const v = at ? { base: cs << 4, bits: 16, mask: 0xffff } : codeView();
  const m = v.mask, dm = (p, n = 1) => disasmMem(mem, cs, p, n, v);
  knownStarts.add(linOf(cs, ip));
  let best = [];
  for (let back = 256; back >= 1 && best.length < before; back--) {
    const from = ((ip - back) & m) >>> 0;
    if (!knownStarts.has(linOf(cs, from))) continue;
    const chain = [];
    let p = from, used = 0;
    while (used < back) { const d = dm(p)[0]; chain.push(d); used += d.len; p = ((p + d.len) & m) >>> 0; }
    if (used === back) best = chain;
  }
  if (!best.length) for (let back = 24; back >= 1; back--) { // no known start: the longest chain of valid instructions
    const chain = [];
    let p = ((ip - back) & m) >>> 0, used = 0;
    while (used < back) { const d = dm(p)[0]; if (d.bad) break; chain.push(d); used += d.len; p = ((p + d.len) & m) >>> 0; }
    if (used === back && chain.length > best.length) best = chain;
  }
  return [...best.slice(-before), ...dm(ip, after + 1)];
}
const hexBytes = (bs) => bs.map((v) => hex(v, 2)).join('');

/**
 * Where the CPU is when it stopped outside the program (real mode only): { what, at, ret, call }. `what` names the
 * place ("the BIOS (INT 16h, waiting for a key)"), `at` is CS:IP, `ret` the place in the program it returns to and
 * `call` the instruction that called it (an INT or a far CALL; null for a hardware interrupt). null inside the program.
 */
function outsideProgram() {
  const cpu = machine.cpu, mem = machine.mem;
  if (machine.pm?.active || !loaded || machine.exited) return null;
  const cs = cpu.s[CS], ip = cpu.ip, lin = ((cs << 4) + ip) & 0xfffff, lo = machine.loadSeg << 4;
  if (lin >= lo && lin < 0xa0000) return null;
  let what = 'DOS memory (DOS or a resident program)';
  if (lin < 0x500) what = 'the interrupt table';
  else if (lin >= 0xf0000) {
    if (cs === 0xf000 && ip >= 0xff00) {
      const n = ip & 0xff;
      what = n === 0x21 ? 'DOS (INT 21h)' : `the BIOS (INT ${hex(n, 2)}h${n === 0x16 && cpu.waiting ? ', waiting for a key' : ''})`;
    } else what = cs === 0xf000 && ip >= 0xe000 && ip < 0xe100 ? 'the BIOS timer interrupt (IRQ 0)' : 'the BIOS';
  } else if (lin >= 0xc0000) what = 'the video BIOS';
  else if (lin >= 0xa0000) what = 'video memory';
  // the way back: the first far return address on the stack that points into the program
  const ss = cpu.s[SS] << 4, sp = cpu.r[4] & 0xffff;
  const w = (k) => { const a = ss + ((sp + k * 2) & 0xffff); return mem[a] | (mem[a + 1] << 8); };
  let ret = null, call = null;
  for (let k = 0; k < 64 && !ret; k++) {
    const rip = w(k), rcs = w(k + 1), l = ((rcs << 4) + rip) & 0xfffff;
    if (l < lo || l >= 0xa0000) continue;
    const fl = w(k + 2), flagsLike = (fl & 2) && !(fl & 0x28);
    if (mem[l - 2] === 0xcd && flagsLike) { ret = { cs: rcs, ip: rip }; call = { cs: rcs, ip: (rip - 2) & 0xffff }; }
    else if (mem[l - 5] === 0x9a) { ret = { cs: rcs, ip: rip }; call = { cs: rcs, ip: (rip - 5) & 0xffff }; }
    else if (flagsLike) ret = { cs: rcs, ip: rip }; // a hardware interrupt: no calling instruction
  }
  return { what, at: { cs, ip }, ret, call };
}
let showCpu = false; // stopped outside the program: show the code at CS:IP instead of the program's (until the next stop)
const segOff = (a) => `${hex4(a.cs)}:${hex4(a.ip)}`;

function disasmRow(d, cs, cls = '') {
  const c = cls + (addrBps.has(d.lin) ? ' bp' : '');
  return `<button type="button" class="dl${c}" data-lin="${d.lin}" aria-label="${hex4(cs)}:${ipText(d.ip)} ${esc(d.text)}${c.includes('ret') ? ', returns here' : ''}${addrBps.has(d.lin) ? ', breakpoint' : ''}"><span class="ad">${hex4(cs)}:${ipText(d.ip)}</span><span class="hx">${hexBytes(d.bytes)}</span><span class="tx">${esc(d.text)}</span></button>`;
}
const dnote = (cls, ic, html, act = '') => `<div class="dnote${cls}">${icon(ic, 14)}<span>${html}</span>${act}</div>`;

/*
 * An executable and its source: MTV.COM and MTV.ASM (.nasm, .fasm, .s) in the same folder belong together. The bar above
 * the executable's tab says whether the source builds exactly this file, and offers what to do: create the source from
 * the executable (disassembled, guaranteed to assemble back to the same bytes), build the executable from the source,
 * run the executable as it is, disassemble again, or list the differences. Above a source's editor it appears only
 * when they differ.
 */
const stemOf = (p) => baseOf(p).replace(/\.[^.]*$/, '').toLowerCase();
const pairable = (p) => /\.(com|exe|bin|img)$/i.test(p);
function sourceFor(exe) {
  const dir = parentOf(exe), stem = stemOf(exe);
  return project?.allFiles().find((f) => parentOf(f) === dir && stemOf(f) === stem && SOURCE_RE.test(f)) || null;
}
function exeFor(src) {
  const dir = parentOf(src), stem = stemOf(src);
  return project?.allFiles().find((f) => parentOf(f) === dir && stemOf(f) === stem && pairable(f)) || null;
}
/** Assembles a source file of the project (the editor's text if it's open). */
function assembleFile(path, used = []) {
  const text = path === activePath ? editor.value : project.readText(path) ?? '';
  const include = (name, from) => { const got = project.resolveInclude(name, from, path); if (got && got.file === activePath) got.text = editor.value; return got; };
  const binary = (name, from) => { const file = project.findIncluded(name, from, path); if (file) used.push([file, project.read(file)]); return file && project.read(file); };
  try { return assemble(text, { syntax: project.syntaxOf(path, syntax, text), include, binary, format: project.formatOf(path) }); } catch (e) { return { ok: false, errors: [{ line: 1, msg: 'internal error: ' + e.message }], bytes: new Uint8Array(0), stmts: [] }; }
}
const pairCache = { key: null, value: null };
/** { exe, src, state: 'none' | 'match' | 'differs' | 'errors', r (the assembled source), diffs: [offsets], org } */
function pairCheck(exe) {
  const src = sourceFor(exe), data = project.read(exe) || new Uint8Array(0);
  const isExe = data.length >= 2 && ((data[0] === 0x4d && data[1] === 0x5a) || (data[0] === 0x5a && data[1] === 0x4d));
  const org = isExe ? 0 : /\.img$/i.test(exe) ? 0x7c00 : /\.bin$/i.test(exe) ? 0 : 0x100;
  if (!src) return { exe, src, state: 'none', isExe, org, data };
  const text = src === activePath ? editor.value : project.readText(src);
  if (pairCache.key && pairCache.key.exe === exe && pairCache.key.data === data && pairCache.key.text === text && pairCache.key.src === src
    && pairCache.key.files.every(([file, was]) => project.read(file) === was)) return pairCache.value;
  const files = [];
  const r = assembleFile(src, files);
  let state = 'errors';
  const diffs = [];
  if (r.ok) {
    const n = Math.max(r.bytes.length, data.length);
    for (let i = 0; i < n; i++) if (r.bytes[i] !== data[i]) diffs.push(i);
    state = diffs.length ? 'differs' : 'match';
  }
  const value = { exe, src, state, r, diffs, isExe, org, data };
  pairCache.key = { exe, data, text, src, files }; pairCache.value = value;
  return value;
}
let pairShowDiffs = false, pairConfirm = null, pairExe = null; // the list of differences is open; 'replace' asks before replacing the source
function renderPairBar() {
  const bar = $('pairbar');
  const pane = $('codemain').dataset.pane;
  let exe = null;
  if (pane === 'disasm' && disasmKey && disasmKey !== RUN_TAB && pairable(disasmKey) && project?.files.has(disasmKey)) exe = disasmKey;
  else if (pane === 'editor' && activePath && SOURCE_RE.test(activePath)) { const e = exeFor(activePath); if (e && pairCheck(e).state === 'differs') exe = e; }
  if (exe !== pairExe) { pairExe = exe; pairShowDiffs = false; pairConfirm = null; }
  if (!exe) { bar.hidden = true; bar.textContent = ''; return; }
  if (unpacking === exe) { bar.className = 'pairbar'; bar.innerHTML = `<span class="msg">Unpacking <b>${esc(baseOf(exe))}</b>…</span>`; bar.hidden = false; return; }
  if (collecting?.exe === exe) {
    const n = count(collecting.found, 'program');
    bar.className = 'pairbar';
    bar.innerHTML = collecting.ended ? `<span class="msg">Unpacking what <b>${esc(baseOf(exe))}</b> started: ${count(collecting.saved, 'program')} of ${collecting.found.toLocaleString('en')} saved…</span>`
      : `<span class="msg">Collecting from <b>${esc(baseOf(exe))}</b>: ${n} so far</span><span class="acts"><button type="button" data-pair="collect-stop">Stop</button></span>`;
    bar.hidden = false;
    return;
  }
  if (disassembling === exe) { bar.className = 'pairbar'; bar.innerHTML = `<span class="msg">Disassembling <b>${esc(baseOf(exe))}</b>…</span>`; bar.hidden = false; return; }
  const c = pairCheck(exe), name = baseOf(exe), srcName = c.src && baseOf(c.src);
  const btn = (act, label, primary = false) => `<button type="button" data-pair="${act}"${primary ? ' class="primary"' : ''}>${esc(label)}</button>`;
  let msg = '', acts = '', cls = '', extra = '';
  const packer = pane === 'disasm' ? packerOf(c.data) : null, unpacked = packer && joinPath(parentOf(exe), unpackedName(name));
  const behind = pane === 'disasm' ? dataBehind(c.data) : 0, collects = behind >= COLLECT_FROM, from = partOf(exe);
  const unpackBtn = (primary) => (collects ? btn('collect', 'Collect programs', primary) : packer ? btn('unpack', `Unpack to ${baseOf(unpacked)}`, primary) : '');
  if (packer && pairConfirm === 'unpack') {
    msg = `There is a <b>${esc(baseOf(unpacked))}</b> already. Replace it with <b>${esc(name)}</b> unpacked?`;
    acts = btn('unpack-yes', 'Replace', true) + btn('replace-no', 'Cancel');
  } else if (collects && c.state === 'none') {
    msg = `Behind the program in <b>${esc(name)}</b> are ${Math.round(behind / 1024).toLocaleString('en')} KB of data. There can be more programs in it: collecting runs ${esc(name)} and saves each one that starts.`;
    acts = unpackBtn(true) + btn('create', `Create ${newSourceName(exe)} from it`);
  } else if (packer && c.state === 'none') {
    msg = `<b>${esc(name)}</b> is packed with ${packer}: only its unpacker is readable.`;
    acts = unpackBtn(true) + btn('create', `Create ${newSourceName(exe)} from it`);
  } else if (c.state === 'none') {
    const want = newSourceName(exe);
    msg = from ? (from.main ? `<b>${esc(name)}</b> is the main program of <b>${esc(from.name)}</b>, without the data behind it.` : `<b>${esc(name)}</b> was started by <b>${esc(from.name)}</b>.`) + ' It may not run on its own.'
      : `No source for <b>${esc(name)}</b> next to it.`;
    acts = btn('create', `Create ${want} from it`, true);
  } else if (c.state === 'match') {
    cls = ' ok';
    msg = `<b>${esc(srcName)}</b> builds exactly this file.`; acts = btn('open', `Open ${srcName}`) + unpackBtn(false);
  } else if (c.state === 'errors') {
    cls = ' warn';
    const e = c.r.errors[0];
    msg = `<b>${esc(srcName)}</b> doesn’t assemble (line ${e.line}: ${esc(e.msg)}), so it can’t be compared with <b>${esc(name)}</b>.`; acts = btn('open', `Open ${srcName}`);
  } else {
    cls = ' warn';
    const sizes = c.r.bytes.length !== c.data.length ? ` It builds ${c.r.bytes.length.toLocaleString('en')} bytes, the file has ${c.data.length.toLocaleString('en')}.` : '';
    const first = c.diffs[0];
    msg = `<b>${esc(srcName)}</b> doesn’t build <b>${esc(name)}</b>: ${c.diffs.length.toLocaleString('en')} ${c.diffs.length > 1 ? 'bytes differ' : 'byte differs'}, the first at ${hex4(c.org + first)}h.${sizes}`;
    if (pairConfirm === 'replace') { msg += ` Replace ${esc(srcName)} with a new disassembly of ${esc(name)}?`; acts = btn('replace-yes', 'Replace', true) + btn('replace-no', 'Cancel'); }
    else acts = btn('build', `Build ${name} from the source`) + btn('runexe', `Run ${name} as it is`) + btn('replace', 'Disassemble again') + btn('diffs', pairShowDiffs ? 'Hide the differences' : 'Show the differences')
      + (pane === 'disasm' ? btn('open', `Open ${srcName}`) : btn('openexe', `Open ${name}`));
    if (pairShowDiffs) extra = diffList(c);
  }
  bar.className = 'pairbar' + cls;
  bar.innerHTML = `<span class="msg">${msg}</span>${acts ? `<span class="acts">${acts}</span>` : ''}${extra}`;
  bar.hidden = false;
}
/** The differences: address, the file's byte, the source's byte, the source line that made it. */
function diffList(c) {
  const lineAt = (off) => { const a = c.org + off; let best = null; for (const st of c.r.stmts) if (!st.file && st.bytes.length && (st.lin ?? st.addr) <= a && a < (st.lin ?? st.addr) + st.bytes.length) best = st; return best?.line; };
  const fmt = (b) => (b === undefined ? '—' : hex(b, 2));
  const rows = c.diffs.slice(0, 50).map((o) => { const ln = lineAt(o); return `<tr><td>${hex4(c.org + o)}h</td><td>${fmt(c.data[o])}</td><td>${fmt(c.r.bytes[o])}</td><td>${ln ? `<button type="button" class="link" data-pair="line" data-line="${ln}">line ${ln}</button>` : ''}</td></tr>`; }).join('');
  const more = c.diffs.length > 50 ? `<p class="hint">and ${(c.diffs.length - 50).toLocaleString('en')} more</p>` : '';
  return `<div class="pairdiffs"><table><thead><tr><th>Address</th><th>File</th><th>Source</th><th></th></tr></thead><tbody>${rows}</tbody></table>${more}</div>`;
}
/** MTV.COM -> MTV.ASM (the extension in the executable's case); .nasm in a FASM project (the disassembly is NASM syntax). */
function newSourceName(exe) {
  const base = baseOf(exe), stem = base.replace(/\.[^.]*$/, ''), upper = /\.[A-Z]+$/.test(base);
  const ext = project.syntaxOf('', syntax) === 'fasm' ? 'nasm' : 'asm';
  return stem + '.' + (upper ? ext.toUpperCase() : ext);
}
/**
 * Where the data behind an .EXE's program goes (DEMO.EXE -> DEMO.DAT, next to the source): a name that is free, or that
 * has just this data already.
 */
function dataFileName(exe, src, data) {
  const base = baseOf(exe), stem = base.replace(/\.[^.]*$/, '').slice(0, 8), upper = /\.[A-Z]+$/.test(base);
  const behind = data.subarray(data.length - dataBehind(data));
  for (let i = 0; ; i++) {
    const ext = i ? `d${String(i).padStart(2, '0')}` : 'dat';
    const path = joinPath(parentOf(src), `${stem}.${upper ? ext.toUpperCase() : ext}`), old = project.findPath(path);
    if (!old) return path;
    const b = project.read(old);
    if (b && b.length === behind.length && b.every((x, k) => x === behind[k])) return old;
  }
}
/** disassembleToSource() in a worker of its own (js/disasm-worker.js), so the page stays usable meanwhile. */
function disassemble(bytes, options) {
  const worker = new Worker(new URL('./disasm-worker.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => (data.out ? resolve(data.out) : reject(new Error(data.error)));
    worker.onerror = (e) => reject(new Error(e.message || 'the disassembler could not be loaded'));
    worker.postMessage({ bytes, ...options });
  }).finally(() => worker.terminate());
}
let disassembling = null; // the executable that's being disassembled
let unpacking = null; // the one that's being unpacked
/** Runs the packed program's own unpacker (js/unpack.js, in a worker) and puts the result next to it. */
async function unpackExe(exe) {
  if (unpacking) { status(`Still unpacking ${baseOf(unpacking)}`); return; }
  const p = project, path = joinPath(parentOf(exe), unpackedName(baseOf(exe))), before = p.read(path);
  unpacking = exe;
  status(`Unpacking ${baseOf(exe)}…`);
  renderPairBar();
  const worker = new Worker(new URL('./unpack-worker.js', import.meta.url), { type: 'module' });
  let out, error;
  try {
    out = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => { if (data.ready) worker.postMessage({ bytes: p.read(exe) }); else if (data.out) resolve(data.out); else reject(new Error(data.error)); };
      worker.onerror = (e) => reject(new Error(e.message || 'the unpacker could not be loaded'));
    });
  } catch (e) { error = e.message; }
  worker.terminate();
  unpacking = null;
  if (project !== p) return; // another project is open now
  renderPairBar();
  if (error) { status(`Couldn’t unpack ${baseOf(exe)}: ${error}`, 'err'); return; }
  if (p.read(path) !== before) { status(`${baseOf(path)} changed while ${baseOf(exe)} was unpacked: kept as it is`, 'err'); return; }
  p.write(path, out.bytes, 'ui');
  explorer.render();
  if ($('codemain').dataset.pane === 'disasm' && disasmKey === exe) showDisasmPane(path); // (not when the user went elsewhere meanwhile)
  status(`${baseOf(path)}: ${baseOf(exe)} unpacked, ${out.bytes.length.toLocaleString('en')} bytes${out.extra ? `, the last ${out.extra.toLocaleString('en')} are data kept from the packed file` : ''}${out.still ? `. It’s still packed with ${out.still}: that part couldn’t be unpacked` : ''}`, out.still ? 'err' : 'ok');
}

// Collecting the programs inside an .exe (js/collect.js): it runs as always, and each program it starts comes from the
// worker as a file. They're unpacked in another worker, one after the other, and go into a folder next to the .exe.
const COLLECT_FROM = 64 * 1024; // bytes of data behind a program that can hold more programs
let collecting = null; // { exe, project, folder, found, saved, added, packed: [names], ended, queue, worker }
/** The .exe that an opened program was collected from: { name, main } or null. */
function partOf(path) {
  const m = /^(?:(main)|part\d+)\.(?:exe|com)$/i.exec(baseOf(path)), folder = parentOf(path);
  if (!m || !folder) return null;
  const from = [...project.files.keys()].find((f) => parentOf(f) === parentOf(folder) && /\.exe$/i.test(f) && partsFolder(baseOf(f)) === baseOf(folder));
  return from ? { name: baseOf(from), main: !!m[1] } : null;
}
async function startCollecting(exe) {
  finishCollecting();
  if (collecting) { status(`Still unpacking what ${baseOf(collecting.exe)} started`); return; }
  const p = project, folder = joinPath(parentOf(exe), partsFolder(baseOf(exe)));
  if (p.files.has(folder)) { status(`${folder} is a file: the programs need a folder of that name`, 'err'); return; }
  machine.enableAudio(); // (now: browsers want it in the click)
  pendingResume = null;
  await stopRun();
  loaded = false;
  if (p.mainFile() !== exe) { p.setConfig({ main: exe }); explorer.render(); renderTabs(); }
  const c = collecting = { exe, project: p, folder, found: 0, saved: 0, added: 0, packed: [], ended: false, queue: Promise.resolve(), worker: null };
  if (!(await start({ collect: true }))) { if (collecting === c) collecting = null; renderPairBar(); return; }
  if (collecting !== c) return;
  const data = p.read(exe);
  saveCollected(c, { bytes: data.slice(0, data.length - dataBehind(data)), exe: true }, true);
  showTab('run');
  await go();
}
machine.onProgram = (program) => { if (collecting && !collecting.ended) saveCollected(collecting, program); };
/** Unpacks a collected program and saves it: as MAIN.EXE, or as the next PART01.EXE, PART02.EXE, … unless it's there already. */
function saveCollected(c, { bytes, exe }, main = false) {
  c.found++;
  renderPairBar();
  c.queue = c.queue.then(async () => {
    const p = c.project;
    let still = packerOf(bytes);
    if (still) try { ({ bytes, still } = await unpackInWorker(c, bytes)); } catch { /* (saved as it is) */ }
    if (project !== p) return;
    const lower = /[a-z]/.test(baseOf(c.folder)), named = (stem) => joinPath(c.folder, lower ? `${stem}.${exe ? 'exe' : 'com'}` : `${stem}.${exe ? 'EXE' : 'COM'}`.toUpperCase());
    const same = (f) => { const d = p.read(f); return d.length === bytes.length && d.every((v, i) => v === bytes[i]); };
    let path = [...p.files.keys()].find((f) => parentOf(f) === c.folder && same(f));
    if (!path) {
      const taken = new Set([...p.files.keys()].filter((f) => parentOf(f) === c.folder).map((f) => baseOf(f).replace(/\.[^.]*$/, '').toLowerCase()));
      let stem = 'main';
      if (!main || taken.has(stem)) for (let n = 1; taken.has(stem = `part${String(n).padStart(2, '0')}`);) n++;
      path = named(stem);
      p.write(path, bytes, 'ui');
      c.added++;
    }
    c.saved++;
    if (still) c.packed.push(baseOf(path));
    renderPairBar();
  }).catch((e) => status(`Couldn’t save a program: ${e.message}`, 'err'));
}
/** unpack() in the collecting's worker: { bytes, still }. */
async function unpackInWorker(c, bytes) {
  if (!c.worker) {
    c.worker = new Worker(new URL('./unpack-worker.js', import.meta.url), { type: 'module' });
    await new Promise((resolve, reject) => { c.worker.onmessage = resolve; c.worker.onerror = () => reject(new Error('the unpacker could not be loaded')); });
  }
  return new Promise((resolve, reject) => {
    c.worker.onmessage = ({ data }) => (data.out ? resolve(data.out) : reject(new Error(data.error)));
    c.worker.onerror = (e) => reject(new Error(e.message));
    c.worker.postMessage({ bytes });
  });
}
/** The Stop button: the program stops too. */
async function stopCollecting() {
  await stopRun();
  render(); updateDebug(true, true);
  finishCollecting();
}
/** No more programs are collected; the ones found are still unpacked and saved, then the status line sums up. */
function finishCollecting() {
  const c = collecting;
  if (!c || c.ended) return;
  c.ended = true;
  machine.collectStop();
  renderPairBar();
  c.queue.then(() => {
    c.worker?.terminate();
    if (collecting === c) collecting = null;
    if (project !== c.project) return;
    explorer.render();
    renderPairBar();
    const others = c.found - 1, packed = c.packed.length ? `. Still packed, unpacking failed: ${c.packed.join(', ')}` : '';
    status(`${baseOf(c.folder)}: ${others ? `the main program and ${count(others, 'program')} that ${baseOf(c.exe)} started` : `only the main program, ${baseOf(c.exe)} started no others`}${c.added < c.saved ? ` (${c.added.toLocaleString('en')} new)` : ''}${packed}`, c.packed.length ? 'err' : 'ok');
  });
}
async function writeDisassembly(exe, path) {
  if (disassembling) { status(`Still disassembling ${baseOf(disassembling)}`); return; }
  const c = pairCheck(exe), p = project;
  const textNow = () => (path === activePath ? editor.value : p.files.has(path) ? p.readText(path) : null);
  const before = textNow();
  disassembling = exe;
  status(`Disassembling ${baseOf(exe)}…`);
  renderPairBar();
  let out;
  const dataFile = dataFileName(exe, path, c.data);
  try { out = await disassemble(c.data, { org: c.org, name: baseOf(exe), dataFile: baseOf(dataFile) }); } catch (e) { out = { ok: false, error: e.message }; }
  disassembling = null;
  if (project !== p) return; // another project is open now
  renderPairBar();
  if (!out.ok) { status(`Couldn’t disassemble ${baseOf(exe)} into source that builds the same bytes${out.error ? `: ${out.error}` : ''}`, 'err'); return; }
  if (textNow() !== before) { status(`${baseOf(path)} changed while ${baseOf(exe)} was disassembled: kept as it is`, 'err'); return; }
  if (out.dataBytes) p.write(dataFile, out.dataBytes, 'ui');
  p.write(path, out.text, 'ui');
  // (the disassembler has compared it: no need to assemble a big source again just to say that it matches)
  pairCache.key = { exe, data: c.data, text: out.text, src: path, files: out.dataBytes ? [[dataFile, p.read(dataFile)]] : [] };
  pairCache.value = { exe, src: path, state: 'match', r: null, diffs: [], isExe: c.isExe, org: c.org, data: c.data };
  if (path === activePath) { editor.value = out.text; editor.setErrors([]); doAssemble(false); } // open already: show the new text
  explorer.render();
  const pane = $('codemain').dataset.pane;
  if (path === activePath || (pane === 'disasm' && disasmKey === exe)) openFile(path); // (not when the user went elsewhere meanwhile)
  else renderPairBar();
  status(`${baseOf(path)}: ${out.code.toLocaleString('en')} bytes as instructions, ${out.data.toLocaleString('en')} as data · assembles to exactly ${baseOf(exe)}`, 'ok');
}
$('pairbar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pair]');
  if (!b || !project) return;
  const pane = $('codemain').dataset.pane;
  const exe = pane === 'disasm' ? disasmKey : exeFor(activePath);
  if (!exe) return;
  const c = pairCheck(exe);
  switch (b.dataset.pair) {
    case 'create': writeDisassembly(exe, joinPath(parentOf(exe), newSourceName(exe))); return;
    case 'unpack': if (!project.files.has(joinPath(parentOf(exe), unpackedName(baseOf(exe))))) { unpackExe(exe); return; } pairConfirm = 'unpack'; break;
    case 'unpack-yes': pairConfirm = null; unpackExe(exe); return;
    case 'collect': startCollecting(exe); return;
    case 'collect-stop': stopCollecting(); return;
    case 'open': openFile(c.src); return;
    case 'openexe': showDisasmPane(exe); return;
    case 'build':
      if (!c.r?.ok) return;
      writeBuilt(exe, c.r.bytes);
      status(`${baseOf(exe)} built from ${baseOf(c.src)}`, 'ok');
      break;
    case 'runexe': project.setConfig({ main: exe }); explorer.render(); renderTabs(); runFresh(); return;
    case 'replace': pairConfirm = 'replace'; break;
    case 'replace-no': pairConfirm = null; break;
    case 'replace-yes': pairConfirm = null; writeDisassembly(exe, c.src); return;
    case 'diffs': pairShowDiffs = !pairShowDiffs; break;
    case 'line': openFile(c.src, { line: +b.dataset.line }); return;
  }
  renderPairBar();
});

/** An executable that isn't running: its bytes as they'll be in memory, decoded from the entry point. */
const staticCache = { path: null, data: null, psp: 0, view: null };
function staticView(path) {
  const own = project.files.has(path) ? parseSegment(project.config.run?.segment) : null; // (a program on a disk runs without the project's settings)
  const psp = own >= DOS_SEG_MIN && own <= DOS_SEG_MAX ? own : DOS_SEG;
  const data = programBytes(path);
  if (!data?.length) return null;
  if (staticCache.path === path && staticCache.data === data && staticCache.psp === psp) return staticCache.view;
  const mem = new Uint8Array(0x100000);
  const w = (o) => (o + 1 < data.length ? data[o] | (data[o + 1] << 8) : 0);
  const exe = data.length >= 0x1c && ((data[0] === 0x4d && data[1] === 0x5a) || (data[0] === 0x5a && data[1] === 0x4d));
  let view;
  if (exe) {
    const seg = psp + 0x10, hdr = w(8) * 16, pages = w(4), last = w(2);
    const size = Math.min(data.length, pages * 512 - (last ? 512 - last : 0));
    const img = data.subarray(Math.min(hdr, size), size);
    mem.set(img.subarray(0, Math.min(img.length, mem.length - (seg << 4))), seg << 4);
    for (let i = 0, at = w(0x18); i < w(6); i++, at += 4) { // the relocations, for a load there
      const a = ((w(at + 2) + seg) << 4) + w(at);
      if (a + 1 < mem.length) { const v = (mem[a] | (mem[a + 1] << 8)) + seg; mem[a] = v & 0xff; mem[a + 1] = (v >> 8) & 0xff; }
    }
    view = { mem, cs: (w(0x16) + seg) & 0xffff, ip: w(0x14), kind: '.EXE', from: `the entry point (CS:IP from its header, loaded at ${hex4(seg)}h)` };
  } else if (/\.img$/i.test(path)) {
    mem.set(data.subarray(0, 512), 0x7c00);
    view = { mem, cs: 0, ip: 0x7c00, kind: 'boot sector', from: '0000:7C00' };
  } else {
    mem.set(data.subarray(0, 0xff00), (psp << 4) + 0x100);
    view = { mem, cs: psp, ip: 0x100, kind: '.COM', from: `${hex4(psp)}:0100` };
  }
  view.size = diskFiles.get(path)?.size ?? data.length;
  Object.assign(staticCache, { path, data, psp, view });
  return view;
}

function renderDisasm() {
  const box = $('disasmview');
  if ($('codemain').dataset.pane !== 'disasm' || !disasmKey) return;
  const live = loaded && !machine.exited && (disasmKey === RUN_TAB ? !result?.binary : loadedMain === disasmKey);
  if (live) { box.innerHTML = liveDisasm(); box.querySelector('.ret, .cur')?.scrollIntoView({ block: 'nearest' }); return; }
  const v = disasmKey !== RUN_TAB && staticView(disasmKey);
  if (!v) { box.innerHTML = '<p class="hint">Run or step the program: the disassembly follows CS:IP. Click a line for a breakpoint.</p>'; return; }
  const name = baseOf(disasmKey);
  let html = dnote('', 'chip', `<b>${esc(name)}</b> · ${v.kind}, ${v.size.toLocaleString('en')} bytes · not running · decoded from ${v.from}`);
  for (const d of disasmMem(v.mem, v.cs, v.ip, 300)) html += disasmRow(d, v.cs);
  box.innerHTML = html;
}
/** The running program's code around CS:IP, or (stopped outside it) around the place it returns to. */
function liveDisasm() {
  const cpu = machine.cpu, out = outsideProgram();
  let html = '';
  if (out && !showCpu && out.ret) {
    const via = out.call ? `called from <b>${segOff(out.call)}</b>, continues at ${segOff(out.ret)} (marked)` : `interrupted at <b>${segOff(out.ret)}</b> (marked)`;
    html += dnote(' away', 'ret', `In ${esc(out.what)} at ${segOff(out.at)} · ${via}`, '<button type="button" class="link" data-act="cpu">Show the code at CS:IP</button>');
    for (const d of disasmWindow(8, 40, out.ret)) html += disasmRow(d, out.ret.cs, d.ip === out.ret.ip ? ' ret' : '');
    return html;
  }
  if (out) html += dnote(' away', 'ret', `In ${esc(out.what)} at ${segOff(out.at)}${out.ret ? '' : ' · no way back into the program found on the stack'}`,
    out.ret ? '<button type="button" class="link" data-act="cpu">Back to the program</button>' : '');
  const cs = cpu.s[CS], ip = cpu.ip;
  for (const d of disasmWindow(8, 40)) html += disasmRow(d, cs, d.ip === ip ? ' cur' : '');
  return html;
}
$('disasmview').addEventListener('click', (e) => {
  if (e.target.closest('[data-act=cpu]')) { showCpu = !showCpu; renderDisasm(); return; }
  const row = e.target.closest('.dl');
  if (!row) return;
  const lin = +row.dataset.lin;
  if (addrBps.has(lin)) addrBps.delete(lin); else addrBps.add(lin);
  applyBreakpoints(); renderDisasm(); renderBreakpoints();
  status(`${addrBps.has(lin) ? 'Breakpoint set at' : 'Breakpoint removed from'} ${row.querySelector('.ad').textContent}`);
});
/** Phones: the run screen's source pane shows the instructions around CS:IP when there's no source. */
function renderDisasmSrcPane() {
  const pane = $('srcpane');
  pane.hidden = false;
  const out = outsideProgram(), at = out?.ret || null;
  const cs = at ? at.cs : machine.cpu.s[CS], ip = at ? at.ip : machine.cpu.ip;
  const note = out ? `<div class="sl note">${icon('ret', 12)} In ${esc(out.what)}${out.call ? ` · called from ${segOff(out.call)}` : ''}</div>` : '';
  pane.innerHTML = note + disasmWindow(SRC_CONTEXT, SRC_CONTEXT + 1, at).map((d) =>
    `<div class="sl${d.ip === ip ? (at ? ' ret' : ' cur') : ''}${addrBps.has(d.lin) ? ' bp' : ''}"><span class="ln">${hex4(cs)}:${ipText(d.ip)}</span>${esc(d.text)}</div>`).join('');
}

/**
 * The memory view's address: seg:off (registers allowed: ds:si), an offset in DS, or a linear address (5 or more hex
 * digits: 110000, 0x200000) -> { lin }. In protected mode a segment register's descriptor base counts: { lin }.
 */
function parseAddr(text) {
  const t = text.trim().toLowerCase();
  const segs = { es: ES, cs: CS, ss: SS, ds: DS, fs: FS, gs: GS };
  if (/^(0x)?[0-9a-f]{5,8}h?$/.test(t)) return { lin: parseInt(t.replace(/^0x|h$/g, ''), 16) >>> 0 };
  const m = /^([a-z0-9]+)\s*:\s*([0-9a-fx]+|e?[a-z]{2})$/.exec(t);
  const num = (s) => { const v = parseInt(s.replace(/^0x/, ''), 16); return Number.isFinite(v) ? v & 0xffff : 0; };
  const reg = (s) => {
    if (s in segs) return machine.cpu.s[segs[s]];
    const i = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].indexOf(s.length === 3 && s[0] === 'e' ? s.slice(1) : s);
    return i >= 0 ? machine.cpu.r[i] & 0xffff : null;
  };
  if (!m) { const r = reg(t); return { seg: machine.cpu.s[DS], off: r ?? num(t) }; }
  const seg = reg(m[1]) ?? num(m[1]);
  const off = reg(m[2]) ?? num(m[2]);
  const pm = machine.pm;
  if (pm?.active && m[1] in segs) {
    // protected (or unreal) mode: the segment's base from its descriptor, and 32-bit registers as offsets
    const i32 = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'].indexOf(m[2]), i16 = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].indexOf(m[2]);
    const o32 = i32 >= 0 ? machine.cpu.r[i32] >>> 0 : i16 >= 0 ? machine.cpu.r[i16] & 0xffff : parseInt(m[2].replace(/^0x/, ''), 16) >>> 0;
    return { lin: (pm.segs[segs[m[1]]].base + (Number.isFinite(o32) ? o32 : 0)) >>> 0 };
  }
  return { seg, off };
}
let memAddrEdited = false;
let memWinAsked = null; // the linear address asked from the worker (-1: asked to stop), until the answer is here
$('memaddr').addEventListener('input', () => { memAddrEdited = $('memaddr').value.trim() !== ''; updateDebug(true); });

/* ------------------------------------------------------------------ sections of the open file */

let sectionList = [], sectionsDrawn = '', sectionsTimer = 0, cursorTimer = 0, sectionShown = -1;
const HAS_SECTIONS = /\.(asm|inc|s|nasm|fasm|mac)$/i;
const sectionsVisible = () => (wide() ? !$('side').hidden && $('side').dataset.view === 'sections' : $('sections').classList.contains('open'));
/** Finds the sections again a moment after a change: for folding, and for the list if it's in view. */
function sectionsSoon(ms = 300) { clearTimeout(sectionsTimer); sectionsTimer = setTimeout(renderSections, ms); }
function renderSections() {
  clearTimeout(sectionsTimer);
  sectionList = activePath && HAS_SECTIONS.test(activePath) ? sections(editor.value) : [];
  editor.setSections(sectionList);
  if (!sectionsVisible()) return;
  const now = JSON.stringify([activePath, sectionList]);
  if (now !== sectionsDrawn) {
    sectionsDrawn = now; sectionShown = -1;
    const ul = $('seclist');
    ul.textContent = '';
    for (const [i, s] of sectionList.entries()) {
      const li = document.createElement('li'), b = document.createElement('button');
      li.className = s.kind + (s.level ? ' in' : '');
      b.type = 'button'; b.dataset.i = i; b.title = s.about;
      const part = (tag, t) => { const el = document.createElement(tag); el.textContent = t; b.append(el); };
      part('b', s.name); part('i', s.line);
      if (s.about) part('small', s.about);
      li.append(b); ul.append(li);
    }
    if (!sectionList.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = activePath ? 'No routines or long data blocks in this file.' : 'No file is open.'; ul.append(li); }
  }
  markSection();
}
/** Marks the section that the cursor is in. */
function markSection() {
  const at = sectionAt(sectionList, editor.cursorLine()), rows = $('seclist').children;
  if (at === sectionShown) return;
  rows[sectionShown]?.firstChild.removeAttribute?.('aria-current');
  sectionShown = at;
  if (at >= 0) { rows[at].firstChild.setAttribute('aria-current', 'true'); rows[at].scrollIntoView({ block: 'nearest' }); }
}
document.addEventListener('selectionchange', () => {
  if (!sectionsVisible()) return;
  clearTimeout(cursorTimer); cursorTimer = setTimeout(markSection, 100);
});
function openSections(on) {
  $('sections').classList.toggle('open', on);
  $('btn-sections').setAttribute('aria-expanded', on ? 'true' : 'false');
  if (on) renderSections();
}
$('btn-sections').addEventListener('click', () => openSections(!sectionsVisible()));
document.addEventListener('pointerdown', (e) => { if (!wide() && !e.target.closest('#sections, #btn-sections')) openSections(false); });
for (const [id, on] of [['btn-foldall', true], ['btn-unfoldall', false]]) $(id).addEventListener('click', () => { editor.foldAll(on); openSections(false); });
$('sections').addEventListener('keydown', (e) => { if (e.key === 'Escape' && !wide()) { openSections(false); $('btn-sections').focus(); } });
$('seclist').addEventListener('click', (e) => {
  const s = sectionList[e.target.closest('button')?.dataset.i];
  if (!s) return;
  if ($('codemain').dataset.pane !== 'editor') openFile(activePath);
  editor.jump(s.line, { focus: wide(), above: Math.min(s.line - s.start, 6) });
  openSections(false);
  if (wide()) markSection();
});

/* ------------------------------------------------------------------ snippets */

let userSnippets = loadUserSnippets();

const snippetById = (id) => { const u = userSnippets.find((s) => s.id === id); return u ? { ...u, user: true } : BUILTIN_SNIPPETS.find((s) => s.id === id); };
const snippetAbout = (s) => (s.user ? s.description || '' : SNIPPET_DOCS[s.id].text);
/** The list: a click opens the snippet's page. */
function renderSnippets() {
  const q = $('snipsearch').value.trim().toLowerCase();
  const ul = $('sniplist');
  ul.textContent = '';
  for (const s of [...userSnippets.map((u) => ({ ...u, user: true })), ...BUILTIN_SNIPPETS]) {
    const code = snippetCode(s), about = snippetAbout(s);
    if (q && ![s.name, s.tags || '', about, code].some((t) => t.toLowerCase().includes(q))) continue;
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button';
    b.className = s.id === snipOpen ? 'open' : '';
    b.innerHTML = '<span></span><small></small>';
    b.firstChild.textContent = s.name;
    b.lastChild.textContent = (s.user ? 'yours · ' : '') + (about ? firstSentence(about) : code.split('\n').find((l) => l.trim())?.trim().slice(0, 60) ?? '');
    b.addEventListener('click', () => { showSnippet(s.id); renderSnippets(); });
    li.append(b);
    ul.append(li);
  }
  if (!ul.children.length) ul.innerHTML = '<li class="none">No snippets found.</li>';
}
/** The page of the open snippet: what it does, its code and Copy. It never changes the open file. */
function renderSnippetPage() {
  const page = $('snippage'), s = snipOpen && snippetById(snipOpen);
  $('panel-snippets').classList.toggle('reading', !!s && !wide());
  page.textContent = '';
  if (!s) return;
  const code = snippetCode(s), d = s.user ? null : SNIPPET_DOCS[s.id];
  const fact = (name, text) => (text ? `<dt>${name}</dt><dd>${esc(text)}</dd>` : '');
  const lang = s.user && s.syntax === 'fasm' ? 'fasm' : s.user && !s.syntax ? '' : syntax; // (as snippetCode() shows it)
  page.innerHTML = `<div class="snip-top"><button type="button" class="icon" data-snip="back" title="Back to the list">${icon('arrowLeft', 20)}<span class="visually-hidden">Back to the list</span></button><h2>${esc(s.name)}</h2></div>`
    + (s.tags ? `<p class="tags">${s.tags.split(/\s+/).filter(Boolean).map((t) => `<button type="button" data-snip="tag" data-tag="${esc(t).replace(/"/g, '&quot;')}">${esc(t)}</button>`).join('')}</p>` : '')
    + (d ? `<p>${esc(d.text)}</p><dl>${fact('Expects', d.expects)}${fact('Gives', d.gives)}${fact('Changes', d.changes)}</dl>`
      : '<label class="snip-desc">What it does<textarea rows="3" placeholder="A description, for you"></textarea></label>')
    + `<div class="snip-code"><div class="snip-bar"><span>${lang.toUpperCase()}</span><button type="button" data-snip="copy">Copy</button></div><pre tabindex="0" aria-label="Code"><code>${code.replace(/\n+$/, '').split('\n').map(highlightLine).join('\n')}</code></pre></div>`
    + (d?.see.length ? `<p class="see">See also: ${d.see.map((id) => `<button type="button" class="link" data-snip="see" data-id="${id}">${esc(snippetById(id).name)}</button>`).join(', ')}</p>` : '')
    + (s.user ? '<p><button type="button" data-snip="delete">Delete this snippet</button></p>' : '');
  const ta = page.querySelector('.snip-desc textarea');
  if (ta) {
    ta.value = s.description || '';
    ta.addEventListener('input', () => { const u = userSnippets.find((x) => x.id === s.id); if (u) { u.description = ta.value; saveUserSnippets(userSnippets); renderSnippets(); } });
  }
}
$('snippage').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-snip]'), s = snipOpen && snippetById(snipOpen);
  if (!b || !s) return;
  switch (b.dataset.snip) {
    case 'back': closeSnippet(); renderSnippets(); break;
    case 'see': showSnippet(b.dataset.id); renderSnippets(); break;
    case 'tag':
      $('snipsearch').value = b.dataset.tag;
      if (wide()) setView('snippets'); else closeSnippet();
      renderSnippets();
      break;
    case 'copy':
      try { await navigator.clipboard.writeText(snippetCode(s)); } catch {
        getSelection().selectAllChildren($('snippage').querySelector('code')); // (not allowed: the old way, from a selection)
        if (!document.execCommand?.('copy')) { status('Couldn’t copy: the code is selected, copy it with Ctrl+C', 'err'); return; }
      }
      status(`Copied “${s.name}”`, 'ok');
      b.textContent = 'Copied';
      setTimeout(() => { b.textContent = 'Copy'; }, 1500);
      break;
    case 'delete':
      if (!confirm(`Delete snippet “${s.name}”?`)) return;
      userSnippets = userSnippets.filter((u) => u.id !== s.id);
      saveUserSnippets(userSnippets);
      closeSnippet(); renderSnippets();
      break;
  }
});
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
  const { start, end } = editor.selection, sel = editor.value.slice(start, end);
  const code = sel.trim() ? sel : editor.value;
  if (!code.trim()) return;
  const name = prompt(sel.trim() ? 'Name for the selected code:' : 'No selection — save the whole program as a snippet. Name:');
  if (!name) return;
  const id = newSnippetId();
  userSnippets.unshift({ id, name: name.trim(), tags: '', code: code.replace(/\n+$/, '') + '\n', syntax });
  saveUserSnippets(userSnippets);
  showSnippet(id); // (its page: to describe it)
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
    for (const s of list) if (s && typeof s.name === 'string' && typeof s.code === 'string') { userSnippets.push({ id: newSnippetId(), name: s.name, tags: typeof s.tags === 'string' ? s.tags : '', code: s.code, ...(typeof s.description === 'string' ? { description: s.description } : {}), ...(s.syntax === 'nasm' || s.syntax === 'fasm' ? { syntax: s.syntax } : {}) }); n++; }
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
  $('set-font').value = store.get('edfont', '14');
  $('set-scaling').value = display.scaling; $('set-effect').value = display.effect; $('set-touch').value = touchMode;
  fillProjectSettings();
  if (!$('settings').open) $('settings').showModal();
}

const SOURCE_RE = /\.(asm|s|nasm|fasm)$/i;
const option = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; return o; };

/** The project section shows pasm.json. */
function fillProjectSettings() {
  $('set-project').hidden = !project;
  if (!project) return;
  const c = project.config, files = project.allFiles();
  for (const el of $('set-project').querySelectorAll('input, select')) el.disabled = false;
  $('set-project-title').textContent = `Project: ${project.name}`;
  $('set-project-hint').innerHTML = project.configError ? '' : 'Saved in <code>pasm.json</code> in the project.';
  if (project.configError) $('set-project-hint').textContent = project.configError + ' Fix the file to change these settings here.';
  const main = $('set-main');
  main.textContent = '';
  const auto = project.mainFile(null);
  main.append(option('', `Automatic${auto && !c.main ? ` (${auto})` : ''}`));
  for (const f of files.filter((x) => SOURCE_RE.test(x) || BINARY_RE.test(x) || BATCH_RE.test(x))) main.append(option(f, f));
  main.value = c.main && project.findPath(String(c.main)) ? project.findPath(String(c.main)) : '';
  for (const r of document.querySelectorAll('#set-syntax input')) r.checked = r.value === project.syntaxOf(project.mainFile(activePath) || '', syntax);
  if (document.activeElement !== $('set-args')) $('set-args').value = c.run?.args ?? '';
  if (document.activeElement !== $('set-output')) $('set-output').value = c.output ?? '';
  // output format (NASM): pasm.json "files": { main: { format } }. FASM says it in the source (format MZ).
  const mainNow = project.mainFile(activePath);
  $('set-format').value = project.formatOf(mainNow) || '';
  $('set-format-row').hidden = $('set-format-label').hidden = !mainNow || project.syntaxOf(mainNow, syntax) !== 'nasm';
  $('set-format-label').textContent = mainNow ? `Output format of ${baseOf(mainNow)}` : 'Output format';
  if (document.activeElement !== $('set-segment')) $('set-segment').value = typeof c.run?.segment === 'number' ? hex4(c.run.segment) + 'h' : c.run?.segment ?? '';
  const stdin = $('set-stdin');
  stdin.textContent = '';
  stdin.append(option('', 'The keyboard'));
  for (const f of files.filter((x) => x !== CONFIG_FILE)) stdin.append(option(f, f));
  stdin.value = c.run?.stdin && project.findPath(String(c.run.stdin)) ? project.findPath(String(c.run.stdin)) : '';
  $('set-mouse').value = c.mouse === false ? 'off' : '';
  renderCwd();
  renderAutoexec();
  renderMemorySettings();
  renderDrives();
  renderGamepad();
  $('set-trust-row').hidden = project.kind !== 'folder';
  $('set-trust').checked = !project.untrusted;
  // a broken pasm.json: the fields can't show it, so they're read-only until it's fixed
  if (project.configError) for (const el of $('set-project').querySelectorAll('input, select, button')) if (el.id !== 'set-trust') el.disabled = true;
}

/** pasm.json "run.cwd": the folders DOS can reach (8.3 names, or on a drive); empty = the program's own folder. */
function renderCwd() {
  const sel = $('set-cwd'), want = String(project.config.run?.cwd ?? '').trim();
  sel.textContent = '';
  sel.append(option('', "The program's folder"));
  const folders = [...project.dirs].filter((d) => d && project.dosPathOf(d) !== null).sort();
  for (const d of folders) sel.append(option(d, `${d}  (${project.dosPathOf(d)})`));
  const found = want ? project.findPath(normalize(want.replace(/\\/g, '/'))) : '';
  if (want && !folders.includes(found)) sel.append(option(want, `${want} (not found)`));
  sel.value = want ? (folders.includes(found) ? found : want) : '';
}
$('set-cwd').addEventListener('change', () => project?.setConfig({ run: { cwd: $('set-cwd').value || undefined } }));

/** pasm.json "autoexec": one row per program (the file, its command line, move up, remove), in order. */
function renderAutoexec() {
  const box = $('set-autoexec');
  box.textContent = '';
  const raw = Array.isArray(project.config.autoexec) ? project.config.autoexec.map(String) : [];
  const items = raw.map((e) => { const t = e.trim(), i = t.search(/\s/); return i < 0 ? { file: t, args: '' } : { file: t.slice(0, i), args: t.slice(i).trim() }; });
  const choices = project.allFiles().filter((f) => /\.(com|exe)$/i.test(f) || SOURCE_RE.test(f));
  const save = (list) => project.setConfig({ autoexec: list.length ? list.map((x) => (x.file + (x.args ? ' ' + x.args : '')).trim()) : undefined });
  items.forEach((it, n) => {
    const row = document.createElement('div'); row.className = 'row';
    const fs = document.createElement('select'); fs.setAttribute('aria-label', `Program ${n + 1}`);
    const found = project.findPath(normalize(it.file.replace(/\\/g, '/')));
    for (const f of choices) fs.append(option(f, f));
    if (!found || !choices.includes(found)) fs.append(option(it.file, `${it.file} (not found)`));
    fs.value = found && choices.includes(found) ? found : it.file;
    const args = document.createElement('input');
    args.value = it.args; args.placeholder = 'Command line'; args.spellcheck = false; args.autocomplete = 'off'; args.setAttribute('autocapitalize', 'off');
    args.setAttribute('aria-label', `Command line of program ${n + 1}`);
    const up = document.createElement('button'); up.type = 'button'; up.append(iconEl('arrowUp', 14)); up.title = 'Run earlier'; up.setAttribute('aria-label', `Move program ${n + 1} up`); up.disabled = n === 0;
    const x = document.createElement('button'); x.type = 'button'; x.textContent = 'Remove'; x.setAttribute('aria-label', `Remove program ${n + 1}`);
    const edit = (fn) => { const next = items.map((y) => ({ ...y })); fn(next); save(next); };
    fs.addEventListener('change', () => edit((l) => { l[n].file = fs.value; }));
    let t = 0;
    args.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => edit((l) => { l[n].args = args.value.trim(); }), 500); });
    args.addEventListener('change', () => { clearTimeout(t); edit((l) => { l[n].args = args.value.trim(); }); });
    up.addEventListener('click', () => edit((l) => { [l[n - 1], l[n]] = [l[n], l[n - 1]]; }));
    x.addEventListener('click', () => edit((l) => l.splice(n, 1)));
    row.append(fs, args, up, x);
    box.append(row);
  });
  const add = document.createElement('button');
  add.type = 'button'; add.id = 'set-autoexec-add'; add.append(iconEl('plus', 14), ' Add program');
  const main = project.mainFile(activePath);
  const first = choices.find((f) => f !== main) || choices[0];
  add.disabled = !first;
  add.addEventListener('click', () => save([...items, { file: first, args: '' }]));
  box.append(add);
  const h = document.createElement('span'); h.className = 'hint';
  h.textContent = choices.length ? 'They run in this order before your program; drivers and TSRs stay in memory.' : 'Add a .COM, .EXE or source file to the project first.';
  box.append(h);
}

/** pasm.json "memory": XMS and EMS in KB (empty: the default; together at most 15,296 KB). */
const MEM_MAX = 15296;
function renderMemorySettings() {
  const m = project.config.memory && typeof project.config.memory === 'object' ? project.config.memory : {};
  for (const k of ['xms', 'ems']) if (document.activeElement !== $('set-' + k)) $('set-' + k).value = m[k] ?? '';
  checkMemory();
}
function checkMemory() {
  const v = (k) => { const t = $('set-' + k).value.trim(); return t === '' ? null : Math.floor(+t); };
  const x = v('xms'), e = v('ems'), xs = x ?? 11200, es = e ?? 4096;
  const bad = [x, e].some((n) => n !== null && (!Number.isFinite(n) || n < 0)) || xs + es > MEM_MAX;
  const hint = $('set-memory-hint');
  hint.classList.toggle('err', bad);
  hint.textContent = bad ? `Too much: XMS and EMS together at most 15,296 KB (now ${(xs + es).toLocaleString('en')} KB). Not saved.` : 'Empty: the default. 0: no XMS or EMS driver. At most 15,296 KB together.';
  return bad ? null : { xms: x ?? undefined, ems: e ?? undefined };
}
let memTimer = 0;
const saveMemory = () => { clearTimeout(memTimer); memTimer = 0; const m = checkMemory(); if (m) project?.setConfig({ memory: m }); };
for (const k of ['xms', 'ems']) {
  $('set-' + k).addEventListener('input', () => { checkMemory(); clearTimeout(memTimer); memTimer = setTimeout(saveMemory, 500); });
  $('set-' + k).addEventListener('change', saveMemory);
}

/** One row per drive letter: the disks of this device (letter, name, remove), then pasm.json "drives" (letter, folder of the project, remove). */
function renderDrives() {
  const box = $('set-drives');
  box.textContent = '';
  const drives = project.config.drives && typeof project.config.drives === 'object' ? project.config.drives : {};
  const folders = [...project.dirs].filter(Boolean).sort();
  const disks = project.meta.disks ?? [], letterOf = (d) => diskLetters.get(d) ?? d.letter;
  const used = new Set([...projectLetters(project.config), ...disks.map(letterOf)]);
  const letterSelect = (letter) => {
    const s = document.createElement('select'); s.setAttribute('aria-label', 'Drive letter');
    for (const l of 'DEFGHIJKLMNOPQRSTUVWXYZ') if (l === letter || !used.has(l)) s.append(option(l, l + ':'));
    s.value = letter;
    return s;
  };
  const button = (text, label, onClick) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; if (label) b.setAttribute('aria-label', label); b.addEventListener('click', onClick); return b; };
  const save = (next) => { project.setConfig({ drives: undefined }); if (Object.keys(next).length) project.setConfig({ drives: next }); };
  for (const disk of disks) {
    const letter = letterOf(disk), name = disk.handle.name;
    const row = document.createElement('div'); row.className = 'row';
    const ls = letterSelect(letter);
    ls.addEventListener('change', () => changeDisks(disks.map((d) => (d === disk ? { ...d, letter: ls.value } : d))));
    const what = document.createElement('span'); what.className = 'disk';
    const b = document.createElement('b'), small = document.createElement('small');
    b.textContent = name; small.textContent = lockedDisks.includes(disk) ? 'needs permission' : 'this device';
    what.append(iconEl('states', 14), b, small);
    row.append(ls, what);
    if (lockedDisks.includes(disk)) row.append(button('Allow…', `Allow ${letter}: ${name}`, () => allowDisk(disk)));
    row.append(button('Remove', `Remove drive ${letter}:`, () => {
      if (diskChanges[disk.id] && !confirm(`Programs changed files in a copy (${unwritten([disk])}). Remove the disk without writing them to the folder?`)) return;
      changeDisks(disks.filter((d) => d !== disk));
    }));
    box.append(row);
    const trust = document.createElement('label'), tick = document.createElement('input'), off = document.createElement('small');
    trust.className = 'check'; tick.type = 'checkbox'; tick.checked = !!disk.trusted;
    off.textContent = 'Off: programs work on a copy; you apply or discard their changes.';
    trust.append(tick, ` Programs may change the files on ${letter}:`, off);
    tick.addEventListener('change', async () => { await trustDisk(disk, tick.checked); renderDrives(); });
    box.append(trust);
  }
  for (const [k, v] of Object.entries(drives)) {
    const letter = k.replace(/:$/, '').toUpperCase();
    const row = document.createElement('div'); row.className = 'row';
    const ls = letterSelect(letter);
    const fs = document.createElement('select'); fs.setAttribute('aria-label', `Folder for ${letter}:`);
    for (const f of folders) fs.append(option(f, f));
    if (!folders.includes(String(v))) fs.append(option(String(v), `${v} (not found)`));
    fs.value = String(v);
    const rebuild = (drop) => {
      const next = {};
      for (const [k2, v2] of Object.entries(drives)) {
        const l2 = k2.replace(/:$/, '').toUpperCase();
        if (l2 !== letter) next[l2] = v2; else if (!drop) next[ls.value] = fs.value;
      }
      save(next);
    };
    ls.addEventListener('change', () => rebuild(false));
    fs.addEventListener('change', () => rebuild(false));
    row.append(ls, fs, button('Remove', `Remove drive ${letter}:`, () => rebuild(true)));
    box.append(row);
  }
  const add = document.createElement('button');
  add.type = 'button'; add.id = 'set-drive-add'; add.append(iconEl('plus', 14), ' Add drive');
  const free = [...'DEFGHIJKLMNOPQRSTUVWXYZ'].find((l) => !used.has(l));
  const addFolder = () => save({ ...Object.fromEntries(Object.entries(drives).map(([k, v]) => [k.replace(/:$/, '').toUpperCase(), v])), [free]: folders[0] });
  const hint = (text) => { const h = document.createElement('span'); h.className = 'hint'; h.textContent = text; box.append(h); return h; };
  box.append(add);
  if (!canAddDisks()) {
    add.disabled = !folders.length || !free;
    add.addEventListener('click', addFolder);
    if (!folders.length) hint('A drive shows a folder of the project: create a folder first.');
    return;
  }
  // a folder of the project, or one of this device
  const kinds = document.createElement('div'); kinds.className = 'drive-kinds'; kinds.id = 'set-drive-kinds'; kinds.hidden = true;
  const kind = (id, icon, text, sub, onClick) => {
    const b = document.createElement('button'), t = document.createElement('span'), s = document.createElement('small');
    b.type = 'button'; b.id = id; t.textContent = text; s.textContent = sub; t.append(s); b.append(iconEl(icon), t);
    b.addEventListener('click', onClick); kinds.append(b);
    return b;
  };
  kind('set-drive-folder', 'files', 'A folder of the project', folders.length ? 'Saved in pasm.json' : 'Create a folder in the project first', addFolder).disabled = !folders.length;
  kind('set-drive-disk', 'states', 'A folder of this device…', 'Remembered in this browser only', async () => {
    const problem = await addDisk();
    if (problem && $('settings').open) $('set-drive-problem').textContent = problem;
  });
  add.disabled = !free;
  add.setAttribute('aria-controls', kinds.id); add.setAttribute('aria-expanded', 'false');
  add.addEventListener('click', () => { kinds.hidden = !kinds.hidden; add.setAttribute('aria-expanded', String(!kinds.hidden)); });
  box.append(kinds);
  const problem = hint(''); problem.id = 'set-drive-problem'; problem.classList.add('err'); problem.setAttribute('role', 'status');
  if (disks.length) hint('Folders of this device stay in this browser, not in pasm.json: other devices don’t have them.');
}

/** pasm.json "gamepad": a key for each button of a game controller (only changes from the default are saved). */
function renderGamepad() {
  const box = $('set-gamepad');
  if (!project) return;
  const map = resolveMap(project.config.gamepad);
  box.textContent = '';
  const pads = gamepad.connected();
  const h = document.createElement('span'); h.className = 'hint';
  h.textContent = pads.length ? `Connected: ${pads.join(', ')}` : 'No controller connected (press a button on it to wake it up).';
  box.append(h);
  for (const name of Object.keys(BUTTONS)) {
    const row = document.createElement('label'); row.className = 'row';
    const t = document.createElement('span'); t.textContent = BUTTON_LABELS[name];
    const sel = document.createElement('select'); sel.dataset.button = name;
    for (const [code, label] of Object.entries(KEY_CHOICES)) sel.append(option(code, label));
    sel.value = map[name];
    sel.disabled = !!project.configError;
    sel.addEventListener('change', () => project.setConfig({ gamepad: { [name]: sel.value === DEFAULT_MAP[name] ? undefined : sel.value } }));
    row.append(t, sel);
    box.append(row);
  }
}

let argsTimer = 0;
const saveTextSettings = () => {
  clearTimeout(argsTimer); argsTimer = 0;
  project?.setConfig({ run: { args: $('set-args').value.trim(), segment: $('set-segment').value.trim() || undefined }, output: $('set-output').value.trim() });
};
/** Typed settings are saved 500 ms after the last key; Run and closing the dialog save them right away. */
function flushSettings() { if (argsTimer) saveTextSettings(); if (memTimer) saveMemory(); }
$('set-main').addEventListener('change', () => { project?.setConfig({ main: $('set-main').value || undefined }); explorer.render(); renderTabs(); syncSyntax(); doAssemble(false); });
$('set-syntax').addEventListener('change', (e) => setSyntax(e.target.value));
for (const id of ['set-args', 'set-output', 'set-segment']) $(id).addEventListener('input', () => { clearTimeout(argsTimer); argsTimer = setTimeout(saveTextSettings, 500); });
$('set-format').addEventListener('change', () => {
  const main = project?.mainFile(activePath);
  if (!main) return;
  project.setConfig({ files: { [project.fileKey(main)]: { format: $('set-format').value || undefined } } });
  doAssemble(false);
});
$('set-mouse').addEventListener('change', () => project?.setConfig({ mouse: $('set-mouse').value === 'off' ? false : undefined }));
$('set-stdin').addEventListener('change', () => project?.setConfig({ run: { stdin: $('set-stdin').value || undefined } }));
$('set-trust').addEventListener('change', async () => { await project?.trust($('set-trust').checked); updateTrustBar(); });
$('settings').addEventListener('close', flushSettings);

// editor font size (this device)
function applyEditorFont(px) {
  const n = [13, 14, 16, 18].includes(+px) ? +px : 14;
  document.documentElement.style.setProperty('--ed-font', n + 'px');
  document.documentElement.style.setProperty('--lh', Math.round(n * 1.43) + 'px');
  editor.lineH = 0;
  editor.render();
}
applyEditorFont(store.get('edfont', '14'));
$('set-font').addEventListener('change', () => { store.set('edfont', $('set-font').value); applyEditorFont($('set-font').value); });
$('set-touch').addEventListener('change', () => { setTouchMode($('set-touch').value); store.set('touchmouse', touchMode); });
for (const [id, key] of [['set-scaling', 'scaling'], ['set-effect', 'effect']]) {
  $(id).addEventListener('change', () => { store.set(key, $(id).value); display.setOptions({ [key]: $(id).value }); });
}
$('btn-settings').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', () => { flushSettings(); $('settings').close(); });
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

/* ------------------------------------------------------------------ about */

const about = aboutVersion(VERSION);
$('about-version').textContent = $('set-version').textContent = about.version;
$('about-name').textContent = about.name;
$('about-date-row').hidden = !about.date;
$('about-date-label').textContent = about.dateLabel; $('about-date').textContent = about.date;
$('about-news').href = REPO + '/releases'; $('about-source').href = REPO; $('about-bug').href = REPO + '/issues/new';
function openAbout() { $('about-copied').textContent = ''; showUpdate(updateReady ? 'ready' : ''); $('about').showModal(); }

// Check for updates: only when asked, never by itself (#193)
let updateReady = false, staleApp = false;
if (navigator.serviceWorker?.controller) navigator.serviceWorker.addEventListener('controllerchange', () => { staleApp = true; });
function showUpdate(state, text = '') {
  updateReady = state === 'ready';
  $('about-update').textContent = updateReady ? 'Reload to update' : 'Check for updates';
  $('about-updated').textContent = text || { current: 'You have the latest version', ready: 'A new version is ready', unavailable: 'Reloading the page brings the latest version' }[state] || '';
}
$('about-update').addEventListener('click', async () => {
  if (updateReady) {
    commitEditor(); saveSession();
    await project?.flush();
    const reg = await navigator.serviceWorker.getRegistration();
    if (!takeWaitingUpdate(reg, navigator.serviceWorker, () => location.reload())) location.reload();
    return;
  }
  showUpdate('', 'Looking…');
  $('about-update').disabled = true;
  try { showUpdate(await checkForUpdate(navigator.serviceWorker, { stale: staleApp })); }
  catch (e) { showUpdate('', `Couldn't check${navigator.onLine === false ? ': you’re offline' : `: ${e.message}`}`); }
  finally { $('about-update').disabled = false; }
});
$('set-about').addEventListener('click', openAbout);
$('about-close').addEventListener('click', () => $('about').close());
$('about').addEventListener('click', (e) => { if (e.target === $('about')) $('about').close(); });
$('about-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(`${about.copy}\n${navigator.userAgent}`); $('about-copied').textContent = 'Copied'; }
  catch { $('about-copied').textContent = "The browser doesn't allow copying"; }
});

/* ------------------------------------------------------------------ explorer and run settings */

const explorer = new Explorer({
  project: () => project,
  activePath: () => activePath,
  mainPath: () => project?.mainFile(activePath),
  openFile: (path) => { openFile(path); if (!wide()) showTab('code'); },
  openExe: (path) => showDisasmPane(path), // phones: ready in the Code tab; the Files tab stays (its Run button)
  setMain: (path) => { project.setConfig({ main: path }); explorer.render(); renderTabs(); doAssemble(false); },
  runFile: (path) => { project.setConfig({ main: path }); explorer.render(); renderTabs(); runFresh(); },
  download: (name, data) => download(name, data),
  status,
  // disks: folders of this device
  canAddDisks: canAddDisks(),
  disks: () => (project?.meta.disks ?? []).filter((d) => diskLetters.get(d)).map((d) => ({ id: d.id, name: d.handle.name, letter: diskLetters.get(d), locked: lockedDisks.includes(d) })),
  listDisk: (id, path) => machine.listDisk(id, path),
  readDisk: (id, path, max) => machine.readDisk(id, path, max),
  openDiskProgram: async (id, path) => { const key = await readDiskProgram(id, path); if (key) showDisasmPane(key); },
  openDiskText: async (id, path) => { const yes = await openDiskText(id, path); if (yes && !wide()) showTab('code'); return yes; },
  diskTextOpen: (id, path) => openTabs.includes(diskKey(id, path)),
  isActiveOnDisk: (id, path) => !!activePath && activePath === diskKey(id, path),
  changeOnDisk,
  countOnDisk: (id, path) => machine.editDisk(id, 'count', path),
  runDisk,
  allowDisk: (id) => allowDisk(project.meta.disks.find((d) => d.id === id)),
  addDisk: async () => { const problem = await addDisk(); if (problem) status(problem, 'err'); },
  diskSettings: () => { openSettings(); $('set-drives').scrollIntoView({ block: 'center' }); $('set-drives').querySelector('select')?.focus(); },
});
// desktop: the explorer, snippets, debugger and export go into the sidebar and the editor area; phones: tabs
placeLayout();
updateRunButton();
$('side').dataset.view = store.get('view', 'files');
updateActivity();
$('ex-help').addEventListener('click', () => openHelp({ page: 'projects.md', anchor: 'files' }));

/** pasm.json "output": Run also writes the assembled program into the project (e.g. to run it from another program). */
function writeOutput(r) {
  const out = String(project?.config.output || '').trim();
  if (!out) return;
  const path = project.findPath(out) ?? normalize(out.replace(/\\/g, '/'));
  if (!path || project.dirs.has(path)) { status(`Output file: “${out}” is not a file name`, 'err'); return; }
  writeBuilt(path, r.bytes);
}

/* Build: the open source file's program goes into the project, next to it, without running it. */
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
// what was built in this browser ({ path: checksum }): such a file is replaced without asking, any other one isn't
const builtKey = () => 'built.' + project.id;
const builtFiles = () => { try { return JSON.parse(store.get(builtKey(), '{}')); } catch { return {}; } };
const checksum = (bytes) => { let h = 0x811c9dc5; for (const b of bytes) h = Math.imul(h ^ b, 0x01000193); return `${bytes.length}-${(h >>> 0).toString(16)}`; };
function writeBuilt(path, bytes) {
  const old = project.read(path);
  if (!old || !sameBytes(old, bytes)) project.write(path, bytes, 'ui');
  store.set(builtKey(), JSON.stringify({ ...builtFiles(), [path]: checksum(bytes) }));
}
/** The source file that Build takes: the open one (of an executable's tab: its source), or the main file when the open one is a part of that. */
function buildSource() {
  const pane = $('codemain').dataset.pane, main = ownResult?.main && SOURCE_RE.test(ownResult.main) ? ownResult.main : null;
  // (a source on a disk isn't built: the program would have to go there, too)
  const open = pane === 'disasm' && project.files.has(disasmKey) ? sourceFor(disasmKey) : project.files.has(activePath) && SOURCE_RE.test(activePath) ? activePath : null;
  return !open || ownResult?.stmts?.some((st) => st.file === open) ? main : open;
}
/** MODE13.COM for mode13.asm: a DOS name, by what the source makes; the main file's is pasm.json's "output" if there is one. */
function buildTarget(src, r) {
  const out = src === ownResult?.main ? String(project.config.output || '').trim() : '';
  const stem = stemOf(src).toUpperCase().replace(/[^A-Z0-9_$~!#%&\-{}()@'`^]/g, '').slice(0, 8) || 'PROGRAM';
  const want = out ? normalize(out.replace(/\\/g, '/')) : joinPath(parentOf(src), `${stem}.${r.format === 'mz' ? 'EXE' : r.org === 0x100 ? 'COM' : r.org === 0x7c00 ? 'IMG' : 'BIN'}`);
  return { path: want && (project.findPath(want) ?? want), chosen: !!out };
}
function build() {
  if (!project) return;
  if ($('codemain').dataset.pane !== 'disasm' && diskTexts.has(activePath) && SOURCE_RE.test(activePath)) { buildOnDisk(activePath); return; }
  commitEditor();
  flushSettings();
  doAssemble(false);
  const src = buildSource();
  if (!src) { status('Open a source file (.asm) to build it', 'err'); return; }
  const r = assembleFile(src);
  if (!r.ok) {
    const e = r.errors[0], file = e.file || src;
    showTab('code');
    openFile(file, { line: e.line });
    status(`${baseOf(src)} not built: ${file === src ? '' : `${file}, `}line ${e.line}: ${e.msg}`, 'err');
    return;
  }
  if (!r.bytes.length) { status(`${baseOf(src)} makes no bytes: nothing to build`, 'err'); return; }
  const { path, chosen } = buildTarget(src, r);
  if (!path || project.dirs.has(path)) { status(`Can’t write ${path || 'the output file'}: it’s a folder or not a file name`, 'err'); return; }
  const old = project.read(path);
  if (old && !chosen && !sameBytes(old, r.bytes) && builtFiles()[path] !== checksum(old)
    && !confirm(`There is a ${baseOf(path)} already, and Build didn’t write it (${old.length.toLocaleString('en')} bytes). Replace it with the program from ${baseOf(src)}?`)) { status(`${baseOf(path)} kept as it is`); return; }
  writeBuilt(path, r.bytes);
  explorer.render();
  renderPairBar();
  status(`${baseOf(path)} built, ${r.bytes.length.toLocaleString('en')} byte${r.bytes.length === 1 ? '' : 's'}`, 'ok');
}
$('btn-build').addEventListener('click', build);

/**
 * Build for a source file on a disk: its program goes next to it, in the folder. Its include and incbin files are read
 * from the disk too, relative to the including file, then to the disk's root.
 */
async function buildOnDisk(key) {
  const p = project, entry = diskTexts.get(key), disk = p.meta.disks?.find((d) => d.id === entry.id);
  if (!disk) return;
  const may = askFor(disk, 'readwrite'); // (right away: the browser only asks shortly after a key or a click)
  commitEditor();
  const name = baseOf(key), { id, path: srcPath } = entry;
  if (!(await may)) { status(`The browser may not write to ${diskName(disk)}: ${name} isn’t built`, 'err'); return; }
  const read = new Map(); // DOS path on the disk -> its bytes, or null: there's none
  const folder = (dos) => dos.slice(0, dos.lastIndexOf('\\') + 1);
  let r, wanted;
  do { // (the assembler can't wait: it says which files it needs, they're read, and it starts over)
    wanted = new Set();
    const find = (file, from) => {
      const rel = file.replace(/\//g, '\\').replace(/^\.\\/, '').toUpperCase();
      for (const at of [folder(from ?? srcPath) + rel, rel.replace(/^\\/, '')]) {
        if (!read.has(at)) { wanted.add(at); return { file: at, data: new Uint8Array(0) }; }
        if (read.get(at)) return { file: at, data: read.get(at) };
      }
      return null;
    };
    const include = (file, from) => {
      const got = find(file, from), open = got && diskKey(id, got.file);
      return got && { file: got.file, text: open && diskTexts.has(open) ? textOf(open) : new TextDecoder().decode(got.data) };
    };
    const binary = (file, from) => find(file, from)?.data ?? null;
    try { r = assemble(textOf(key), { syntax: p.syntaxOf(key, syntax, textOf(key)), include, binary }); } catch (e) { r = { ok: false, errors: [{ line: 1, msg: 'internal error: ' + e.message }] }; }
    for (const at of wanted) {
      let f = null;
      try { f = await machine.readDisk(id, at, TEXT_MAX); } catch { /* not a file, or not readable: not found */ }
      read.set(at, f?.data ?? null);
    }
  } while (wanted.size);
  if (project !== p) return;
  if (!r.ok) {
    const e = r.errors[0];
    if (!e.file) { showTab('code'); openFile(key, { line: e.line }); }
    status(`${name} not built: ${e.file ? `${e.file}, ` : ''}line ${e.line}: ${e.msg}`, 'err');
    return;
  }
  if (!r.bytes.length) { status(`${name} makes no bytes: nothing to build`, 'err'); return; }
  const stem = stemOf(key).toUpperCase().slice(0, 8);
  const out = `${folder(srcPath)}${stem}.${r.format === 'mz' ? 'EXE' : r.org === 0x100 ? 'COM' : r.org === 0x7c00 ? 'IMG' : 'BIN'}`;
  const outKey = diskKey(id, out), built = () => builtFiles()[outKey];
  try {
    const old = await machine.readDisk(id, out, PROGRAM_MAX);
    if (old && !sameBytes(old.data, r.bytes) && built() !== checksum(old.data)
      && !confirm(`There is a ${baseOf(outKey)} already, and Build didn’t write it (${old.size.toLocaleString('en')} bytes). Replace it with the program from ${name}?`)) { status(`${baseOf(outKey)} kept as it is`); return; }
    saveDiskText(key, { ask: true });
    if (!old) await machine.editDisk(id, 'make', folder(srcPath).slice(0, -1), baseOf(outKey), { data: r.bytes });
    else if (!sameBytes(old.data, r.bytes)) await machine.editDisk(id, 'save', out, r.bytes, { force: true });
  } catch (e) { status(`${dosKey(outKey)} isn’t written: ${e.message}`, 'err'); return; }
  store.set(builtKey(), JSON.stringify({ ...builtFiles(), [outKey]: checksum(r.bytes) }));
  diskFiles.delete(outKey);
  explorer.disksChanged();
  status(`${dosKey(outKey)} built, ${r.bytes.length.toLocaleString('en')} byte${r.bytes.length === 1 ? '' : 's'}`, 'ok');
}
$('btn-build-file').addEventListener('click', build);

/** Ctrl+S: everything is saved automatically; this writes the pending changes right away. */
async function saveNow() {
  if (!project) return;
  commitEditor();
  for (const key of unsavedTexts()) saveDiskText(key, { ask: true });
  await diskSaved;
  if (diskTexts.has(activePath)) { if (textOf(activePath) === diskTexts.get(activePath).saved) status(`Saved ${dosKey(activePath)}`, 'ok'); await project.flush(); return; }
  await project.flush();
  status(project.kind === 'folder' ? `Saved to the folder ${project.name}` : `Saved ${project.name} in this browser`, 'ok');
}

/* ------------------------------------------------------------------ export */

for (const f of FORMATS) { const o = document.createElement('option'); o.value = f.id; o.textContent = f.label; $('fmt').append(o); }
$('fmt').value = store.get('fmt', 'listing');
if (!$('fmt').value) $('fmt').value = 'listing';
$('fmt').addEventListener('change', () => { store.set('fmt', $('fmt').value); refreshExport(); });

function refreshExport() {
  const r = doAssemble(false, false, true);
  const out = $('exportout'), src = project && buildSource();
  $('btn-build-file').disabled = !src;
  $('btn-build-file').textContent = src ? `Build ${baseOf(src)} into the project` : 'Build into the project';
  if (!r.ok) { out.value = r.errors.map((e) => `Line ${e.line}: ${e.msg}`).join('\n'); $('exportinfo').textContent = 'Fix the errors first.'; return; }
  $('btn-dl-bin').disabled = !!r.batch;
  if (r.batch) { out.value = ''; $('exportinfo').textContent = 'The main file is a batch file: there is no program to export.'; return; }
  const f = FORMATS.find((x) => x.id === $('fmt').value) || FORMATS[0];
  out.value = f.make(r);
  const com = r.org === 0x100, exe = r.format === 'mz';
  $('exportinfo').textContent = exe ? `${r.bytes.length} bytes (header ${r.mz.headerSize}, ${r.mz.relocs} relocation${r.mz.relocs === 1 ? '' : 's'}). Downloads as a DOS .EXE program.`
    : `${r.bytes.length} bytes, org 0x${hex(r.org, 4)}. ${com ? 'Downloads as a DOS .COM program.' : 'Downloads as a raw .BIN.'}`;
  $('btn-dl-bin').textContent = exe ? 'Download .EXE' : com ? 'Download .COM' : 'Download .BIN';
}
$('btn-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('exportout').value); status('Copied', 'ok'); }
  catch { $('exportout').select(); document.execCommand && document.execCommand('copy'); status('Copied', 'ok'); }
});
const baseName = () => (baseOf(ownResult?.main || 'program').replace(/\.[^.]*$/, '') || 'program').replace(/[^\w.-]+/g, '_').slice(0, 8) || 'program';
$('btn-dl-bin').addEventListener('click', () => {
  const r = doAssemble(false);
  if (!r.ok) return;
  download(baseName() + (r.format === 'mz' ? '.exe' : r.org === 0x100 ? '.com' : '.bin'), r.bytes);
});
$('btn-dl-txt').addEventListener('click', () => {
  const f = FORMATS.find((x) => x.id === $('fmt').value) || FORMATS[0];
  download(baseName() + '-' + f.id + '.txt', $('exportout').value, 'text/plain');
});

/* ------------------------------------------------------------------ menu bar (desktop) */

const noProject = () => !project;
menuBar($('menubar'), [
  { label: 'File', items: () => [
    { label: 'New file…', action: () => explorer.create(false), disabled: noProject() },
    { label: 'New project…', action: () => $('ld-new').click() },
    ...('showDirectoryPicker' in window ? [{ label: 'Open folder…', action: () => $('ld-folder').click() }] : []),
    { label: 'Import…', action: () => $('ld-import').click() },
    { label: 'Open URL…', action: () => openFromUrl() },
    '-',
    { label: 'All projects…', action: () => showLanding() },
    { label: 'Rename project…', action: () => landingActions.rename(project.meta), disabled: noProject() },
    { label: 'Download project (.zip)', action: () => landingActions.download(project.meta), disabled: noProject() },
    { label: 'Save', kbd: 'Ctrl+S', action: saveNow, disabled: noProject() },
    '-',
    { label: 'Export…', action: () => showTab('export'), disabled: noProject() },
    { label: 'Settings…', action: openSettings },
    '-',
    { label: 'Close project', action: () => closeProject(), disabled: noProject() },
  ] },
  { label: 'Edit', items: () => [
    { label: 'Undo', kbd: 'Ctrl+Z', action: () => { editor.ta.focus(); editor.undo(); } },
    { label: 'Redo', kbd: 'Ctrl+Y', action: () => { editor.ta.focus(); editor.redo(); } },
    '-',
    { label: 'Fold here', kbd: 'Ctrl+Shift+[', action: () => { editor.foldHere(true); editor.ta.focus({ preventScroll: true }); }, disabled: !activePath },
    { label: 'Fold all', action: () => editor.foldAll(true), disabled: !activePath },
    { label: 'Unfold all', action: () => editor.foldAll(false), disabled: !editor.folded },
    '-',
    { label: 'Snippets', action: () => setView('snippets') },
    { label: 'Toggle breakpoint', kbd: 'F2', action: toggleBreakpointAtCursor, disabled: !activePath },
  ] },
  { label: 'View', items: () => [
    { label: 'Files', action: () => setView('files') },
    { label: 'Sections', action: () => setView('sections') },
    { label: 'Snippets', action: () => setView('snippets') },
    { label: 'Debug', action: () => setView('debug') },
    { label: 'Export', action: () => showTab('export'), disabled: noProject() },
    { label: 'Disassembly', action: showDisasmPane, disabled: noProject() },
    '-',
    { label: $('side').hidden ? 'Show the sidebar' : 'Hide the sidebar', action: () => { $('side').hidden = !$('side').hidden; updateActivity(); } },
    { label: 'Screen', action: showScreen },
  ] },
  { label: 'Run', items: () => [
    { label: 'Run', kbd: 'Ctrl+Enter', action: runFresh, disabled: noProject() },
    { label: 'Build', kbd: 'Ctrl+Shift+B', action: build, disabled: noProject() },
    { label: running ? 'Pause' : 'Continue', kbd: 'F9', action: toggleRun, disabled: noProject() },
    { label: 'Step into', kbd: 'F7', action: stepInto, disabled: noProject() },
    { label: 'Step over', kbd: 'F8', action: stepOver, disabled: noProject() },
    { label: 'Restart', kbd: 'Ctrl+F2', action: resetProgram, disabled: noProject() },
    '-',
    { label: 'Toggle breakpoint', kbd: 'F2', action: toggleBreakpointAtCursor, disabled: !activePath },
    { label: 'Show the screen', action: showScreen },
    { label: 'Saved states…', action: openStates, disabled: noProject() },
    '-',
    { label: machine.muted ? 'Sound on' : 'Sound off', action: () => $('btn-sound').click() },
  ] },
  { label: 'Help', items: () => [
    { label: 'Contents', kbd: 'F1', action: () => openHelp({ page: 'index.md' }) },
    { label: 'Getting started', action: () => openHelp({ page: 'getting-started.md' }) },
    { label: 'Projects', action: () => openHelp({ page: 'projects.md' }) },
    { label: 'Instructions', action: () => openHelp({ page: 'instructions.md' }) },
    { label: 'BIOS and DOS', action: () => openHelp({ page: 'bios-dos.md' }) },
    { label: 'Debugger', action: () => openHelp({ page: 'debugger.md' }) },
    '-',
    { label: 'About PocketASM', action: openAbout },
  ] },
]);

/* ------------------------------------------------------------------ start up */

store.del('token'); // remove a GitHub token remembered by the former gist feature
render();
updateDebug(true);
showTab('code');

/**
 * Before projects, the app had one program (localStorage) and one drive C: (IndexedDB). The first start with projects
 * moves both into a browser project "Scratch"; a fresh install gets one with the first example.
 */
async function migrate() {
  const files = {};
  for (const [k, v] of Object.entries(await readOldDriveC())) files[k] = v;
  let main = store.get('name', '') || 'main.asm';
  if (!isValidName(main)) main = 'main.asm';
  if (Object.keys(files).some((k) => k.toLowerCase() === main.toLowerCase())) main = 'main.asm';
  files[main] = store.get('src', '') || dialect(EXAMPLES[0].code);
  files[CONFIG_FILE] = JSON.stringify({ main, syntax }, null, 2) + '\n';
  const meta = await createBrowserProject('Scratch', files);
  try { const bps = JSON.parse(store.get('bps', '[]')); if (bps.length) store.set('session.' + meta.id, JSON.stringify({ tabs: [main], active: main, bps: { [main]: bps } })); } catch { /* ignore */ }
  store.set('migrated', '1');
  return meta;
}

async function startup() {
  let list = await listProjects();
  if (!list.length && !store.get('migrated')) { await openProject(await migrate()); return; }
  // reopen the last project (VS Code style); after "close project" or without access to the folder: the landing screen
  const meta = list.find((p) => p.id === store.get('lastProject'));
  if (meta && !(await needsPermission(meta))) { if (await openProject(meta, { ask: false })) return; }
  await showLanding();
}
startup().then(openShared).finally(() => { started = true; bootDone(); });
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js')
    .then((reg) => takeWaitingUpdate(reg, navigator.serviceWorker, () => location.reload())) // (a new version: at startup, never mid-session)
    .catch(() => { /* offline support is optional */ });
}
window.__pocketasm = {
  machine, editor, midi, openHelp, runFresh, stepInto, stepOver, openFile, explorer,
  get result() { return result; }, get project() { return project; }, get activePath() { return activePath; },
  get settled() { return started && !opening; },
  canvas: display.frame, screen: canvas, display, saveState, saveResume, openStates, get pendingResume() { return pendingResume; }, get touchMode() { return touchMode; }, get screenWindow() { return screenWin && !screenWin.closed ? screenWin : null; },
};
