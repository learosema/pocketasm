// DOS file I/O (INT 21h handle functions, directories, find first/next), standard input/output and the command line.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { Drive } from '../js/core/dosfs.js';
import { ok, run } from './helpers.mjs';
import { EXAMPLES } from '../js/examples.js';

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const dec = (u) => String.fromCharCode(...u);

/** Assembles and runs `src` (FASM/NASM-compatible syntax) until it exits. */
function dos(src, { setup, budget = 2_000_000, cmdline, syntax, cwd, path } = {}) {
  const r = ok(src, syntax ? { syntax } : undefined);
  const m = new Machine();
  setup?.(m);
  m.load(r.bytes, r.org, { cmdline, cwd, path });
  const res = m.run(budget);
  const at = (name) => (m.loadSeg << 4) + r.symbols.get(name).v;
  const word = (name) => m.mem[at(name)] | (m.mem[at(name) + 1] << 8);
  const bytes = (name, n) => m.mem.slice(at(name), at(name) + n);
  return { m, r, res, word, bytes, at };
}
const file = (m, path) => { const d = m.dos.readFile('C', path); return d && dec(d); };

describe('DOS files', () => {
  it('creates, writes and closes a file', () => {
    const { m, res, word } = dos(`org 100h
  mov ah, 3Ch
  xor cx, cx
  mov dx, fname
  int 21h
  jc fail
  mov bx, ax
  mov ah, 40h
  mov cx, 5
  mov dx, text
  int 21h
  mov [written], ax
  mov ah, 3Eh
  int 21h
fail:
  ret
fname db 'C:\\HELLO.TXT', 0
text db 'Hello'
written dw 0`);
    assert.equal(res, 'exit');
    assert.equal(word('written'), 5);
    assert.equal(file(m, 'HELLO.TXT'), 'Hello');
  });

  it('opens and reads a file, then reads 0 bytes at the end', () => {
    const { word, bytes } = dos(`org 100h
  mov ax, 3D00h
  mov dx, fname
  int 21h
  mov bx, ax
  mov ah, 3Fh
  mov cx, 100
  mov dx, buf
  int 21h
  mov [n1], ax
  mov ah, 3Fh
  mov cx, 100
  mov dx, buf2
  int 21h
  mov [n2], ax
  ret
fname db 'data.txt', 0
n1 dw 0
n2 dw 0
buf2 rb 4
buf rb 100`, { setup: (m) => m.dos.writeFile('C', 'DATA.TXT', enc('some data')) });
    assert.equal(word('n1'), 9);
    assert.equal(dec(bytes('buf', 9)), 'some data');
    assert.equal(word('n2'), 0);
  });

  it('reports "file not found" (CF, AX=2) and "invalid handle" (AX=6)', () => {
    const { word } = dos(`org 100h
  mov ax, 3D00h
  mov dx, fname
  int 21h
  sbb cx, cx
  mov [cf1], cx
  mov [err1], ax
  mov ah, 3Eh
  mov bx, 17
  int 21h
  mov [err2], ax
  ret
fname db 'NOPE.TXT', 0
cf1 dw 0
err1 dw 0
err2 dw 0`);
    assert.equal(word('cf1'), 0xffff);
    assert.equal(word('err1'), 2);
    assert.equal(word('err2'), 6);
  });

  it('seeks from the end and from the current position, and appends', () => {
    const { m, word } = dos(`org 100h
  mov ax, 3D02h
  mov dx, fname
  int 21h
  mov bx, ax
  mov ax, 4202h
  xor cx, cx
  xor dx, dx
  int 21h
  mov [size], ax
  mov ah, 40h
  mov cx, 3
  mov dx, more
  int 21h
  mov ax, 4201h
  mov cx, 0FFFFh
  mov dx, -2
  int 21h
  mov [pos], ax
  mov ah, 3Eh
  int 21h
  ret
fname db 'LOG.TXT', 0
more db '!!!'
size dw 0
pos dw 0`, { setup: (m) => m.dos.writeFile('C', 'LOG.TXT', enc('abcdef')) });
    assert.equal(word('size'), 6);
    assert.equal(word('pos'), 7);
    assert.equal(file(m, 'LOG.TXT'), 'abcdef!!!');
  });

  it('truncates a file with a zero-length write', () => {
    const { m } = dos(`org 100h
  mov ax, 3D01h
  mov dx, fname
  int 21h
  mov bx, ax
  mov ax, 4200h
  xor cx, cx
  mov dx, 3
  int 21h
  mov ah, 40h
  xor cx, cx
  int 21h
  ret
fname db 'T.TXT', 0`, { setup: (m) => m.dos.writeFile('C', 'T.TXT', enc('123456')) });
    assert.equal(file(m, 'T.TXT'), '123');
  });

  it('deletes and renames files', () => {
    const { m } = dos(`org 100h
  mov ah, 41h
  mov dx, gone
  int 21h
  mov ah, 56h
  mov dx, old
  mov di, new
  int 21h
  ret
gone db 'GONE.TXT', 0
old db 'OLD.TXT', 0
new db 'NEW.TXT', 0`, { setup: (m) => { m.dos.writeFile('C', 'GONE.TXT', enc('x')); m.dos.writeFile('C', 'OLD.TXT', enc('y')); } });
    assert.equal(file(m, 'GONE.TXT'), null);
    assert.equal(file(m, 'OLD.TXT'), null);
    assert.equal(file(m, 'NEW.TXT'), 'y');
  });

  it('renames a folder with everything in it, but not into itself', () => {
    const { m, word } = dos(`org 100h
  mov ah, 56h
  mov dx, old
  mov di, inside
  int 21h
  mov [res], ax
  mov ah, 56h
  mov dx, old
  mov di, new
  int 21h
  ret
old db 'OLD', 0
inside db 'OLD\\SUB\\X', 0
new db 'NEW', 0
res dw 0`, { setup: (m) => { m.dos.mkdir('C', 'OLD'); m.dos.mkdir('C', 'OLD\\SUB'); m.dos.writeFile('C', 'OLD\\SUB\\A.TXT', enc('a')); } });
    assert.equal(word('res'), 5);
    assert.equal(file(m, 'NEW\\SUB\\A.TXT'), 'a');
    assert.deepEqual([...m.dos.drives.C.dirs].sort(), ['', 'NEW', 'NEW\\SUB']);
  });

  it('doesn\'t remove a folder with files that DOS can\'t see (RD), also after it was renamed', () => {
    const { m, word } = dos(`org 100h
  mov ah, 56h
  mov dx, old
  mov di, new
  int 21h
  mov ah, 3Ah
  mov dx, new
  int 21h
  mov [res], ax
  mov ah, 3Ah
  mov dx, empty
  int 21h
  ret
old db 'OLD', 0
new db 'NEW', 0
empty db 'EMPTY', 0
res dw 0`, { setup: (m) => { m.dos.mkdir('C', 'OLD'); m.dos.mkdir('C', 'EMPTY'); m.dos.drives.C.hidden.add('OLD'); } });
    assert.equal(word('res'), 5);
    assert.deepEqual([...m.dos.drives.C.dirs], ['', 'NEW']);
  });

  it('tells how many drives there are (0Eh): up to E:, or up to the last one', () => {
    for (const [letters, count] of [['', 5], ['D', 5], ['DF', 6], ['Z', 26]]) {
      const { m, word } = dos(`org 100h
  mov ah, 0Eh
  mov dl, 2
  int 21h
  xor ah, ah
  mov [res], ax
  ret
res dw 0`, { setup: (m) => { for (const l of letters) m.dos.mount(l, new Drive()); } });
      assert.equal(word('res'), count, letters);
      assert.equal(m.dos.drive, 'C');
    }
  });

  it('makes directories, changes into them and reports the current directory', () => {
    const { m, word, bytes } = dos(`org 100h
  mov ah, 39h
  mov dx, dir
  int 21h
  mov ah, 3Bh
  mov dx, dir
  int 21h
  mov ah, 3Ch
  xor cx, cx
  mov dx, fname
  int 21h
  mov bx, ax
  mov ah, 3Eh
  int 21h
  mov ah, 47h
  xor dl, dl
  mov si, curdir
  int 21h
  mov ah, 3Bh
  mov dx, root
  int 21h
  mov ah, 3Ah
  mov dx, dir
  int 21h
  mov [rmerr], ax
  ret
dir db 'GAMES', 0
fname db 'SCORES.DAT', 0
root db '\\', 0
rmerr dw 0
curdir rb 64`);
    assert.ok(m.dos.drives.C.dirs.has('GAMES'));
    assert.equal(file(m, 'GAMES\\SCORES.DAT'), '');
    assert.equal(dec(bytes('curdir', 6)), 'GAMES\0');
    assert.equal(word('rmerr'), 5, 'a directory with files cannot be removed');
  });

  it('lists files with find first / find next and wildcards', () => {
    const { word, bytes } = dos(`org 100h
  mov ah, 1Ah
  mov dx, dta
  int 21h
  mov di, names
  mov ah, 4Eh
  xor cx, cx
  mov dx, pattern
@@:
  int 21h
  jc done
  mov si, dta + 1Eh
.copy:
  lodsb
  stosb
  test al, al
  jnz .copy
  inc word [count]
  mov ah, 4Fh
  jmp @b
done:
  mov [err], ax
  ret
pattern db '*.TXT', 0
count dw 0
err dw 0
dta rb 43
names rb 64`, { setup: (m) => { for (const n of ['B.TXT', 'A.TXT', 'C.DAT', 'NOEXT']) m.dos.writeFile('C', n, enc('x')); } });
    assert.equal(word('count'), 2);
    assert.equal(dec(bytes('names', 12)), 'A.TXT\0B.TXT\0');
    assert.equal(word('err'), 0x12);
  });

  it('writes to the console with handle 1, and to a file after redirecting handle 1 (46h)', () => {
    const { m } = dos(`org 100h
  mov ah, 40h
  mov bx, 1
  mov cx, 7
  mov dx, msg
  int 21h
  mov ah, 3Ch
  xor cx, cx
  mov dx, fname
  int 21h
  mov bx, ax
  mov ah, 46h
  mov cx, 1
  int 21h
  mov ah, 40h
  mov bx, 1
  mov cx, 7
  mov dx, msg2
  int 21h
  ret
msg db 'screen', 10
msg2 db 'a file', 10
fname db 'OUT.TXT', 0`);
    assert.equal(m.output, 'screen\n');
    assert.equal(file(m, 'OUT.TXT'), 'a file\n');
  });

  it('knows the NUL and CON devices and tells devices from files (IOCTL 4400h)', () => {
    const { m, word } = dos(`org 100h
  mov ax, 3D01h
  mov dx, nul
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, 4
  mov dx, nul
  int 21h
  mov [nulw], ax
  mov ax, 4400h
  xor bx, bx
  int 21h
  mov [info0], dx
  mov ax, 3D01h
  mov dx, con
  int 21h
  mov bx, ax
  mov ah, 40h
  mov cx, 2
  mov dx, hi
  int 21h
  ret
nul db 'NUL', 0
con db 'CON', 0
hi db 'hi'
nulw dw 0
info0 dw 0`);
    assert.equal(word('nulw'), 4);
    assert.ok(word('info0') & 0x80, 'stdin is a device');
    assert.equal(m.output, 'hi');
  });

  it('creates with extended open (6Ch) and reports the action', () => {
    const { m, word } = dos(`org 100h
  mov ax, 6C00h
  mov bx, 2
  xor cx, cx
  mov dx, 11h            ; open if it exists, else create
  mov si, fname
  int 21h
  mov [action], cx
  ret
fname db 'NEW.DAT', 0
action dw 0`);
    assert.equal(word('action'), 2);
    assert.equal(file(m, 'NEW.DAT'), '');
  });
});

