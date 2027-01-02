// describe.js - what a disassembled program does, as comments for its source (disasm-source.js).
//
// Facts: an interrupt or a port gets a comment where the register that selects the function (AH, DX, ...) is known.
// Guesses, marked "probably": a few patterns, such as a loop that waits for the vertical retrace.
// 1. Values: AX, BX, CX, DX, DS and ES are followed through the program. Where paths meet, a value stays only if all of
//    them agree; after a call nothing is known.
// 2. Lines: `int 0x21` with AH = 3Dh is "DOS: open a file".
// 3. Routines: what their own lines do, what the routines they call do, and how many places call them; and the
//    parameters they take (params.js).

import { parameters } from './params.js';

const h2 = (v) => v.toString(16).toUpperCase().padStart(2, '0') + 'h';
const list = (text) => new Map(text.trim().split('\n').map((l) => { const m = /^\s*([0-9A-F]+) (.*)$/.exec(l); return [parseInt(m[1], 16), m[2]]; }));

const DOS = list(`
  00 end the program
  01 read a key, with echo
  02 write a character
  05 print a character
  06 read a key or write a character
  07 read a key
  08 read a key
  09 write a text
  0A read a line
  0B is there a key?
  0C empty the keyboard buffer, then read
  0D flush the disk buffers
  0E select the drive
  0F open a file (FCB)
  10 close a file (FCB)
  11 find the first file (FCB)
  12 find the next file (FCB)
  13 delete a file (FCB)
  14 read from a file (FCB)
  15 write to a file (FCB)
  16 create a file (FCB)
  17 rename a file (FCB)
  19 get the current drive
  1A set the disk transfer address
  1B get drive information
  1C get drive information
  25 set an interrupt vector
  26 create a PSP
  29 parse a file name
  2A get the date
  2B set the date
  2C get the time
  2D set the time
  2F get the disk transfer address
  30 get the DOS version
  31 end and stay resident
  33 Ctrl+Break checking
  34 get the address of the InDOS flag
  35 get an interrupt vector
  36 get the free disk space
  38 country information
  39 create a directory
  3A remove a directory
  3B change the directory
  3C create a file
  3D open a file
  3E close a file
  3F read from a file
  40 write to a file
  41 delete a file
  42 move the file position
  43 file attributes
  44 device control (IOCTL)
  45 duplicate a file handle
  46 redirect a file handle
  47 get the current directory
  48 allocate memory
  49 free memory
  4A resize a memory block
  4B run or load a program
  4C end the program
  4D get the exit code of the last program
  4E find the first file
  4F find the next file
  50 set the current PSP
  51 get the current PSP
  52 get the list of lists
  56 rename a file
  57 file date and time
  58 memory allocation strategy
  59 get extended error information
  5A create a temporary file
  5B create a new file
  62 get the current PSP
  67 set the number of file handles`);
const VIDEO = list(`
  00 set the video mode
  01 set the cursor's shape
  02 move the cursor
  03 get the cursor's position
  05 select the page
  06 scroll up
  07 scroll down
  08 read the character at the cursor
  09 write a character with its colour
  0A write a character
  0B set the CGA palette
  0C set a pixel
  0D read a pixel
  0E write a character (teletype)
  0F get the video mode
  10 palette
  11 fonts
  12 video information and settings
  13 write a text
  1A get the display's type
  1B get the video state
  4F VESA`);
const MODES = list(`
  00 40x25 text
  01 40x25 text
  02 80x25 text
  03 80x25 text
  04 320x200, 4 colours
  05 320x200, 4 colours
  06 640x200, 2 colours
  07 80x25 text, monochrome
  0D 320x200, 16 colours
  0E 640x200, 16 colours
  0F 640x350, monochrome
  10 640x350, 16 colours
  11 640x480, 2 colours
  12 640x480, 16 colours
  13 320x200, 256 colours`);
const VESA = list(`
  00 get controller information
  01 get mode information
  02 set the video mode
  03 get the video mode
  05 select the memory bank
  06 line length
  07 display start
  08 palette width
  09 palette`);
