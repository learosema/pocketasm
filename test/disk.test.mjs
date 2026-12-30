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
  const m = { cpu: { r: new Uint32Array(8), s: new Uint16Array([0x2000, 0, 0, 0x2000, 0, 0]) }, mem: new Uint8Array(0x100000), cf: false, setCarry(on) { m.cf = on; } };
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

  it('renames folders that nobody has looked into yet', async () => {
    const d = dosOn(folder({ 'a/b/c.txt': 'c', 'a/d.txt': 'd' }));
    assert.ok(!(await d.call(0x56, { dx: 'D:\\A', di: 'D:\\Z' })).error);
    assert.equal(text(await d.read('D:\\Z\\B\\C.TXT')), 'c');
    assert.equal((await d.read('D:\\A\\D.TXT')).error, 3);
    assert.ok(!(await d.call(0x39, { dx: 'D:\\A' })).error);
    assert.deepEqual(await d.find('D:\\A\\*.*', 0), [], 'a new folder with the old name is empty');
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

describe('a disk: batch files', () => {
  const batch = (lines) => {
    const m = new Machine();
    m.dos.drives.C.put('START.BAT', Uint8Array.from(lines.join('\r\n') + '\r\n', (c) => c.charCodeAt(0)));
    m.dos.mount('D', new DiskDrive(folder({ 'tool.com': ok('org 100h\n ret').bytes }), { readSync }));
    m.load(null, 0, { batch: { path: 'C:\\START.BAT' } });
    return m;
  };
  it('end with a message when they need something from a disk (they can\'t wait yet)', () => {
    for (const line of ['d:\\tool', 'if exist d:\\tool.com echo yes', 'copy d:\\tool.com c:\\', 'type d:\\x.txt']) {
      const m = batch(['@echo off', 'echo first', line, 'echo last']);
      assert.equal(m.run(1_000_000), 'exit', line);
      assert.match(m.output, /^first\r\n[^]*can't use the disk D: yet/);
      assert.doesNotMatch(m.output, /last/);
      assert.match(m.stopReason, /disk D:/);
    }
  });
});
