// Disks: a drive that shows a folder of the device and reads it bit by bit (js/core/diskdrive.js), while DOS calls wait.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { DosFs } from '../js/core/dosfs.js';
import { DiskDrive } from '../js/core/diskdrive.js';
import { Dir } from './fake-folder.mjs';
import { ok } from './helpers.mjs';

const WAIT = 0x4000;
const readSync = (file, from, to) => file.now(from, to);
const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8) * 13 + seed) & 0xff);
const text = (b) => String.fromCharCode(...b);
function folder(files) { const dir = new Dir(); for (const [path, data] of Object.entries(files)) dir.put(path, data); return dir; }

/** DOS calls without a program: call(ah, { al, bx, cx, dx, di }) runs INT 21h until it's done; dx and di can be strings. */
function dosOn(dir) {
  const fs = new DosFs(), drive = new DiskDrive(dir, { readSync });
  fs.mount('D', drive);
  const m = { cpu: { r: new Uint32Array(8), s: new Uint16Array([0x2000, 0, 0, 0x2000, 0, 0]) }, mem: new Uint8Array(0x100000), cf: false, setCarry(on) { m.cf = on; }, redirect() {} };
  fs.dta = { seg: 0x2000, off: 0x80 };
  const at = (off, n) => m.mem.slice(0x20000 + off, 0x20000 + off + n);
  let waits = 0;
  const call = async (ah, { al = 0, bx = 0, cx = 0, dx = 0, di = 0 } = {}) => {
    const put = (s, off) => { if (typeof s !== 'string') return s; m.mem.set([...s].map((c) => c.charCodeAt(0)).concat(0), 0x20000 + off); return off; };
    m.cpu.r.set([(ah << 8) | al, cx, put(dx, 0x100), bx, 0, 0, 0, put(di, 0x180)]);
    const before = [...m.cpu.r];
    while (fs.int21(ah, m) === WAIT) {
      waits++;
      assert.deepEqual([...m.cpu.r], before, 'a call that waits changes no registers');
      assert.ok(fs.waiting.path.startsWith('D:\\'));
      await fs.settled();
    }
    assert.equal(fs.waiting, null);
    return m.cf ? { error: m.cpu.r[0] & 0xffff } : { ax: m.cpu.r[0] & 0xffff, cx: m.cpu.r[1] & 0xffff, dx: m.cpu.r[2] & 0xffff };
  };
  const read = async (path) => {
    const h = await call(0x3d, { dx: path });
    if (h.error) return h;
    let out = [];
    for (;;) { const n = (await call(0x3f, { bx: h.ax, cx: 0x4000, dx: 0x1000 })).ax; if (!n) break; out = out.concat([...at(0x1000, n)]); }
    await call(0x3e, { bx: h.ax });
    return Uint8Array.from(out);
  };
  const find = async (pattern, attr = 0x10) => {
    const out = [];
    for (let r = await call(0x4e, { dx: pattern, cx: attr }); !r.error; r = await call(0x4f)) {
      const d = at(0x80, 43);
      out.push([text(d.slice(0x1e, d.indexOf(0, 0x1e))), d[0x15] & 0x10 ? 'dir' : d[0x1a] | (d[0x1b] << 8) | (d[0x1c] << 16)]);
    }
    return out;
  };
  return { fs, drive, call, read, find, at, m, waits: () => waits };
}

/** Runs a program with `dir` as drive D: until it stops, reading the disk whenever it waits. */
async function run(src, dir, { files = {} } = {}) {
  const r = ok(src), m = new Machine();
  for (const [n, d] of Object.entries(files)) m.dos.drives.C.put(n, d);
  m.dos.mount('D', new DiskDrive(dir, { readSync }));
  m.load(r.bytes, r.org);
  const go = async () => { let res; let n = 0; while ((res = m.run(200_000)) === 'ok' || (res === 'wait' && m.dos.waiting)) { assert.ok(++n < 200, 'it ends'); await m.dos.settled(); } return res; };
  const word = (name) => { const a = (m.loadSeg << 4) + r.symbols.get(name).v; return m.mem[a] | (m.mem[a + 1] << 8); };
  return { m, go, word };
}
const READ = `org 100h
  mov ax, 3D00h
  mov dx, name
  int 21h
  jc done
  mov bx, ax
  mov ah, 3Fh
  mov cx, 100
  mov dx, buf
  int 21h
  mov cx, ax
  mov bx, 1
  mov ah, 40h
  mov dx, buf
  int 21h
  mov ax, 1
done:
  mov [res], ax
  ret
name db 'D:\\GAMES\\RACER\\TRACK.DAT', 0
res dw 0
buf rb 100`;