const PALETTE = list(`
  00 set a palette register
  01 set the border colour
  02 set all palette registers
  03 blinking or bright backgrounds
  10 set a palette colour
  12 set several palette colours
  15 read a palette colour
  17 read several palette colours`);
const KEYBOARD = list(`
  00 wait for a key
  01 is there a key?
  02 get the Shift keys
  10 wait for a key
  11 is there a key?
  12 get the Shift keys`);
const TIME = list(`
  00 read the tick counter
  01 set the tick counter
  02 read the clock's time
  04 read the clock's date`);
const DISK = list(`
  00 reset the drive
  02 read sectors
  03 write sectors
  08 get the drive's geometry`);
const SYSTEM = list(`
  86 wait
  87 copy extended memory
  88 get the size of extended memory`);
const MOUSE = list(`
  00 reset
  01 show the pointer
  02 hide the pointer
  03 get the position and buttons
  04 set the position
  05 button presses
  06 button releases
  07 set the horizontal range
  08 set the vertical range
  09 set the graphics pointer
  0A set the text pointer
  0B get the movement
  0C set the event handler
  0F set the speed
  21 reset`);
const EMS = list(`
  40 get the status
  41 get the page frame's segment
  42 get the number of pages
  43 allocate pages
  44 map a page
  45 free pages
  46 get the version
  47 save the page map
  48 restore the page map
  4B get the number of handles
  4C get a handle's pages
  4D get all handles' pages
  4E save or restore the page map
  50 map several pages
  51 resize an allocation
  53 a handle's name
  57 copy or exchange memory
  58 get the mappable addresses`);
const VECTORS = list(`
  00 divide error
  01 single step
  03 breakpoint
  04 overflow
  08 timer
  09 keyboard
  0B COM2
  0C COM1
  0F IRQ 7
  10 video
  13 disk
  16 keyboard services
  1B Ctrl+Break
  1C timer tick
  21 DOS
  23 Ctrl+C
  24 critical error
  2F multiplex
  33 mouse`);
/** By interrupt number: what it's called, and its functions by AH. */
const BIOS = new Map([[0x10, ['BIOS video', VIDEO]], [0x13, ['BIOS disk', DISK]], [0x15, ['BIOS', SYSTEM]], [0x16, ['BIOS keyboard', KEYBOARD]], [0x1a, ['BIOS time', TIME]], [0x21, ['DOS', DOS]], [0x67, ['EMS', EMS]]]);

