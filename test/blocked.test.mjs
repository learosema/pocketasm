// Files with a name the browser refuses (.cfg in Chrome and Edge) go into a .zip in the folder (js/core/blocked.js).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DiskDrive } from '../js/core/diskdrive.js';
import { BLOCKED_ZIP } from '../js/core/blocked.js';
import { FolderBackend } from '../js/project.js';
import { makeZip, readZip } from '../js/zip.js';
import { Dir } from './fake-folder.mjs';

const enc = (s) => new TextEncoder().encode(s), dec = (b) => new TextDecoder().decode(b);
const drive = (dir) => new DiskDrive(dir, { readSync: (file, from, to) => file.now(from, to) });
const zip = async (dir) => (dir.at(BLOCKED_ZIP) ? Object.fromEntries((await readZip(dir.at(BLOCKED_ZIP).data)).map((f) => [f.path, dec(f.data)])) : null);
const names = async (d, path) => (await d.explore(path)).filter((k) => !k.hidden).map((k) => k.name).sort();
/** What a program does: writes a file (into the drive's copy). */
const write = (d, path, text) => d.when(() => { d.look(path); d.get(path); d.put(path, enc(text)); d.touched.add(path); });
const read = async (d, path) => { const got = await d.peek(path, 100); return got && dec(got.data); };

describe('files the browser refuses', () => {
  before(() => { Dir.refused = /\.cfg$/i; });
  after(() => { Dir.refused = null; });
  const game = () => { const dir = new Dir(); dir.put('games/dune/DUNE.EXE', 'exe'); dir.put('games/dune/DUNE.CFG', 'old'); return dir; };

  it('a disk writes them into a .zip in its folder, and reads them from there', async () => {
    const dir = game(), d = drive(dir);
    assert.deepEqual(await names(d, 'GAMES\\DUNE'), ['DUNE.EXE'], 'the browser doesn\'t list the real one');
    await write(d, 'GAMES\\DUNE\\DUNE.CFG', 'new');
    await write(d, 'GAMES\\DUNE\\SAVE.DAT', 'save');
    const r = await d.apply();
    assert.deepEqual([r.errors, r.conflicts, r.written, r.zipped], [[], [], 2, ['GAMES\\DUNE\\DUNE.CFG']]);
    assert.deepEqual(d.changes(), []);
    assert.deepEqual(await zip(dir), { 'games/dune/DUNE.CFG': 'new' });
    assert.equal(dir.text('games/dune/DUNE.CFG'), 'old', 'the real one stays');
    assert.equal(dir.text('games/dune/SAVE.DAT'), 'save');

    const again = drive(dir); // another day
    assert.deepEqual(await names(again, 'GAMES\\DUNE'), ['DUNE.CFG', 'DUNE.EXE', 'SAVE.DAT']);
    assert.equal(await read(again, 'GAMES\\DUNE\\DUNE.CFG'), 'new');
    await write(again, 'GAMES\\DUNE\\DUNE.CFG', 'newer');
    assert.deepEqual((await again.apply()).conflicts, []);
    assert.deepEqual(await zip(dir), { 'games/dune/DUNE.CFG': 'newer' });
  });

  it('asks before replacing one that another drive wrote meanwhile', async () => {
    const dir = game(), a = drive(dir), b = drive(dir);
    await write(a, 'GAMES\\DUNE\\DUNE.CFG', 'a');
    await write(b, 'GAMES\\DUNE\\DUNE.CFG', 'bb');
    await a.apply();
    assert.deepEqual((await b.apply()).conflicts, ['GAMES\\DUNE\\DUNE.CFG']);
    await b.apply({ force: true });
    assert.deepEqual(await zip(dir), { 'games/dune/DUNE.CFG': 'bb' });
  });

  it('the editor and the explorer save, rename and delete them; an empty .zip goes', async () => {
    const dir = game(), d = drive(dir);
    await d.make('GAMES\\DUNE', 'Options.cfg', { data: enc('one') });
    const got = await d.edit('GAMES\\DUNE\\OPTIONS.CFG', 100);
    assert.equal(dec(got.data), 'one');
    assert.ok((await d.save('GAMES\\DUNE\\OPTIONS.CFG', enc('two!'), { base: got.base })).base);
    await d.refresh();
    assert.equal(await read(d, 'GAMES\\DUNE\\OPTIONS.CFG'), 'two!');
    await d.rename('GAMES\\DUNE\\OPTIONS.CFG', 'SOUND.CFG');
    assert.deepEqual(await zip(dir), { 'games/dune/SOUND.CFG': 'two!' });
    await d.remove('GAMES\\DUNE\\SOUND.CFG');
    assert.equal(await zip(dir), null);
    await d.make('GAMES\\DUNE', 'X.CFG', { data: enc('x') });
    await d.remove('GAMES');
    assert.equal(await zip(dir), null, 'with its folder');
  });

  it('leaves a damaged .zip as it is', async () => {
    const dir = game(), d = drive(dir);
    dir.put(BLOCKED_ZIP, 'not a zip');
    await write(d, 'GAMES\\DUNE\\DUNE.CFG', 'new');
    const r = await d.apply();
    assert.match(r.errors[0], /can't be read/);
    assert.equal(dir.text(BLOCKED_ZIP), 'not a zip');
    assert.equal(d.changes().length, 1, 'still to be written');
  });

  it('an opened folder has them, too', async () => {
    const dir = game();
    dir.put(BLOCKED_ZIP, makeZip([{ path: 'games/dune/DUNE.CFG', data: enc('zipped') }]));
    const backend = new FolderBackend(dir);
    const { files } = await backend.listing();
    assert.deepEqual([...files.keys()].sort(), ['games/dune/DUNE.CFG', 'games/dune/DUNE.EXE']);
    assert.equal(dec(new Uint8Array(await (await backend.current('games/dune/DUNE.CFG')).arrayBuffer())), 'zipped');
    const fh = await backend.fileHandle('games/new.cfg', true), w = await fh.createWritable();
    await w.write(enc('n'));
    await w.close();
    await backend.removeFile('games/dune/DUNE.CFG');
    assert.deepEqual(await zip(dir), { 'games/new.cfg': 'n' });
    assert.equal(dir.text('games/dune/DUNE.CFG'), 'old');
  });
});
