// A folder of the device in memory, for the tests of opened folders and disks (not a test file itself).
import { encodeText, decodeText } from '../js/project.js';

const fail = (name) => { throw Object.assign(new Error(name), { name }); };

/** A FileSystemDirectoryHandle in memory. `put` and `del` change it like another program would. */
export class Dir {
  kind = 'directory';
  items = new Map();
  static clock = 1000;
  looks = 0; // how often its names were read
  static refused = null; // names the browser doesn't let a page use (a RegExp), as Chrome does with .cfg
  check(name) { if (Dir.refused?.test(name)) throw new TypeError("Failed to execute on 'FileSystemDirectoryHandle': Name is not allowed."); }
  async* entries() { this.looks++; if (this.broken) fail('NotAllowedError'); yield* [...this.items].filter(([name]) => !Dir.refused?.test(name)); }
  async getDirectoryHandle(name, { create = false } = {}) {
    const h = this.items.get(name);
    if (h && h.kind !== 'directory') fail('TypeMismatchError');
    if (!h && !create) fail('NotFoundError');
    if (!h) this.items.set(name, new Dir());
    return this.items.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    this.check(name);
    const h = this.items.get(name);
    if (h && h.kind !== 'file') fail('TypeMismatchError');
    if (!h && !create) fail('NotFoundError');
    if (!h) this.items.set(name, fileHandle(new Uint8Array(0)));
    return this.items.get(name);
  }
  async removeEntry(name, { recursive = false } = {}) {
    this.check(name);
    const h = this.items.get(name);
    if (!h) fail('NotFoundError');
    if (h.kind === 'directory' && h.items.size && !recursive) fail('InvalidModificationError');
    this.items.delete(name);
  }
  at(path) { return path.split('/').reduce((d, part) => d?.items?.get(part), this); }
  put(path, text) {
    const parts = path.split('/'), name = parts.pop();
    let d = this;
    for (const part of parts) { if (!d.items.has(part)) d.items.set(part, new Dir()); d = d.items.get(part); }
    d.items.set(name, fileHandle(typeof text === 'string' ? encodeText(text) : text));
  }
  del(path) { const parts = path.split('/'), name = parts.pop(); (parts.length ? this.at(parts.join('/')) : this).items.delete(name); }
  text(path) { const h = this.at(path); return h ? decodeText(h.data) : null; }
}
function fileHandle(data) {
  const h = {
    kind: 'file', data, time: ++Dir.clock, writes: 0, looks: 0,
    async getFile() {
      h.looks++;
      const d = h.data, time = h.time;
      // now(): the bytes at once, as FileReaderSync reads them; not once the file has changed
      return { size: d.length, lastModified: time, arrayBuffer: async () => d.slice().buffer, now: (from, to) => (h.time === time ? d.slice(from, to) : fail('NotReadableError')) };
    },
    async createWritable() { let d; return { write: async (x) => { d = x.now ? x.now(0, x.size) : x.slice(); }, close: async () => { h.data = d; h.time = ++Dir.clock; h.writes++; } }; },
  };
  return h;
}
