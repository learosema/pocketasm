// Batch files (js/core/batch.js): lines, variables, flow, and the programs they start, as COMMAND.COM runs them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { Drive } from '../js/core/dosfs.js';
import { ok } from './helpers.mjs';

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const crlf = (s) => enc(s.replace(/\n/g, '\r\n'));
/** Prints `text`, ends with `code`. */
const say = (text, code = 0) => ok(`org 100h\n mov ah, 9\n mov dx, t\n int 21h\n mov ax, 4C00h + ${code}\n int 21h\nt db '${text}', 13, 10, '$'`).bytes;
/** Prints its command line between brackets. */
const ARGS = ok("org 100h\n mov dl, '['\n mov ah, 2\n int 21h\n xor cx, cx\n mov cl, [80h]\n mov si, 81h\n jcxz .e\n.n: lodsb\n mov dl, al\n mov ah, 2\n int 21h\n loop .n\n.e: mov dl, ']'\n mov ah, 2\n int 21h\n ret").bytes;
/** Prints its environment, one variable per line. */
const ENV = ok('org 100h\n mov ds, [2Ch]\n xor si, si\n.v: cmp byte [si], 0\n je .e\n.c: lodsb\n or al, al\n jz .l\n mov dl, al\n mov ah, 2\n int 21h\n jmp .c\n.l: mov dl, 10\n mov ah, 2\n int 21h\n jmp .v\n.e: mov ax, 4C00h\n int 21h').bytes;
/** Stays resident and answers INT 60h with AX = 1234h. */
const TSR = ok('org 100h\n jmp go\nisr: mov ax, 1234h\n iret\ngo: mov ax, 2560h\n mov dx, isr\n int 21h\n mov ax, 3105h\n mov dx, 20h\n int 21h').bytes;
/** Prints Y if INT 60h answers. */
const ASK = ok("org 100h\n xor ax, ax\n int 60h\n mov dl, 'N'\n cmp ax, 1234h\n jne .p\n mov dl, 'Y'\n.p: mov ah, 2\n int 21h\n ret").bytes;

/** The programs that PAUSE and CHOICE wait in (js/core/batch.js has their bytes). */
const PAUSE_SRC = `org 100h
        mov ax, 0C08h           ; empty the keyboard buffer, wait for a key
        int 21h
        or al, al
        jnz done
        mov ah, 8               ; an extended key: its second half
        int 21h
done:   mov dl, 13
        mov ah, 2
        int 21h
        mov dl, 10
        mov ah, 2
        int 21h
        ret`;
const CHOICE_SRC = `org 100h
        mov si, [ticks]
        xor ah, ah
        int 1Ah
        mov bp, dx              ; when it started
poll:   cmp si, -1
        je read
        mov ah, 0Bh             ; a key there?
        int 21h
        or al, al
        jnz read
        xor ah, ah
        int 1Ah
        sub dx, bp
        cmp dx, si
        jb poll
        mov bl, [ticks + 2]
        jmp found
read:   mov ah, 8
        int 21h
        or al, al
        jnz key
        mov ah, 8               ; an extended key is never a choice
        int 21h
bad:    mov dl, 7
        mov ah, 2
        int 21h
        jmp poll
key:    cmp al, 1Ah             ; the end of a redirected input
        je eof
        cmp byte [ticks + 3], 0
        je look
        cmp al, 'a'
        jb look
        cmp al, 'z'
        ja look
        sub al, 32
look:   xor bx, bx
next:   cmp bl, [ticks + 4]
        je bad
        cmp al, [bx + ticks + 5]
        je found
        inc bx
        jmp next
eof:    mov ax, 4CFFh
        int 21h
found:  xor bh, bh
        mov dl, [bx + ticks + 5]
        mov ah, 2
        int 21h
        mov dl, 13
        mov ah, 2
        int 21h
        mov dl, 10
        mov ah, 2
        int 21h
        lea ax, [bx + 1]
        mov ah, 4Ch
        int 21h
ticks:                          ; then: the key for the time-out, any case, how many keys, the keys`;

