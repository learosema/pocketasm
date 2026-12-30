// Projects (js/project.js): the DOS view of a project, names, settings, include files; and the .zip format (js/zip.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Project, CONFIG_FILE, isTextFile, normalize, decodeText } from '../js/project.js';
import { makeZip, readZip, projectEntries, crc32 } from '../js/zip.js';
import { assemble } from '../js/asm.js';
import { hasCommand } from './helpers.mjs';

/** A project in memory (no backend). */
function project(files) {
  const saved = [];
  const p = new Project({ id: 't', name: 'test', kind: 'browser' }, { persist: async (_, paths) => { saved.push(...paths); } });
  for (const [k, v] of Object.entries(files)) p.write(k, v);
  p.saved = saved;
  return p;
}

describe('projects', () => {
  it('shows DOS programs only the files and folders with 8.3 names, in upper case', () => {
    const p = project({ 'main.asm': 'x', 'Long name.txt': 'y', 'data/level1.dat': 'z', 'assets-big/x.bin': 'w', [CONFIG_FILE]: '{}' });
    const { letters } = p.dosDrives();
    assert.deepEqual(letters.C.files.map((f) => f.path).sort(), ['DATA\\LEVEL1.DAT', 'MAIN.ASM']);
    assert.deepEqual(letters.C.dirs, ['DATA']);
  });

  it('maps pasm.json "drives" to folders of the project, and reports bad entries', () => {
    const p = project({ 'main.asm': 'x', 'assets/pal.dat': 'p', [CONFIG_FILE]: JSON.stringify({ drives: { 'D:': 'assets', E: 'nope', '1': 'assets' } }) });
    const { letters, problems } = p.dosDrives();
    assert.deepEqual(Object.keys(letters), ['C', 'D']);
    assert.equal(letters.D.root, 'assets');
    assert.deepEqual(letters.D.files.map((f) => f.path), ['PAL.DAT']);
    assert.equal(problems.length, 2);
  });

  it('gives the DOS path of a project path: on C: when every part is 8.3, else on a pasm.json drive', () => {
    const p = project({ 'games/tetris/tetris.exe': 'x', 'My Assets/lvl/a.dat': 'y', [CONFIG_FILE]: JSON.stringify({ drives: { D: 'My Assets' } }) });
    assert.equal(p.dosPathOf('games/tetris/tetris.exe'), 'C:\\GAMES\\TETRIS\\TETRIS.EXE');
    assert.equal(p.dosPathOf('games/tetris'), 'C:\\GAMES\\TETRIS');
    assert.equal(p.dosPathOf(''), 'C:\\');
    assert.equal(p.dosPathOf('My Assets/lvl'), 'D:\\LVL');
    assert.equal(p.dosPathOf('My Assets'), 'D:\\');
    assert.equal(p.dosPathOf('Long name/x.com'), null);
  });

  it('maps a DOS path back to the existing file (any case), or to a new upper-case name', () => {
    const p = project({ 'Data/Level1.dat': 'z' });
    assert.equal(p.hostPath('', 'DATA\\LEVEL1.DAT'), 'Data/Level1.dat');
    assert.equal(p.hostPath('', 'DATA\\NEW.TXT'), 'Data/NEW.TXT');
    assert.equal(p.hostPath('Data', 'LEVEL1.DAT'), 'Data/Level1.dat');
  });

  it('knows which folders have files that DOS can\'t see, and keeps those files when a program deletes the folder', () => {
    const p = project({ 'a/x.dat': 'x', 'a/Design notes.txt': 'n', 'b/y.dat': 'y', 'c/Long folder/z.dat': 'z', 'd/e.txt': '1', 'd/E.TXT': '2' });
    assert.deepEqual(p.dosDrives().letters.C.hidden.sort(), ['A', 'C', 'D']);
    assert.deepEqual(p.hiddenIn('c'), ['']);
    assert.equal(p.removeForDos('b'), true);
    assert.equal(p.removeForDos('a'), false);
    assert.deepEqual([p.exists('b'), p.exists('a/x.dat'), p.readText('a/Design notes.txt')], [false, false, 'n']);
  });

  it('finds the main file: pasm.json "main", else the open .asm file, else the first .asm', () => {
    const p = project({ 'b.asm': '', 'a.asm': '', 'lib/x.inc': '' });
    assert.equal(p.mainFile(), 'a.asm');
    assert.equal(p.mainFile('b.asm'), 'b.asm');
    assert.equal(p.mainFile('lib/x.inc'), 'a.asm');
    p.setConfig({ main: 'B.ASM' });
    assert.equal(p.mainFile('a.asm'), 'b.asm', 'case-insensitive');
  });

  it('writes settings to pasm.json and removes emptied ones', () => {
    const p = project({ 'main.asm': '' });
    p.setConfig({ syntax: 'fasm', run: { args: '/v' } });
    assert.deepEqual(JSON.parse(p.readText(CONFIG_FILE)), { syntax: 'fasm', run: { args: '/v' } });
    p.setConfig({ run: { args: '' } });
    assert.deepEqual(JSON.parse(p.readText(CONFIG_FILE)), { syntax: 'fasm' });
    assert.equal(p.syntaxOf('main.asm'), 'fasm');
    assert.equal(p.syntaxOf('x.nasm'), 'nasm', 'the extension decides');
    p.write(CONFIG_FILE, '{ broken');
    assert.match(p.configError, /pasm\.json/);
    assert.equal(p.syntaxOf('main.asm'), 'fasm', 'a broken pasm.json keeps the last good settings');
  });

  it('resolves include files relative to the including file, then the project root', () => {
    const p = project({ 'src/main.asm': '', 'src/util.inc': 'u', 'common/macros.inc': 'm', 'top.inc': 't' });
    assert.equal(p.resolveInclude('util.inc', null, 'src/main.asm').file, 'src/util.inc');
    assert.equal(p.resolveInclude('../common/macros.inc', 'src/util.inc', 'src/main.asm').file, 'common/macros.inc');
    assert.equal(p.resolveInclude('TOP.INC', null, 'src/main.asm').file, 'top.inc');
    assert.equal(p.resolveInclude('common\\macros.inc', null, 'src/main.asm').file, 'common/macros.inc');
    assert.equal(p.resolveInclude('missing.inc', null, 'src/main.asm'), null);
  });

  it('renames folders with their contents and deletes them', () => {
    const p = project({ 'lib/a.inc': 'a', 'lib/sub/b.inc': 'b' });
    p.rename('lib', 'inc');
    assert.deepEqual(p.allFiles(), ['inc/a.inc', 'inc/sub/b.inc']);
    assert.ok(!p.dirs.has('lib') && p.dirs.has('inc/sub'));
    p.remove('inc');
    assert.deepEqual(p.allFiles(), []);
    assert.deepEqual([...p.dirs], ['']);
  });

  it('saves changes in one batch', async () => {
    const p = project({ 'a.asm': '1' });
    p.write('a.asm', '2'); p.write('b.asm', '3');
    await p.flush();
    assert.deepEqual([...new Set(p.saved)].sort(), ['a.asm', 'b.asm']);
    assert.equal(decodeText(p.read('a.asm')), '2');
  });

  it('keeps what programs change in an untrusted folder in an overlay: apply saves it, discard restores the files', async () => {
    const saved = [];
    const p = new Project({ id: 'f', name: 'folder', kind: 'folder' }, { persist: async (_, paths) => { saved.push(...paths); } });
    p.write('keep.txt', 'original'); p.write('old/a.dat', 'a');
    await p.flush(); saved.length = 0;
    assert.ok(p.untrusted, 'folders start untrusted');
    p.write('keep.txt', 'overwritten', 'program');
    p.write('new/b.txt', 'b', 'program');
    p.remove('old', 'program');
    await p.flush();
    assert.deepEqual(saved, [], 'nothing reached the folder');
    assert.equal(p.readText('keep.txt'), 'overwritten', 'the program and the UI see the copy');
    assert.deepEqual([...p.overlay.keys()].sort(), ['keep.txt', 'new', 'new/b.txt', 'old', 'old/a.dat']);
    p.discardOverlay();
    assert.equal(p.readText('keep.txt'), 'original');
    assert.deepEqual(p.allFiles(), ['keep.txt', 'old/a.dat']);
    assert.ok(p.dirs.has('old') && !p.dirs.has('new'));
    // the same again, applied this time
    p.write('keep.txt', 'v2', 'program');
    await p.applyOverlay();
    assert.deepEqual(saved, ['keep.txt']);
    assert.equal(p.overlay.size, 0);
    // what the user edits is saved as usual, even in an untrusted folder
    p.write('keep.txt', 'edited', 'editor');
    await p.flush();
    assert.deepEqual(saved, ['keep.txt', 'keep.txt']);
    // a browser project is always trusted
    assert.ok(!project({}).untrusted);
  });

  it('tells text files from binary ones', () => {
    assert.ok(isTextFile('main.asm', new Uint8Array([0])));
    assert.ok(!isTextFile('game.com', new Uint8Array([65])));
    assert.ok(isTextFile('README', new TextEncoder().encode('hello')));
    assert.ok(!isTextFile('blob', new Uint8Array([1, 0, 2])));
    assert.equal(normalize('a/./b/../c//d'), 'a/c/d');
  });
});

