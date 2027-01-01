// core/diskdrive.js - a drive that shows a folder of the device (a FileSystemDirectoryHandle), however big it is.
//
// Nothing is read ahead: a folder's names are read when DOS first looks into it, a file's size and time when a program
// asks for them, and its data in parts, when it's read. The browser only finds folders and files asynchronously, and a
// DOS call can't wait in JavaScript. So whatever isn't there yet throws NotReady, before the call has changed anything:
// the emulated program then waits as it does for a key (time and interrupts go on), and the core tries the call again.
// Reading from a file that was found is synchronous (FileReaderSync, only in workers).
//
// What programs write stays here, in memory: a file they change is copied first, and the folder doesn't change. `seen` is
// what the folder has, `touched` the paths a program changed; apply() writes the difference to the folder, discard()
// forgets it. A folder of the device can't be renamed: browsers can't do that, and copying it all could stop halfway.
//
// Files with a name the browser refuses are read from and written to a .zip in the folder (blocked.js).
//
// What the user does in the editor and the explorer (save(), make(), rename(), remove()) goes straight to the folder.
// refresh() finds what something else changed there.

import { Drive, ATTR, ERR, NotReady, DiskError, isDosName } from './dosfs.js';
import { fileHandle, removeEntry, zippedIn } from './blocked.js';

const CHUNK = 128 << 10, MAX_CHUNKS = 128; // file data kept: 16 MB, the parts used last
const MAX_COPY = 256 << 20;                // a file that a program changes is in memory as a whole
const PARALLEL = 32;                       // files looked at at the same time

/** Which version of a file this is: another one has another time or size. */
const stampOf = (file) => `${file.lastModified} ${file.size}`;
const gone = (e) => e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError';
const readWithReader = (file, from, to) => new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(from, to)));

export class DiskDrive extends Drive {
  /** root: the folder's handle. readSync(file, from, to): the bytes of a File, at once (for tests outside a worker). */
  constructor(root, { readSync = readWithReader } = {}) {
    super();
    this.lazy = true;
    this.readSync = readSync;
    /** The folders that are in the device's folder: path -> { path, handle, listed }. One a program made isn't in here. */
    const nodes = this.nodes = new Map([['', { path: '', handle: root, listed: false }]]);
    this.dirs = new (class extends Set { delete(path) { nodes?.delete(path); return super.delete(path); } })(['']);
    this.notReady = new NotReady(this);
    this.jobs = new Map();   // what is being read: key -> promise
    this.failed = null;      // why the last look at the folder failed: the next call gets it as its error
    this.chunks = new Map(); // `${file id}:${number}` -> bytes
    this.ids = 0;
    /** What the folder has: DOS path -> { kind, name, handle, mtime, size (files, once looked at) }. */
    this.seen = new Map();
    /** Paths that programs changed (some may be as before again: see changes()). */
    this.touched = new Set();
    this.busy = Promise.resolve(); // whatever writes to the folder or looks at all of it takes turns
  }
  turn(f) { const job = this.busy.then(f); this.busy = job.catch(() => {}); return job; }

  /* ------------------------------------------------------------ waiting */

  /** Resolves when everything that's being read now is there. */
  async settled() { while (this.jobs.size) await Promise.all(this.jobs.values()); }

  /** Reads something (once at a time) and has the DOS call wait for it. */
  wait(key, path, read) {
    if (!this.jobs.has(key)) {
      const job = read().catch((e) => { this.failed = e; }).finally(() => { this.jobs.delete(key); });
      this.jobs.set(key, job);
    }
    this.notReady.path = path;
    throw this.notReady;
  }
  checkFailed() {
    const e = this.failed;
    if (!e) return;
    this.failed = null; // (the next call looks again: the folder may be back, or allowed)
    throw new DiskError(ERR.NOT_READY, e.message);
  }

  /* ------------------------------------------------------------ folders */