function machine(bat, { files = {}, dirs = [], drives = {}, name = 'START.BAT', args = '', ...opts } = {}) {
  const m = new Machine(), c = m.dos.drives.C;
  for (const d of dirs) c.dirs.add(d);
  c.put(name, crlf(bat));
  for (const [n, data] of Object.entries(files)) c.put(n, typeof data === 'string' ? crlf(data) : data);
  for (const [l, d] of Object.entries(drives)) m.dos.mount(l, d);
  m.load(new Uint8Array(0), 0x100, { ...opts, batch: { path: `C:\\${name}`, args, sources: opts.sources } });
  return m;
}
/** Runs a batch file to its end: what it printed (LF only). */
function run(bat, opts) {
  const m = machine(bat, opts);
  let r = 'ok';
  for (let i = 0; i < 200 && r === 'ok'; i++) r = m.run(1e5);
  assert.equal(r, 'exit', m.output);
  return m.output.replace(/\r/g, '');
}
const quiet = (bat, opts) => run('@echo off\n' + bat, opts);

describe('batch files: output', () => {
  it('shows each line behind the prompt until ECHO OFF; @ hides one', () => {
    assert.equal(run('echo one\n@echo two\necho off\necho three\n'), '\nC:\\>echo one\none\ntwo\n\nC:\\>echo off\nthree\n');
    assert.equal(run('prompt $n$g\necho x\n', {}).split('\n').slice(2).join('\n'), '\nC>echo x\nx\n');
  });
  it('ECHO: the state, empty lines, spaces and capital letters stay', () => {
    assert.equal(quiet('echo\necho.\necho   a  B\nECHO.x\necho on\n@echo\n'), 'ECHO is off\n\n  a  B\nx\nECHO is on\n');
  });
  it('REM and labels do nothing; TYPE prints a file; ^Z ends a batch file', () => {
    assert.equal(quiet('rem > no.txt\n:label\ntype A.TXT\ntype b.txt\necho end\x1a\necho never\n', { files: { 'A.TXT': 'hello\n' } }), 'hello\nFile not found - b.txt\nend\n');
  });
  it('CLS clears the screen', () => {
    const m = machine('@echo off\necho old\ncls\necho new\n');
    m.run(1e5);
    const row = (y) => String.fromCharCode(...Array.from({ length: 5 }, (_, x) => m.mem[0xb8000 + y * 160 + x * 2]));
    assert.equal(row(0), 'new  ');
    assert.equal(row(1), '     ');
  });
  it('the output of a command into a file, or to nowhere', () => {
    const m = machine('@echo off\necho one > A.TXT\necho two>>a.txt\necho gone > nul\nrem x > b.txt\n');
    assert.equal(m.run(1e5), 'exit');
    assert.equal(String.fromCharCode(...m.dos.readFile('C', 'A.TXT')), 'one \r\ntwo\r\n');
    assert.equal(m.output, '');
    assert.equal(m.dos.readFile('C', 'B.TXT'), null);
  });
});

describe('batch files: variables', () => {
  it('SET, %NAME%, %%, and parameters with SHIFT', () => {
    assert.equal(quiet('set a=Hi there\necho %A%!%none%.\necho 100%%\necho %0 %1 %2 %3.\nshift\necho %0 %1\nset A=\necho [%a%]\n', { args: 'x,y  z' }),
      'Hi there!.\n100%\nC:\\START.BAT x y z.\nx y\n[]\n');
  });
  it('programs get the variables, and the path of their own file after them', () => {
    const out = quiet('set BLASTER=A240 I5\nset game=on\npath c:\\bin\nenv\nset\n', { files: { 'ENV.COM': ENV } }).split('\n');
    const vars = ['COMSPEC=C:\\COMMAND.COM', 'BLASTER=A240 I5', 'GAME=on', 'PATH=C:\\BIN'];
    assert.deepEqual(out, [...vars, ...vars, '']);
  });
  it('too many variables: a message, and the old value stays', () => {
    assert.equal(quiet(`set a=1\nset a=${'x'.repeat(200)}\nset b=${'y'.repeat(200)}\nif "%b%"=="" echo none\n`), 'Out of environment space\nnone\n');
  });
});