describe('standard input and the command line', () => {
  it('reads standard input from a buffer (like prog < file), then reports end of file', () => {
    const { word, bytes } = dos(`org 100h
  mov ah, 3Fh
  xor bx, bx
  mov cx, 100
  mov dx, buf
  int 21h
  mov [n1], ax
  mov ah, 3Fh
  int 21h
  mov [n2], ax
  ret
n1 dw 0
n2 dw 0
buf rb 100`, { setup: (m) => m.setStdin('abc\r\nxyz') });
    assert.equal(word('n1'), 8);
    assert.equal(dec(bytes('buf', 8)), 'abc\r\nxyz');
    assert.equal(word('n2'), 0);
  });

  it('reads a line with INT 21h/0Ah from redirected input', () => {
    const { bytes } = dos(`org 100h
  mov ah, 0Ah
  mov dx, buf
  int 21h
  ret
buf db 20, 0
    rb 21`, { setup: (m) => m.setStdin('hello\r\nnext') });
    assert.deepEqual([...bytes('buf', 8)], [20, 5, ...enc('hello'), 13]);
  });

  it('edits a line typed on the keyboard (INT 21h/0Ah, with Backspace and echo)', () => {
    const r = ok(`org 100h
  mov ah, 0Ah
  mov dx, buf
  int 21h
  ret
buf db 10, 0
    rb 11`);
    const m = new Machine();
    m.load(r.bytes, r.org);
    assert.equal(m.run(100000), 'wait');
    for (const [code, key] of [['KeyH', 'h'], ['KeyX', 'x'], ['Backspace', 'Backspace'], ['KeyI', 'i'], ['Enter', 'Enter']]) m.key(code, key, true);
    assert.equal(m.run(100000), 'exit');
    const at = (m.loadSeg << 4) + r.symbols.get('buf').v;
    assert.deepEqual([...m.mem.slice(at, at + 5)], [10, 2, ...enc('hi'), 13]);
    assert.equal(m.output, 'hx\b \bi\r');
  });

  it('reads a keyboard line ending in CR LF from handle 0', () => {
    const r = ok(`org 100h
  mov ah, 3Fh
  xor bx, bx
  mov cx, 80
  mov dx, buf
  int 21h
  mov [n], ax
  ret
n dw 0
buf rb 80`);
    const m = new Machine();
    m.load(r.bytes, r.org);
    m.run(100000);
    for (const [code, key] of [['KeyO', 'o'], ['KeyK', 'k'], ['Enter', 'Enter']]) m.key(code, key, true);
    assert.equal(m.run(100000), 'exit');
    const at = (m.loadSeg << 4) + r.symbols.get('n').v;
    assert.equal(m.mem[at], 4);
    assert.equal(dec(m.mem.slice(at + 2, at + 6)), 'ok\r\n');
  });

  it('puts the command line into the PSP', () => {
    const { m } = dos('org 100h\n  ret', { cmdline: 'input.txt /v' });
    const psp = m.loadSeg << 4;
    assert.equal(m.mem[psp + 0x80], 13);
    assert.equal(dec(m.mem.slice(psp + 0x81, psp + 0x81 + 14)), ' input.txt /v\r');
  });
});