describe('a disk: DOS calls on a folder that is read bit by bit', () => {
  it('opens and reads a file, looking only at the folders on the way', async () => {
    const dir = folder({ 'games/racer/track.dat': 'the track', 'games/other/x.dat': 'x', 'watcom/binw/wcc386.exe': 'MZ' });
    const d = dosOn(dir);
    assert.equal(text(await d.read('D:\\GAMES\\RACER\\TRACK.DAT')), 'the track');
    assert.deepEqual([dir, dir.at('games'), dir.at('games/racer'), dir.at('games/other'), dir.at('watcom')].map((x) => x.looks), [1, 1, 1, 0, 0]);
    assert.equal(dir.at('games/racer/track.dat').looks, 1);
    const waits = d.waits();
    assert.equal(text(await d.read('d:\\games\\racer\\track.dat')), 'the track');
    assert.equal(d.waits(), waits, 'the second time, everything is there');
  });

  it('lists a folder with sizes; looks only at the files that match', async () => {
    const dir = folder({ 'b.txt': '12345', 'a.txt': '1', 'c.dat': 'xx', 'A long name.txt': 'hidden', '.git/HEAD': 'ref', 'sub/deep.txt': 'x' });
    const d = dosOn(dir);
    assert.deepEqual(await d.find('D:\\*.TXT', 0), [['A.TXT', 1], ['B.TXT', 5]]);
    assert.equal(dir.at('c.dat').looks, 0);
    assert.deepEqual(await d.find('D:\\*.*'), [['SUB', 'dir'], ['A.TXT', 1], ['B.TXT', 5], ['C.DAT', 2]]);
    assert.deepEqual(await d.find('D:\\NOTHERE\\*.*'), []);
    assert.equal(dir.at('sub').looks, 0);
  });

  it('reads big files in parts', async () => {
    const data = bytes(700_000), dir = folder({ 'big.dat': data });
    const d = dosOn(dir);
    const h = (await d.call(0x3d, { dx: 'D:\\BIG.DAT' })).ax;
    for (const [pos, n] of [[0, 1], [131_000, 200], [131_071, 2], [131_072, 5], [262_100, 0x8000], [699_990, 100], [700_000, 10], [5, 0xe000]]) {
      await d.call(0x42, { bx: h, cx: pos >> 16, dx: pos & 0xffff });
      const got = (await d.call(0x3f, { bx: h, cx: n, dx: 0x1000 })).ax;
      assert.deepEqual(d.at(0x1000, got), data.slice(pos, pos + n), `${n} bytes at ${pos}`);
    }
    assert.equal(d.drive.files.get('BIG.DAT').data, null, 'not in memory as a whole');
    const end = await d.call(0x42, { al: 2, bx: h });
    assert.equal((end.dx << 16) | end.ax, data.length);
  });

  it('keeps what programs write in a copy: the folder does not change', async () => {
    const dir = folder({ 'save/score.dat': '0000', 'save/old.dat': 'old', 'save/deep/x.txt': 'x' });
    const d = dosOn(dir);
    const h = (await d.call(0x3d, { al: 2, dx: 'D:\\SAVE\\SCORE.DAT' })).ax;
    d.m.mem.set([0x39, 0x39], 0x21000);
    await d.call(0x42, { bx: h, dx: 1 });
    assert.equal((await d.call(0x40, { bx: h, cx: 2, dx: 0x1000 })).ax, 2);
    assert.equal(text(await d.read('D:\\SAVE\\SCORE.DAT')), '0990');
    const n = (await d.call(0x3c, { dx: 'D:\\SAVE\\NEW.DAT' })).ax;
    await d.call(0x40, { bx: n, cx: 2, dx: 0x1000 });
    assert.ok(!(await d.call(0x41, { dx: 'D:\\SAVE\\OLD.DAT' })).error);
    assert.ok(!(await d.call(0x39, { dx: 'D:\\SAVE\\MADE' })).error);
    assert.deepEqual(await d.find('D:\\SAVE\\*.*', 0x10), [['.', 'dir'], ['..', 'dir'], ['DEEP', 'dir'], ['MADE', 'dir'], ['NEW.DAT', 2], ['SCORE.DAT', 4]]);
    assert.equal((await d.read('D:\\SAVE\\OLD.DAT')).error, 2);
    assert.equal((await d.call(0x3a, { dx: 'D:\\SAVE\\DEEP' })).error, 5, 'a folder that has files in it');
    assert.equal(dir.text('save/score.dat'), '0000');
    assert.equal(dir.at('save/score.dat').writes, 0);
    assert.deepEqual([...dir.at('save').items.keys()], ['score.dat', 'old.dat', 'deep']);
  });

  it('doesn\'t remove a folder that only has files with long names', async () => {
    const d = dosOn(folder({ 'a/A long name.txt': 'x' }));
    assert.equal((await d.call(0x3a, { dx: 'D:\\A' })).error, 5);
  });

  it('renames files and new folders, but not a folder of the device', async () => {
    const d = dosOn(folder({ 'a/b/c.txt': 'c', 'a/d.txt': 'd' }));
    assert.equal((await d.call(0x56, { dx: 'D:\\A', di: 'D:\\Z' })).error, 5);
    assert.ok(!(await d.call(0x39, { dx: 'D:\\NEW' })).error);
    assert.ok(!(await d.call(0x56, { dx: 'D:\\A\\D.TXT', di: 'D:\\NEW\\E.TXT' })).error);
    assert.ok(!(await d.call(0x56, { dx: 'D:\\NEW', di: 'D:\\Z' })).error);
    assert.equal(text(await d.read('D:\\Z\\E.TXT')), 'd');
    assert.equal((await d.read('D:\\A\\D.TXT')).error, 2);
  });

  it('shows a folder to the explorer, with real names, changes and what DOS can\'t see', async () => {
    const d = dosOn(folder({ 'Games/Racer/Track.dat': '12345', 'Games/A long name.txt': 'x', 'Games/.git/HEAD': 'x', 'readme.txt': 'read me' }));
    d.fs.onChange = (letter, path) => d.drive.touched.add(path);
    assert.deepEqual(await d.drive.explore(''), [{ name: 'Games', path: 'GAMES', dir: true, size: 0, changed: false }, { name: 'readme.txt', path: 'README.TXT', dir: false, size: 7, changed: false }]);
    await d.call(0x3c, { dx: 'D:\\GAMES\\RACER\\NEW.DAT' });
    assert.deepEqual((await d.drive.explore('')).map((e) => e.changed), [true, false]);
    const games = await d.drive.explore('GAMES');
    assert.deepEqual(games.filter((e) => e.hidden).map((e) => e.name).sort(), ['.git', 'A long name.txt']);
    assert.deepEqual((await d.drive.explore('GAMES\\RACER')).map((e) => [e.name, e.size, e.changed]), [['NEW.DAT', 0, true], ['Track.dat', 5, false]]);
    const f = await d.drive.peek('GAMES\\RACER\\TRACK.DAT', 3);
    assert.deepEqual([text(f.data), f.size], ['123', 5]);
    assert.equal(await d.drive.peek('GAMES\\NOTHING', 3), null);
  });

  it('gives an error when the folder is not there or not allowed, and works again afterwards', async () => {
    const dir = folder({ 'a.txt': 'a' });
    dir.broken = true;
    const d = dosOn(dir);
    assert.equal((await d.read('D:\\A.TXT')).error, 0x15);
    dir.broken = false;
    assert.equal(text(await d.read('D:\\A.TXT')), 'a');
  });

  it('copes with files that change or go away in the folder', async () => {
    const dir = folder({ 'a.txt': 'first', 'b.txt': 'b', 'c.txt': 'c' });
    const d = dosOn(dir);
    const h = (await d.call(0x3d, { dx: 'D:\\A.TXT' })).ax;
    const f = dir.at('a.txt'); f.data = bytes(9); f.time++;
    assert.equal((await d.call(0x3f, { bx: h, cx: 100, dx: 0x1000 })).ax, 9, 'the file as it is now');
    f.getFile = async () => ({ size: 9, lastModified: 1, now() { throw new Error('locked'); } });
    d.drive.chunks.clear(); d.drive.files.get('A.TXT').file = null;
    await d.call(0x42, { bx: h });
    assert.equal((await d.call(0x3f, { bx: h, cx: 100, dx: 0x1000 })).error, 5, 'one that can never be read: no endless waiting');
    dir.at('b.txt').getFile = async () => { throw Object.assign(new Error(), { name: 'NotFoundError' }); };
    assert.equal((await d.read('D:\\B.TXT')).error, 2);
    dir.at('c.txt').getFile = async () => { throw Object.assign(new Error(), { name: 'NotReadableError' }); };
    assert.deepEqual((await d.find('D:\\*.*')).map(([n]) => n), ['A.TXT'], 'a locked file is left out, the others are listed');
  });
});