describe('batch files: programs', () => {
  it('run one after the other with their command lines', () => {
    assert.equal(quiet('args\nargs one  two\nargs/s\nARGS.COM x\necho end\n', { files: { 'ARGS.COM': ARGS } }), '[][ one  two][ /s][ x]end\n');
  });
  it('.COM before .EXE before .BAT; the current folder before PATH; folders in the name', () => {
    const files = { 'A.COM': say('com'), 'A.BAT': 'echo bat\n', 'BIN\\A.COM': say('bin a'), 'BIN\\B.COM': say('bin b') };
    assert.equal(quiet('path C:\\BIN\na\nb\nbin\\a\nc:\\bin\\a.com\nc\na.txt\necho end\n', { files, dirs: ['BIN'] }),
      'com\nbin b\nbin a\nbin a\nBad command or file name\nBad command or file name\nend\n');
  });
  it('an .EXE program, by its content', () => {
    const exe = ok("format MZ\nentry main:start\nsegment main\nstart: mov dl, 'E'\n mov ah, 2\n int 21h\n mov ax, 4C00h\n int 21h", { syntax: 'fasm' }).bytes;
    assert.equal(quiet('e\ne\n', { files: { 'E.EXE': exe } }), 'EE');
  });
  it('a program that stays resident serves the next ones; others leave the memory', () => {
    const files = { 'TSR.COM': TSR, 'ASK.COM': ASK, 'X.COM': say('x') };
    assert.equal(quiet('x\nlh tsr\nask\nif errorlevel 5 echo 5\n', { files }), 'x\nY');
    const m = machine('@echo off\ntsr\nif errorlevel 5 if not errorlevel 6 echo five\nx\nx\n', { files });
    assert.equal(m.run(1e6), 'ok');
    assert.equal(m.batch.s.level, 5);
    const first = m.x.pa_get_psp();
    m.run(1e6);
    assert.equal(m.output.replace(/\r/g, '').startsWith('five\nx\n'), true);
    assert.equal(m.x.pa_get_psp(), first, 'the second x is where the first was');
  });
  it('CD and drive letters: programs start there', () => {
    const d = new Drive(); d.dirs.add('X');
    const pwd = ok('org 100h\n mov ah, 47h\n xor dl, dl\n mov si, 300h\n int 21h\n mov si, 300h\n.n: lodsb\n or al, al\n jz .e\n mov dl, al\n mov ah, 2\n int 21h\n jmp .n\n.e: ret').bytes;
    assert.equal(quiet('cd game\ncd\n\\pwd\ncd..\ncd\ncd nope\ncd d:\\x\ncd\nd:\ncd\nz:\n', { files: { 'PWD.COM': pwd }, dirs: ['GAME'], drives: { D: d } }),
      'C:\\GAME\nGAMEC:\\\nInvalid directory\nC:\\\nD:\\X\nInvalid drive specification\n');
  });
  it('source files, assembled before', () => {
    const sources = [{ path: 'C:\\SRC\\HI.ASM', key: 'src/hi.asm', bytes: say('hi'), exe: false }, { path: 'C:\\BAD.ASM', key: 'bad.asm', error: 'bad.asm, line 3: oops' }];
    const files = { 'SRC\\HI.ASM': '', 'BAD.ASM': '' };
    const m = machine('@echo off\nsrc\\hi.asm\nbad.asm\necho never\n', { files, dirs: ['SRC'], sources });
    let at = -1;
    m.onProgram = () => { at = m.cpu.ip; };
    assert.equal(m.stepOne(), 'ok');
    assert.equal(at, 0x100, 'reported before its first instruction');
    assert.deepEqual(m.batch.info.programs, [{ key: 'src/hi.asm', base: m.x.pa_get_psp() << 4 }]);
    assert.equal(m.run(1e6), 'exit');
    assert.equal(m.output, 'hi\r\nbad.asm, line 3: oops\r\n');
    assert.equal(m.stopReason, 'bad.asm, line 3: oops');
  });
  it('one that crashes stops the batch file', () => {
    const m = machine('@echo off\nbad\necho never\n', { files: { 'BAD.COM': Uint8Array.of(0x0f, 0xff) } });
    let r = 'ok'; for (let i = 0; i < 10 && r === 'ok'; i++) r = m.run(1e4);
    assert.equal(r, 'error');
    assert.equal(m.output, '');
  });
});