describe('where a program starts', () => {
  const inGames = (m) => { m.dos.drives.C.dirs.add('GAMES'); m.dos.drives.C.dirs.add('GAMES\\TETRIS'); m.dos.drives.C.put('GAMES\\TETRIS\\LEVEL.DAT', enc('L1')); };

  it('starts in the given directory: files open by their bare name, 47h reports it', () => {
    const { word, bytes } = dos(`org 100h
  mov ax, 3D00h
  mov dx, fname
  int 21h
  mov [handle], ax
  mov ah, 47h
  xor dl, dl
  mov si, cwd
  int 21h
  mov ah, 19h
  int 21h
  mov [drive], al
  ret
fname db 'LEVEL.DAT', 0
handle dw 0
drive db 0FFh
cwd: times 64 db 0`, { setup: inGames, cwd: 'C:\\GAMES\\TETRIS\\', path: 'C:\\GAMES\\TETRIS\\TETRIS.COM' });
    assert.equal(word('handle'), 5, 'LEVEL.DAT opened (first free handle)');
    assert.equal(dec(bytes('cwd', 12)), 'GAMES\\TETRIS');
    assert.equal(bytes('drive', 1)[0], 2, 'drive C:');
  });

  it('puts the program\'s own path after the environment', () => {
    const { m } = dos('org 100h\n  ret', { setup: inGames, path: 'C:\\GAMES\\TETRIS\\TETRIS.COM' });
    const psp = m.loadSeg << 4;
    const env = (m.mem[psp + 0x2c] | (m.mem[psp + 0x2d] << 8)) << 4;
    const block = dec(m.mem.slice(env, env + 200));
    const at = block.indexOf('\0\0') + 2;
    assert.equal(m.mem[env + at] | (m.mem[env + at + 1] << 8), 1);
    assert.equal(block.slice(at + 2, block.indexOf('\0', at + 2)), 'C:\\GAMES\\TETRIS\\TETRIS.COM');
    assert.match(block, /^BLASTER=A220/, 'the variables are still there');
  });

  it('starts in C:\\ when the directory doesn\'t exist', () => {
    const { m } = dos('org 100h\n  ret', { cwd: 'C:\\NOPE' });
    assert.equal(m.dos.drive, 'C');
    assert.equal(m.dos.cwd.C, '');
  });
});

