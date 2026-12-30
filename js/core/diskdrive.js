// core/diskdrive.js - a drive that shows a folder of the device (a FileSystemDirectoryHandle), however big it is.
//
// Nothing is read ahead: a folder's names are read when DOS first looks into it, a file's size and time when a program
// asks for them, and its data in parts, when it's read. The browser only finds folders and files asynchronously, and a
// DOS call can't wait in JavaScript. So whatever isn't there yet throws NotReady, before the call has changed anything:
// the emulated program then waits as it does for a key (time and interrupts go on), and the core tries the call again.
// Reading from a file that was found is synchronous (FileReaderSync, only in workers).
//
// What programs write stays here, in memory: a file they change is copied first, and the folder doesn't change.

import { Drive, ATTR, ERR, NotReady, DiskError, isDosName } from './dosfs.js';

const CHUNK = 128 << 10, MAX_CHUNKS = 128; // file data kept: 16 MB, the parts used last
const MAX_COPY = 256 << 20;                // a file that a program changes is in memory as a whole
const PARALLEL = 32;                       // files looked at at the same time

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
  }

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
    const found = [];
    let hidden = false;
    try { for await (const [name, handle] of node.handle.entries()) { if (isDosName(name)) found.push([name, handle]); else hidden = true; } } catch (e) {
      if (!node.path || !gone(e)) throw e;
      this.dirs.delete(node.path); // deleted meanwhile
      return;
    }
    if (this.nodes.get(node.path) !== node || node.listed) return;
    node.listed = true;
    if (hidden) this.hidden.add(node.path);
    const at = node.path ? node.path + '\\' : '';
    // (names that differ only in case: the first one, as in a project)
    for (const [name, handle] of found.sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const path = at + name.toUpperCase();
      if (this.exists(path)) continue;
      if (handle.kind === 'directory') { this.dirs.add(path); this.nodes.set(path, { path, handle, listed: false }); }
      else this.files.set(path, { data: null, size: 0, attr: ATTR.ARCHIVE, mtime: 0, handle, file: null, id: 0, failed: false });
    }
  }

  look(path) { if (path) this.open(this.parent(path)); }
  children(dir) { this.open(dir); return super.children(dir); }
  move(from, to) {
    const nodes = [...this.nodes.values()].filter((n) => n.path === from || n.path.startsWith(from + '\\'));
    super.move(from, to);
    for (const n of nodes) { this.nodes.delete(n.path); n.path = to + n.path.slice(from.length); this.nodes.set(n.path, n); }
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

  usedBytes() { return 0; } // (nobody knows without reading the whole folder: DOS sees an empty 62 MB disk)
}