/** Ports: [first, last, device, what (reading)[, what (writing)]]. */
const PORTS = [
  [0x00, 0x0f, 'DMA', 'controller 1'], [0x20, 0x20, 'interrupt controller', 'status', 'command'], [0x21, 0x21, 'interrupt controller', 'mask'],
  [0x40, 0x40, 'timer', 'counter 0 (IRQ 0)'], [0x41, 0x41, 'timer', 'counter 1'], [0x42, 0x42, 'timer', 'counter 2 (speaker)'], [0x43, 0x43, 'timer', 'mode'],
  [0x60, 0x60, 'keyboard', 'scan code', 'data'], [0x61, 0x61, 'speaker', 'control'], [0x64, 0x64, 'keyboard', 'status', 'command'],
  [0x70, 0x70, 'CMOS clock', 'index'], [0x71, 0x71, 'CMOS clock', 'data'], [0x81, 0x8f, 'DMA', 'page'], [0x92, 0x92, 'system', 'A20 gate'],
  [0xa0, 0xa0, 'interrupt controller 2', 'status', 'command'], [0xa1, 0xa1, 'interrupt controller 2', 'mask'], [0xc0, 0xdf, 'DMA', 'controller 2'],
  [0x201, 0x201, 'joystick', 'position and buttons', 'start measuring'],
  [0x330, 0x330, 'MIDI (MPU-401)', 'data'], [0x331, 0x331, 'MIDI (MPU-401)', 'status', 'command'], [0x378, 0x37a, 'printer port', 'LPT1'],
  [0x388, 0x388, 'AdLib', 'status', 'register index'], [0x389, 0x389, 'AdLib', 'data'],
  [0x3b4, 0x3b4, 'VGA', 'CRTC index'], [0x3b5, 0x3b5, 'VGA', 'CRTC data'], [0x3ba, 0x3ba, 'VGA', 'status (retrace)', 'feature control'],
  [0x3c0, 0x3c0, 'VGA', 'attribute controller'], [0x3c1, 0x3c1, 'VGA', 'attribute data'], [0x3c2, 0x3c2, 'VGA', 'input status', 'miscellaneous output'],
  [0x3c4, 0x3c4, 'VGA', 'sequencer index'], [0x3c5, 0x3c5, 'VGA', 'sequencer data'], [0x3c6, 0x3c6, 'VGA', 'palette mask'],
  [0x3c7, 0x3c7, 'VGA', 'palette state', 'palette index to read'], [0x3c8, 0x3c8, 'VGA', 'palette index'], [0x3c9, 0x3c9, 'VGA', 'palette data'],
  [0x3cc, 0x3cc, 'VGA', 'miscellaneous output'], [0x3ce, 0x3ce, 'VGA', 'graphics controller index'], [0x3cf, 0x3cf, 'VGA', 'graphics controller data'],
  [0x3d4, 0x3d4, 'VGA', 'CRTC index'], [0x3d5, 0x3d5, 'VGA', 'CRTC data'], [0x3d8, 0x3d8, 'CGA', 'mode'], [0x3d9, 0x3d9, 'CGA', 'colours'],
  [0x3da, 0x3da, 'VGA', 'status (retrace)', 'feature control'], [0x3f8, 0x3ff, 'serial port', 'COM1'], [0x2f8, 0x2ff, 'serial port', 'COM2'],
];
/** The registers behind an index port, for `out dx, al` / `out dx, ax` with a known index. */
const INDEXED = new Map([
  [0x3c4, ['reset', 'clocking mode', 'map mask (planes to write)', 'font select', 'memory mode']],
  [0x3ce, ['set/reset', 'enable set/reset', 'colour compare', 'rotate and function', 'plane to read', 'mode', 'miscellaneous', 'colour don\'t care', 'bit mask']],
  [0x3d4, ['horizontal total', 'horizontal display end', 'horizontal blank start', 'horizontal blank end', 'horizontal retrace start', 'horizontal retrace end',
    'vertical total', 'overflow', 'preset row scan', 'maximum scan line', 'cursor start', 'cursor end', 'start address (high)', 'start address (low)', 'cursor position (high)',
    'cursor position (low)', 'vertical retrace start', 'vertical retrace end', 'vertical display end', 'line offset', 'underline location', 'vertical blank start', 'vertical blank end', 'mode control', 'line compare']],
]);
INDEXED.set(0x3b4, INDEXED.get(0x3d4));

const SEGMENTS = new Map([[0xa000, 'graphics memory'], [0xb000, 'text memory (monochrome)'], [0xb800, 'text memory'], [0x40, 'BIOS data']]);

/* ------------------------------------------------------------------ values */

