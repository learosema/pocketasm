// Opened folders (js/project.js, FolderBackend): changes from outside come in, and newer files aren't overwritten.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Project, FolderBackend, tooBig, CONFIG_FILE, encodeText, decodeText } from '../js/project.js';
import { Dir } from './fake-folder.mjs';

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

describe('a folder that is too big for a project', () => {
  const big = (bytes) => ({ kind: 'file', reads: 0, async getFile() { const h = this; return { size: bytes, lastModified: 1, async arrayBuffer() { h.reads++; return new ArrayBuffer(0); } }; } });
  it('has over 4096 files, in all its folders together', async () => {
    const dir = new Dir();
    for (let i = 0; i < 4096; i++) dir.put(`d${i % 5}/f${i}`, '');
    for (let i = 0; i < 50; i++) { dir.put(`.git/${i}`, ''); dir.put(`node_modules/${i}`, ''); }
    dir.put('.hidden', '');
    assert.equal(await tooBig(dir), false, 'what a project leaves out doesn\'t count');
    dir.put('one.more', '');
    assert.equal(await tooBig(dir), true);
  });
  it('or over 64 MB; no file is read to find out', async () => {
    const dir = new Dir(), a = big(40 << 20), b = big(24 << 20);
    dir.items.set('A.DAT', a);
    dir.put('sub/x', ''); dir.at('sub').items.set('B.DAT', b);
    assert.equal(await tooBig(dir), false, 'exactly 64 MB fit');
    dir.put('sub/x', '1');
    assert.equal(await tooBig(dir), true);
    assert.equal(a.reads + b.reads, 0);
  });
  it('stops looking as soon as it knows', async () => {
    const dir = new Dir();
    for (let i = 0; i < 4097; i++) dir.items.set(`f${i}`, big(1));
    dir.put('later/x', '');
    assert.equal(await tooBig(dir), true);
    assert.equal(dir.at('later').looks, 0);
  });
});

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
