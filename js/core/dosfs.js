// core/dosfs.js - the DOS file system: drives, directories, files, file handles and the INT 21h functions on them.
//
// Drive C: is a virtual drive (kept in memory here; the worker saves it in IndexedDB), D: is a folder of the host
// when one is mounted. Names are DOS 8.3 names in upper case. The emulator core calls int21() for the file,
// directory and handle functions; console I/O on the character devices stays in the core (int21 returns
// 0x100 + device number for that). A drive can also be a folder of the device that's read bit by bit (diskdrive.js): a
// call that needs something from it which isn't there yet returns WAIT, and the core tries it again.
import { DOS_SEG } from '../x86.js';

export const ERR = { FUNCTION: 1, NOT_FOUND: 2, PATH: 3, TOO_MANY: 4, DENIED: 5, HANDLE: 6, DRIVE: 0x0f, CURDIR: 0x10, NO_MORE: 0x12, NOT_READY: 0x15, EXISTS: 0x50 };
export const ATTR = { READONLY: 1, HIDDEN: 2, SYSTEM: 4, VOLUME: 8, DIR: 0x10, ARCHIVE: 0x20 };
const DEVICES = { CON: 'CON', NUL: 'NUL', PRN: 'PRN', AUX: 'AUX', LPT1: 'PRN', COM1: 'AUX', CLOCK$: 'NUL' };
const DEV_NUMBER = { CON: 1, AUX: 3, PRN: 4 }; // device numbers for the core's console I/O (CON reads are device 0)
const MAX_HANDLES = 20;
const MAX_PROGRAM = 1 << 20; // as much of a program file as DOS could load
const CHILD_END = 0x1000; // the core's event: a program started with EXEC ended
const WAIT = 0x4000; // int21() returns it: nothing is done yet, call it again (Machine::HOST_WAIT)
const STDOUT = 0x2000; // int21(): from the core, a character (the low byte) for standard output
const STDIN = 0x2100, STDIN_READY = 0x2101; // int21(): from the core, the next byte of a redirected input; is there one?