// a state: the bytes AL AH BL BH CL CH DL DH, then DS and ES; null: not known
const R8 = { al: 0, ah: 1, bl: 2, bh: 3, cl: 4, ch: 5, dl: 6, dh: 7 }, R16 = { ax: 0, bx: 2, cx: 4, dx: 6 }, DS = 8, ES = 9;
const NONE = Array(10).fill(null);
const START = NONE.map((v, i) => (i < 2 ? 0 : v)); // DOS starts a program with AX = 0 (small programs rely on it)
const word = (s, r) => (s[r] === null || s[r + 1] === null ? null : s[r] | (s[r + 1] << 8));
const setWord = (s, r, v) => { s[r] = v === null ? null : v & 0xff; s[r + 1] = v === null ? null : (v >> 8) & 0xff; };
const get = (s, name) => (name in R8 ? s[R8[name]] : name in R16 ? word(s, R16[name]) : name === 'ds' ? s[DS] : name === 'es' ? s[ES] : null);
function set(s, name, v) {
  if (name in R8) s[R8[name]] = v === null ? null : v & 0xff;
  else if (name in R16) setWord(s, R16[name], v);
  else if (/^e[a-d]x$/.test(name)) setWord(s, R16[name.slice(1)], v);
  else if (name === 'ds') s[DS] = v;
  else if (name === 'es') s[ES] = v;
}
const KEEPS = /^(push\w*|cmp|test|nop|cli|sti|cld|std|clc|stc|cmc|sahf|popfd?|out|j\w+|stos[bwd]|movs[bwd]|cmps[bwd]|scas[bwd]|outs[bwd]|leave|enter|bt|f\w+|wait)$/;
const WRITES_FIRST = /^(mov|movzx|movsx|add|or|adc|sbb|and|sub|xor|shl|sal|shr|sar|rol|ror|rcl|rcr|shld|shrd|inc|dec|neg|not|lea|pop|in|set\w+|bts|btr|btc|bsf|bsr|bswap)$/;

/** What an instruction does to a state (changed in place). fixed: its immediate is a segment the loader fixes up. */
function step(s, text, fixed) {
  let t = text;
  const rep = /^rep(?:n?[ez])? /.exec(t);
  if (rep) { t = t.slice(rep[0].length); setWord(s, 4, null); }
  const sp = t.indexOf(' '), mn = sp < 0 ? t : t.slice(0, sp);
  const [a, b] = sp < 0 ? [] : t.slice(sp + 1).split(',');
  if (KEEPS.test(mn)) return;
  if (WRITES_FIRST.test(mn)) {
    let v = null;
    if (mn === 'mov' && !fixed) v = /^(0x[0-9a-f]+|\d+)$/.test(b) ? Number(b) : get(s, b);
    else if ((mn === 'xor' || mn === 'sub') && a === b) v = 0;
    else if (mn === 'inc' || mn === 'dec') { v = get(s, a); if (v !== null) v += mn === 'inc' ? 1 : -1; }
    set(s, a, v);
  } else if (mn === 'lds' || mn === 'les') { set(s, a, null); s[mn === 'lds' ? DS : ES] = null; }
  else if (/^lods/.test(mn)) setWord(s, 0, null);
  else if (mn === 'xlatb') s[0] = null;
  else if (mn === 'cbw' || mn === 'lahf') s[1] = null;
  else if (mn === 'cwd' || mn === 'cdq') setWord(s, 6, null);
  else if (/^loop/.test(mn)) setWord(s, 4, null);
  else if (/^(mul|imul|div|idiv)$/.test(mn)) { setWord(s, 0, null); setWord(s, 6, null); if (a in R16 || a in R8 || /^e/.test(a)) set(s, a, null); }
  else if (mn === 'xchg') { const x = get(s, a), y = get(s, b); set(s, a, y); set(s, b, x); }
  else if (mn === 'int') { const ds = s[DS]; s.fill(null); s[DS] = ds; }
  else s.fill(null); // a call, or something not listed here
}

/**
 * insns: Map position -> { text, len, to (the position a jump or call goes to, or undefined), fixed }; entry: where the
 * program starts; roots: positions reached in other ways (jump tables, interrupt handlers, ...).
 * Returns Map position -> the state before that instruction.
 */