describe('batch files: flow', () => {
  it('IF: ERRORLEVEL (at least), EXIST (files, * and ?, folders), ==, NOT', () => {
    const files = { 'E3.COM': say('e3', 3), 'A.TXT': 'x' };
    assert.equal(quiet('e3\nif errorlevel 4 echo 4\nif errorlevel 3 echo 3\nIF ERRORLEVEL 1 echo 1\nif not errorlevel 4 echo <4\n', { files }).split('\n').slice(0, 3).join(), 'e3,3,1');
    assert.equal(quiet('if exist a.txt echo a\nif exist *.txt echo w\nif exist *.doc echo d\nif not exist b.txt echo no b\nif exist game\\nul echo dir\nif not exist nope\\nul echo no dir\n', { files, dirs: ['GAME'] }), 'a\nw\nno b\ndir\nno dir\n');
    assert.equal(quiet('if "%1"=="" echo none\nif a==A echo same\nif not a == A if b==b echo both\nif x\necho end\n'), 'none\nboth\nSyntax error\nend\n');
  });
  it('GOTO: 8 characters count, any case; a missing label ends the file', () => {
    assert.equal(quiet('goto LongLabelTwo\necho no\n:longlabelone\necho 1\ngoto :end\necho no\n:END rest\necho 2\ngoto nowhere\necho no\n'), '1\n2\nLabel not found\n');
  });
  it('FOR: a list, files, with programs, and GOTO out of it', () => {
    const files = { 'ARGS.COM': ARGS, 'T\\A.TXT': 'x', 'T\\B.TXT': 'x' };
    assert.equal(quiet('for %%i in (one two,three) do echo %%i\nfor %%f in (t\\*.txt) do args %%f\nfor %%x in (a b) do if %%x==a goto out\necho no\n:out\n', { files, dirs: ['T'] }), 'one\ntwo\nthree\n[ t\\A.TXT][ t\\B.TXT]');
  });
  it('CALL comes back, a batch file without CALL does not; each has its parameters', () => {
    const files = { 'SUB.BAT': 'echo sub %1 %x%\nset x=new\n', 'LAST.BAT': 'echo last\n' };
    assert.equal(quiet('set x=old\ncall sub p\necho %x% %1.\nlast\necho never\n', { files }), 'sub p old\nnew .\nlast\n');
  });
  it('an endless loop does not block; endless CALLs stop', () => {
    const m = machine(':a\n@goto a\n');
    for (let i = 0; i < 20; i++) assert.equal(m.run(1e5), 'ok');
    assert.match(quiet('call start\n'), /Too many batch files/);
  });
});

describe('batch files and the machine', () => {
  const files = { 'A.COM': say('a', 2), 'B.COM': say('b') };
  const bat = '@echo off\nset v=1\na\nif errorlevel 2 echo two %v%\nb\necho end\n';
  it('ends as a program does: exited, the reason, the exit code', () => {
    const m = machine('@a\n', { files });
    assert.equal(m.exited, false);
    assert.equal(m.run(1e6), 'exit');
    assert.deepEqual([m.exited, m.exitCode, m.stopReason], [true, 2, 'Batch file ended']);
    assert.equal(m.run(1e6), 'exit');
  });
  it('stepping goes to the first program, and on from its last instruction to the next', () => {
    const m = machine(bat, { files });
    assert.equal(m.stepOne(), 'ok');
    assert.equal(m.cpu.ip, 0x100);
    assert.deepEqual([m.batch.info.file, m.batch.info.line, m.batch.info.program], ['START.BAT', 3, 'A.COM']);
    let n = 0;
    while (m.batch.info.program === 'A.COM' && n++ < 1000) assert.equal(m.stepOne(), 'ok');
    assert.equal(m.cpu.ip, 0x100);
    assert.deepEqual([m.batch.info.line, m.batch.info.program, m.output], [5, 'B.COM', 'a\r\ntwo 1\r\n']);
  });
  it('a saved state goes on in the middle of a batch file', () => {
    const a = machine(bat, { files });
    a.stepOne();
    const s = structuredClone(a.saveState());
    const b = new Machine();
    for (const [n, d] of Object.entries(files)) b.dos.drives.C.put(n, d);
    b.loadState(s);
    for (let r = 'ok'; r === 'ok';) r = b.run(1e6);
    assert.equal(b.output, 'a\r\ntwo 1\r\nb\r\nend\r\n');
  });
  it('the programs from the settings run before; loading a program after it is as ever', () => {
    const m = machine('@ask\n', { files: { 'ASK.COM': ASK }, autoexec: [{ bytes: TSR, path: 'C:\\TSR.COM' }] });
    m.run(1e6); assert.equal(m.run(1e6), 'exit');
    assert.equal(m.output, 'Y');
    m.load(say('plain'), 0x100);
    assert.equal(m.run(1e6), 'exit');
    assert.match(m.stopReason, /exit code 0/);
  });
});

