// Opened folders (js/project.js, FolderBackend): changes from outside come in, and newer files aren't overwritten.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Project, FolderBackend, CONFIG_FILE, encodeText, decodeText } from '../js/project.js';

const fail = (name) => { throw Object.assign(new Error(name), { name }); };

/** A FileSystemDirectoryHandle in memory. `put` and `del` change it like another program would. */
class Dir {
  kind = 'directory';
  items = new Map();
  static clock = 1000;
  async* entries() { if (this.broken) fail('NotAllowedError'); yield* [...this.items]; }
  async getDirectoryHandle(name, { create = false } = {}) {
    const h = this.items.get(name);
    if (h && h.kind !== 'directory') fail('TypeMismatchError');
    if (!h && !create) fail('NotFoundError');
    if (!h) this.items.set(name, new Dir());
    return this.items.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    const h = this.items.get(name);
    if (h && h.kind !== 'file') fail('TypeMismatchError');
    if (!h && !create) fail('NotFoundError');
    if (!h) this.items.set(name, fileHandle(new Uint8Array(0)));
    return this.items.get(name);
  }
  async removeEntry(name, { recursive = false } = {}) {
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
    d.items.set(name, fileHandle(encodeText(text)));
  }
  del(path) { const parts = path.split('/'), name = parts.pop(); (parts.length ? this.at(parts.join('/')) : this).items.delete(name); }
  text(path) { const h = this.at(path); return h ? decodeText(h.data) : null; }
}
function fileHandle(data) {
  const h = {
    kind: 'file', data, time: ++Dir.clock, writes: 0,
    async getFile() { const d = h.data; return { size: d.length, lastModified: h.time, arrayBuffer: async () => d.slice().buffer }; },
    async createWritable() { let d; return { write: async (x) => { d = x; }, close: async () => { h.data = d; h.time = ++Dir.clock; h.writes++; } }; },
  };
  return h;
}

async function open(files, { trusted = false } = {}) {
  const dir = new Dir();
  for (const [path, text] of Object.entries(files)) dir.put(path, text);
  const backend = new FolderBackend(dir);
  const p = new Project({ id: 't', name: 'test', kind: 'folder', trusted }, backend);
  await backend.load(p);
  const seen = [], errors = [];
  p.onChange = (path, source) => { if (source === 'disk') seen.push(path); };
  p.onError = (msg) => errors.push(msg);
  return { dir, p, seen, errors };
}