function values(insns, entry, roots) {
  const states = new Map(), work = [];
  const reach = (p, s) => {
    if (!insns.has(p)) return;
    const old = states.get(p);
    if (!old) { states.set(p, s.slice()); work.push(p); return; }
    let changed = false;
    for (let i = 0; i < 10; i++) if (old[i] !== null && old[i] !== s[i]) { old[i] = null; changed = true; }
    if (changed) work.push(p);
  };
  const run = () => { while (work.length) {
    const p = work.pop(), { text, len, to, fixed } = insns.get(p), s = states.get(p).slice();
    if (/^call/.test(text)) { if (to !== undefined) reach(to, NONE); } else if (to !== undefined) {
      const j = s.slice();
      if (/^loop/.test(text)) setWord(j, 4, null);
      reach(to, j);
    }
    if (/^(jmp|ret|retf|iret\w?|hlt)\b/.test(text)) continue;
    step(s, text, fixed);
    reach(p + len, s);
  } };
  for (const p of roots) reach(p, NONE);
  reach(entry, START);
  run();
  for (const p of insns.keys()) if (!states.has(p)) { reach(p, NONE); run(); }
  return states;
}

/* ------------------------------------------------------------------ lines */

/** { group, what, more }: "group: what more"; `more` is only for the line, not for the routine's summary. */
function interrupt(n, s, textAt) {
  const ah = s[1], al = s[0];
  if (n === 0x20) return { group: 'DOS', what: 'end the program' };
  if (n === 0x27) return { group: 'DOS', what: 'end and stay resident' };
  if (n === 0x11) return { group: 'BIOS', what: 'get the equipment' };
  if (n === 0x12) return { group: 'BIOS', what: 'get the memory size' };
  // (what compilers and linkers use them for: nothing the machine defines)
  if (n === 0x3f) return { group: 'usually', what: 'the overlay manager' };
  if (n >= 0x34 && n <= 0x3d) return { group: 'usually', what: 'the floating-point emulator' };
  if (n === 0x2f) { const what = { 0x43: { 0: 'is there a driver?', 0x10: 'get the driver\'s address' }[al] }[ah]; return what ? { group: 'XMS', what } : null; }
  if (n === 0x33) { const what = ah === 0 && al !== null ? MOUSE.get(al) : undefined; return what && { group: 'mouse', what }; }
  const [group, functions] = BIOS.get(n) ?? [];
  let what = ah === null ? undefined : functions?.get(ah);
  if (!what) return null;
  let more = '';
  if (n === 0x10 && al !== null) {
    if (ah === 0) { const m = al & 0x7f; more = ` ${h2(m)}${MODES.has(m) ? ` (${MODES.get(m)})` : ''}`; }
    if (ah === 0x10 && PALETTE.has(al)) what = PALETTE.get(al);
    if (ah === 0x4f && VESA.has(al)) { what = 'VESA: ' + VESA.get(al); const bx = word(s, 2); if (al === 2 && bx !== null) more = ' ' + h2(bx & 0x3fff); }
  }
  if (n === 0x21) {
    if ((ah === 0x25 || ah === 0x35) && al !== null) more = ` ${h2(al)}${VECTORS.has(al) ? ` (${VECTORS.get(al)})` : ''}`;
    if (ah === 0x40 && s[2] !== null && s[3] === 0) { if (s[2] === 1) what = 'write to the screen (standard output)'; else if (s[2] === 2) what = 'write to the screen (standard error)'; }
    if (ah === 0x4c && al !== null) more = `, exit code ${al}`;
    if (ah === 0x3d && al !== null && (al & 7) < 3) more = [' to read', ' to write', ' to read and write'][al & 7];
    const dx = word(s, 6);
    if (dx !== null && (ah === 9 || (ah >= 0x39 && ah <= 0x3d) || ah === 0x41 || ah === 0x43 || ah === 0x4b || ah === 0x4e || ah === 0x56 || ah === 0x5b)) {
      const text = textAt(dx, ah === 9 ? 0x24 : 0);
      if (text) more += `: "${text}"`;
    }
  }
  return { group, what, more };
}

function port(n, write, s, wide) {
  const e = PORTS.find(([a, b]) => n >= a && n <= b);
  if (!e) return null;
  const [, , group, reading, writing = reading] = e, what = write ? writing : reading;
  const name = write && s[0] !== null ? INDEXED.get(n)?.[s[0]] : undefined;
  if (name) return { group, what: what.replace(' index', '') + ': ' + name, more: wide && s[1] !== null ? ' = ' + h2(s[1]) : '' };
  return { group, what };
}