/** Runs until the batch file waits or ends (one run() ends with each program). */
const go = (m) => { let r = 'ok'; for (let i = 0; i < 300 && r === 'ok'; i++) r = m.run(1e5); return r; };

describe('batch files: keys', () => {
  const press = (m, code, key) => { m.key(code, key, true); m.run(1e4); m.key(code, key, false); };
  const text = (m) => m.output.replace(/\r/g, '');
  it('the helper programs are what their source says', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../js/core/batch.js', import.meta.url), 'utf8');
    const has = (name) => new RegExp(`const ${name} = hexBytes\\('([0-9a-f]+)'\\)`).exec(src)[1];
    assert.equal(has('PAUSE'), Buffer.from(ok(PAUSE_SRC).bytes).toString('hex'));
    assert.equal(has('CHOICE'), Buffer.from(ok(CHOICE_SRC).bytes).toString('hex'));
  });
  it('PAUSE waits for a key, also an arrow key, and keeps the ERRORLEVEL', () => {
    const m = machine('@echo off\ne\npause\npause\nif errorlevel 3 echo 3\n', { files: { 'E.COM': say('e', 3) } });
    assert.equal(go(m), 'wait');
    assert.equal(text(m), 'e\nPress any key to continue . . .');
    press(m, 'KeyX', 'x');
    assert.equal(go(m), 'wait');
    press(m, 'ArrowUp', 'ArrowUp');
    assert.equal(go(m), 'exit');
    assert.equal(text(m), 'e\nPress any key to continue . . .\nPress any key to continue . . .\n3\n');
  });
  it('PAUSE > NUL is silent, PAUSE < NUL does not wait', () => {
    const m = machine('@echo off\npause > nul\necho a\npause < nul\necho b\n');
    assert.equal(go(m), 'wait');
    assert.equal(text(m), '');
    press(m, 'Space', ' ');
    assert.equal(go(m), 'exit');
    assert.equal(text(m), 'a\nPress any key to continue . . .\nb\n');
  });
  it('CHOICE: Y or N, its own keys, any case, a beep for others; ERRORLEVEL is the number of the key', () => {
    const m = machine('@echo off\nchoice\nif errorlevel 2 echo no\nchoice /c:abc Which one\nif errorlevel 3 echo c\nchoice /n /s /cXx "Go? "\nif errorlevel 2 echo small\n');
    assert.equal(go(m), 'wait');
    press(m, 'KeyN', 'n');
    assert.equal(go(m), 'wait');
    press(m, 'KeyQ', 'q'); assert.equal(go(m), 'wait'); press(m, 'KeyC', 'c');
    assert.equal(go(m), 'wait');
    press(m, 'KeyX', 'x');
    assert.equal(go(m), 'exit');
    assert.equal(text(m), '[Y,N]?N\nno\nWhich one [A,B,C]?\x07C\nc\nGo? x\nsmall\n');
  });
  it('CHOICE /T takes a key by itself after some seconds; wrong switches give 255', () => {
    const m = machine('@echo off\nchoice /c:12 /t:2,3 Sound\nif errorlevel 2 echo two\nchoice /t:x,3\nif errorlevel 255 echo wrong\n');
    m.ipf = 1000;
    let n = 0, r = 'ok';
    while (r === 'ok' && n++ < 1000) { r = m.run(1000); if (!/two/.test(m.output)) var at = n; }
    assert.equal(r, 'exit');
    assert.ok(at / 70 > 2.7 && at / 70 < 3.3, `after ${at / 70} s`);
    assert.match(text(m), /^Sound \[1,2\]\?2\ntwo\nCHOICE: .*\nwrong\n$/);
  });
  it('a saved state waits for the same key', () => {
    const a = machine('@echo off\nchoice /c:ab > nul\nif errorlevel 2 echo b\n');
    assert.equal(go(a), 'wait');
    const b = new Machine();
    b.loadState(structuredClone(a.saveState()));
    press(b, 'KeyB', 'b');
    assert.equal(go(b), 'exit');
    assert.equal(text(b), 'b\n');
  });
});