describe('include files in the assembler', () => {
  const files = { 'print.inc': 'print:\n  mov ah, 9\n  int 21h\n  ret\n', 'bad.inc': 'nop\nbogus here\n', 'loop.inc': "include 'loop.inc'\n" };
  const include = (name) => (files[name] !== undefined ? { file: name, text: files[name] } : null);

  it('assembles %include (NASM) and include (FASM) and maps statements to their file and line', () => {
    for (const [syntax, line] of [['nasm', '%include "print.inc"'], ['fasm', "include 'print.inc'"]]) {
      const r = assemble(`org 100h\n  mov dx, msg\n  call print\n  ret\n${line}\nmsg db 'hi$'`, { syntax, include });
      assert.deepEqual(r.errors, [], syntax);
      assert.equal(r.bytes.length, 15);
      const int21 = r.stmts.find((s) => s.bytes[0] === 0xcd);
      assert.deepEqual([int21.file, int21.line], ['print.inc', 3]);
      const msg = r.stmts.filter((s) => s.bytes.length).at(-1);
      assert.deepEqual([msg.file, msg.line], [undefined, 6], 'lines after the include keep their numbers');
    }
  });

  it('reports errors with the file and line they are in', () => {
    const r = assemble("org 100h\ninclude 'bad.inc'\nret", { include });
    assert.ok(r.errors.length && r.errors.every((e) => e.file === 'bad.inc' && e.line === 2), JSON.stringify(r.errors));
  });

  it('reports missing and recursive includes at the include line', () => {
    assert.deepEqual(assemble("org 100h\ninclude 'nope.inc'", { include }).errors, [{ line: 2, msg: "include file 'nope.inc' not found" }]);
    assert.match(assemble("org 100h\ninclude 'loop.inc'", { include }).errors[0].msg, /includes itself/);
    assert.match(assemble("org 100h\ninclude 'x.inc'").errors[0].msg, /open a project/);
  });
});