  /** The first folder on the way to `dir` (and `dir` itself) whose names aren't known yet, or null. */
  unlisted(dir) {
    const node = this.nodes.get(dir);
    if (node?.listed) return null; // (then the ones above it are, too)
    for (let end = 0; ; end = dir.indexOf('\\', end + 1)) {
      const d = end < 0 ? dir : dir.slice(0, end);
      if (!this.dirs.has(d)) return null; // it doesn't exist
      const n = this.nodes.get(d);
      if (n && !n.listed) return n;
      if (end < 0 || d === dir) return null;
    }
  }
  /** Makes sure the names in `dir` and in the folders above it are known. */
  open(dir) {
    if (!this.unlisted(dir)) return;
    this.checkFailed();
    this.wait(`dir:${dir}`, dir, async () => { for (let n; (n = this.unlisted(dir));) await this.list(n); });
  }
  async list(node) {
    let names;
    try { names = await this.names(node); } catch (e) {
      if (!node.path || !gone(e)) throw e;
      this.dirs.delete(node.path); // deleted meanwhile
      return;
    }
    if (this.nodes.get(node.path) !== node || node.listed) return;
    node.listed = true;
    this.others(node, names);
    for (const [path, { name, handle }] of names.found) if (!this.seen.has(path)) this.add(path, name, handle);
  }
  /** What a folder of the device has now: { found: DOS path -> { name, handle }, others: what DOS can't see, twice: names that differ only in case }. */
  async names(node) {
    const list = [], others = [], found = new Map(), at = node.path ? node.path + '\\' : '';
    let twice = false;
    for await (const [name, handle] of node.handle.entries()) { if (isDosName(name)) list.push([name, handle]); else others.push({ name, dir: handle.kind === 'directory' }); }
    for (const [name, handle] of await zippedIn(this.root, this.realPath(node.path))) if (isDosName(name)) list.push([name, handle]);
    // (names that differ only in case: the first one, as in a project)
    for (const [name, handle] of list.sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const path = at + name.toUpperCase();
      if (found.has(path)) twice = true; else found.set(path, { name, handle });
    }
    return { found, others, twice };
  }
  /** The top folder's handle. */
  get root() { return this.nodes.get('').handle; }
  /** A path with the names as the folder has them, with '/'. */
  realPath(path) {
    const parts = path ? path.split('\\') : [];
    return parts.map((x, i) => this.seen.get(parts.slice(0, i + 1).join('\\'))?.name ?? x).join('/');
  }
  /** dir.getFileHandle(name) for the file at `path`, also one the browser refuses. */
  handleIn(dir, path, name, options) {
    const parent = this.realPath(this.parent(path));
    return fileHandle(this.root, dir, parent ? `${parent}/${name}` : name, name, options);
  }
  others(node, { others, twice }) {
    node.others = others; // (for the explorer)
    if (others.length || twice) this.hidden.add(node.path); else this.hidden.delete(node.path);
  }
  /** Something that's in the folder. */
  add(path, name, handle) {
    this.seen.set(path, { kind: handle.kind, name, handle });
    if (this.exists(path)) return;
    if (handle.kind === 'directory') { this.dirs.add(path); this.nodes.set(path, { path, handle, listed: false }); }
    else this.files.set(path, { data: null, size: 0, attr: ATTR.ARCHIVE, mtime: 0, handle, file: null, id: 0, failed: false });
  }
  /** Something isn't in the folder any more, with everything in it. */
  drop(path) {
    const inside = (p) => p === path || p.startsWith(path + '\\');
    for (const map of [this.files, this.seen]) for (const p of [...map.keys()]) if (inside(p)) map.delete(p);
    for (const set of [this.dirs, this.touched]) for (const p of [...set]) if (inside(p)) set.delete(p);
    this.forgetHidden(path);
  }

  look(path) { if (path) this.open(this.parent(path)); }
  children(dir) { this.open(dir); return super.children(dir); }
  canMoveDir(path) { return this.seen.get(path)?.kind !== 'directory'; }
  move(from, to) {
    const f = this.get(from);
    if (f) this.own(f);
    const all = f ? [from] : [from, ...this.dirs, ...this.files.keys()].filter((p) => p === from || p.startsWith(from + '\\'));
    super.move(from, to);
    for (const p of all) { this.touched.add(p); this.touched.add(to + p.slice(from.length)); }
  }

  /* ------------------------------------------------------------ files */