/** Is `data` an .exe (MZ, or ZM from very old linkers)? DOS decides by the signature, not by the name. */
export const isExe = (data) => data.length >= 2 && ((data[0] === 0x4d && data[1] === 0x5a) || (data[0] === 0x5a && data[1] === 0x4d));
const NAME_RE = /^[A-Z0-9_$~!#%&\-{}()@'`^]{1,8}(?:\.[A-Z0-9_$~!#%&\-{}()@'`^]{0,3})?$/;

/** Is `name` a valid DOS 8.3 file name (case-insensitive)? */
export const isDosName = (name) => NAME_RE.test(name.toUpperCase()) && name !== '.' && name !== '..';

/** DOS packed time and date of a JS timestamp. */
export function dosDateTime(ms) {
  const d = new Date(ms);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Thrown by a drive that's read bit by bit (diskdrive.js) when something of the drive has to be read first (`path`: what); settled() resolves when it's there. */
export class NotReady { constructor(drive) { this.drive = drive; this.path = ''; } }
/** Thrown when the folder or a file can't be read: the DOS error code for the program. */
export class DiskError extends Error { constructor(code, message) { super(message); this.code = code; } }

/** A drive: files and directories by path (components joined with '\', no leading '\'; '' is the root). */
export class Drive {
  constructor() {
    this.files = new Map(); this.dirs = new Set(['']);
    /** Folders that also have something DOS can't see (long names): not empty, whatever DOS thinks. */
    this.hidden = new Set();
  }
  /** Nothing in this folder, also nothing hidden? */
  empty(dir) { return !this.children(dir).length && !this.hidden.has(dir); }
  /** A folder is gone, with everything in it. */
  forgetHidden(dir) { for (const k of [...this.hidden]) if (k === dir || k.startsWith(dir + '\\')) this.hidden.delete(k); }
  parent(path) { const i = path.lastIndexOf('\\'); return i < 0 ? '' : path.slice(0, i); }
  base(path) { return path.slice(path.lastIndexOf('\\') + 1); }
  exists(path) { return this.files.has(path) || this.dirs.has(path); }
  /** Direct children of directory `dir`: [{ name, path, dir, file }] */
  children(dir) {
    const out = [];
    const pre = dir ? dir + '\\' : '';
    for (const d of this.dirs) if (d && d.startsWith(pre) && !d.slice(pre.length).includes('\\')) out.push({ name: d.slice(pre.length), path: d, dir: true });
    for (const [p, f] of this.files) if (p.startsWith(pre) && !p.slice(pre.length).includes('\\')) out.push({ name: p.slice(pre.length), path: p, dir: false, file: f });
    return out.sort((a, b) => (a.dir === b.dir ? (a.name < b.name ? -1 : 1) : a.dir ? -1 : 1));
  }
  /** Creates or replaces a file. */
  put(path, data, attr = ATTR.ARCHIVE, mtime = Date.now()) {
    this.files.set(path, { data, size: data.length, attr, mtime });
  }
  /** Moves a file, or a folder with everything in it. */
  move(from, to) {
    if (this.files.has(from)) { this.files.set(to, this.files.get(from)); this.files.delete(from); return; }
    this.dirs.delete(from); this.dirs.add(to);
    const moved = (k) => to + k.slice(from.length), inside = (k) => k.startsWith(from + '\\');
    for (const k of [...this.files.keys()]) if (inside(k)) { this.files.set(moved(k), this.files.get(k)); this.files.delete(k); }
    for (const k of [...this.dirs]) if (inside(k)) { this.dirs.delete(k); this.dirs.add(moved(k)); }
    for (const k of [...this.hidden]) if (k === from || inside(k)) { this.hidden.delete(k); this.hidden.add(moved(k)); }
  }
  // What a drive that's read bit by bit does differently (diskdrive.js); each can throw NotReady there.
  /** Can this folder be renamed? */
  canMoveDir() { return true; }
  /** Makes sure `files` and `dirs` know whether `path` exists. */
  look() {}
  /** A file, with its size and time. */
  get(path) { return this.files.get(path); }
  /** Makes sure the sizes and times of these files are known. */
  stat() {}
  /** `n` bytes of a file from `pos` (fewer at its end). Only valid until the next call. */
  read(f, pos, n) { return f.data.subarray(pos, Math.min(pos + n, f.size)); }
  /** Before a file's data changes: makes sure it's in f.data. */
  own() {}
  usedBytes() { let n = 0; for (const f of this.files.values()) n += f.size; return n; }
}

export class DosFs {
  constructor() {
    this.drives = { C: new Drive() };
    /** The lowest and highest linear address an INT 21h call wrote (for the JIT: machine.js reports and resets it). */
    this.wroteLo = 0x100000; this.wroteHi = -1;
    /** Called with (driveLetter, path) whenever a file or directory changes (for saving). */
    this.onChange = null;
    /** Called with (driveLetter, from, to) before a program renames a folder: whoever saves it moves all of it, also what DOS can't see. */
    this.onRenameDir = null;
    this.cwd = { C: '' };
    this.drive = 'C';
    /** What a call waits for: { path, drive, since (performance.now()) }, or null. */
    this.waiting = null;
    this.emsDevice = false; // set while an EMS driver is there
    this.reset(DOS_SEG);
  }

  mount(letter, drive) { this.drives[letter] = drive; this.cwd[letter] = ''; }
  unmount(letter) { delete this.drives[letter]; delete this.cwd[letter]; if (this.drive === letter) this.drive = 'C'; }

  /** A new program starts: standard handles, DTA at PSP:0080, current directory C:\\. */
  reset(pspSeg) {
    const dev = (name) => ({ dev: name, refs: 1 });
    this.handles = [dev('CON'), dev('CON'), dev('CON'), dev('AUX'), dev('PRN')];
    this.dta = { seg: pspSeg, off: 0x80 };
    this.dtaStack = []; // the parents' DTAs while a program started with EXEC runs
    this.handleStack = []; // the parents' handle tables meanwhile (each program has its own, like the PSP's job file table)
    this.searches = new Map();
    this.searchId = 0;
    this.waiting = null;
    /** The last file the program looked for and didn't find: { path: 'C:\\DIR\\NAME', cwd: 'C:\\DIR', at: BIOS ticks }, or null. */
    this.missing = null;
    this.drive = 'C';
    for (const k of Object.keys(this.cwd)) this.cwd[k] = '';
  }

  /** A program asked for the file `p` (of resolve()), which isn't there. */
  notFound(p) {
    if (p.letter) this.missing = { path: `${p.letter}:\\${p.path}`, cwd: `${this.drive}:\\${this.cwd[this.drive]}`, at: this.machine?.ticks ?? 0 };
  }
  /** It's there after all (or now). */
  found(letter, path) { if (this.missing?.path === `${letter}:\\${path}`) this.missing = null; }

  /** The next program of a batch file starts: its own handles and DTA; the current directories stay. */
  nextProgram(pspSeg) {
    const { drive, cwd } = this;
    this.cwd = {};
    this.reset(pspSeg);
    this.cwd = cwd; this.drive = drive;
  }

  /** The program's DOS state (handles, DTA, searches, current directories) as plain data, for a saved state. */
  saveState() {
    const entries = [], index = new Map();
    const table = (t) => Array.from({ length: MAX_HANDLES }, (_, h) => {
      const e = t[h];
      if (!e) return -1;
      if (!index.has(e)) { index.set(e, entries.length); const { drive, ...rest } = e; entries.push(rest); }
      return index.get(e);
    });
    const handles = table(this.handles), handleStack = this.handleStack.map(table);
    return { handles, handleStack, entries, dta: { ...this.dta }, dtaStack: this.dtaStack.map((d) => ({ ...d })), searches: [...this.searches],
      searchId: this.searchId, drive: this.drive, cwd: { ...this.cwd }, emsDevice: this.emsDevice };
  }

  /** Restores saveState()'s data. Open files point to the drives as they are now (files on a missing drive: closed). */
  loadState(s) {
    this.waiting = null; // (a call that waited is tried again)
    const entries = s.entries.map((e) => (e.dev ? { ...e } : this.drives[e.letter] ? { ...e, drive: this.drives[e.letter] } : null));
    this.handles = s.handles.map((i) => (i < 0 ? null : entries[i]));
    this.handleStack = (s.handleStack || []).map((t) => t.map((i) => (i < 0 ? null : entries[i])));
    this.dta = { ...s.dta };
    this.dtaStack = s.dtaStack.map((d) => ({ ...d }));
    this.searches = new Map(s.searches);
    this.searchId = s.searchId;
    for (const k of Object.keys(this.cwd)) this.cwd[k] = '';
    for (const [k, v] of Object.entries(s.cwd)) if (this.drives[k]?.dirs.has(v)) this.cwd[k] = v;
    this.drive = this.drives[s.drive] ? s.drive : 'C';
    this.emsDevice = s.emsDevice;
    // (where the standard handles point is part of the core's memory, which a state brings along)
  }

  /**
   * Makes `dosPath` (e.g. 'C:\\GAMES\\TETRIS') the current drive and directory, if it is an existing directory.
   * Returns true if it did.
   */
  chdir(dosPath) {
    const p = this.resolve(dosPath);
    if (p.error || p.device || !p.drive.dirs.has(p.path)) return false;
    this.drive = p.letter;
    this.cwd[p.letter] = p.path;
    return true;
  }

  /** Resolves when nothing is being read for a drive. */
  async settled() { for (const d of Object.values(this.drives)) await d.settled?.(); }

  /** Something waits for a disk (`e`: the NotReady it threw). */
  waitFor(e) {
    const letter = Object.keys(this.drives).find((l) => this.drives[l] === e.drive);
    this.waiting = { path: `${letter}:\\${e.path}`, drive: e.drive, since: this.waiting?.since ?? performance.now() };
  }

  changed(letter, path) { this.onChange?.(letter, path); }

  /* ------------------------------------------------------------ paths */

  /**
   * Resolves a DOS path to { letter, drive, path } or { device } or { error }. `path` has no drive letter and no
   * leading backslash; '' is the root.
   */
  resolve(name) {
    let s = name.toUpperCase().replace(/\//g, '\\').trim();
    let letter = this.drive;
    const m = /^([A-Z]):/.exec(s);
    if (m) { letter = m[1]; s = s.slice(2); }
    const drive = this.drives[letter];
    if (!drive) return { error: ERR.PATH };
    const parts = s.startsWith('\\') ? [] : this.cwd[letter] ? this.cwd[letter].split('\\') : [];
    const comps = s.split('\\').filter((c) => c !== '');
    for (let i = 0; i < comps.length; i++) {
      let c = comps[i];
      if (c === '.') continue;
      if (c === '..') { if (!parts.length) return { error: ERR.PATH }; parts.pop(); continue; }
      if (c.endsWith('.')) c = c.slice(0, -1); // "NAME." = "NAME"
      const baseName = c.split('.')[0];
      if (i === comps.length - 1 && DEVICES[baseName]) return { device: DEVICES[baseName] };
      // the EMS driver's device: opening it is how many programs check for EMS
      if (i === comps.length - 1 && baseName === 'EMMXXXX0' && this.emsDevice) return { device: 'NUL' };
      if (!NAME_RE.test(c)) return { error: i === comps.length - 1 ? ERR.NOT_FOUND : ERR.PATH };
      parts.push(c);
    }
    const path = parts.join('\\');
    drive.look(path);
    return { letter, drive, path };
  }

  /**
   * A path with the drive, from the root, without . and .. ({ name: 'C:\\DIR\\NAME.EXT' }), or { error }. The file
   * needn't exist, and the last part may be a pattern: * becomes ?s up to the end of the name or the extension.
   */
  trueName(name) {
    const s = name.toUpperCase().replace(/\//g, '\\').trim();
    const [, head, last] = /^((?:.*\\|[A-Z]:)?)(.*)$/s.exec(s);
    if (!/[*?]/.test(last)) {
      const p = this.resolve(s);
      if (p.error) return { error: p.error };
      return { name: p.device ? `${this.drive}:/${p.device}` : `${p.letter}:\\${p.path}` };
    }
    const dir = this.resolve(head || '.');
    if (dir.error || dir.device) return { error: dir.error || ERR.PATH };
    const [base, ext] = last.split('.');
    const fill = (part, n) => part.replace(/\*.*$/, (m) => '?'.repeat(Math.max(0, n - part.length + m.length))).slice(0, n);
    const file = fill(base, 8) + (ext ? `.${fill(ext, 3)}` : '');
    return { name: `${dir.letter}:\\${dir.path ? `${dir.path}\\` : ''}${file}` };
  }

  /* ------------------------------------------------------------ handles */

  allocHandle(entry) {
    for (let h = 0; h < MAX_HANDLES; h++) if (!this.handles[h]) { this.handles[h] = entry; return h; }
    return -1;
  }
  entry(h) { return h >= 0 && h < MAX_HANDLES ? this.handles[h] || null : null; }
  openFile(letter, drive, path, mode) { return { letter, drive, path, pos: 0, mode, refs: 1 }; }

  /** Writes bytes at an open file's position. */
  append(e, bytes) {
    const f = e.drive.get(e.path);
    if (!f) return;
    e.drive.own(f);
    const end = e.pos + bytes.length;
    if (end > f.data.length) { const nd = new Uint8Array(Math.max(end, f.data.length * 2, 256)); nd.set(f.data.subarray(0, f.size)); f.data = nd; }
    f.data.set(bytes, e.pos);
    e.pos = end;
    if (end > f.size) f.size = end;
    f.mtime = Date.now(); f.attr |= ATTR.ARCHIVE;
    this.changed(e.letter, e.path);
  }

  /* ------------------------------------------------------------ INT 21h */

  /**
   * Runs INT 21h function `ah` on machine `m` (with m.cpu.r, m.cpu.s, m.mem, m.setCarry, m.redirect). Returns 1 when done,
   * 0 for an unsupported function, 0x100 + device number when the core should do console/device I/O, WAIT when a drive
   * has to be read first. A call that waits has changed nothing: everything that can throw NotReady comes first in it.
   */
  int21(ah, m) {
    // (the core asks again thousands of times a second: as long as the disk is being read, the answer is the same)
    if (this.waiting?.drive.jobs.size && ah < CHILD_END) return WAIT;
    try {
      this.machine = m;
      const r = this.call(ah, m);
      this.syncStd(m);
      this.waiting = null;
      return r;
    } catch (e) {
      if (e instanceof NotReady) { this.waitFor(e); return WAIT; }
      if (!(e instanceof DiskError)) throw e;
      this.waiting = null;
      m.cpu.r[0] = (m.cpu.r[0] & 0xffff0000) | e.code; m.setCarry(true);
      return 1;
    }
  }
  /**
   * Tells the core where the standard handles point: the console functions (01h–0Ch) follow a program that redirects
   * them (46h, or closing one and opening a file in its place), as command interpreters do for >, < and pipes.
   */
  syncStd(m) {
    const [i, o] = this.handles;
    m.redirect(i?.dev !== 'CON', o?.dev !== 'CON');
  }

  call(ah, m) {
    if (ah === STDIN || ah === STDIN_READY) {
      const e = this.handles[0], f = e && !e.dev ? e.drive.get(e.path) : null;
      const byte = f && e.pos < f.size ? e.drive.read(f, e.pos, 1)[0] : -1; // (a closed input or NUL: at its end)
      if (ah === STDIN_READY) return byte < 0 ? 0 : 1;
      if (byte >= 0) e.pos++;
      return byte;
    }
    if (ah >= STDOUT) { // (from the core) a character for a redirected standard output
      const e = this.handles[1];
      if (!e || e.dev) return e?.dev === 'CON' ? 0 : 1;
      this.append(e, [ah & 0xff]);
      return 1;
    }
    const r = m.cpu.r, sg = m.cpu.s, mem = m.mem;
    const reg16 = (i) => r[i] & 0xffff;
    const set16 = (i, v) => { r[i] = (r[i] & 0xffff0000) | (v & 0xffff); };
    const al = r[0] & 0xff, bx = reg16(3), cx = reg16(1), dx = reg16(2);
    const lin = (seg, off) => ((seg << 4) + (off & 0xffff)) & 0xfffff;
    const rd = (seg, off) => mem[lin(seg, off)];
    const wr = (seg, off, v) => { const a = lin(seg, off); mem[a] = v; if (a < this.wroteLo) this.wroteLo = a; if (a > this.wroteHi) this.wroteHi = a; };
    const str = (seg, off) => { let s = ''; for (let i = 0; i < 128; i++) { const c = rd(seg, off + i); if (!c) break; s += String.fromCharCode(c); } return s; };
    const ok = (ax) => { if (ax !== undefined) set16(0, ax); m.setCarry(false); return 1; };
    const fail = (code) => { set16(0, code); m.setCarry(true); return 1; };
    const DS = sg[3], ES = sg[0];

    switch (ah) {
      case 0x0e: { // select drive
        const letter = String.fromCharCode(65 + (dx & 0xff));
        if (this.drives[letter]) this.drive = letter;
        // how many drives there can be: up to E: (DOS's default for LASTDRIVE), or up to the last one there is
        r[0] = (r[0] & ~0xff) | Math.max(5, ...Object.keys(this.drives).map((l) => l.charCodeAt(0) - 64));
        return 1;
      }
      case 0x19: r[0] = (r[0] & ~0xff) | (this.drive.charCodeAt(0) - 65); return 1;
      case 0x1a: this.dta = { seg: DS, off: dx }; return 1;
      case 0x2f: sg[0] = this.dta.seg; set16(3, this.dta.off); return 1;
      case 0x36: { // free disk space
        const d = dx & 0xff;
        const drive = this.drives[d === 0 ? this.drive : String.fromCharCode(64 + d)];
        if (!drive) { set16(0, 0xffff); return 1; }
        const total = 16000, used = Math.ceil(drive.usedBytes() / 4096);
        set16(0, 8); set16(3, Math.max(0, total - used)); set16(1, 512); set16(2, total);
        return 1;
      }
      case 0x37: { // the switch character (what starts an option: /)
        if (al === 0) { r[2] = (r[2] & ~0xff) | 0x2f; r[0] &= ~0xff; }
        else if (al === 1) r[0] &= ~0xff; // (it stays /)
        else r[0] |= 0xff;
        return 1;
      }
      case 0x60: { // the canonical name of the path at DS:SI, into ES:DI (128 bytes)
        const full = this.trueName(str(DS, reg16(6)));
        if (full.error) return fail(full.error);
        const di = reg16(7), name = full.name.slice(0, 127);
        for (let i = 0; i < name.length; i++) wr(ES, di + i, name.charCodeAt(i));
        wr(ES, di + name.length, 0);
        return ok();
      }
      case 0x39: case 0x3a: case 0x3b: { // mkdir, rmdir, chdir
        const p = this.resolve(str(DS, dx));
        if (p.error || p.device) return fail(ERR.PATH);
        const { drive, path, letter } = p;
        if (ah === 0x3b) { if (!drive.dirs.has(path)) return fail(ERR.PATH); this.cwd[letter] = path; return ok(); }
        if (ah === 0x39) {
          if (drive.exists(path)) return fail(ERR.DENIED);
          if (!drive.dirs.has(drive.parent(path))) return fail(ERR.PATH);
          drive.dirs.add(path); this.changed(letter, path); return ok();
        }
        if (!path || !drive.dirs.has(path)) return fail(ERR.PATH);
        if (this.cwd[letter] === path || this.cwd[letter].startsWith(path + '\\')) return fail(ERR.CURDIR);
        if (!drive.empty(path)) return fail(ERR.DENIED);
        drive.dirs.delete(path); this.changed(letter, path); return ok();
      }
      case 0x3c: case 0x5b: return this.create(str(DS, dx), cx, ah === 0x5b, ok, fail);
      case 0x3d: return this.open(str(DS, dx), al & 7, ok, fail, !!(al & 0x80));
      case 0x6c: { // extended open/create
        const name = str(DS, reg16(6)), action = dx;
        const p = this.resolve(name);
        const exists = !p.error && !p.device && p.drive.files.has(p.path);
        if (p.device || exists) {
          if ((action & 0x0f) === 0) return fail(ERR.EXISTS);
          if ((action & 0x0f) === 2 && !p.device) { const res = this.create(name, cx, false, ok, fail); set16(1, 3); return res; }
          const res = this.open(name, bx & 7, ok, fail, !!(bx & 0x80)); set16(1, 1); return res;
        }
        if ((action & 0xf0) === 0) { this.notFound(p); return fail(ERR.NOT_FOUND); }
        const res = this.create(name, cx, false, ok, fail); set16(1, 2); return res;
      }
      case 0x3e: { // close
        const e = this.entry(bx);
        if (!e) return fail(ERR.HANDLE);
        this.handles[bx] = null; e.refs--;
        return ok();
      }
      case 0x3f: case 0x40: { // read, write
        const e = this.entry(bx);
        if (!e) return fail(ERR.HANDLE);
        if (e.dev) {
          if (e.dev === 'NUL') return ok(ah === 0x40 ? cx : 0);
          return 0x100 + (e.dev === 'CON' ? (ah === 0x3f ? 0 : 1) : DEV_NUMBER[e.dev]);
        }
        const f = e.drive.get(e.path);
        if (!f) return fail(ERR.HANDLE);
        if (ah === 0x3f) {
          if (e.mode === 1) return fail(ERR.DENIED);
          const n = Math.max(0, Math.min(cx, f.size - e.pos));
          const data = n ? e.drive.read(f, e.pos, n) : null;
          for (let i = 0; i < n; i++) wr(DS, dx + i, data[i]);
          e.pos += n;
          if (n) this.onRead?.((DS << 4) + dx, n);
          return ok(n);
        }
        if (e.mode === 0) return fail(ERR.DENIED);
        e.drive.own(f);
        if (cx === 0) { // a zero-length write sets the file size to the position (truncates or extends with zeros)
          if (e.pos > f.data.length) { const nd = new Uint8Array(e.pos); nd.set(f.data.subarray(0, f.size)); f.data = nd; }
          else if (e.pos > f.size) f.data.fill(0, f.size, e.pos);
          f.size = e.pos;
        } else {
          const end = e.pos + cx;
          if (end > f.data.length) { const nd = new Uint8Array(Math.max(end, f.data.length * 2, 256)); nd.set(f.data.subarray(0, f.size)); f.data = nd; }
          for (let i = 0; i < cx; i++) f.data[e.pos + i] = rd(DS, dx + i);
          e.pos = end;
          if (end > f.size) f.size = end;
        }
        f.mtime = Date.now(); f.attr |= ATTR.ARCHIVE;
        this.changed(e.letter, e.path);
        return ok(cx);
      }
      case 0x41: { // delete
        const p = this.resolve(str(DS, dx));
        if (p.error || p.device) return fail(p.error || ERR.DENIED);
        const f = p.drive.get(p.path);
        if (!f) return fail(p.drive.dirs.has(p.drive.parent(p.path)) ? ERR.NOT_FOUND : ERR.PATH);
        if (f.attr & ATTR.READONLY) return fail(ERR.DENIED);
        p.drive.files.delete(p.path); this.changed(p.letter, p.path);
        return ok();
      }
      case 0x42: { // seek
        const e = this.entry(bx);
        if (!e) return fail(ERR.HANDLE);
        if (e.dev) { set16(2, 0); return ok(0); }
        const f = e.drive.get(e.path);
        if (!f) return fail(ERR.HANDLE);
        let off = ((cx << 16) | dx) >>> 0;
        if (al !== 0) off = off | 0; // signed for "from current" and "from end"
        const base = al === 1 ? e.pos : al === 2 ? f.size : 0;
        const pos = base + off;
        if (al > 2) return fail(ERR.FUNCTION);
        if (pos < 0) return fail(0x19);
        e.pos = pos;
        set16(2, pos >>> 16);
        return ok(pos & 0xffff);
      }
      case 0x43: { // get/set attributes
        const p = this.resolve(str(DS, dx));
        if (p.error || p.device) return fail(p.error || ERR.NOT_FOUND);
        const f = p.drive.files.get(p.path);
        if (!f && !p.drive.dirs.has(p.path)) return fail(ERR.NOT_FOUND);
        if (al === 0) { set16(1, f ? f.attr : ATTR.DIR); return ok(); }
        if (!f) return fail(ERR.DENIED);
        f.attr = (cx & 0x27); this.changed(p.letter, p.path);
        return ok();
      }
      case 0x44: { // IOCTL
        if (al === 0x08) { set16(0, 1); return ok(); }          // removable media? fixed
        if (al === 0x0e) { r[0] &= ~0xff; return ok(); }        // logical drive map: only one
        const e = this.entry(bx);
        if (!e) return fail(ERR.HANDLE);
        if (al === 0x00) { set16(2, e.dev ? (e.dev === 'CON' ? 0x80d3 : e.dev === 'NUL' ? 0x8084 : 0x80c0) : (e.letter.charCodeAt(0) - 65)); return ok(); }
        if (al === 0x01) return ok();
        if (al === 0x06 || al === 0x07) { r[0] = (r[0] & ~0xff) | 0xff; return ok(); }
        return fail(ERR.FUNCTION);
      }
      case 0x45: { // duplicate a handle
        const e = this.entry(bx);
        if (!e) return fail(ERR.HANDLE);
        const h = this.allocHandle(e);
        if (h < 0) return fail(ERR.TOO_MANY);
        e.refs++;
        return ok(h);
      }
      case 0x46: { // force duplicate: CX becomes BX
        const e = this.entry(bx);
        if (!e || cx >= MAX_HANDLES) return fail(ERR.HANDLE);
        if (this.handles[cx]) this.handles[cx].refs--;
        this.handles[cx] = e; e.refs++;
        return ok();
      }
      case 0x47: { // current directory of drive DL into DS:SI (64 bytes, no drive, no leading backslash)
        const d = dx & 0xff;
        const letter = d === 0 ? this.drive : String.fromCharCode(64 + d);
        if (!this.drives[letter]) return fail(ERR.DRIVE);
        const cwd = this.cwd[letter] || '';
        const si = reg16(6);
        for (let i = 0; i < cwd.length && i < 63; i++) wr(DS, si + i, cwd.charCodeAt(i));
        wr(DS, si + Math.min(cwd.length, 63), 0);
        return ok(0x0100);
      }
      case 0x4e: return this.findFirst(str(DS, dx), cx, rd, wr, ok, fail);
      case 0x4f: return this.findNext(rd, wr, ok, fail);
      case 0x56: { // rename DS:DX -> ES:DI
        const a = this.resolve(str(DS, dx)), b = this.resolve(str(ES, reg16(7)));
        if (a.error || b.error || a.device || b.device) return fail(a.error || b.error || ERR.DENIED);
        if (a.letter !== b.letter) return fail(0x11); // not the same device
        const drive = a.drive;
        if (drive.exists(b.path)) return fail(ERR.DENIED);
        if (!drive.dirs.has(drive.parent(b.path))) return fail(ERR.PATH);
        if (!a.path || !drive.exists(a.path)) return fail(ERR.NOT_FOUND);
        if (drive.dirs.has(a.path)) {
          if (b.path.startsWith(a.path + '\\')) return fail(ERR.DENIED); // into itself
          if (!drive.canMoveDir(a.path)) return fail(ERR.DENIED);
          this.onRenameDir?.(a.letter, a.path, b.path);
        }
        drive.move(a.path, b.path);
        this.changed(a.letter, a.path); this.changed(b.letter, b.path);
        return ok();
      }
      case 0x57: { // file date and time
        const e = this.entry(bx);
        if (!e || e.dev) return fail(ERR.HANDLE);
        const f = e.drive.get(e.path);
        if (!f) return fail(ERR.HANDLE);
        if (al === 0) { const t = dosDateTime(f.mtime); set16(1, t.time); set16(2, t.date); return ok(); }
        if (al === 1) {
          const y = 1980 + (dx >> 9), mo = ((dx >> 5) & 15) - 1, d = dx & 31, h = cx >> 11, mi = (cx >> 5) & 63, s = (cx & 31) * 2;
          f.mtime = new Date(y, mo, d, h, mi, s).getTime(); this.changed(e.letter, e.path);
          return ok();
        }
        return fail(ERR.FUNCTION);
      }
      case 0x4b: { // EXEC: AL=00h load and run a program (it returns here when it ends), 01h load it (debuggers), 03h load an overlay
        if (al > 1 && al !== 3) return fail(ERR.FUNCTION);
        const p = this.resolve(str(DS, dx));
        if (p.error) return fail(p.error);
        const f = !p.device && p.drive.get(p.path);
        if (!f && !p.device) this.notFound(p);
        if (!f) return fail(p.device ? ERR.NOT_FOUND : p.drive.dirs.has(p.drive.parent(p.path)) ? ERR.NOT_FOUND : ERR.PATH);
        const word = (seg, off) => rd(seg, off) | (rd(seg, off + 1) << 8);
        const data = p.drive.read(f, 0, MAX_PROGRAM), exe = isExe(data), len = m.toLoadBuf(data);
        if (al === 3) { const e = m.x.pa_load_overlay(len, exe ? 1 : 0, word(ES, bx), word(ES, bx + 2)); return e ? fail(e) : ok(); }
        // parameter block: environment segment (0 = a copy of the parent's), command line (far pointer), 2 FCBs
        const tail = m.tailBuf(), tailOff = word(ES, bx + 2), tailSeg = word(ES, bx + 4);
        const n = Math.min(126, rd(tailSeg, tailOff));
        tail[0] = n;
        for (let i = 0; i < n; i++) tail[1 + i] = rd(tailSeg, tailOff + 1 + i);
        tail[1 + n] = 13;
        const e = al === 1 ? m.x.pa_exec_load(len, exe ? 1 : 0, word(ES, bx)) : m.x.pa_exec(len, exe ? 1 : 0, word(ES, bx));
        if (e) return fail(e);
        // the program runs now (4B00h: the registers are its own; 4B01h: its PSP is the current one): its path, its
        // DTA, its own handle table (the parent's files, except those opened as private: bit 7 of the open mode)
        const psp = m.x.pa_get_psp();
        m.setProgramPath(`${p.letter}:\\${p.path}`, psp);
        this.dtaStack.push(this.dta);
        this.dta = { seg: psp, off: 0x80 };
        this.handleStack.push(this.handles);
        this.handles = this.handles.map((h) => (h && !h.priv ? (h.refs++, h) : null));
        if (al === 1) {
          // the parameter block gets the program's SS:SP (0Eh) and CS:IP (12h)
          const v = new Uint32Array(m.x.memory.buffer, m.x.pa_loaded_regs(), 4);
          const w16 = (o, x) => { wr(ES, bx + o, x & 0xff); wr(ES, bx + o + 1, (x >> 8) & 0xff); };
          w16(0x0e, v[1]); w16(0x10, v[0]); w16(0x12, v[3]); w16(0x14, v[2]);
          return ok();
        }
        return 1;
      }
      case CHILD_END: case CHILD_END | 1: { // (from the core) back in the parent; | 1: the program stayed resident
        this.dta = this.dtaStack.pop() ?? this.dta;
        const child = this.handles;
        this.handles = this.handleStack.pop() ?? this.handles;
        if (ah === CHILD_END) for (const h of child) if (h) h.refs--; // its files close (the parent's copies stay open)
        return 1;
      }
      default: return 0;
    }
  }

  create(name, attr, mustBeNew, ok, fail) {
    const p = this.resolve(name);
    if (p.device) { const h = this.allocHandle({ dev: p.device, refs: 1 }); return h < 0 ? fail(ERR.TOO_MANY) : ok(h); }
    if (p.error) return fail(p.error === ERR.NOT_FOUND ? ERR.PATH : p.error);
    const { drive, path, letter } = p;
    if (!path || drive.dirs.has(path)) return fail(ERR.DENIED);
    if (!drive.dirs.has(drive.parent(path))) return fail(ERR.PATH);
    const old = drive.get(path);
    if (old && mustBeNew) return fail(ERR.EXISTS);
    if (old && (old.attr & ATTR.READONLY)) return fail(ERR.DENIED);
    const h = this.allocHandle(this.openFile(letter, drive, path, 2));
    if (h < 0) return fail(ERR.TOO_MANY);
    drive.put(path, new Uint8Array(0), (attr & 0x27) | ATTR.ARCHIVE);
    this.found(letter, path);
    this.changed(letter, path);
    return ok(h);
  }

  /** Opens a file (or device). priv: bit 7 of the open mode, a program started with EXEC doesn't get this handle. */
  open(name, mode, ok, fail, priv = false) {
    if (mode > 2) return fail(0x0c); // invalid access mode
    const p = this.resolve(name);
    if (p.device) { const h = this.allocHandle({ dev: p.device, refs: 1, ...(priv ? { priv } : {}) }); return h < 0 ? fail(ERR.TOO_MANY) : ok(h); }
    if (p.error) return fail(p.error);
    const { drive, path, letter } = p;
    if (drive.dirs.has(path)) return fail(ERR.DENIED);
    const f = drive.get(path);
    if (!f) { this.notFound(p); return fail(drive.dirs.has(drive.parent(path)) ? ERR.NOT_FOUND : ERR.PATH); }
    this.found(letter, path);
    if (mode !== 0 && (f.attr & ATTR.READONLY)) return fail(ERR.DENIED);
    const e = this.openFile(letter, drive, path, mode);
    if (priv) e.priv = true;
    const h = this.allocHandle(e);
    return h < 0 ? fail(ERR.TOO_MANY) : ok(h);
  }

  /* find first / find next: the search state lives here; the DTA's reserved bytes hold its id */
  findFirst(pattern, attr, rd, wr, ok, fail) {
    const p = this.resolve(pattern.includes('\\') || pattern.includes(':') ? pattern.replace(/[^\\:]*$/, 'X') : 'X');
    if (p.error || p.device) return fail(ERR.PATH);
    const { drive, path } = p;
    const dir = drive.parent(path);
    if (!drive.dirs.has(dir)) return fail(ERR.PATH);
    const mask = fcbPattern(pattern.replace(/^.*[\\:]/, '').toUpperCase() || '*.*');
    const entries = [];
    const wantDirs = attr & ATTR.DIR, wantHidden = attr & (ATTR.HIDDEN | ATTR.SYSTEM);
    if (dir && wantDirs) for (const n of ['.', '..']) if (fcbMatch(mask, n)) entries.push({ name: n, attr: ATTR.DIR, size: 0, mtime: Date.now() });
    const found = drive.children(dir).filter((c) => fcbMatch(mask, c.name));
    drive.stat(found.filter((c) => !c.dir).map((c) => c.path));
    for (const c of found) {
      const a = c.dir ? ATTR.DIR : c.file.attr;
      if (c.dir && !wantDirs) continue;
      if ((a & (ATTR.HIDDEN | ATTR.SYSTEM)) && !wantHidden) continue;
      entries.push({ name: c.name, attr: a, size: c.dir ? 0 : c.file.size, mtime: c.dir ? Date.now() : c.file.mtime });
    }
    const id = (++this.searchId) & 0xffff;
    this.searches.set(id, { entries, index: 0 });
    if (this.searches.size > 64) this.searches.delete(this.searches.keys().next().value);
    const { seg, off } = this.dta;
    wr(seg, off, p.letter.charCodeAt(0) - 64);
    wr(seg, off + 1, id & 0xff); wr(seg, off + 2, id >> 8);
    if (!entries.length) return fail(ERR.NO_MORE);
    return this.findNext(rd, wr, ok, fail);
  }

  findNext(rd, wr, ok, fail) {
    const { seg, off } = this.dta;
    const s = this.searches.get(rd(seg, off + 1) | (rd(seg, off + 2) << 8));
    if (!s || s.index >= s.entries.length) return fail(ERR.NO_MORE);
    const e = s.entries[s.index++];
    const t = dosDateTime(e.mtime);
    wr(seg, off + 0x15, e.attr);
    wr(seg, off + 0x16, t.time & 0xff); wr(seg, off + 0x17, t.time >> 8);
    wr(seg, off + 0x18, t.date & 0xff); wr(seg, off + 0x19, t.date >> 8);
    for (let i = 0; i < 4; i++) wr(seg, off + 0x1a + i, (e.size >>> (8 * i)) & 0xff);
    for (let i = 0; i < 13; i++) wr(seg, off + 0x1e + i, i < e.name.length ? e.name.charCodeAt(i) : 0);
    return ok(0);
  }

  /** The files that a name with * and ? stands for, as names in their directory: ['A.TXT', …]. */
  glob(pattern) { return this.globFiles(pattern).map((f) => f.name); }
  /** The same as [{ letter, drive, path, name }]. A name without * and ? stands for itself, if the file exists. */
  globFiles(pattern) {
    const p = this.resolve(pattern.replace(/[^\\/:]*$/, '') || '.');
    if (p.error || p.device || !p.drive.dirs.has(p.path)) return [];
    const mask = fcbPattern(pattern.slice(pattern.search(/[^\\/:]*$/)).toUpperCase());
    const at = p.path ? p.path + '\\' : '';
    return p.drive.children(p.path).filter((c) => !c.dir && fcbMatch(mask, c.name)).map((c) => ({ letter: p.letter, drive: p.drive, path: at + c.name, name: c.name }));
  }

  /* ------------------------------------------------------------ file manager (UI) */

  /** Directory listing for the file manager: [{ name, dir, size, mtime }]. */
  list(letter, dir) {
    const d = this.drives[letter];
    if (!d || !d.dirs.has(dir)) return null;
    return d.children(dir).map((c) => ({ name: c.name, dir: c.dir, size: c.dir ? 0 : c.file.size, mtime: c.dir ? 0 : c.file.mtime }));
  }
  readFile(letter, path) { const d = this.drives[letter], f = d?.get(path); return f ? d.read(f, 0, f.size).slice() : null; }
  writeFile(letter, path, data) {
    const d = this.drives[letter];
    if (!d || !d.dirs.has(d.parent(path)) || d.dirs.has(path)) return false;
    d.put(path, data); this.changed(letter, path); return true;
  }
  mkdir(letter, path) {
    const d = this.drives[letter];
    if (!d || d.exists(path) || !d.dirs.has(d.parent(path))) return false;
    d.dirs.add(path); this.changed(letter, path); return true;
  }
  /** Deletes a file, or a directory with everything in it. */
  remove(letter, path) {
    const d = this.drives[letter];
    if (!d || !path) return false;
    if (d.files.delete(path)) { this.changed(letter, path); return true; }
    if (!d.dirs.has(path)) return false;
    d.forgetHidden(path);
    for (const k of [...d.files.keys()]) if (k.startsWith(path + '\\')) { d.files.delete(k); this.changed(letter, k); }
    for (const k of [...d.dirs]) if (k === path || k.startsWith(path + '\\')) { d.dirs.delete(k); this.changed(letter, k); }
    return true;
  }
}

/** FCB-style pattern: 8 name + 3 extension characters, '*' fills with '?', '?' matches any character. */
function fcbPattern(p) {
  const [n, e = ''] = p.split('.');
  const fill = (s, len) => { let out = ''; for (const ch of s) { if (out.length >= len) break; if (ch === '*') { out = out.padEnd(len, '?'); break; } out += ch; } return out.padEnd(len, ' '); };
  return fill(n, 8) + fill(e, 3);
}
function fcbMatch(mask, name) {
  const target = name === '.' || name === '..' ? name.padEnd(11, ' ') : fcbPattern(name);
  for (let i = 0; i < 11; i++) if (mask[i] !== '?' && mask[i] !== target[i]) return false;
  return true;
}
