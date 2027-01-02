// project.js - a project is a folder of files (VS Code style): its source files, data files for the programs, and an
// optional pasm.json with the project's settings.
//
// Two kinds of project:
//   'browser'  the files live in this browser (IndexedDB). Works everywhere.
//   'folder'   a folder of this device (File System Access API, Chromium). Changes are written back to the folder.
//
// The project lives on the main thread: the editor, the explorer and the assembler (include files) read it directly.
// The emulated PC sees the project as DOS drive C: (only files and folders with valid 8.3 names; see dosDrives()).
// Paths here are the real names, components joined with '/', no leading '/'; '' is the root.

import { isDosName } from './core/dosfs.js';
import { BLOCKED_ZIP, fileHandle, removeEntry, zippedIn } from './core/blocked.js';

export const CONFIG_FILE = 'pasm.json';
const DB = 'pocketasm-projects';
const FLUSH_MS = 300;
const MAX_FILES = 4096, MAX_BYTES = 64 << 20; // limits when reading a folder
const SKIP_DIRS = new Set(['node_modules']);  // and every name starting with '.', e.g. .git

const enc = new TextEncoder(), dec = new TextDecoder();
export const encodeText = (s) => enc.encode(s);
export const decodeText = (b) => dec.decode(b);
export const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
export const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);
const TEXT_EXT = /\.(asm|inc|s|nasm|fasm|mac|txt|md|json|bat|cfg|ini|csv|bas|c|h|js|html|css)$/i;

/** Should the editor open this file? Known text extensions, or a file without NUL bytes in its first 4 KB. */
export function isTextFile(path, data) {
  if (TEXT_EXT.test(path)) return true;
  if (/\.(com|exe|bin|img|dat|pal|raw|mid|voc|wav|png|gif|bmp|pcx|zip)$/i.test(path)) return false;
  const n = Math.min(data?.length ?? 0, 4096);
  for (let i = 0; i < n; i++) if (data[i] === 0) return false;
  return true;
}