describe('a disk: programs that wait for it', () => {
  it('a program reads a file, and the machine\'s time goes on meanwhile', async () => {
    const dir = folder({ 'games/racer/track.dat': 'the track' });
    let open;
    const gate = new Promise((r) => { open = r; }), entries = dir.entries.bind(dir);
    dir.entries = async function* () { await gate; yield* entries(); };
    const { m, go, word } = await run(READ, dir);
    assert.equal(m.run(1_000_000), 'wait');
    assert.equal(m.dos.waiting.path, 'D:\\GAMES\\RACER');
    assert.equal(m.cpu.waitingForKey, false);
    const ticks = m.ticks;
    m.run(2_000_000);
    assert.ok(m.ticks > ticks, 'the timer interrupt runs');
    open();
    assert.equal(await go(), 'exit');
    assert.equal(word('res'), 1);
    assert.equal(m.output, 'the track');
  });

  it('asks only once while it waits: retries must not keep the browser from reading', async () => {
    const dir = folder({ 'a.dat': 'a', 'b.dat': 'b' });
    let open, looks = 0;
    const gate = new Promise((r) => { open = r; }), f = dir.at('a.dat'), getFile = f.getFile;
    f.getFile = async () => { await gate; return getFile(); };
    const { m, go } = await run('org 100h\n mov ah, 4Eh\n xor cx, cx\n mov dx, n\n int 21h\n ret\nn db \'D:\\*.DAT\', 0', dir);
    assert.equal(m.run(10_000), 'wait');
    await new Promise((r) => setTimeout(r, 10)); // the names are there now, the sizes aren't
    const drive = m.dos.drives.D, children = drive.children;
    drive.children = function (d) { looks++; return children.call(this, d); };
    assert.equal(m.run(1_000_000), 'wait');
    assert.equal(m.dos.waiting.path, 'D:\\');
    assert.equal(looks, 1, 'the folder is sorted once, not at each of hundreds of tries');
    open();
    assert.equal(await go(), 'exit');
  });

  it('goes on after a saved state was loaded in the middle of the wait', async () => {
    const { m } = await run(READ, folder({ 'games/racer/track.dat': 'the track' }));
    assert.equal(m.run(100_000), 'wait');
    const state = m.saveState();
    const other = await run(READ, folder({ 'games/racer/track.dat': 'another' }));
    other.m.loadState(state);
    assert.equal(await other.go(), 'exit');
    assert.equal(other.m.output, 'another');
  });

  it('starts a program from the disk (4Bh)', async () => {
    const child = ok('org 100h\n mov dx, t\n mov ah, 9\n int 21h\n mov ax, 4C07h\n int 21h\nt db "child$"').bytes;
    const { m, go, word } = await run(`org 100h
  mov sp, 1000h
  mov ah, 4Ah
  mov bx, 100h
  int 21h
  mov [params + 4], cs
  mov ax, 4B00h
  mov dx, name
  mov bx, params
  int 21h
  jc done
  mov ah, 4Dh
  int 21h
done:
  mov [res], ax
  int 20h
name db 'D:\\BIN\\CHILD.COM', 0
params dw 0, 80h, 0, 5Ch, 0, 6Ch, 0
res dw 0`, folder({ 'bin/child.com': child }));
    assert.equal(await go(), 'exit');
    assert.equal(m.output, 'child');
    assert.equal(word('res'), 7);
  });

  it('gives the same result with and without compiled code', async () => {
    const seen = [];
    for (const jit of [false, true]) {
      const { m, go, word } = await run(`org 100h
  mov ax, 3D00h
  mov dx, name
  int 21h
  mov bp, ax
  xor si, si
next:
  mov bx, bp
  mov ah, 3Fh
  mov cx, 512
  mov dx, buf
  int 21h
  test ax, ax
  jz done
  mov cx, ax
  mov di, buf
sum:
  add si, [di]
  rol si, 1
  inc di
  loop sum
  jmp next
done:
  mov [res], si
  ret
name db 'D:\\BIG.DAT', 0
res dw 0
buf rb 514`, folder({ 'big.dat': bytes(300_000) }));
      m.jitEnabled = jit;
      assert.equal(await go(), 'exit');
      if (jit) assert.ok(m.jitStats().compiled > 0);
      seen.push([word('res'), ...m.cpu.r]);
    }
    assert.deepEqual(seen[0], seen[1]);
  });
});

