// core/drives.js - saving the DOS drives (used by the worker):
//   C: lives in IndexedDB; changes are written in the background shortly after they happen.
//   D: is a host folder (File System Access API, Chromium): it's read when mounted; changes are written back.
// The program always sees the in-memory drive (js/core/dosfs.js), so its file I/O stays synchronous.

import { Drive, isDosName, ATTR } from './dosfs.js';

const DB = 'pocketasm-drives', STORE = 'driveC'; // separate from files.js's 'pocketasm' database
const FLUSH_MS = 400;
const MAX_FILES = 4096, MAX_BYTES = 64 << 20; // limits when reading a mounted folder

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Drive C: in IndexedDB. */
export class StoredDrive {
  constructor(drive) { this.drive = drive; this.dirty = new Set(); this.timer = 0; this.db = null; }

  async load() {
    if (typeof indexedDB === 'undefined') return;
    try { this.db = await openDb(); } catch { return; }
    const tx = this.db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    await new Promise((resolve) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) { resolve(); return; }
        const v = c.value;
        if (v.dir) this.drive.dirs.add(c.key);
        else this.drive.put(c.key, v.data, v.attr, v.mtime);
        c.continue();
      };
      req.onerror = () => resolve();
    });
    // directories of files saved without their parent entry
    for (const p of this.drive.files.keys()) for (let d = this.drive.parent(p); d && !this.drive.dirs.has(d); d = this.drive.parent(d)) this.drive.dirs.add(d);
  }

  changed(path) {
    this.dirty.add(path);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  flush() {
    if (!this.db || !this.dirty.size) return;
    const paths = [...this.dirty];
    this.dirty.clear();
    const tx = this.db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const p of paths) {
      const f = this.drive.files.get(p);
      if (f) store.put({ data: f.data.slice(0, f.size), attr: f.attr, mtime: f.mtime }, p);
      else if (this.drive.dirs.has(p)) store.put({ dir: true }, p);
      else store.delete(p);
    }
  }
}

/** A host folder as a DOS drive. Only files and folders with valid 8.3 names are visible. */
export class FolderDrive {
  constructor(handle) {
    this.handle = handle;
    this.drive = new Drive();
    this.names = new Map(); // DOS path -> name on the host
    this.dirty = new Set();
    this.timer = 0;
    this.skipped = 0;       // entries without a DOS name (or over the limits)
  }

  async load() {
    let files = 0, bytes = 0;
    const walk = async (dirHandle, dosDir) => {
      for await (const [name, h] of dirHandle.entries()) {
        if (!isDosName(name)) { this.skipped++; continue; }
        const dosName = name.toUpperCase();
        const path = dosDir ? `${dosDir}\\${dosName}` : dosName;
        if (this.drive.exists(path)) { this.skipped++; continue; } // two host names map to the same DOS name
        this.names.set(path, name);
        if (h.kind === 'directory') { this.drive.dirs.add(path); await walk(h, path); continue; }
        const file = await h.getFile();
        if (files >= MAX_FILES || bytes + file.size > MAX_BYTES) { this.skipped++; continue; }
        files++; bytes += file.size;
        this.drive.put(path, new Uint8Array(await file.arrayBuffer()), ATTR.ARCHIVE, file.lastModified);
      }
    };
    await walk(this.handle, '');
  }

  changed(path) {
    this.dirty.add(path);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** The host directory handle of DOS directory `dir` (created if `create`). */
  async dirHandle(dir, create) {
    let h = this.handle;
    let cur = '';
    for (const part of dir ? dir.split('\\') : []) {
      cur = cur ? `${cur}\\${part}` : part;
      const name = this.names.get(cur) || part;
      h = await h.getDirectoryHandle(name, { create });
      this.names.set(cur, name);
    }
    return h;
  }

  async flush() {
    const paths = [...this.dirty].sort((a, b) => a.length - b.length); // parents first
    this.dirty.clear();
    for (const p of paths) {
      const d = this.drive, parent = d.parent(p), base = this.names.get(p) || d.base(p);
      try {
        if (d.files.has(p)) {
          const f = d.files.get(p);
          const fh = await (await this.dirHandle(parent, true)).getFileHandle(base, { create: true });
          const w = await fh.createWritable();
          await w.write(f.data.slice(0, f.size));
          await w.close();
          this.names.set(p, base);
        } else if (d.dirs.has(p)) {
          await this.dirHandle(p, true);
        } else {
          await (await this.dirHandle(parent, false)).removeEntry(base, { recursive: true });
          this.names.delete(p);
        }
      } catch { /* gone already, or no permission: the in-memory drive stays as the program left it */ }
    }
  }
}