/** Valid file or folder name on all systems we write to. */
export const isValidName = (name) => !!name && name !== '.' && name !== '..' && !/[\\/:*?"<>|\0]/.test(name) && name.trim() === name;

/* ------------------------------------------------------------------ IndexedDB */

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('projects', { keyPath: 'id' });
      req.result.createObjectStore('files'); // key: [projectId, path]
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const reqP = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

/* ------------------------------------------------------------------ the list of projects */

/** All known projects, most recently opened first: [{ id, name, kind, handle?, created, opened, trusted? }]. */
export async function listProjects() {
  try {
    const all = await tx('projects', 'readonly', (t) => reqP(t.objectStore('projects').getAll()));
    return all.sort((a, b) => (b.opened || 0) - (a.opened || 0));
  } catch { return []; }
}
export const getProject = (id) => tx('projects', 'readonly', (t) => reqP(t.objectStore('projects').get(id))).catch(() => null);
export const saveMeta = (meta) => tx('projects', 'readwrite', (t) => { t.objectStore('projects').put(meta); });

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

/** Creates a browser project with these files ({ path: Uint8Array | string }). Resolves to its meta. */
export async function createBrowserProject(name, files = {}) {
  const meta = { id: newId(), name, kind: 'browser', created: Date.now(), opened: Date.now() };
  await tx(['projects', 'files'], 'readwrite', (t) => {
    t.objectStore('projects').put(meta);
    const fs = t.objectStore('files');
    const dirs = new Set();
    for (const [path, content] of Object.entries(files)) {
      for (let d = parentOf(path); d && !dirs.has(d); d = parentOf(d)) dirs.add(d);
      fs.put({ data: typeof content === 'string' ? encodeText(content) : content, mtime: Date.now() }, [meta.id, path]);
    }
    for (const d of dirs) fs.put({ dir: true }, [meta.id, d]);
  });
  return meta;
}

/** Adds (or finds) a device folder in the list. Resolves to its meta. */
export async function addFolderProject(handle) {
  for (const p of await listProjects()) {
    if (p.kind === 'folder' && p.handle && (await p.handle.isSameEntry?.(handle).catch(() => false))) {
      p.opened = Date.now(); p.handle = handle; await saveMeta(p); return p;
    }
  }
  const meta = { id: newId(), name: handle.name, kind: 'folder', handle, created: Date.now(), opened: Date.now() };
  await saveMeta(meta);
  return meta;
}

/** Removes a project from the list. A browser project's files are deleted with it; a folder stays on the device. */
export async function removeProject(id) {
  await tx(['projects', 'files'], 'readwrite', (t) => {
    t.objectStore('projects').delete(id);
    t.objectStore('files').delete(IDBKeyRange.bound([id, ''], [id, '￿']));
  });
}

/** Does reopening this folder need a permission prompt (which needs a click)? */
export async function needsPermission(meta) {
  if (meta.kind !== 'folder' || !meta.handle?.queryPermission) return false;
  try { return (await meta.handle.queryPermission({ mode: 'readwrite' })) !== 'granted'; } catch { return true; }
}

/* ------------------------------------------------------------------ backends */

class BrowserBackend {
  constructor(id) { this.id = id; }
  async load(p) {
    const rows = await tx('files', 'readonly', (t) => new Promise((resolve) => {
      const out = [];
      const req = t.objectStore('files').openCursor(IDBKeyRange.bound([this.id, ''], [this.id, '￿']));
      req.onsuccess = () => { const c = req.result; if (!c) { resolve(out); return; } out.push([c.key[1], c.value]); c.continue(); };
      req.onerror = () => resolve(out);
    }));
    for (const [path, v] of rows) {
      if (v.dir) p.dirs.add(path); else p.files.set(path, { data: v.data, mtime: v.mtime || 0 });
    }
  }
  async persist(p, paths) {
    await tx('files', 'readwrite', (t) => {
      const s = t.objectStore('files');
      for (const path of paths) {
        const f = p.files.get(path);
        if (f) s.put({ data: f.data, mtime: f.mtime }, [this.id, path]);
        else if (p.dirs.has(path)) s.put({ dir: true }, [this.id, path]);
        else s.delete([this.id, path]);
      }
    });
  }
}

const gone = (e) => e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError'; // (a folder there now, or a file)
const readFile = async (file) => new Uint8Array(await file.arrayBuffer());

/**
 * A folder of this device. Other programs can change it too, so `p.disk` holds each file as it was last seen there
 * (path -> { data, mtime, size }) and `p.diskDirs` the folders: load() and rescan() compare the folder with them, and
 * persist() doesn't write or delete a file that has changed since.
 */
export class FolderBackend {
  constructor(handle) { this.handle = handle; }

  /**
   * What's in the folder now: { files: path -> File, dirs, unread: paths that are there but can't be read, skipped }.
   * limited: null as soon as it's more than a project can have.
   */
  async listing({ limited = false } = {}) {
    const files = new Map(), dirs = new Set(), unread = new Set();
    let skipped = 0, count = 0, bytes = 0;
    const isFile = (name, h) => h.kind !== 'directory' && !name.startsWith('.') && !name.endsWith('.crswap'); // (.crswap: Chrome's, while a page writes a file)
    const over = () => limited && (count > MAX_FILES || bytes > MAX_BYTES);
    const walk = async (dir, path) => {
      const entries = [];
      try {
        for await (const e of dir.entries()) {
          if (!path && e[0] === BLOCKED_ZIP) continue; // (its files are listed in their folders)
          entries.push(e); if (isFile(...e)) count++; if (over()) return;
        }
        for (const e of await zippedIn(this.handle, path)) { entries.push(e); if (isFile(...e)) count++; }
      } catch (e) {
        if (!path || !gone(e)) throw e; // (the project's folder itself is gone, or there's no access: that's no empty folder)
        dirs.delete(path); // deleted meanwhile
        return;
      }
      await Promise.all(entries.map(async ([name, h]) => {
        if (!isFile(name, h)) return;
        const sub = joinPath(path, name);
        try { const file = await h.getFile(); files.set(sub, file); bytes += file.size; } catch (e) {
          if (e?.name === 'NotAllowedError') throw e;
          if (!gone(e)) unread.add(sub);
        }
      }));
      for (const [name, h] of entries) {
        if (over()) return;
        if (name.startsWith('.') || (h.kind === 'directory' && SKIP_DIRS.has(name))) { skipped++; continue; }
        if (h.kind === 'directory') { const sub = joinPath(path, name); dirs.add(sub); await walk(h, sub); }
      }
    };
    await walk(this.handle, '');
    if (over()) return null;
    return { files, dirs, unread, skipped };
  }

  async load(p) {
    const now = await this.listing();
    p.skipped = now.skipped + now.unread.size;
    for (const d of now.dirs) { p.dirs.add(d); p.diskDirs.add(d); }
    const { files, over } = await this.changed(p, now);
    p.skipped += over;
    for (const [path, seen] of files) {
      p.files.set(path, { data: seen.data, mtime: seen.mtime });
      p.disk.set(path, seen);
    }
  }

  /** What differs from `p.disk`, read: { files: path -> { data, mtime, size } | null (deleted), dirs, over (the limits) }. */
  async changed(p, now) {
    const files = new Map();
    let count = p.disk.size, bytes = 0, over = 0;
    for (const f of p.disk.values()) bytes += f.size;
    for (const path of p.disk.keys()) if (!now.files.has(path) && !now.unread.has(path)) files.set(path, null);
    for (const [path, file] of now.files) {
      const was = p.disk.get(path);
      if (was && was.mtime === file.lastModified && was.size === file.size) continue;
      if ((!was && count >= MAX_FILES) || bytes + file.size - (was?.size ?? 0) > MAX_BYTES) { over++; continue; }
      let data;
      try { data = await readFile(file); } catch { continue; } // being written right now, or deleted: the next look finds it
      if (!was) count++;
      bytes += data.length - (was?.size ?? 0);
      files.set(path, { data, mtime: file.lastModified, size: file.size });
    }
    return { files, dirs: now.dirs, over };
  }

  async rescan(p) { return this.changed(p, await this.listing()); }

  async dirHandle(path, create) {
    let h = this.handle;
    for (const part of path ? path.split('/') : []) h = await h.getDirectoryHandle(part, { create });
    return h;
  }
  /** The handle of a file, also of one the browser refuses (core/blocked.js). */
  async fileHandle(path, create) {
    return fileHandle(this.handle, await this.dirHandle(parentOf(path), create), path, baseOf(path), { create });
  }
  async removeFile(path) { await removeEntry(this.handle, await this.dirHandle(parentOf(path), false), path, baseOf(path)); }
  /** The file as it is in the folder now (a File), or null. */
  async current(path) {
    try { return await (await this.fileHandle(path, false)).getFile(); } catch (e) {
      if (gone(e)) return null;
      throw e;
    }
  }

  /** May this file be written or deleted? Not when it has changed in the folder since it was last seen: the user decides. */
  async unchanged(p, path, data) {
    const file = await this.current(path), was = p.disk.get(path);
    if (file ? was && was.mtime === file.lastModified && was.size === file.size : !was) return true;
    p.sawOnDisk(path, file && { data: await readFile(file), mtime: file.lastModified, size: file.size });
    if (sameData(p.disk.get(path)?.data, data)) return true;
    p.conflict(path);
    return false;
  }

  async persist(p, paths) {
    const failed = (path, e) => p.onError?.(`Couldn't write ${path}: ${e.message}`);
    const own = [...paths].map((path) => [path, p.own(path)]);
    // deletions first, children before their folder (a new name may differ only in case, or a file replace a folder)
    const drop = own.filter(([, o]) => !o).map(([path]) => path).sort((a, b) => b.length - a.length);
    for (const path of drop) {
      try {
        if (p.diskDirs.has(path)) { await this.removeDir(p, path); continue; }
        if (p.conflicts.has(path) || !(await this.unchanged(p, path, undefined)) || !p.disk.has(path)) continue;
        await this.removeFile(path);
        p.sawOnDisk(path, null);
      } catch (e) { if (gone(e)) p.sawOnDisk(path, null); else failed(path, e); }
    }
    for (const [path, o] of own.filter(([, o]) => o).sort((a, b) => a[0].length - b[0].length)) { // parents first
      try {
        if (o.dir) { await this.dirHandle(path, true); p.sawDir(path); continue; }
        const { data } = o.file;
        if (p.conflicts.has(path)) { if (sameData(p.disk.get(path)?.data, data)) p.settled(path); continue; }
        if (!(await this.unchanged(p, path, data))) continue;
        if (p.disk.has(path) && sameData(p.disk.get(path).data, data)) continue; // it's there already
        const fh = await this.fileHandle(path, true);
        const w = await fh.createWritable();
        await w.write(data);
        await w.close();
        const file = await fh.getFile();
        // (another size: somebody wrote after us; the next look reads it)
        p.sawOnDisk(path, { data, mtime: file.size === data.length ? file.lastModified : -1, size: data.length });
        p.sawDir(parentOf(path));
        if (fh.zipped) p.onZipped?.(path);
      } catch (e) { failed(path, e); }
    }
  }

  /** Deletes a folder that's empty here. Files in it that this project doesn't know stay, and the folder with them. */
  async removeDir(p, path) {
    p.diskDirs.delete(path); // if it stays, the next look shows it again
    let dir;
    try { dir = await this.dirHandle(path, false); } catch (e) { if (gone(e)) return; throw e; }
    const left = [];
    for await (const [name] of dir.entries()) if (name !== '.DS_Store') left.push(name);
    if (left.length) { p.onError?.(`${path} stays in the folder: it has files that aren't in the project (${left.slice(0, 3).join(', ')}${left.length > 3 ? ', …' : ''})`); return; }
    await (await this.dirHandle(parentOf(path), false)).removeEntry(baseOf(path), { recursive: true });
  }

  /** Calls `changed` when something in the folder changes (Chrome 133 and later). Resolves to a function that stops it, or null. */
  async watch(changed) {
    if (!globalThis.FileSystemObserver) return null;
    try {
      const o = new FileSystemObserver(() => changed());
      await o.observe(this.handle, { recursive: true });
      return () => o.disconnect();
    } catch { return null; }
  }
}

const sameData = (a, b) => a === b || (!!a && !!b && a.length === b.length && sameBytes(a, b));
function sameBytes(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Has this folder more than a project can have (it's read into memory)? Stops looking as soon as it knows; reads no file. */
export const tooBig = async (handle) => !(await new FolderBackend(handle).listing({ limited: true }));

/** Gets access to a project's folder; asks for the permission if needed (call from a click). Throws if there's none. */
export async function openFolderAccess(meta, { ask = true } = {}) {
  const h = meta.handle;
  if (meta.kind !== 'folder' || !h.queryPermission || (await h.queryPermission({ mode: 'readwrite' })) === 'granted') return;
  if (!ask || (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error(`No access to the folder ${meta.name}`);
}

/* ------------------------------------------------------------------ a project */

export class Project {
  constructor(meta, backend) {
    this.meta = meta;
    this.backend = backend;
    this.files = new Map(); // path -> { data: Uint8Array, mtime }
    this.dirs = new Set(['']);
    this.skipped = 0;       // folder entries not loaded (hidden, node_modules, over the limits)
    this.config = {};
    this.configError = null;
    this.dirty = new Set();
    this.timer = 0;
    this.saving = Promise.resolve();
    /** Called with (path, source) after a change; source: 'ui' | 'editor' | 'program' | 'disk' (changed in the folder). */
    this.onChange = null;
    this.onError = null;
    this.onZipped = null; // (path): written into the .zip for names the browser refuses
    // An untrusted folder: what programs change stays in memory (the overlay) until it's applied or discarded.
    this.untrusted = meta.kind === 'folder' && !meta.trusted;
    this.overlay = new Map(); // path -> what was there before: { file } | { dir: true } | null (nothing)
    // An opened folder can change from outside:
    this.disk = new Map();      // path -> { data, mtime, size }: the file as last seen in the folder
    this.diskDirs = new Set();  // the folders seen there
    this.conflicts = new Set(); // changed here and in the folder: not written until resolve()
    this.stale = new Set();     // changed by a program (overlay), and since then in the folder
    this.onConflict = null;     // called when `conflicts` changes
    this.beforeSync = null;     // called before changes from the folder come in (the editor's text goes into the project)
    this.stopWatching = null;
    this.closed = false;
  }

  /* -------------------------------------------------------------- changes from outside (an opened folder) */

  /** What the user has at a path, without what programs changed in an untrusted folder: { file } | { dir: true } | null. */
  own(path) {
    if (this.overlay.has(path)) return this.overlay.get(path);
    const f = this.files.get(path);
    return f ? { file: f } : this.dirs.has(path) ? { dir: true } : null;
  }
  sawOnDisk(path, seen) { if (seen) this.disk.set(path, seen); else this.disk.delete(path); }
  sawDir(path) { for (let d = path; d; d = parentOf(d)) this.diskDirs.add(d); }
  conflict(path) { if (!this.conflicts.has(path)) { this.conflicts.add(path); this.onConflict?.(); } }
  settled(path) { if (this.conflicts.delete(path)) this.onConflict?.(); }

  /** Makes the folder's version of a file the project's. A program's version stays in front of it (overlay). */
  takeFromDisk(path) {
    const seen = this.disk.get(path), file = seen && { data: seen.data, mtime: seen.mtime };
    this.dirty.delete(path);
    if (this.overlay.has(path)) { this.overlay.set(path, file ? { file } : null); return; }
    if (file) {
      for (let d = parentOf(path); d; d = parentOf(d)) this.dirs.add(d);
      this.files.set(path, file);
    } else this.files.delete(path);
    if (path === CONFIG_FILE) this.readConfig();
    this.onChange?.(path, 'disk');
  }

  /** Changed on both sides: keep this project's version (true) or take the folder's (false). */
  resolve(path, mine) {
    if (!this.conflicts.delete(path)) return;
    if (mine) this.markDirty(path); else this.takeFromDisk(path);
    this.onConflict?.();
  }

  /**
   * Looks at the folder and takes over what changed there. Resolves to the changed paths (files). It takes turns with
   * saving, so what this project writes doesn't count as a change from outside.
   */
  sync() {
    if (!this.backend.rescan) return Promise.resolve([]);
    this.nextSync ??= new Promise((resolve, reject) => {
      this.saving = this.saving.then(async () => {
        this.nextSync = null; // (a change after this needs another look)
        const found = await this.backend.rescan(this);
        resolve(this.closed ? [] : this.takeOver(found));
      }).catch(reject);
    });
    return this.nextSync;
  }

  takeOver({ files, dirs }) {
    this.beforeSync?.();
    const taken = [];
    const conflicts = this.conflicts.size;
    let asked = false;
    for (const [path, seen] of [...files].sort((a, b) => !!a[1] - !!b[1])) { // deleted ones first
      if (this.overlay.has(path) && sameData(this.files.get(path)?.data, seen?.data)) { this.overlay.delete(path); this.stale.delete(path); }
      const was = this.disk.get(path), own = this.own(path)?.file;
      this.sawOnDisk(path, seen);
      if (sameData(own?.data, seen?.data)) { if (this.conflicts.delete(path)) asked = true; continue; } // the same on both sides
      if (this.overlay.has(path)) this.stale.add(path);
      if (this.conflicts.has(path)) { asked = true; continue; } // (still to be answered, with the folder's newest version)
      if (sameData(was?.data, seen?.data)) continue;            // only its time changed
      if (!sameData(own?.data, was?.data)) { this.conflicts.add(path); continue; }
      this.takeFromDisk(path);
      if (!this.overlay.has(path)) taken.push(path);
    }
    const lost = [...this.diskDirs].filter((d) => !dirs.has(d)).sort((a, b) => b.length - a.length);
    const added = [...dirs].filter((d) => !this.diskDirs.has(d)).sort((a, b) => a.length - b.length);
    this.diskDirs = new Set(dirs);
    for (const d of lost) {
      if (this.overlay.has(d)) { this.overlay.set(d, null); continue; }
      if (!this.dirs.has(d) || [...this.files.keys(), ...this.dirs].some((k) => k.startsWith(d + '/'))) continue; // in use here
      this.dirs.delete(d);
      this.onChange?.(d, 'disk');
    }
    for (const d of added) {
      if (this.overlay.has(d)) { if (!this.overlay.get(d)) this.overlay.set(d, { dir: true }); continue; }
      if (this.exists(d)) continue;
      this.dirs.add(d);
      this.onChange?.(d, 'disk');
    }
    if (asked || this.conflicts.size !== conflicts) this.onConflict?.();
    return taken;
  }

  /** Reports changes in the folder as they happen, where the browser can. */
  async watch(changed) {
    const stop = await this.backend.watch?.(changed);
    if (this.closed) stop?.(); else this.stopWatching = stop ?? null;
  }
  close() { this.closed = true; this.stopWatching?.(); this.stopWatching = null; }

  /** Is this change a program's change in an untrusted folder (kept in the overlay, not saved)? */
  held(source) { return this.untrusted && source === 'program'; }
  remember(path) {
    if (this.overlay.has(path)) return;
    const f = this.files.get(path);
    this.overlay.set(path, f ? { file: f } : this.dirs.has(path) ? { dir: true } : null);
  }
  /** Marks a change: saved later, or kept in the overlay. */
  touch(path, source) {
    if (this.held(source)) this.remember(path);
    else {
      this.overlay.delete(path);
      if (this.stale.delete(path)) this.conflict(path); // a program's version, edited: the folder has a newer one
      this.markDirty(path);
    }
  }

  /** Saves what programs changed (untrusted folder). */
  applyOverlay() {
    const paths = [...this.overlay.keys()];
    this.overlay.clear();
    for (const path of paths) {
      if (this.stale.delete(path)) this.conflict(path); // changed in the folder too: ask
      this.markDirty(path);
    }
    return this.flush();
  }

  /** Throws away what programs changed: the files are as they were (and as they still are in the folder). */
  discardOverlay() {
    const entries = [...this.overlay].sort((a, b) => b[0].length - a[0].length); // children first
    for (const [path, was] of entries) {
      this.files.delete(path);
      if (was?.file) this.files.set(path, was.file);
      if (was?.dir) this.dirs.add(path); else if (!was?.file && path) this.dirs.delete(path);
    }
    for (const [path, was] of entries) if (was?.file) for (let d = parentOf(path); d; d = parentOf(d)) this.dirs.add(d);
    this.overlay.clear();
    this.stale.clear();
    this.readConfig();
  }

  /** Lets programs write to the folder from now on (and saves what they changed so far). */
  async trust(on) {
    this.meta.trusted = !!on;
    this.untrusted = this.meta.kind === 'folder' && !on;
    await saveMeta(this.meta).catch(() => {});
    if (on) await this.applyOverlay();
  }

  get id() { return this.meta.id; }
  get name() { return this.meta.name; }
  get kind() { return this.meta.kind; }

  /** Opens a project from its meta. For a folder, asks for permission if needed (call from a click). */
  static async open(meta, { ask = true } = {}) {
    await openFolderAccess(meta, { ask });
    const backend = meta.kind === 'folder' ? new FolderBackend(meta.handle) : new BrowserBackend(meta.id);
    const p = new Project(meta, backend);
    await backend.load(p);
    for (const path of p.files.keys()) for (let d = parentOf(path); d && !p.dirs.has(d); d = parentOf(d)) p.dirs.add(d);
    p.readConfig();
    meta.opened = Date.now();
    await saveMeta(meta).catch(() => {});
    return p;
  }

  /* -------------------------------------------------------------- files */

  exists(path) { return this.files.has(path) || this.dirs.has(path); }
  read(path) { return this.files.get(path)?.data ?? null; }
  readText(path) { const d = this.read(path); return d ? decodeText(d) : null; }

  /** Direct children of a folder: [{ name, path, dir, size, mtime }], folders first. */
  list(dir = '') {
    const out = [];
    const pre = dir ? dir + '/' : '';
    for (const d of this.dirs) if (d && d.startsWith(pre) && !d.slice(pre.length).includes('/')) out.push({ name: d.slice(pre.length), path: d, dir: true });
    for (const [p, f] of this.files) if (p.startsWith(pre) && !p.slice(pre.length).includes('/')) out.push({ name: p.slice(pre.length), path: p, dir: false, size: f.data.length, mtime: f.mtime });
    return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1));
  }

  /** All files, sorted: [path]. */
  allFiles() { return [...this.files.keys()].sort(); }

  /** Finds a path case-insensitively (DOS programs and include lines don't care about case). */
  findPath(path) {
    if (this.exists(path)) return path;
    const lc = path.toLowerCase();
    for (const p of this.files.keys()) if (p.toLowerCase() === lc) return p;
    for (const p of this.dirs) if (p.toLowerCase() === lc) return p;
    return null;
  }

  write(path, data, source = 'ui') {
    if (typeof data === 'string') data = encodeText(data);
    if (this.dirs.has(path)) throw new Error(`${path} is a folder`);
    for (let d = parentOf(path); d && !this.dirs.has(d); d = parentOf(d)) { this.touch(d, source); this.dirs.add(d); }
    this.touch(path, source);
    this.files.set(path, { data, mtime: Date.now() });
    if (path === CONFIG_FILE) this.readConfig();
    this.onChange?.(path, source);
  }

  mkdir(path, source = 'ui') {
    if (this.exists(path)) return;
    for (let d = path; d && !this.dirs.has(d); d = parentOf(d)) { this.touch(d, source); this.dirs.add(d); }
    this.onChange?.(path, source);
  }

  /** Deletes a file, or a folder with everything in it. */
  remove(path, source = 'ui') {
    if (!path) return;
    if (this.files.has(path)) { this.touch(path, source); this.files.delete(path); }
    else if (this.dirs.has(path)) {
      for (const k of [...this.files.keys()]) if (k.startsWith(path + '/')) { this.touch(k, source); this.files.delete(k); }
      for (const k of [...this.dirs]) if (k === path || k.startsWith(path + '/')) { this.touch(k, source); this.dirs.delete(k); }
    } else return;
    if (path === CONFIG_FILE) this.readConfig();
    this.onChange?.(path, source);
  }

  /** Renames or moves a file or folder. */
  rename(from, to, source = 'ui') {
    if (!this.exists(from) || this.exists(to)) throw new Error(this.exists(to) ? `${to} already exists` : `${from} not found`);
    if (this.files.has(from)) {
      const f = this.files.get(from);
      this.remove(from, source);
      this.write(to, f.data, source);
      return;
    }
    this.mkdir(to, source);
    for (const k of [...this.dirs]) if (k.startsWith(from + '/')) this.mkdir(to + k.slice(from.length), source);
    for (const [k, f] of [...this.files]) if (k.startsWith(from + '/')) this.write(to + k.slice(from.length), f.data, source);
    this.remove(from, source);
  }

  markDirty(path) {
    this.dirty.add(path);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** Writes pending changes now. */
  flush() {
    clearTimeout(this.timer);
    if (!this.dirty.size) return this.saving;
    const paths = [...this.dirty];
    this.dirty.clear();
    this.saving = this.saving.then(() => this.backend.persist(this, paths)).catch((e) => this.onError?.(e.message));
    return this.saving;
  }

  /* -------------------------------------------------------------- settings (pasm.json) */

  readConfig() {
    const text = this.readText(CONFIG_FILE);
    this.configError = null;
    if (text == null || !text.trim()) { this.config = {}; return; }
    try {
      const c = JSON.parse(text);
      this.config = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    } catch (e) { this.configError = `${CONFIG_FILE}: ${e.message}`; }
  }

  /** Changes settings and writes pasm.json (keys set to undefined or '' are removed). */
  setConfig(patch) {
    const c = structuredClone(this.config);
    const apply = (dst, src) => {
      for (const [k, v] of Object.entries(src)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) { dst[k] = dst[k] && typeof dst[k] === 'object' ? dst[k] : {}; apply(dst[k], v); if (!Object.keys(dst[k]).length) delete dst[k]; }
        else if (v === undefined || v === '' || v === null) delete dst[k];
        else dst[k] = v;
      }
    };
    apply(c, patch);
    this.write(CONFIG_FILE, JSON.stringify(c, null, 2) + '\n', 'ui');
  }

  /** The file Run assembles: pasm.json "main", else `fallback` (the open file), else the first .asm file. */
  mainFile(fallback = null) {
    const m = this.config.main && this.findPath(String(this.config.main));
    if (m && this.files.has(m)) return m;
    if (fallback && /\.(asm|s|nasm|fasm)$/i.test(fallback) && this.files.has(fallback)) return fallback;
    return this.allFiles().find((p) => /\.asm$/i.test(p) && !p.includes('/')) || this.allFiles().find((p) => /\.asm$/i.test(p)) || null;
  }

  /**
   * Syntax for a file: .fasm and .nasm decide, then a `format` line (only FASM has it), else pasm.json "syntax" (or
   * `fallback`). text: the file's text, where the project doesn't have it as it is now.
   */
  syntaxOf(path, fallback = 'nasm', text = this.files.has(path) ? this.readText(path) : '') {
    if (/\.fasm$/i.test(path || '')) return 'fasm';
    if (/\.nasm$/i.test(path || '')) return 'nasm';
    if (/^[ \t]*format[ \t]+(binary|mz)\b/im.test(text)) return 'fasm';
    const s = String(this.config.syntax || '').toLowerCase();
    return s === 'fasm' || s === 'nasm' ? s : fallback;
  }

  /** pasm.json "files": the key of a file's entry (the name as written there, any case), else the path itself. */
  fileKey(path) {
    const files = this.config.files && typeof this.config.files === 'object' ? this.config.files : {};
    return Object.keys(files).find((k) => this.findPath(k) === path) ?? path;
  }

  /** Output format of a file: 'mz' (an .exe) when pasm.json says "files": { "GAME.ASM": { "format": "mz" } }, else null. */
  formatOf(path) {
    if (!path) return null;
    const e = this.config.files?.[this.fileKey(path)];
    return e && typeof e === 'object' && String(e.format).toLowerCase() === 'mz' ? 'mz' : null;
  }

  /** The file of an include, incbin or file line: relative to the including file, then to the project root. Or null. */
  findIncluded(name, fromFile, mainPath) {
    const rel = name.replace(/\\/g, '/').replace(/^\.\//, '');
    const base = parentOf(fromFile ?? mainPath ?? '');
    for (const cand of [joinPath(base, rel), rel]) {
      const p = this.findPath(normalize(cand));
      if (p && this.files.has(p)) return p;
    }
    return null;
  }
  resolveInclude(name, fromFile, mainPath) {
    const file = this.findIncluded(name, fromFile, mainPath);
    return file && { file, text: this.readText(file) };
  }
  resolveBinary(name, fromFile, mainPath) {
    const file = this.findIncluded(name, fromFile, mainPath);
    return file && this.read(file);
  }

  /* -------------------------------------------------------------- the DOS view */

  /**
   * The drives the emulated PC sees: C: = the project, plus pasm.json "drives" ({ "D": "assets" }, folders of the project).
   * Only files and folders whose path consists of valid 8.3 names are visible. Returns
   * { letters: { C: { root, files: [{ path, data, mtime }], dirs: [path], hidden: [path] } }, problems: [text] }.
   */
  dosDrives() {
    const { roots, problems } = this.driveRoots();
    const letters = {};
    for (const [letter, dir] of roots) letters[letter] = this.dosView(dir);
    return { letters, problems };
  }

  /** The drives' folders: { roots: [[letter, project folder]] (C: = '' first), problems: [text] }. */
  driveRoots() {
    const roots = [['C', '']], problems = [];
    const drives = this.config.drives;
    if (drives && typeof drives === 'object') {
      for (const [k, v] of Object.entries(drives)) {
        const letter = k.replace(/:$/, '').toUpperCase();
        const root = normalize(String(v).replace(/\\/g, '/'));
        if (!/^[D-Z]$/.test(letter)) { problems.push(`drives: ${k} is not a drive letter D-Z`); continue; }
        const dir = this.findPath(root);
        if (!dir || !this.dirs.has(dir)) { problems.push(`drives: folder '${v}' for ${letter}: not found`); continue; }
        roots.push([letter, dir]);
      }
    }
    return { roots, problems };
  }

  /**
   * The DOS path of a project path ('games/tetris/TETRIS.EXE' -> 'C:\\GAMES\\TETRIS\\TETRIS.EXE'; '' -> 'C:\\'): on C: when
   * every part is an 8.3 name, else on a pasm.json drive whose folder holds it; null if no drive sees it.
   */
  dosPathOf(path) {
    for (const [letter, root] of this.driveRoots().roots) {
      if (root && path !== root && !path.startsWith(root + '/')) continue;
      const rest = path.slice(root.length).replace(/^\//, '');
      const parts = rest ? rest.split('/') : [];
      if (parts.every(isDosName)) return `${letter}:\\${parts.join('\\').toUpperCase()}`;
    }
    return null;
  }

  dosView(root) {
    const pre = root ? root + '/' : '';
    const toDos = (p) => {
      const parts = p.slice(pre.length).split('/');
      return parts.every(isDosName) ? parts.map((s) => s.toUpperCase()).join('\\') : null;
    };
    const files = [], dirs = [], seen = new Set();
    for (const d of [...this.dirs].sort()) {
      if (!d || !d.startsWith(pre)) continue;
      const dos = toDos(d);
      if (dos && !seen.has(dos)) { seen.add(dos); dirs.push(dos); }
    }
    for (const p of [...this.files.keys()].sort()) {
      if (!p.startsWith(pre)) continue;
      const dos = toDos(p);
      if (!dos || seen.has(dos) || (dos.includes('\\') && !seen.has(dos.slice(0, dos.lastIndexOf('\\'))))) continue;
      seen.add(dos);
      const f = this.files.get(p);
      files.push({ path: dos, data: f.data, mtime: f.mtime });
    }
    return { root, files, dirs, hidden: this.hiddenIn(root) };
  }

  /** The folders of a drive view (rooted at `root`; DOS paths) that have something DOS can't see: long names, or names that differ only in case. */
  hiddenIn(root) {
    const pre = root ? root + '/' : '', out = new Set(), seen = new Set();
    for (const p of [...this.dirs, ...this.files.keys()]) {
      if (!p || !p.startsWith(pre)) continue;
      const parts = p.slice(pre.length).split('/'), name = parts.pop();
      if (!parts.every(isDosName)) continue;
      const dir = parts.join('\\').toUpperCase(), path = `${dir}\\${name.toUpperCase()}`;
      if (!isDosName(name) || seen.has(path)) out.add(dir);
      seen.add(path);
    }
    return [...out];
  }

  /**
   * A program deleted a file or folder. A folder with files that DOS can't see stays, with those files (DOS doesn't
   * delete such a folder, but the files can be newer than what it knew). Returns false if it stayed.
   */
  removeForDos(path) {
    const inside = [...this.files.keys(), ...this.dirs].filter((p) => p.startsWith(path + '/'));
    const visible = (p) => p.slice(path.length + 1).split('/').every(isDosName);
    if (inside.every(visible)) { this.remove(path, 'program'); return true; }
    for (const p of inside) if (this.files.has(p) && visible(p)) this.remove(p, 'program');
    return false;
  }

  /** The project path of a DOS path on a drive view (rooted at `root`): an existing file whose name matches, or a new name. */
  hostPath(root, dosPath) {
    const parts = dosPath.split('\\');
    let cur = root;
    for (const part of parts) {
      const next = joinPath(cur, part);
      cur = this.findPath(next) ?? next;
    }
    return cur;
  }
}

/** Removes '.' and '..' components. */
export function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return out.join('/');
}

/** Before projects (round 2), drive C: was one IndexedDB database. Resolves to { 'DIR/FILE.EXT': Uint8Array } (for the migration). */
export function readOldDriveC() {
  return new Promise((resolve) => {
    const out = {};
    let req;
    try { req = indexedDB.open('pocketasm-drives', 1); } catch { resolve(out); return; }
    req.onupgradeneeded = () => { req.transaction.abort(); }; // it didn't exist: don't create it
    req.onerror = () => resolve(out);
    req.onsuccess = () => {
      const d = req.result;
      try {
        const cur = d.transaction('driveC', 'readonly').objectStore('driveC').openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) { d.close(); resolve(out); return; }
          if (!c.value.dir && c.value.data) out[String(c.key).replace(/\\/g, '/')] = c.value.data;
          c.continue();
        };
        cur.onerror = () => { d.close(); resolve(out); };
      } catch { d.close(); resolve(out); }
    };
  });
}