function line(text, s, textAt) {
  let m;
  if ((m = /^int (0x[0-9a-f]+|\d+)$/.exec(text))) return interrupt(Number(m[1]), s, textAt);
  if ((m = /^(?:in (e?a[lx]),(\w+)|out (\w+),(e?a[lx]))$/.exec(text))) {
    const at = m[2] ?? m[3], n = at === 'dx' ? word(s, 6) : Number(at);
    return n === null ? null : port(n, m[3] !== undefined, s, (m[1] ?? m[4]) !== 'al');
  }
  if ((m = /^mov (ds|es),(\w+)$/.exec(text))) {
    const what = SEGMENTS.get(get(s, m[2]));
    return what ? { group: 'uses', what, line: `${m[1].toUpperCase()} = ${what}` } : null;
  }
  return null;
}

/* ------------------------------------------------------------------ patterns (guesses) */

const SCREEN = new Set([0xa000, 0xb800, 0xb000]);

/** Map position -> what the instructions there probably do, from how they're used together. */
function patterns(insns, states) {
  const found = new Map();
  const jumps = [...insns].filter(([p, { text, to }]) => to !== undefined && to <= p && !text.startsWith('call'));
  const inLoop = (p) => jumps.some(([q, { to }]) => to <= p && p < q);
  let timer = false;
  for (const [p, { text, len }] of [...insns].sort((a, b) => a[0] - b[0])) {
    const s = states.get(p), m = /^(?:rep )?(movs|stos|outs)[bwd]$|^(in|out) (\w+),(\w+)$/.exec(text);
    if (!m) continue;
    const port = m[2] === 'in' ? m[4] : m[3], n = port === 'dx' ? word(s, 6) : Number(port);
    if (m[2] === 'in' && n === 0x3da) {
      // in al,dx / test al,8 / jz back
      const test = insns.get(p + len), jump = test && insns.get(p + len + test.len);
      const bit = /^(?:test|and) al,(\w+)$/.exec(test?.text ?? '');
      if (bit && Number(bit[1]) === 8 && jump && jump.to === p) found.set(p, 'waits for the vertical retrace');
    } else if (m[2] === 'out' && n === 0x3c9 && inLoop(p)) found.set(p, 'sets the palette');
    else if (m[2] === 'out' && n === 0x40 && !timer) { timer = true; found.set(p, 'changes how often the timer ticks'); }
    else if (!text.startsWith('rep ')) continue;
    else if (m[1] === 'outs' && word(s, 6) === 0x3c9) found.set(p, 'sets the palette');
    else if (m[1] === 'movs' && SCREEN.has(s[ES]) && s[DS] !== s[ES]) found.set(p, 'copies a block to the screen');
    else if (m[1] === 'stos' && SCREEN.has(s[ES])) found.set(p, word(s, 0) === 0 && s[ES] === 0xa000 ? 'clears the screen' : 'fills screen memory');
  }
  return found;
}

/* ------------------------------------------------------------------ routines */

const MAX = 6, MAX_CALLED = 4; // what a summary lists at most: of the routine itself, and of those it calls

/** ["DOS: open a file", "DOS: close a file", "VGA: palette index"] -> "DOS: open a file, close a file. VGA: palette index" */
function sentence(facts, max) {
  const groups = new Map();
  for (const { group, what } of facts.slice(0, max)) groups.set(group, [...(groups.get(group) ?? []), what]);
  const verb = { uses: 'Uses', usually: 'Uses (usually)', probably: 'Probably:' };
  return [...groups].map(([g, w]) => `${verb[g] ?? g + ':'} ${w.join(', ')}`).join('. ') + (facts.length > max ? ', ...' : '');
}

/**
 * insns, entry, roots: see values(); routines: positions where routines start besides the call targets and the entry;
 * textAt(position, dx, end): the text at DS:DX there up to the byte `end`, or null; names:
 * position -> the name of a library routine; watcom: the program has Watcom C's runtime.
 * Returns { lines: Map position -> comment, routines: Map position -> [sentences], states (see values()) }.
 */