describe('batch files: programs with > and <', () => {
  /** Prints with 02h, 06h, 09h and 40h; 40h on handle 2 stays on the screen. */
  const ALL = ok("org 100h\n mov ah, 2\n mov dl, 'a'\n int 21h\n mov ah, 6\n mov dl, 'b'\n int 21h\n mov ah, 9\n mov dx, t\n int 21h\n mov ah, 40h\n mov bx, 1\n mov cx, 1\n mov dx, t+2\n int 21h\n mov ah, 40h\n mov bx, 2\n mov cx, 1\n mov dx, t+3\n int 21h\n ret\nt db 'c$de'").bytes;
  /** Copies standard input to standard output, with 3Fh. */
  const CAT = ok('org 100h\nn: mov ah, 3Fh\n xor bx, bx\n mov cx, 1\n mov dx, 300h\n int 21h\n or ax, ax\n jz e\n mov ah, 40h\n mov bx, 1\n mov cx, 1\n mov dx, 300h\n int 21h\n jmp n\ne: ret').bytes;
  const str = (m, n) => { const d = m.dos.readFile('C', n); return d && String.fromCharCode(...d); };
  it('all the ways to print go to the file in order; the next program prints on the screen', () => {
    const m = machine('@echo off\nall > out.txt\nall >> OUT.TXT\nall > nul\necho.\nall\n', { files: { 'ALL.COM': ALL } });
    assert.equal(go(m), 'exit');
    assert.equal(str(m, 'OUT.TXT'), 'abcdabcd');
    assert.equal(m.output, 'eee\r\nabcde');
  });
  it('< file: the program reads it; the input of the project goes on after it', () => {
    const files = { 'CAT.COM': CAT, 'IN.TXT': 'from file', 'ONE.COM': ok('org 100h\n mov ah, 1\n int 21h\n ret').bytes };
    const m = machine('@echo off\none\ncat < in.txt > copy.txt\ncat < none.txt\none\n', { files });
    m.setStdin('xyz');
    assert.equal(go(m), 'exit');
    assert.equal(str(m, 'COPY.TXT'), 'from file');
    assert.equal(m.output, 'xFile not found\r\ny');
  });
  it('inside IF, FOR and CALL', () => {
    const m = machine('@echo off\nif a==b echo x > no.txt\nif a==a echo yes>yes.txt\nfor %%i in (1 2) do echo %%i>> for.txt\ncall all > call.txt\nbad > bad.txt\n', { files: { 'ALL.COM': ALL } });
    assert.equal(go(m), 'exit');
    assert.deepEqual(['NO.TXT', 'YES.TXT', 'FOR.TXT', 'CALL.TXT'].map((n) => str(m, n)), [null, 'yes\r\n', '1\r\n2\r\n', 'abcd']);
    assert.equal(m.output, 'eBad command or file name\r\n');
  });
});