describe('.zip', () => {
  const files = [{ path: 'main.asm', data: new TextEncoder().encode('org 100h\nret\n') }, { path: 'lib/ünï.inc', data: new Uint8Array([0, 1, 2, 255]) }];

  it('reads back what it writes', async () => {
    const back = await readZip(makeZip(files));
    assert.deepEqual(back.map((f) => [f.path, [...f.data]]), files.map((f) => [f.path, [...f.data]]));
  });

  it('computes the standard CRC-32', () => assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926));

  it('takes the one folder of a .zip as the project, without the files macOS adds', () => {
    const paths = (...list) => projectEntries(list.map((path) => ({ path, data: new Uint8Array() }))).map((x) => x.path);
    assert.deepEqual(paths('My Long Folder/GAME.EXE', 'My Long Folder/DATA/A.DAT'), ['GAME.EXE', 'DATA/A.DAT']);
    assert.deepEqual(paths('My Long Folder/GAME.EXE', 'My Long Folder/.DS_Store', '__MACOSX/My Long Folder/._GAME.EXE', '.DS_Store'), ['GAME.EXE']);
    assert.deepEqual(paths('GAME.EXE', '._GAME.EXE', 'DATA/A.DAT'), ['GAME.EXE', 'DATA/A.DAT']);
    assert.deepEqual(paths('A/GAME.EXE', 'AB/B.DAT'), ['A/GAME.EXE', 'AB/B.DAT'], 'two folders stay');
    assert.deepEqual(paths('__MACOSX/._x'), []);
  });

  it('writes files that unzip accepts', { skip: hasCommand('unzip', ['-v']) ? false : 'unzip is not installed' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'pocketasm-zip-'));
    writeFileSync(join(dir, 'p.zip'), makeZip(files));
    const r = spawnSync('unzip', ['-t', join(dir, 'p.zip')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it('reads deflate-compressed entries (zip from other tools)', { skip: hasCommand('zip', ['-v']) ? false : 'zip is not installed' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pocketasm-zip-'));
    writeFileSync(join(dir, 'big.txt'), 'mov ax, 1\n'.repeat(500));
    const r = spawnSync('zip', ['-q', '-9', 'out.zip', 'big.txt'], { cwd: dir });
    assert.equal(r.status, 0);
    const back = await readZip(new Uint8Array(spawnSync('cat', [join(dir, 'out.zip')]).stdout));
    assert.equal(new TextDecoder().decode(back[0].data), 'mov ax, 1\n'.repeat(500));
  });
});