describe('a disk: batch files and autoexec', () => {
  const com = (src) => ok(`org 100h\n${src}`).bytes;
  const say = (t) => com(` mov ah, 9\n mov dx, t\n int 21h\n mov ax, 4C03h\n int 21h\nt db '${t}', 13, 10, '$'`);
  /** Runs a batch file (C:\START.BAT, or `path`) with `files` as disk D:. */
  const batch = async (lines, files, { c = {}, path = 'C:\\START.BAT', ...options } = {}) => {
    const dir = folder(files), m = new Machine();
    if (lines) c['START.BAT'] = lines.join('\r\n') + '\r\n';
    for (const [n, d] of Object.entries(c)) m.dos.drives.C.put(n, typeof d === 'string' ? Uint8Array.from(d, (x) => x.charCodeAt(0)) : d);
    const drive = new DiskDrive(dir, { readSync });
    m.dos.mount('D', drive);
    m.dos.onChange = (letter, p) => { if (letter === 'D') drive.touched.add(p); };
    await m.loadFromDisks(null, 0, { batch: { path }, ...options });
    let res, waits = 0;
    for (let n = 0; (res = m.run(200_000)) === 'ok' || (res === 'wait' && m.dos.waiting); n++) { assert.ok(n < 500, 'it ends'); if (res === 'wait') waits++; await m.dos.settled(); }
    return { m, dir, drive, res, waits, out: m.output.replace(/\r/g, ''), text: async (p) => { const f = await drive.peek(p, 1e6); return f && text(f.data); } };
  };

  it('start programs on a disk: by path, in the current folder, along the PATH; nothing is printed twice', async () => {
    const { out, res, waits, dir } = await batch(['d:\\tools\\one', 'path d:\\tools;d:\\more', 'two', 'if errorlevel 3 echo three', 'd:', 'cd \\games', 'racer', 'cd', 'c:', 'call d:\\sub.bat x', 'nothere'],
      { 'tools/one.com': say('ONE'), 'more/two.exe': say('TWO'), 'games/racer.com': say('RACER'), 'sub.bat': '@echo sub %1\r\n', 'big/x.txt': 'x' });
    assert.equal(res, 'exit');
    assert.ok(waits > 3);
    assert.equal(out, '\nC:\\>d:\\tools\\one\nONE\n\nC:\\>path d:\\tools;d:\\more\n\nC:\\>two\nTWO\n\nC:\\>if errorlevel 3 echo three\nthree\n\nC:\\>d:\n\nD:\\>cd \\games\n\nD:\\GAMES>racer\nRACER\n\nD:\\GAMES>cd\nD:\\GAMES\n\nD:\\GAMES>c:\n\nC:\\>call d:\\sub.bat x\nsub x\n\nC:\\>nothere\nBad command or file name\n');
    assert.equal(dir.at('big').looks, 0, 'a folder that nobody named');
  });

  it('IF EXIST, FOR, COPY, TYPE, REN, DEL and redirection', async () => {
    const { out, text, m, dir } = await batch(['@echo off', 'if exist d:\\src\\a.c echo a', 'if exist d:\\src\\*.h echo h', 'if not exist d:\\src\\z.c echo no z', 'if exist d:\\src\\nul echo dir',
      'for %%f in (d:\\src\\*.c) do echo %%f', 'copy d:\\src c:\\ > nul', 'copy c:\\own.txt d:\\src\\new.txt > nul', 'type d:\\src\\a.c', 'ren d:\\src\\b.c b.old', 'del d:\\src\\t.h', 'echo more>> d:\\src\\a.c', 'd:\\say > d:\\log.txt', 'd:\\say >> d:\\log2.txt'],
    { 'src/a.c': 'AA', 'src/b.c': 'BB', 'src/t.h': 'H', 'say.com': say('hi'), 'log2.txt': 'old\r\n' }, { c: { 'OWN.TXT': 'own' } });
    assert.equal(out, 'a\nh\nno z\ndir\nd:\\src\\A.C\nd:\\src\\B.C\nAA');
    assert.deepEqual(['A.C', 'B.C', 'T.H'].map((n) => String.fromCharCode(...m.dos.readFile('C', n))), ['AA', 'BB', 'H']);
    assert.deepEqual(await Promise.all(['SRC\\NEW.TXT', 'SRC\\B.OLD', 'SRC\\B.C', 'SRC\\T.H', 'SRC\\A.C', 'LOG.TXT', 'LOG2.TXT'].map(text)), ['own', 'BB', null, null, 'AAmore\r\n', 'hi\r\n', 'old\r\nhi\r\n']);
    assert.equal(dir.text('src/a.c'), 'AA', 'in the copy only');
  });

  it('can be on the disk themselves, and go on after a saved state in the middle', async () => {
    const files = { 'make/build.bat': '@echo off\r\necho one\r\ntool\r\necho two\r\n', 'make/tool.com': say('TOOL') };
    const { out } = await batch(null, files, { path: 'D:\\MAKE\\BUILD.BAT', cwd: 'D:\\MAKE' });
    assert.equal(out, 'one\nTOOL\ntwo\n');
    assert.deepEqual((await batch(['d:\\make\\tool'], files)).m.batch.letters, new Set(), 'none when it has ended');
    const at = (m) => m.dos.mount('D', new DiskDrive(folder(files), { readSync }));
    const m = new Machine(); at(m);
    await m.loadFromDisks(null, 0, { batch: { path: 'D:\\MAKE\\BUILD.BAT' }, cwd: 'D:\\MAKE' });
    assert.equal(m.run(1000), 'wait', 'TOOL.COM\'s size isn\'t known yet');
    assert.ok(m.batch.letters.has('D'), 'a saved state says that it needs the disk');
    const state = structuredClone(m.saveState()), other = new Machine(); at(other);
    await other.dos.drives.D.ready('MAKE\\X');
    other.loadState(state);
    let res; while ((res = other.run(200_000)) === 'ok' || res === 'wait') await other.dos.settled();
    assert.equal(res, 'exit');
    assert.equal(other.output.replace(/\r/g, ''), 'one\nTOOL\ntwo\n');
  });

  it('a disk that can\'t be read: the command says so, the batch file goes on', async () => {
    const dir = folder({ 'x.com': say('x') }); dir.broken = true;
    const m = new Machine();
    m.dos.drives.C.put('START.BAT', Uint8Array.from('@echo off\r\nif exist d:\\x.com echo there\r\necho end\r\n', (x) => x.charCodeAt(0)));
    m.dos.mount('D', new DiskDrive(dir, { readSync }));
    await m.loadFromDisks(null, 0, { batch: { path: 'C:\\START.BAT' } });
    let res; for (let n = 0; n < 50 && ((res = m.run(200_000)) === 'ok' || res === 'wait'); n++) await m.dos.settled();
    assert.equal(res, 'exit');
    assert.doesNotMatch(m.output, /there/);
  });

  it('autoexec programs can read a disk before the program starts', async () => {
    const reader = com(` mov ax, 3D00h\n mov dx, n\n int 21h\n jc .e\n mov bx, ax\n mov ah, 3Fh\n mov cx, 4\n mov dx, b\n int 21h\n mov ah, 9\n mov dx, b\n int 21h\n.e: ret\nn db 'D:\\CFG\\DRIVER.CFG', 0\nb db '    $'`);
    const m = new Machine(), dir = folder({ 'cfg/driver.cfg': 'conf' });
    m.dos.mount('D', new DiskDrive(dir, { readSync }));
    const options = { autoexec: [{ bytes: reader, path: 'C:\\DRIVER.COM' }] };
    assert.throws(() => m.load(say('main'), 0x100, options), /isn't read yet/);
    await m.loadFromDisks(say('main'), 0x100, options);
    assert.equal(m.run(100_000), 'exit');
    assert.match(m.output, /^conf/); assert.match(m.output, /main/);
  });
});

describe('a disk: writing what programs changed to the folder', () => {
  const on = (files) => {
    const dir = folder(files), d = dosOn(dir);
    d.fs.onChange = (letter, path) => d.drive.touched.add(path);
    const write = async (path, data) => {
      const h = (await d.call(0x3c, { dx: path })).ax;
      d.m.mem.set([...data].map((c) => c.charCodeAt(0)), 0x21000);
      await d.call(0x40, { bx: h, cx: data.length, dx: 0x1000 });
      await d.call(0x3e, { bx: h });
    };
    const all = (x = dir, at = '') => [...x.items].flatMap(([n, h]) => (h.kind === 'directory' ? [at + n + '/', ...all(h, at + n + '/')] : [`${at}${n}=${dir.text(at + n)}`])).sort();
    return { dir, d, write, all, count: () => d.drive.changes().length };
  };

  it('writes, creates, renames and deletes; files keep their real names', async () => {
    const { dir, d, write, all, count } = on({ 'Save/Score.dat': '0', 'Save/old.txt': 'old', 'Save/move.me': 'moved', 'gone/a.txt': 'a', 'Long file name.txt': 'long', 'other/x.txt': 'x' });
    await write('D:\\SAVE\\SCORE.DAT', '99');
    await d.call(0x39, { dx: 'D:\\NEW' }); await d.call(0x39, { dx: 'D:\\NEW\\SUB' });
    await write('D:\\NEW\\SUB\\F.TXT', 'f');
    await d.call(0x56, { dx: 'D:\\SAVE\\MOVE.ME', di: 'D:\\NEW\\MOVED.ME' });
    await d.call(0x41, { dx: 'D:\\SAVE\\OLD.TXT' });
    await d.call(0x41, { dx: 'D:\\GONE\\A.TXT' }); await d.call(0x3a, { dx: 'D:\\GONE' });
    await write('D:\\TEMP.$$$', 'temp'); await d.call(0x41, { dx: 'D:\\TEMP.$$$' });
    assert.equal(count(), 9, 'a file that came and went is no change');
    const before = all();
    assert.ok(before.includes('Save/Score.dat=0'));
    assert.deepEqual(await d.drive.apply(), { written: 9, zipped: [], conflicts: [], errors: [], denied: false });
    assert.deepEqual(all(), ['Long file name.txt=long', 'NEW/', 'NEW/MOVED.ME=moved', 'NEW/SUB/', 'NEW/SUB/F.TXT=f', 'Save/', 'Save/Score.dat=99', 'other/', 'other/x.txt=x']);
    assert.equal(dir.at('other').looks, 0);
    assert.equal(count(), 0);
    assert.equal(text(await d.read('D:\\SAVE\\SCORE.DAT')), '99', 'read from the folder again');
    assert.equal(d.drive.files.get('SAVE\\SCORE.DAT').data, null, 'not in memory any more');
  });

  it('discards: the folder as it is', async () => {
    const { d, write, count } = on({ 'a.txt': 'a', 'b/c.txt': 'c' });
    const open = (await d.call(0x3c, { dx: 'D:\\NEW.TXT' })).ax;
    await write('D:\\A.TXT', 'changed'); await d.call(0x41, { dx: 'D:\\B\\C.TXT' });
    await d.drive.discard();
    assert.equal(count(), 0);
    assert.equal(text(await d.read('D:\\A.TXT')), 'a');
    assert.equal(text(await d.read('D:\\B\\C.TXT')), 'c');
    // the program still has a file open that isn't there any more: errors, no crash
    for (const [ah, regs] of [[0x3f, { cx: 1, dx: 0x1000 }], [0x40, { cx: 1, dx: 0x1000 }], [0x42, { al: 2 }], [0x57, {}]]) assert.equal((await d.call(ah, { bx: open, ...regs })).error, 6);
  });

  it('leaves files alone that changed in the folder meanwhile, unless it has to', async () => {
    const { dir, d, write, all, count } = on({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
    await write('D:\\A.TXT', 'mine'); await write('D:\\NEW.TXT', 'mine'); await write('D:\\C.TXT', 'mine'); await d.call(0x41, { dx: 'D:\\B.TXT' });
    dir.put('a.txt', 'theirs'); dir.at('b.txt').data = bytes(5); dir.at('b.txt').time++; dir.put('NEW.TXT', 'theirs');
    // (put() makes a new file: the handle the drive knows is the old one, as when an editor replaces a file)
    d.drive.seen.get('A.TXT').handle = dir.at('a.txt');
    const r = await d.drive.apply();
    assert.deepEqual([r.written, r.conflicts.sort()], [1, ['A.TXT', 'B.TXT', 'NEW.TXT']]);
    assert.equal(count(), 3);
    assert.equal(dir.text('a.txt'), 'theirs'); assert.equal(dir.text('c.txt'), 'mine');
    assert.equal((await d.drive.apply({ force: true })).written, 3);
    assert.deepEqual(all(), ['NEW.TXT=mine', 'a.txt=mine', 'c.txt=mine']);
    assert.equal(count(), 0);
  });

  it('a file that is a folder now, and the other way round', async () => {
    const { d, write, all } = on({ 'x': 'file', 'y/in.txt': 'i' });
    await d.call(0x41, { dx: 'D:\\X' }); await d.call(0x39, { dx: 'D:\\X' }); await write('D:\\X\\N.TXT', 'n');
    await d.call(0x41, { dx: 'D:\\Y\\IN.TXT' }); await d.call(0x3a, { dx: 'D:\\Y' }); await write('D:\\Y', 'file');
    const r = await d.drive.apply();
    assert.deepEqual([r.errors, r.conflicts], [[], []]);
    assert.deepEqual(all(), ['X/', 'X/N.TXT=n', 'Y=file']);
  });

  it('keeps what it couldn\'t write, and what a program changes while it writes', async () => {
    const { dir, d, write, count } = on({ 'a.txt': 'a', 'b.txt': 'b' });
    await write('D:\\A.TXT', '1'); await write('D:\\B.TXT', '1');
    const a = dir.at('a.txt'), create = a.createWritable;
    a.createWritable = async () => { throw Object.assign(new Error('disk full'), { name: 'QuotaExceededError' }); };
    const r = await d.drive.apply();
    assert.deepEqual([r.written, r.errors], [1, ['A.TXT: disk full']]);
    assert.equal(count(), 1);
    a.createWritable = async () => { const w = await create(); return { ...w, close: async () => { await write('D:\\A.TXT', '22'); await w.close(); } }; };
    await d.drive.apply();
    assert.equal(dir.text('a.txt'), '1');
    assert.equal(count(), 1, 'the newer version is still to be written');
    a.createWritable = create;
    await d.drive.apply();
    assert.equal(dir.text('a.txt'), '22');
    a.createWritable = async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); };
    await write('D:\\A.TXT', '3');
    assert.equal((await d.drive.apply()).denied, true);
    assert.equal(count(), 1);
  });
});

describe('a disk: what the user changes goes straight to the folder', () => {
  const enc = (s) => new TextEncoder().encode(s);
  const on = (files) => { const dir = folder(files), d = dosOn(dir); d.fs.onChange = (l, p) => d.drive.touched.add(p); return { dir, d, drive: d.drive }; };
  const names = async (drive, at = '') => (await drive.explore(at)).filter((e) => !e.hidden).map((e) => e.name);
  const program = async (d, path, data) => {
    const h = (await d.call(0x3c, { dx: path })).ax;
    d.m.mem.set(enc(data), 0x21000);
    await d.call(0x40, { bx: h, cx: data.length, dx: 0x1000 }); await d.call(0x3e, { bx: h });
  };

  it('saves a file under its real name; DOS reads the new text, also from a file that is open', async () => {
    const { dir, d, drive } = on({ 'Src/Main.c': 'old' });
    const h = (await d.call(0x3d, { dx: 'D:\\SRC\\MAIN.C' })).ax;
    const e = await drive.edit('SRC\\MAIN.C', 1000);
    assert.equal(text(e.data), 'old');
    const r = await drive.save('SRC\\MAIN.C', enc('newer'), { base: e.base });
    assert.notEqual(r.base, e.base);
    assert.deepEqual([...dir.at('Src').items.keys()], ['Main.c']);
    assert.equal(dir.text('Src/Main.c'), 'newer');
    assert.equal((await d.call(0x3f, { bx: h, cx: 10, dx: 0x1000 })).ax, 5);
    assert.equal(text(await d.read('D:\\SRC\\MAIN.C')), 'newer');
    assert.equal(drive.changes().length, 0);
    assert.deepEqual(await drive.save('SRC\\MAIN.C', enc('again'), { base: r.base }).then((x) => !!x.base), true, 'its own write is no conflict');
    assert.deepEqual([(await drive.edit('SRC\\MAIN.C', 2)).data, await drive.edit('SRC\\NO.C', 9)], [null, null]);
  });

  it('doesn\'t overwrite a version it hasn\'t seen, not even after a look at the folder', async () => {
    const { dir, drive } = on({ 'a.txt': 'old' });
    const { base } = await drive.edit('A.TXT', 100);
    dir.put('a.txt', 'theirs');
    assert.deepEqual(await drive.save('A.TXT', enc('mine'), { base }), { conflict: true });
    assert.deepEqual(await drive.refresh(), ['A.TXT']);
    assert.deepEqual(await drive.save('A.TXT', enc('mine'), { base }), { conflict: true });
    assert.equal(dir.text('a.txt'), 'theirs');
    assert.equal(text((await drive.edit('A.TXT', 100)).data), 'theirs');
    assert.ok((await drive.save('A.TXT', enc('mine'), { base, force: true })).base);
    assert.equal(dir.text('a.txt'), 'mine');
  });

  it('saving replaces what a program wrote to the copy', async () => {
    const { dir, d, drive } = on({ 'a.txt': 'old' });
    await program(d, 'D:\\A.TXT', 'program'); await program(d, 'D:\\B.TXT', 'b');
    const e = await drive.edit('A.TXT', 100);
    assert.equal(text(e.data), 'program');
    await drive.save('A.TXT', enc('mine'), { base: e.base });
    assert.deepEqual([dir.text('a.txt'), dir.text('B.TXT'), drive.changes().map((c) => c.path)], ['mine', null, ['B.TXT']]);
  });

  it('makes files and folders, not over what is there', async () => {
    const { dir, d, drive } = on({ 'a.txt': 'a' });
    assert.equal(await drive.make('', 'Lib', { folder: true }), 'LIB');
    assert.equal(await drive.make('LIB', 'new.asm', { data: enc('x') }), 'LIB\\NEW.ASM');
    assert.equal(dir.text('Lib/new.asm'), 'x');
    assert.deepEqual(await names(drive, 'LIB'), ['new.asm']);
    await assert.rejects(drive.make('', 'A.TXT'), /exists already/);
    await assert.rejects(drive.make('', 'lib', { folder: true }), /exists already/);
    await drive.explore('');
    dir.put('late.txt', 'theirs'); dir.put('late/x', '');
    await assert.rejects(drive.make('', 'late.txt'), /exists already/);
    await assert.rejects(drive.make('', 'late', { folder: true }), /folder of that name/);
    assert.equal(dir.text('late.txt'), 'theirs');
    assert.equal(drive.changes().length, 0);
    assert.equal(text(await d.read('D:\\LIB\\NEW.ASM')), 'x');
  });

  it('renames a file; the old one only goes when the new one is there', async () => {
    const { dir, drive, d } = on({ 'dir/a.txt': 'text', 'dir/b.txt': 'b' });
    const h = (await d.call(0x3d, { dx: 'D:\\DIR\\A.TXT' })).ax;
    assert.equal(await drive.rename('DIR\\A.TXT', 'New.txt'), 'DIR\\NEW.TXT');
    assert.deepEqual([...dir.at('dir').items.keys()].sort(), ['New.txt', 'b.txt']);
    assert.equal(dir.text('dir/New.txt'), 'text');
    assert.deepEqual(await names(drive, 'DIR'), ['b.txt', 'New.txt']);
    assert.equal((await d.call(0x3f, { bx: h, cx: 10, dx: 0x1000 })).error, 6, 'as in a project: for a program that has it open, it\'s gone');
    await assert.rejects(drive.rename('DIR\\B.TXT', 'new.TXT'), /exists already/);
    await assert.rejects(drive.rename('DIR\\B.TXT', 'B.txt'), /upper and lower case/);
    await assert.rejects(drive.rename('DIR', 'other'), /Only files/);
    const get = dir.at('dir').getFileHandle.bind(dir.at('dir'));
    dir.at('dir').getFileHandle = async (n, o) => { const x = await get(n, o); if (o?.create) x.createWritable = async () => { throw new Error('disk full'); }; return x; };
    await assert.rejects(drive.rename('DIR\\B.TXT', 'c.txt'), /disk full/);
    assert.equal(dir.text('dir/b.txt'), 'b');
    assert.equal(dir.at('dir/c.txt'), undefined, 'no empty file stays');
  });

  it('deletes files and whole folders, and counts what is in them first', async () => {
    const { dir, drive, d } = on({ 'g/a.txt': 'a', 'g/A long name.txt': 'l', 'g/sub/b.txt': 'b', 'x.txt': 'x' });
    await program(d, 'D:\\G\\NEW.TXT', 'n');
    assert.equal(await drive.count('G'), 4);
    assert.equal(await drive.count('G', 2), 3, 'more than 2');
    await drive.remove('X.TXT'); await drive.remove('G');
    assert.deepEqual([[...dir.items], await names(drive), drive.changes()], [[], [], []]);
    assert.equal((await d.call(0x3d, { dx: 'D:\\G\\A.TXT' })).error, 3);
  });

  it('finds what something else changed, only where somebody looked; what programs changed stays', async () => {
    const { dir, drive, d } = on({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'gone/x.txt': 'x', 'kept/y.txt': 'y', 'closed/z.txt': 'z' });
    for (const p of ['', 'GONE', 'KEPT']) await drive.explore(p);
    await program(d, 'D:\\C.TXT', 'mine'); await program(d, 'D:\\KEPT\\MINE.TXT', 'mine');
    assert.deepEqual(await drive.refresh(), []);
    const looks = dir.at('closed').looks;
    dir.put('a.txt', 'newer'); dir.del('b.txt'); dir.put('c.txt', 'theirs'); dir.del('gone'); dir.del('kept'); dir.put('new/n.txt', 'n'); dir.put('A long name.txt', '');
    assert.deepEqual((await drive.refresh()).sort(), ['A.TXT', 'B.TXT', 'GONE', 'NEW']);
    assert.equal(dir.at('closed').looks, looks);
    assert.deepEqual(await names(drive), ['closed', 'kept', 'new', 'a.txt', 'c.txt']);
    assert.equal(text(await d.read('D:\\A.TXT')), 'newer');
    assert.equal(text(await d.read('D:\\NEW\\N.TXT')), 'n');
    assert.equal(text(await d.read('D:\\C.TXT')), 'mine');
    assert.ok(drive.hidden.has(''));
    drive.seen.get('C.TXT').handle = dir.at('c.txt'); // (put() makes a new file, see above)
    assert.ok((await drive.apply()).conflicts.includes('C.TXT'));
    dir.del('A long name.txt'); await drive.refresh();
    assert.ok(!drive.hidden.has(''));
  });
});