describe('batch files: file commands', () => {
  /** Runs lines; what they printed, and the files then. */
  const files = (bat, opts) => {
    const m = machine('@echo off\n' + bat, opts);
    assert.equal(go(m), 'exit', m.output);
    const all = Object.fromEntries([...m.dos.drives.C.files].filter(([n]) => n !== 'START.BAT').map(([n, f]) => [n, String.fromCharCode(...f.data.slice(0, f.size))]));
    return { out: m.output.replace(/\r/g, ''), all, dirs: [...m.dos.drives.C.dirs].filter(Boolean).sort() };
  };
  it('COPY: one file, into a folder, with * and ?, onto itself, to NUL', () => {
    const o = { files: { 'A.TXT': 'a', 'B.TXT': 'b' }, dirs: ['D'] };
    const r = files('copy a.txt c.doc\ncopy *.txt d\ncopy a.txt d\\x.txt > nul\ncopy *.txt *.bak >nul\ncopy a.txt\ncopy none.txt d\ncopy a.txt nul\n', o);
    assert.deepEqual(r.all, { 'A.TXT': 'a', 'B.TXT': 'b', 'C.DOC': 'a', 'D\\A.TXT': 'a', 'D\\B.TXT': 'b', 'D\\X.TXT': 'a', 'A.BAK': 'a', 'B.BAK': 'b' });
    const n = (k) => `        ${k} file(s) copied\n`;
    assert.equal(r.out, `${n(1)}A.TXT\nB.TXT\n${n(2)}File cannot be copied onto itself\n${n(0)}File not found - NONE.TXT\n${n(0)}${n(1)}`);
  });
  it('a drive letter alone means its current folder', () => {
    const o = { files: { 'ROOT.TXT': 'r', 'D\\A.TXT': 'a' }, dirs: ['D', 'E'] };
    assert.deepEqual(files('cd d\ncopy c: \\e > nul\n', o).all, { 'ROOT.TXT': 'r', 'D\\A.TXT': 'a', 'E\\A.TXT': 'a' });
  });
  it('COPY a+b joins files: text up to ^Z, or /B', () => {
    const o = { files: { A: 'a\x1ax', B: 'b' } };
    assert.deepEqual(files('copy a+b c > nul\ncopy /b a + b d > nul\n', o).all, { A: 'a\x1ax', B: 'b', C: 'ab\x1a', D: 'a\x1axb' });
  });
  it('DEL and REN, with * and ?', () => {
    const o = { files: { 'A.TXT': 'a', 'B.TXT': 'b', 'C.DOC': 'c' } };
    const r = files('ren *.txt *.old\nren c.doc a.old\ndel ?.old\ndel x\nrename c.doc new\n', o);
    assert.deepEqual(r.all, { NEW: 'c' });
    assert.equal(r.out, 'Duplicate file name or file not found\nFile not found\n');
  });
  it('DEL *.* asks first', () => {
    for (const [key, left] of [['y', 0], ['n', 2]]) {
      const m = machine('@echo off\ncd d\ndel *.*\n', { files: { 'D\\A': '1', 'D\\B': '2' }, dirs: ['D'] });
      assert.equal(go(m), 'wait');
      assert.match(m.output, /Are you sure \(Y\/N\)\?$/);
      m.key('Key' + key.toUpperCase(), key, true);
      assert.equal(go(m), 'exit');
      assert.equal(m.dos.drives.C.children('D').length, left);
    }
  });
  it('MD and RD', () => {
    const kept = new Machine(); kept.dos.mkdir('C', 'NOTES'); kept.dos.drives.C.hidden.add('NOTES'); kept.dos.drives.C.put('START.BAT', Uint8Array.from('@rd notes\r\n', (c) => c.charCodeAt(0)));
    kept.load(null, 0, { batch: { path: 'C:\\START.BAT' } }); kept.run(100000);
    assert.match(kept.output, /directory not empty/); // (it has files that DOS can't see)
    assert.ok(kept.dos.drives.C.dirs.has('NOTES'));
    const r = files('md new\nmd new\\sub\nmd new\nrd new\nrd new\\sub\nmkdir x\ncd x\nrd \\x\n');
    assert.deepEqual(r.dirs, ['NEW', 'X']);
    assert.equal(r.out, 'Unable to create directory\nInvalid path, not directory,\nor directory not empty\nAttempt to remove current directory - \\X\n');
  });
});