describe('file examples', () => {
  const example = (id) => EXAMPLES.find((e) => e.id === id).code;
  it('writes, reads and lists files', () => {
    const { m, res } = dos(example('files'), { syntax: 'nasm', setup: (mm) => mm.dos.writeFile('C', 'OTHER.DAT', enc('x')) });
    assert.equal(res, 'exit');
    assert.equal(file(m, 'HELLO.TXT'), 'Hello from a DOS program!\r\nThis file is on drive C:.\r\n');
    assert.match(m.output, /Read back:\r\nHello from a DOS program!/);
    assert.match(m.output, /Files on C:\r\nHELLO\.TXT\r\nOTHER\.DAT\r\n$/);
  });
  it('converts standard input to upper case', () => {
    const { m, res } = dos(example('upper'), { syntax: 'nasm', setup: (mm) => mm.setStdin('Hello, World!\r\nline 2') });
    assert.equal(res, 'exit');
    assert.equal(m.output, 'HELLO, WORLD!\r\nLINE 2');
  });
});

describe('long file names (INT 21h AH=71h)', () => {
  it('answers AX = 7100h with CF set, like DOS without long file name support (programs fall back to 3Dh/3Ch)', () => {
    const { m, r, res } = run(`org 100h
  mov ax, 716Ch
  mov bx, 0
  mov dx, 1
  mov si, name
  int 21h
  mov [result], ax
  sbb ax, ax
  mov [carry], ax
  ret
name db 'TEST.TXT', 0
result dw 0
carry dw 0`);
    assert.equal(res, 'exit', m.cpu.error);
    const w = (n) => { const a = (m.loadSeg << 4) + r.symbols.get(n).v; return m.mem[a] | (m.mem[a + 1] << 8); };
    assert.equal(w('result'), 0x7100);
    assert.equal(w('carry'), 0xffff);
  });
});