  get(path) {
    let f = this.files.get(path);
    if (!f) { this.look(path); f = this.files.get(path); }
    if (f && !f.data && !f.file) this.stat([path]);
    return f;
  }
  /** Makes sure the size and time of these files are known. */
  stat(paths) {
    const todo = paths.filter((p) => { const f = this.files.get(p); return f && !f.data && !f.file; });
    if (!todo.length) return;
    this.checkFailed();
    this.wait(`stat:${todo.length}:${todo[0]}`, paths.length > 1 ? this.parent(todo[0]) : todo[0], async () => {
      const one = async () => { for (let p; (p = todo.pop()) !== undefined;) await this.find(p); };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, one));
    });
  }
  async find(path) {
    const f = this.files.get(path);
    if (!f || f.data || f.file) return;
    try {
      const file = await f.handle.getFile();
      if (f.data) return;
      f.size = file.size; f.mtime = file.lastModified; f.file = file; f.id = ++this.ids;
      const was = this.seen.get(path);
      if (was) { was.mtime = file.lastModified; was.size = file.size; }
    } catch (e) {
      if (e?.name === 'NotAllowedError') throw e;
      // deleted meanwhile, or nobody can read it (a file the system has locked): left out, as in an opened project
      if (this.files.get(path) === f) this.files.delete(path);
    }
  }

  read(f, pos, n) {
    if (f.data) return super.read(f, pos, n);
    const end = Math.min(pos + n, f.size);
    if (pos >= end) return new Uint8Array(0);
    if (end - pos > CHUNK) return this.fromFile(f, pos, end);
    const first = Math.floor(pos / CHUNK), last = Math.floor((end - 1) / CHUNK), at = pos - first * CHUNK;
    const a = this.chunk(f, first);
    if (first === last) return a.subarray(at, at + end - pos);
    const out = new Uint8Array(end - pos), b = this.chunk(f, last);
    out.set(a.subarray(at)); out.set(b.subarray(0, end - last * CHUNK), a.length - at);
    return out;
  }
  chunk(f, i) {
    const key = `${f.id}:${i}`;
    let c = this.chunks.get(key);
    if (c) this.chunks.delete(key); // (it goes to the end: used last)
    else c = this.fromFile(f, i * CHUNK, Math.min(f.size, (i + 1) * CHUNK));
    this.chunks.set(key, c);
    if (this.chunks.size > MAX_CHUNKS) this.chunks.delete(this.chunks.keys().next().value);
    return c;
  }
  fromFile(f, from, to) {
    let bytes;
    try { bytes = this.readSync(f.file, from, to); } catch (e) {
      // the file has changed since it was found: find it again, once
      if (f.failed) { f.failed = false; throw new DiskError(ERR.DENIED, e.message); }
      f.failed = true; f.file = null;
      const [path] = [...this.files].find(([, x]) => x === f) ?? [''];
      this.wait(`read:${path}`, path, () => this.find(path));
    }
    f.failed = false;
    return bytes;
  }
  own(f) {
    if (f.data) return;
    if (f.size > MAX_COPY) throw new DiskError(ERR.DENIED, 'The file is too big to change');
    f.data = f.size ? this.fromFile(f, 0, f.size) : new Uint8Array(0);
    f.file = f.handle = null;
  }

  /* ------------------------------------------------------------ what programs changed */

  /** The differences to the folder: [{ path, was (in `seen`), now: 'file' | 'directory' | null }]. */
  changes() {
    const out = [];
    for (const path of this.touched) {
      const f = this.files.get(path), was = this.seen.get(path), now = f ? 'file' : this.dirs.has(path) ? 'directory' : null;
      if (now === (was?.kind ?? null) && !f?.data) continue; // (only its time or attributes: a folder can't have those)
      out.push({ path, was, now });
    }
    return out;
  }
  /** Runs `f` (synchronous, as a DOS call) as soon as everything it needs from the folder is there. */
  async when(f) {
    for (;;) {
      try { return f(); } catch (e) {
        if (!(e instanceof NotReady)) throw e;
        await this.settled();
      }
    }
  }
  /** Makes sure a path is known: its folders, and a file's size and time. */
  ready(path) { return this.when(() => { this.look(path); this.get(path); }); }
  /**
   * A folder for the explorer, with what programs changed: [{ name (the real one), path (DOS), dir, size, changed }], and
   * what DOS can't see: { name, dir, hidden: true }.
   */
  explore(dir) {
    return this.when(() => {
      const kids = this.children(dir);
      this.stat(kids.filter((k) => !k.dir).map((k) => k.path));
      const changed = this.changes().map((c) => c.path);
      return [...this.children(dir).map((k) => ({ name: this.seen.get(k.path)?.name ?? k.name, path: k.path, dir: k.dir, size: k.dir ? 0 : k.file.size,
        changed: changed.some((p) => p === k.path || (k.dir && p.startsWith(k.path + '\\'))) })),
      ...(this.nodes.get(dir)?.others ?? []).map((o) => ({ ...o, hidden: true }))];
    });
  }
  /** The first `max` bytes of a file, and its size; null if it isn't there. */
  peek(path, max) { return this.when(() => { const f = this.get(path); return f ? { data: this.read(f, 0, max).slice(), size: f.size } : null; }); }
  /** Forgets what programs changed: the folder is read again. */
  discard() {
    return this.turn(() => {
      const { handle } = this.nodes.get('');
      this.files.clear(); this.hidden.clear(); this.seen.clear(); this.touched.clear(); this.chunks.clear(); this.nodes.clear();
      for (const d of [...this.dirs]) if (d) this.dirs.delete(d);
      this.nodes.set('', { path: '', handle, listed: false });
    });
  }
  /**
   * Writes the changes to the folder. A file that somebody else changed there since it was read stays as it is, unless
   * `force`. Resolves to { written, conflicts: [path], errors: [text], denied }; what wasn't written is still a change.
   */
  apply({ force = false } = {}) {
    return this.turn(() => this.write(force));
  }
  async write(force) {
    const out = { written: 0, zipped: [], conflicts: [], errors: [], denied: false };
    const depth = (c) => c.path.split('\\').length, all = this.changes();
    const swapped = all.filter((c) => c.was && c.now && c.was.kind !== c.now).map((c) => ({ ...c, now: null, first: true }));
    const make = [...all.filter((c) => c.now === 'directory').sort((a, b) => depth(a) - depth(b)), ...all.filter((c) => c.now === 'file')];
    const drop = [...all.filter((c) => !c.now), ...swapped].sort((a, b) => depth(b) - depth(a)); // what's in a folder before the folder
    // new files first, so nothing is lost if it stops halfway (unless a file is a folder now, or the other way round)
    const steps = swapped.length ? [...drop, ...make] : [...make, ...drop];
    for (const c of steps) {
      if (out.conflicts.includes(c.path)) continue;
      this.touched.delete(c.path); // (a program that changes it meanwhile puts it back)
      try {
        if (!force && c.was?.kind !== 'directory' && !(await this.unchanged(c.path))) { this.touched.add(c.path); out.conflicts.push(c.path); continue; }
        if (c.now === 'file') { await this.writeFile(c.path); if (this.seen.get(c.path)?.handle.zipped) out.zipped.push(c.path); }
        else if (c.now) await this.dirHandle(c.path);
        else await this.removeEntry(c.path);
        if (c.first) this.touched.add(c.path); else out.written++;
      } catch (e) {
        this.touched.add(c.path);
        if (e?.name === 'NotAllowedError') { out.denied = true; break; }
        out.errors.push(`${c.path}: ${e.message}`);
      }
    }
    return out;
  }
  /** Is a file in the folder as it was when it was read (or still not there)? */
  async unchanged(path) {
    const was = this.seen.get(path);
    let file;
    try {
      if (was) file = await was.handle.getFile();
      else {
        const dir = this.seen.get(this.parent(path)) ?? (this.parent(path) ? null : { handle: this.nodes.get('').handle });
        if (!dir) return true; // (its folder is new, too)
        file = await (await this.handleIn(dir.handle, path, this.base(path))).getFile();
      }
    } catch (e) {
      if (e?.name === 'NotFoundError') return true; // gone, or never there
      if (e?.name === 'TypeMismatchError') return false;
      throw e;
    }
    return !!was && (was.mtime === undefined || (file.lastModified === was.mtime && file.size === was.size));
  }
  /** The handle of a folder; makes the ones that a program made. */
  async dirHandle(path) {
    if (!path) return this.nodes.get('').handle;
    const was = this.seen.get(path);
    if (was?.kind === 'directory') return was.handle;
    const handle = await (await this.dirHandle(this.parent(path))).getDirectoryHandle(this.base(path), { create: true });
    this.seen.set(path, { kind: 'directory', name: this.base(path), handle });
    return handle;
  }
  async writeFile(path) {
    const f = this.files.get(path);
    if (!f?.data) return;
    const data = f.data.slice(0, f.size), { handle, file } = await this.store(path, this.seen.get(path)?.name ?? this.base(path), data);
    if (this.touched.has(path) || this.files.get(path) !== f || file.size !== data.length) return; // (it goes on changing: stays in memory)
    f.data = null; f.handle = handle; f.file = file; f.id = ++this.ids;
  }
  /** Writes a file of the folder. data: bytes, or a File. */
  async store(path, name, data) {
    const handle = await this.handleIn(await this.dirHandle(this.parent(path)), path, name, { create: true });
    const w = await handle.createWritable();
    try { await w.write(data); } catch (e) { await w.abort?.().catch(() => {}); throw e; }
    await w.close();
    const file = await handle.getFile();
    this.seen.set(path, { kind: 'file', name, handle, mtime: file.lastModified, size: file.size });
    return { handle, file };
  }
  async removeEntry(path, options) {
    const was = this.seen.get(path);
    if (!was) return;
    try { await removeEntry(this.root, await this.dirHandle(this.parent(path)), this.realPath(path), was.name, options); } catch (e) { if (e?.name !== 'NotFoundError') throw e; }
    this.seen.delete(path);
  }

  /* ------------------------------------------------------------ what the user changes: straight to the folder */

  /** A file as it is in the folder now (a File), or null. name: its name there, if the drive doesn't know it yet. */
  async current(path, name = this.base(path)) {
    const parent = this.parent(path), dir = parent ? this.seen.get(parent)?.handle : this.nodes.get('').handle;
    if (!dir) return null; // (its folder is only in the copy)
    try { return await (await this.handleIn(dir, path, this.seen.get(path)?.name ?? name)).getFile(); } catch (e) {
      if (e?.name === 'NotFoundError') return null;
      if (e?.name === 'TypeMismatchError') throw new Error('There is a folder of that name');
      throw e;
    }
  }
  /** store() for a file that isn't there yet: if it fails, no empty one stays. */
  async storeNew(path, name, data) {
    try { return await this.store(path, name, data); } catch (e) {
      await this.dirHandle(this.parent(path)).then((dir) => dir.removeEntry(name)).catch(() => {});
      this.seen.delete(path);
      throw e;
    }
  }
  /** The file is as the folder has it: `file`. A program that has it open goes on with it. */
  adopt(path, handle, file) {
    const f = this.files.get(path) ?? { attr: ATTR.ARCHIVE };
    this.files.set(path, Object.assign(f, { data: null, size: file.size, mtime: file.lastModified, handle, file, id: ++this.ids, failed: false }));
    this.touched.delete(path);
  }
  /**
   * A file for the editor, as programs see it: { data, size, base }; null if it isn't there. base: the version in the
   * folder, for save(). A bigger one than `max` comes without data.
   */
  edit(path, max) {
    return this.turn(async () => {
      await this.ready(path);
      const f = this.files.get(path);
      if (!f) return null;
      if (!f.data) {
        const file = await this.current(path);
        if (!file) { this.drop(path); return null; }
        if (stampOf(file) !== stampOf(f.file)) this.newer(path, f, file);
      }
      const was = this.seen.get(path), base = was ? stampOf({ lastModified: was.mtime, size: was.size }) : null;
      return { data: f.size > max ? null : (await this.peek(path, max)).data, size: f.size, base };
    });
  }
  /** Something else changed a file. */
  newer(path, f, file) {
    Object.assign(f, { size: file.size, mtime: file.lastModified, file, id: ++this.ids });
    Object.assign(this.seen.get(path), { mtime: file.lastModified, size: file.size });
  }
  /**
   * Writes a file. Resolves to { base } (its version now), or { conflict: true } if the folder has another version than
   * `base` (null: none), unless `force`. A program's own version of it is replaced.
   */
  save(path, data, { base = null, force = false, name } = {}) {
    return this.turn(async () => {
      await this.ready(path);
      if (this.dirs.has(path)) throw new Error('There is a folder of that name');
      const now = await this.current(path, name);
      if (!force && now && stampOf(now) !== base) return { conflict: true };
      const { handle, file } = await this[now ? 'store' : 'storeNew'](path, this.seen.get(path)?.name ?? name ?? this.base(path), data);
      this.adopt(path, handle, file);
      return { base: stampOf(file) };
    });
  }
  /** A new file or folder in the folder `dir`. Resolves to its path. */
  async make(dir, name, { folder = false, data = new Uint8Array(0) } = {}) {
    const path = (dir ? dir + '\\' : '') + name.toUpperCase();
    await this.free(path, name);
    if (!folder) {
      if ((await this.save(path, data, { name })).conflict) throw new Error(`${name} exists already`);
      return path;
    }
    return this.turn(async () => {
      this.add(path, name, await (await this.dirHandle(dir)).getDirectoryHandle(name, { create: true }));
      this.touched.delete(path);
      return path;
    });
  }
  /** Throws if there's something of this name, also if only the folder knows it. */
  async free(path, name) {
    await this.ready(path);
    if (this.exists(path) || await this.current(path, name)) throw new Error(`${name} exists already`);
  }
  /** Renames a file: browsers can't, so it's copied, and the old one deleted when the new one is complete. Resolves to its path. */
  async rename(path, name) {
    const parent = this.parent(path), to = (parent ? parent + '\\' : '') + name.toUpperCase();
    // (where upper and lower case are the same, as on Windows, the old name would be the copy itself)
    if (to === path) throw new Error('Only upper and lower case differ: DOS doesn\'t know the difference');
    await this.free(to, name);
    return this.turn(async () => {
      await this.ready(path);
      const f = this.files.get(path);
      if (!f) throw new Error('Only files can be renamed');
      const data = f.data ? f.data.slice(0, f.size) : await this.current(path);
      if (!data) { this.drop(path); throw new Error('It isn\'t there any more'); }
      const { handle, file } = await this.storeNew(to, name, data);
      if (file.size !== (data.size ?? data.length)) throw new Error('The copy isn\'t complete: the old file stays');
      this.adopt(to, handle, file);
      await this.removeEntry(path);
      this.drop(path);
      return to;
    });
  }
  /** Deletes a file, or a folder with everything in it, also what DOS can't see. */
  remove(path) { return this.turn(async () => { await this.ready(path); await this.removeEntry(path, { recursive: true }); this.drop(path); }); }
  /** How many files and folders are in a folder of the device, also what DOS can't see; stops counting after `max`. */
  async count(path, max = 1000) {
    let n = 0;
    const walk = async (dir) => { for await (const [, h] of dir.entries()) { if (++n > max) return; if (h.kind === 'directory') await walk(h); if (n > max) return; } };
    await this.ready(path);
    const was = this.seen.get(path);
    if (was) await walk(was.handle); else n = [...this.files.keys(), ...this.dirs].filter((p) => p.startsWith(path + '\\')).length;
    return n;
  }
  /**
   * Looks for what something else changed in the folder, as far as it's known here (folders that were read, files that
   * were looked at). What programs changed stays as it is: apply() finds out. Resolves to the paths.
   */
  refresh() {
    return this.turn(async () => {
      const changed = [], known = new Map(), files = [];
      for (const p of this.seen.keys()) { const d = this.parent(p); if (known.has(d)) known.get(d).push(p); else known.set(d, [p]); }
      const ours = (path) => this.touched.has(path) || [...this.touched].some((p) => p.startsWith(path + '\\'));
      for (const node of [...this.nodes.values()]) {
        const there = () => node.listed && this.nodes.get(node.path) === node;
        if (!there()) continue;
        let names;
        try { names = await this.names(node); } catch (e) { if (!node.path || !gone(e)) throw e; continue; } // (deleted just now: the next look)
        if (!there()) continue;
        this.others(node, names);
        for (const p of known.get(node.path) ?? []) {
          const was = this.seen.get(p);
          if (!was || ours(p)) continue;
          if (names.found.get(p)?.handle.kind !== was.kind) { this.drop(p); changed.push(p); } else if (was.mtime !== undefined) files.push(p);
        }
        for (const [p, { name, handle }] of names.found) if (!this.seen.has(p) && !ours(p) && !this.exists(p)) { this.add(p, name, handle); changed.push(p); }
      }
      const look = async (path) => {
        const f = this.files.get(path);
        if (!f?.file) return;
        let file;
        try { file = await this.current(path); } catch (e) { if (e?.name === 'NotAllowedError') throw e; return; }
        if (!file || this.files.get(path) !== f || f.data || !f.file || stampOf(file) === stampOf(f.file)) return;
        this.newer(path, f, file); changed.push(path);
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, async () => { for (let p; (p = files.pop()) !== undefined;) await look(p); }));
      return changed;
    });
  }

  usedBytes() { return 0; } // (nobody knows without reading the whole folder: DOS sees an empty 62 MB disk)
}