export function describe(insns, entry, roots, routines, textAt, names, watcom) {
  const states = values(insns, entry, roots);
  const facts = new Map(), lines = new Map();
  for (const [p, { text }] of insns) {
    if (!/^(int|in|out|mov [de]s,)/.test(text)) continue;
    const f = line(text, states.get(p), (dx, end) => textAt(p, dx, end));
    if (!f) continue;
    facts.set(p, [f]);
    lines.set(p, f.line ?? `${f.group}: ${f.what}${f.more ?? ''}`);
  }
  for (const [p, what] of patterns(insns, states)) {
    facts.set(p, [...(facts.get(p) ?? []), { group: 'probably', what }]);
    lines.set(p, `${lines.has(p) ? lines.get(p) + '; ' : ''}probably ${what}`);
  }

  const calls = new Map(); // routine -> number of calls
  for (const { text, to } of insns.values()) if (to !== undefined && /^call/.test(text) && insns.has(to)) calls.set(to, (calls.get(to) ?? 0) + 1);
  const starts = new Set([entry, ...routines, ...calls.keys()]);
  const own = new Map(), callees = new Map();
  for (const start of starts) {
    const seen = new Set(), todo = [start], next = new Set(), at = [];
    while (todo.length) {
      let p = todo.pop();
      while (insns.has(p) && !seen.has(p)) {
        if (p !== start && starts.has(p)) { next.add(p); break; } // goes on in another routine
        seen.add(p);
        const { text, len, to } = insns.get(p);
        if (facts.has(p)) at.push(p);
        if (to !== undefined) { if (/^call/.test(text)) { if (to !== start) next.add(to); } else todo.push(to); }
        if (/^(jmp|ret|retf|iret\w?|hlt)\b/.test(text)) break;
        p += len;
      }
    }
    const found = new Map();
    for (const p of at.sort((a, b) => a - b)) for (const f of facts.get(p)) found.set(f.group + f.what, f);
    own.set(start, found); callees.set(start, next);
  }

  const takes = parameters(insns, starts, entry, names, watcom);
  const out = new Map();
  for (const start of starts) {
    const mine = own.get(start), theirs = new Map(), seen = new Set([start]);
    // what it does through others: up to 3 calls deep, the nearest first
    let level = [...callees.get(start)];
    for (let depth = 0; depth < 3 && level.length && theirs.size <= MAX_CALLED; depth++) {
      const next = new Set();
      for (const c of level) {
        if (seen.has(c) || !own.has(c)) continue;
        seen.add(c);
        for (const [k, f] of own.get(c)) if (!mine.has(k)) theirs.set(k, f);
        for (const n of callees.get(c)) next.add(n);
      }
      level = [...next];
    }
    const n = calls.get(start), text = [];
    if (mine.size) text.push(sentence([...mine.values()], MAX));
    if (theirs.size) text.push('Through routines it calls: ' + sentence([...theirs.values()], MAX_CALLED));
    if (n) text.push(`Called from ${n === 1 ? '1 place' : n + ' places'}`);
    text.push(...(takes.get(start) ?? []));
    if (text.length) out.set(start, text);
  }
  return { lines, routines: out, states };
}

/** The text at `at(i)`, i = 0, 1, ..., up to the byte `end`: printable characters, at most 40; null if it isn't text. */
export function textFrom(at, end) {
  let s = '';
  for (let i = 0; i < 200; i++) {
    const c = at(i);
    if (c === end) return s.trim() ? s.trimEnd() : null;
    if (c === 13 || c === 10 || c === 9) { if (s.trim()) return s.trimEnd() + '...'; s = ''; continue; }
    if (c === undefined || c < 0x20 || c > 0x7e) return null;
    s += String.fromCharCode(c);
    if (s.length > 40) return s.slice(0, 40).trimEnd() + '...';
  }
  return null;
}