// Round 8: what Second Reality (Future Crew) needed
describe('big .EXE files, child PSPs, extended keys, int3 with an own handler', () => {
  it('loads only the image of an .EXE: data appended past 640 KB stays in the file, where the program reads it', async () => {
    const { Drive } = await import('../js/core/dosfs.js');
    const exe = ok(`format MZ
entry main:start
segment main
start:  mov ax, cs
        mov ds, ax
        mov dx, fname
        mov ax, 3D00h
        int 21h                 ; open its own file
        mov bx, ax
        mov ax, 4202h
        mov cx, -1
        mov dx, -4
        int 21h                 ; 4 bytes before the end
        mov ah, 3Fh
        mov cx, 4
        mov dx, buf
        int 21h
        mov ah, 9
        mov dx, buf
        int 21h
        mov ax, 4C00h
        int 21h
fname db 'BIG.EXE', 0
buf db 4 dup (0), '$'`, { syntax: 'fasm' }).bytes;
    const big = new Uint8Array(exe.length + 0xb0000);
    big.set(exe); big.set([...'END!'].map((c) => c.charCodeAt(0)), big.length - 4);
    const m = new Machine(), d = new Drive();
    d.put('BIG.EXE', big);
    m.dos.mount('C', d);
    m.load(big, 0, { exe: true, path: 'C:\\BIG.EXE' });
    m.run(200000);
    assert.ok(!m.cpu.error, m.cpu.error);
    assert.match(m.output, /END!/);
  });

  it('INT 21h/55h makes a child PSP (it becomes the current one); its 4Ch returns to the terminate address in it', () => {
    const { m, r, res } = run(`org 100h
  mov ah, 51h
  int 21h
  mov [parent], bx
  mov dx, cs
  add dx, 1000h                 ; the child's PSP
  mov si, 9000h
  mov ah, 55h
  int 21h
  mov ah, 51h
  int 21h
  mov [child], bx
  mov es, bx
  mov word [es:0Ah], back       ; where its end returns to
  mov [es:0Ch], cs
  mov ax, 4C00h                 ; the child ends
  int 21h
back:
  mov ax, cs
  mov ds, ax
  mov ah, 51h
  int 21h
  mov [after], bx
  mov byte [done], 1
  mov ax, 4C00h
  int 21h
parent dw 0
child dw 0
after dw 0
done db 0`);
    assert.equal(res, 'exit', m.cpu.error);
    const w = (n) => { const a = (m.loadSeg << 4) + r.symbols.get(n).v; return m.mem[a] | (m.mem[a + 1] << 8); };
    assert.equal(w('child'), w('parent') + 0x1000, 'the child is current');
    assert.equal(w('after'), w('parent'), 'the parent is current again');
    assert.equal(m.mem[(m.loadSeg << 4) + r.symbols.get('done').v], 1);
  });

  it('INT 21h/08h gives an extended key in two calls: 00h, then the scan code (arrows, F keys)', () => {
    const { m, r } = run(`org 100h
  mov ah, 8
  int 21h
  mov [k1], al
  mov ah, 8
  int 21h
  mov [k2], al
  ret
k1 db 0FFh
k2 db 0FFh`, { budget: 1000 });
    m.keyRaw(0x4d, 0, true); m.keyRaw(0x4d, 0, false); // the right arrow
    m.run(100000);
    const at = (n) => m.mem[(m.loadSeg << 4) + r.symbols.get(n).v];
    assert.deepEqual([at('k1'), at('k2')], [0, 0x4d]);
  });

  it('int3 is a call when the program installed its own INT 3 handler, a breakpoint otherwise', () => {
    const own = run(`org 100h
  xor ax, ax
  mov es, ax
  mov word [es:3 * 4], h
  mov [es:3 * 4 + 2], cs
  int3
  ret
h: inc byte [hit]
  iret
hit db 0`);
    assert.equal(own.res, 'exit', 'no stop');
    assert.equal(own.m.mem[(own.m.loadSeg << 4) + own.r.symbols.get('hit').v], 1);
    assert.equal(run('org 100h\n  int3\n  ret').res, 'breakpoint');
  });

  it('remembers the last file a program looked for and didn\'t find (#186)', () => {
    const src = (body) => `org 100h\n${body}\n  mov ax, 4C02h\n  int 21h\na db 'data\\u2a.00m', 0\nb db 'made.txt', 0`;
    const open = (name) => `  mov dx, ${name}\n  mov ax, 3D00h\n  int 21h`;
    const { m } = run(src(open('a')), { setup: (m) => m.dos.mount('C', new Drive()) });
    assert.deepEqual([m.dos.missing.path, m.dos.missing.cwd], ['C:\\DATA\\U2A.00M', 'C:\\']);
    // one that's created afterwards isn't missing
    const made = run(src(`${open('b')}\n  xor cx, cx\n  mov ah, 3Ch\n  int 21h`), { setup: (m) => m.dos.mount('C', new Drive()) });
    assert.equal(made.m.dos.missing, null);
  });
});