describe('an opened folder', () => {
  it('takes over new, changed and deleted files and folders', async () => {
    const { dir, p, seen } = await open({ 'main.asm': 'old', 'gone.txt': 'x', 'sub/a.inc': 'a', '.git/HEAD': 'ref' });
    dir.put('main.asm', 'new'); dir.del('gone.txt'); dir.put('MODE13.COM', 'c'); dir.put('data/pal.dat', 'p'); dir.del('sub');
    assert.deepEqual((await p.sync()).sort(), ['MODE13.COM', 'data/pal.dat', 'gone.txt', 'main.asm', 'sub/a.inc']);
    assert.equal(p.readText('main.asm'), 'new');
    assert.deepEqual(p.allFiles(), ['MODE13.COM', 'data/pal.dat', 'main.asm']);
    assert.deepEqual([...p.dirs].sort(), ['', 'data']);
    assert.ok(seen.includes('sub') && seen.includes('main.asm'));
    assert.equal(p.dirty.size, 0, 'nothing to write back');
    assert.deepEqual(await p.sync(), []);
  });

  it('doesn\'t take its own writes for changes from outside', async () => {
    const { p, seen } = await open({ 'main.asm': 'old' });
    p.write('main.asm', 'mine'); p.write('lib/new.inc', 'n');
    p.flush();
    assert.deepEqual(await p.sync(), []);
    assert.deepEqual(seen, []);
  });

  it('reads pasm.json again when it changed', async () => {
    const { dir, p } = await open({ [CONFIG_FILE]: '{"main":"a.asm"}' });
    dir.put(CONFIG_FILE, '{"main":"b.asm"}');
    await p.sync();
    assert.equal(p.config.main, 'b.asm');
  });

  it('doesn\'t overwrite a newer file: it asks, and writes only what the user chose', async () => {
    for (const mine of [true, false]) {
      const { dir, p } = await open({ 'main.asm': 'old' });
      dir.put('main.asm', 'from git');
      p.write('main.asm', 'mine'); // (nobody has looked at the folder since)
      await p.flush();
      assert.equal(dir.text('main.asm'), 'from git');
      assert.deepEqual([...p.conflicts], ['main.asm']);
      p.write('main.asm', 'mine 2');
      await p.flush();
      assert.equal(dir.text('main.asm'), 'from git', 'still not answered');
      dir.put('main.asm', 'from git 2');
      await p.sync();
      p.resolve('main.asm', mine);
      await p.flush();
      assert.equal(dir.text('main.asm'), mine ? 'mine 2' : 'from git 2');
      assert.equal(p.readText('main.asm'), mine ? 'mine 2' : 'from git 2');
      assert.equal(p.conflicts.size, 0);
    }
  });

  it('has no question when both sides made the same change', async () => {
    const { dir, p } = await open({ 'main.asm': 'old' });
    dir.put('main.asm', 'same');
    p.write('main.asm', 'same');
    await p.flush();
    assert.equal(p.conflicts.size, 0);
    p.write('main.asm', 'next');
    await p.flush();
    assert.equal(dir.text('main.asm'), 'next');
  });

  it('asks when one side deleted what the other changed', async () => {
    const { dir, p } = await open({ 'a.asm': 'a', 'b.asm': 'b' });
    dir.del('a.asm'); p.write('a.asm', 'mine');
    dir.put('b.asm', 'newer'); p.remove('b.asm');
    await p.flush();
    assert.deepEqual([dir.text('a.asm'), dir.text('b.asm')], [null, 'newer']);
    assert.deepEqual([...p.conflicts].sort(), ['a.asm', 'b.asm']);
    p.resolve('a.asm', false); p.resolve('b.asm', false);
    await p.flush();
    assert.deepEqual(p.allFiles(), ['b.asm']);
    assert.equal(p.readText('b.asm'), 'newer');
  });

  it('deletes a folder, but not files in it that the project doesn\'t know', async () => {
    const { dir, p, errors } = await open({ 'old/a.txt': 'a', 'old/sub/b.txt': 'b', 'keep/a.txt': 'a' });
    dir.put('keep/new.txt', 'from outside');
    p.remove('old'); p.remove('keep');
    await p.flush();
    assert.equal(dir.at('old'), undefined);
    assert.equal(dir.text('keep/new.txt'), 'from outside');
    assert.match(errors.join(), /keep stays in the folder/);
    await p.sync();
    assert.deepEqual(p.allFiles(), ['keep/new.txt']);
  });

  it('keeps everything when the folder can\'t be read', async () => {
    const { dir, p } = await open({ 'main.asm': 'x' });
    dir.broken = true;
    await assert.rejects(p.sync());
    assert.deepEqual(p.allFiles(), ['main.asm']);
    dir.broken = false; dir.put('b.asm', 'y');
    assert.deepEqual(await p.sync(), ['b.asm']);
  });

  describe('that programs may not write to', () => {
    it('keeps a program\'s version in front; Discard gives the folder\'s newest', async () => {
      const { dir, p } = await open({ 'SAVE.DAT': 'old' });
      p.write('SAVE.DAT', 'program', 'program');
      dir.put('SAVE.DAT', 'newer');
      await p.sync();
      assert.equal(p.readText('SAVE.DAT'), 'program');
      assert.equal(p.conflicts.size, 0);
      p.discardOverlay();
      assert.equal(p.readText('SAVE.DAT'), 'newer');
    });

    it('asks at Apply when the folder has a newer version', async () => {
      const { dir, p } = await open({ 'SAVE.DAT': 'old', 'B.DAT': 'b' });
      p.write('SAVE.DAT', 'program', 'program'); p.write('B.DAT', 'program', 'program');
      dir.put('SAVE.DAT', 'newer');
      await p.sync();
      await p.applyOverlay();
      assert.deepEqual([dir.text('SAVE.DAT'), dir.text('B.DAT')], ['newer', 'program']);
      assert.deepEqual([...p.conflicts], ['SAVE.DAT']);
    });

    it('doesn\'t write a program\'s version with an edit that wasn\'t saved yet', async () => {
      const { dir, p } = await open({ 'A.TXT': 'old' });
      p.write('A.TXT', 'edited', 'editor');
      p.write('A.TXT', 'program', 'program');
      await p.flush();
      assert.equal(dir.text('A.TXT'), 'edited');
      assert.equal(p.readText('A.TXT'), 'program');
    });
  });
});
