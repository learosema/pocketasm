// batch.js - runs DOS batch files (.bat) as COMMAND.COM does: the lines in order, each program until it ends.
//
// The machine calls next() when no program runs: it works through the lines until one starts a program ('started'),
// until the batch file ends ('done'), or for a while ('more': an endless loop of lines must not block the emulator).
// Variables live here; every program gets a copy in its environment block. A line can also name a source file
// (DRIVERS\TSR.ASM): the app assembles those before the start and passes them as `sources`.
//
// A disk (diskdrive.js) is read bit by bit, and a command can't wait in the middle. So before a command starts, prepare()
// looks for everything that its words could mean there; until that's known, next() says 'wait'.
//
// The state is plain data (save(), restore()), so a saved state can continue in the middle of a batch file.

import { isDosName, NotReady, DiskError } from './dosfs.js';

const MAX_LINES = 1000;   // lines per next()
const MAX_CALLS = 32;     // nested call
const ENV_BYTES = 380;    // of a program's 512-byte environment block (the rest: the program's path)
const COMMANDS = new Set(['echo', 'rem', 'cls', 'type', 'set', 'path', 'prompt', 'if', 'goto', 'for', 'call', 'shift', 'cd', 'chdir', 'exit',
  'lh', 'loadhigh', 'pause', 'choice', 'copy', 'del', 'erase', 'ren', 'rename', 'md', 'mkdir', 'rd', 'rmdir']);
const OWN_REDIRECT = new Set(['rem', 'if', 'for', 'call']); // > and < belong to the command inside (REM: to nothing)
const SOURCE = /\.(asm|s|nasm|fasm)$/i;
const text = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s; };
const wild = (s) => /[*?]/.test(s);
const hexBytes = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));

// PAUSE and CHOICE wait in small programs, so the machine's time goes on and a key arrives as for any program. Their
// source is in test/batch.test.mjs, which checks these bytes.
const PAUSE = hexBytes('b8080ccd2108c07504b408cd21b20db402cd21b20ab402cd21c3');
const CHOICE = hexBytes('8b36830130e4cd1a89d583feff7418b40bcd2108c0751030e4cd1a29ea39f272e98a1e8501eb3fb408cd2108c0750cb408cd21b207b402cd21ebcf3c1a7422803e860100740a3c6172063c7a77022c2031db3a1e870174db3a878801740843ebf1b8ff4ccd2130ff8a978801b402cd21b20db402cd21b20ab402cd218d4701b44ccd21'); // then: dw ticks (FFFFh: no limit), db default, any case, count, keys

export class Batch {
  /**
   * m: the Machine. path: the batch file ('C:\\START.BAT'), args: its command line.
   * sources: [{ path (as DOS sees the file), key (the app's name for it), bytes, exe, error }].
   */
  constructor(m, { path, args = '', sources = [] }) {
    this.m = m;
    this.s = { frames: [], echo: true, env: [], level: 0, programs: [], program: null, reason: '', sources, stdin: null };
    this.out = null; // where the current command's output goes: null (the screen) or an open file or device
    // the variables the machine starts with (the shell's environment)
    const psp = m.x.pa_get_psp() << 4;
    let a = (m.mem[psp + 0x2c] | (m.mem[psp + 0x2d] << 8)) << 4;
    while (m.mem[a]) { let v = ''; while (m.mem[a]) v += String.fromCharCode(m.mem[a++]); a++; const i = v.indexOf('='); this.s.env.push([v.slice(0, i), v.slice(i + 1)]); }
    const p = m.dos.resolve(path);
    const file = p.error || p.device ? null : m.dos.readFile(p.letter, p.path);
    if (!file) throw new Error(`${path}: file not found`);
    this.enter({ letter: p.letter, path: p.path, data: file }, path, args);
  }

  save() { return structuredClone(this.s); }
  static restore(m, s) { const b = Object.create(Batch.prototype); b.m = m; b.s = structuredClone(s); b.out = null; return b; }

  get running() { return !!this.s.program; }
  get done() { return !this.s.program && !this.s.frames.length; }
  /** For the UI: the line that runs, the program, and where programs made from source are ([{ key, base }]). */
  get info() {
    const f = this.s.frames.at(-1);
    return { file: f?.file ?? '', line: f?.line ?? 0, program: this.s.program?.name ?? '', done: this.done,
      programs: this.s.programs.filter((p) => p.key).map(({ key, base }) => ({ key, base })) };
  }

  /** The drives that its lines and variables name (D:\GAMES\RACER, PATH=D:\TOOLS). */
  get letters() {
    if (this.done) return new Set();
    const all = [...this.s.frames.flatMap((f) => [...f.lines, ...f.params, ...f.queue]), ...this.s.env.map(([, v]) => v)];
    return new Set(all.flatMap((t) => [...t.matchAll(/(?<![a-z0-9])([a-z]):/gi)].map((x) => x[1].toUpperCase())));
  }

  /* ------------------------------------------------------------ lines */

  enter(file, name, args) {
    const lines = text(file.data).split('\x1a')[0].split(/\r\n|\n|\r/);
    if (lines.at(-1) === '') lines.pop();
    this.s.frames.push({ file: file.path.slice(file.path.lastIndexOf('\\') + 1), lines, line: 0, params: [name, ...args.split(/[\s,;=]+/).filter(Boolean)], queue: [] });
  }

  /** Runs lines until a program starts: 'started', 'done', 'more' (call again) or 'wait' (for a disk, then call again). */
  next() {
    try { return this.lines(); } catch (e) {
      if (!(e instanceof NotReady || e instanceof DiskError)) throw e;
      // (prepare() has seen it, but somebody else changed the file just now, or it can't be read)
      this.out = null;
      this.inputBack();
      this.stop(`Can't read ${e.drive ? `${e.path} on a disk` : 'the disk'}${e.message ? `: ${e.message}` : ''}`);
      return 'done';
    }
  }
  /** Is everything there that a command needs from disks? If not, it's being read. */
  prepared(line) {
    const dos = this.m.dos;
    if (dos.waiting?.drive.jobs.size) return false; // (still the same)
    try { this.prepare(line); } catch (e) {
      if (e instanceof NotReady) { dos.waitFor(e); return false; }
      if (!(e instanceof DiskError)) throw e; // (the command itself finds out)
    }
    dos.waiting = null;
    return true;
  }
  /** Looks for what the words of a command could mean on disks: files, folders, patterns, programs (also in the PATH). */
  prepare(line) {
    const dos = this.m.dos;
    if (!Object.values(dos.drives).some((d) => d.lazy)) return;
    const look = (name) => {
      const p = dos.resolve(name);
      if (p.error || p.device || !p.drive.lazy) return;
      if (p.drive.files.has(p.path)) p.drive.get(p.path); else if (p.drive.dirs.has(p.path)) p.drive.children(p.path);
    };
    const path = (this.get('PATH') ?? '').split(';').map((d) => d.trim()).filter(Boolean).map((d) => (/[\\:]$/.test(d) ? d : d + '\\'));
    const sizes = /\bcopy\b/i.test(line);
    for (const word of line.split(/[\s,;=<>|+()"@]+/).filter((w) => w && !w.startsWith('/'))) {
      const folder = word.replace(/[^\\/:]*$/, '');
      if (folder) look(folder); // (GAMES\NUL asks for the folder)
      const files = wild(word) ? dos.globFiles(word) : sizes && this.folder(word) ? dos.globFiles(Batch.allIn(word)) : [];
      if (files.length) files[0].drive.stat(files.map((f) => f.path));
      if (wild(word)) continue;
      const ends = /\.[^.\\/]*$/.test(word) ? [''] : ['', '.COM', '.EXE', '.BAT'];
      for (const dir of folder ? [''] : ['', ...path]) for (const e of ends) look(dir + word + e);
    }
  }
  lines() {
    for (let n = 0; n < MAX_LINES; n++) {
      const f = this.s.frames.at(-1);
      if (!f) return 'done';
      // (the rest of a FOR comes before the next line)
      if (f.queue.length) {
        if (!this.prepared(f.queue[0])) return 'wait';
        if (this.command(f.queue.shift(), true)) return 'started';
        continue;
      }
      if (f.line >= f.lines.length) { this.s.frames.pop(); continue; }
      if (/^\s*:/.test(f.lines[f.line])) { f.line++; continue; } // a label
      const line = this.expand(f.lines[f.line], f);
      if (!this.prepared(line)) return 'wait';
      f.line++;
      if (this.command(line, true)) return 'started';
    }
    return 'more';
  }

  /** %1, %NAME% and %% */
  expand(line, f) {
    return line.replace(/%(?:%|(\d)|([^%\s]+)%)?/g, (all, digit, name) => {
      if (all === '%%') return '%';
      if (digit !== undefined) return f.params[+digit] ?? '';
      return name !== undefined ? this.get(name) ?? '' : '';
    });
  }

  /** One command. show: print it if ECHO is on (not again for the command of an IF). Returns true if a program started. */
  command(line, show = false) {
    line = line.replace(/^[\s,;=]+/, '');
    const quiet = line.startsWith('@');
    if (quiet) line = line.replace(/^[@\s]+/, '');
    if (!line.trim()) return false;
    if (show && this.s.echo && !quiet) this.error(`\r\n${this.prompt()}${line}\r\n`);
    const m = /^([a-z]+)(?![a-z0-9_\-$~!#&@])(.*)$/is.exec(line), name = m?.[1].toLowerCase();
    // (ECHO.COM is a program, ECHO. a command; so is CD..)
    const own = m && COMMANDS.has(name) && !/^\.(com|exe|bat)\b/i.test(m[2]);
    if (own && OWN_REDIRECT.has(name)) return !!this[`do_${name}`](m[2]);
    return this.redirected(line, (cmd) => {
      if (own) return this[`do_${name}`](cmd.slice(name.length), name);
      if (/^[a-z]:\s*$/i.test(cmd)) return this.drive(cmd[0].toUpperCase());
      return this.program(cmd);
    });
  }

  /** Runs f(the command without > file, >> file and < file) with its output and input there. */
  redirected(line, f) {
    let out = null, from = null;
    const cmd = line.replace(/(>>?|<)\s*([^\s<>|]*)/g, (all, op, name) => { if (op === '<') from = name; else out = { name, append: op === '>>' }; return ''; });
    if (cmd.includes('|')) { this.error('Pipes ( | ) are not supported\r\n'); return false; }
    if (from !== null && !this.input(from)) return false;
    if (out) {
      this.out = this.openOut(out);
      if (!this.out) { this.error('File creation error\r\n'); this.inputBack(); return false; }
    }
    const started = !!f(cmd);
    // (a program that started goes on writing there: see start())
    this.out = null;
    if (!started) this.inputBack();
    return started;
  }
  openOut({ name, append }) {
    const dos = this.m.dos, p = dos.resolve(name || '?');
    if (p.device) return { dev: p.device, refs: 1 };
    if (p.error || (!append || !p.drive.files.has(p.path)) && !dos.writeFile(p.letter, p.path, new Uint8Array(0))) return null;
    const e = dos.openFile(p.letter, p.drive, p.path, 2);
    const f = p.drive.get(p.path);
    p.drive.own(f); // (a program's output comes character by character: that can't wait)
    e.pos = f.size;
    return e;
  }
  /** < file: standard input comes from there; what it was before returns after the command (inputBack). */
  input(name) {
    const m = this.m, p = m.dos.resolve(name || '?');
    const data = p.device ? (p.device === 'CON' ? null : new Uint8Array(0)) : p.error ? undefined : m.dos.readFile(p.letter, p.path) ?? undefined;
    if (data === undefined) { this.error('File not found\r\n'); return false; }
    if (data?.length > 65536) { this.error('Input file too large (at most 64 KB)\r\n'); return false; }
    const len = m.x.pa_stdin_len();
    this.s.stdin = { data: len < 0 ? null : new Uint8Array(m.x.memory.buffer, m.x.pa_stdin_buf(), len).slice(), pos: m.x.pa_stdin_pos() };
    m.setStdin(data);
    return true;
  }
  inputBack() {
    const old = this.s.stdin;
    if (!old) return;
    this.m.setStdin(old.data); this.m.x.pa_stdin_seek(old.pos);
    this.s.stdin = null;
  }

  /* ------------------------------------------------------------ output and variables */

  /** A command's output: the screen, or where > sends it. */
  print(s) {
    if (!this.out || this.out.dev === 'CON') this.error(s);
    else if (!this.out.dev) this.m.dos.append(this.out, Uint8Array.from(s, (c) => c.charCodeAt(0)));
  }
  /** Messages that > doesn't redirect, and all text for the screen. */
  error(s) {
    const m = this.m, buf = new Uint8Array(m.x.memory.buffer, m.x.pa_load_buf(), 0xa0000);
    for (let i = 0; i < s.length; i += 16384) {
      const part = s.slice(i, i + 16384);
      for (let k = 0; k < part.length; k++) buf[k] = part.charCodeAt(k);
      m.x.pa_dos_print(part.length);
      m._drain();
    }
  }
  cwd(letter = this.m.dos.drive) { return `${letter}:\\${this.m.dos.cwd[letter]}`; }
  prompt() {
    const map = { P: () => this.cwd(), G: () => '>', N: () => this.m.dos.drive, L: () => '<', B: () => '|', Q: () => '=', $: () => '$', _: () => '\r\n', E: () => '\x1b' };
    return (this.get('PROMPT') ?? '$P$G').replace(/\$(.)/gs, (_, c) => map[c.toUpperCase()]?.() ?? '');
  }
  get(name) { return this.s.env.find(([k]) => k === name.toUpperCase())?.[1]; }
  set(name, value) {
    const env = this.s.env, i = env.findIndex(([k]) => k === name.toUpperCase());
    const next = env.filter((_, k) => k !== i);
    if (value !== '') next.push([name.toUpperCase(), value]);
    if (next.reduce((n, [k, v]) => n + k.length + v.length + 2, 1) > ENV_BYTES) { this.print('Out of environment space\r\n'); return; }
    this.s.env = next;
  }

  /* ------------------------------------------------------------ programs */

  /** Finds a program as DOS does: here, then in the folders of PATH; .COM before .EXE before .BAT. */
  find(name) {
    const dos = this.m.dos, base = name.slice(Math.max(name.lastIndexOf('\\'), name.lastIndexOf(':')) + 1), ext = /\.[^.]*$/.test(base);
    if (ext && !/\.(com|exe|bat)$/i.test(base) && !SOURCE.test(base)) return null;
    const dirs = base !== name ? [''] : ['', ...(this.get('PATH') ?? '').split(';').map((d) => d.trim()).filter(Boolean)];
    for (const dir of dirs) {
      for (const e of ext ? [''] : ['.COM', '.EXE', '.BAT']) {
        const p = dos.resolve((dir && !/[\\:]$/.test(dir) ? dir + '\\' : dir) + name + e);
        if (p.error || p.device) continue;
        const data = dos.readFile(p.letter, p.path);
        if (data) return { letter: p.letter, path: p.path, data };
      }
    }
    return null;
  }

  /** Starts a program, or goes on with another batch file (call: and comes back). Returns true if a program started. */
  program(cmd, call = false) {
    const [, name, rest] = /^([^\s,;=/]*)(.*)$/s.exec(cmd);
    const f = name && this.find(name);
    if (!f) { this.error('Bad command or file name\r\n'); return false; }
    if (/\.bat$/i.test(f.path)) {
      if (!call) this.s.frames.pop(); // (without CALL, DOS doesn't come back)
      if (this.s.frames.length >= MAX_CALLS) return this.stop('Too many batch files call each other');
      this.enter(f, name, rest);
      return false;
    }
    const path = `${f.letter}:\\${f.path}`;
    let { data } = f, src = null;
    if (SOURCE.test(f.path)) {
      src = this.s.sources.find((x) => x.path === path);
      if (!src || src.error) return this.stop(src?.error ?? `${path}: not assembled (its name comes from a variable?)`);
      data = src.bytes;
    }
    return this.start(data, { name: f.path.slice(f.path.lastIndexOf('\\') + 1), rest, src,
      path: src ? path.replace(SOURCE, src.exe ? '.EXE' : '.COM') : path });
  }
  /** Loads a program; helper: one of ours (PAUSE, CHOICE); then: a command to go on with after a yes. */
  start(data, { name, path, rest = '', src = null, helper = false, then = null }) {
    const m = this.m, e = m._exec(data);
    if (e) { this.error(e === 8 ? 'Program too big to fit in memory\r\n' : 'Error in EXE file\r\n'); return false; }
    const psp = m.x.pa_get_psp();
    this.environment(psp);
    m.setProgramPath(path, psp);
    m.setCommandLine(rest, psp);
    m.dos.nextProgram(psp);
    if (this.out && this.out.dev !== 'CON') { m.dos.handles[1] = this.out; m.x.pa_stdout_redirect(1); }
    this.s.program = { name, psp, helper, then };
    this.s.programs.push({ psp, key: src?.key ?? null, base: (psp + (src?.exe ? 0x10 : 0)) << 4 });
    m.onProgram?.(); // (before its first instruction)
    return true;
  }
  /** Writes the variables into a program's environment block. */
  environment(psp) {
    const mem = this.m.mem, p = psp << 4;
    let a = (mem[p + 0x2c] | (mem[p + 0x2d] << 8)) << 4;
    for (const [k, v] of this.s.env) { for (const c of `${k}=${v}`) mem[a++] = c.charCodeAt(0); mem[a++] = 0; }
    if (!this.s.env.length) mem[a++] = 0;
    mem[a] = 0;
  }
  /** The program ended with an exit code; resident: it stays in memory. */
  ended(code, resident) {
    const { psp, helper, then } = this.s.program;
    if (!helper || helper === 'choice') this.s.level = code;
    if (!resident) this.s.programs = this.s.programs.filter((p) => p.psp !== psp);
    this.s.program = null;
    this.m.x.pa_stdout_redirect(0);
    this.inputBack();
    if (then && code === 1) this.delete(then);
  }
  /** The batch file can't go on: it ends, and `reason` says why. */
  stop(reason) {
    this.error(reason + '\r\n');
    this.s.reason = reason; this.s.frames = [];
    return false;
  }

  /* ------------------------------------------------------------ commands: (the text after the name) */

  do_rem() {}
  do_exit() { this.s.frames = []; }
  do_cls() { this.m.x.pa_cls(); }
  do_echo(a) {
    const on = /^\s+(on|off)\s*$/i.exec(a);
    if (on) this.s.echo = on[1].toLowerCase() === 'on';
    else if (!a.trim()) this.print(`ECHO is ${this.s.echo ? 'on' : 'off'}\r\n`);
    else this.print(a.slice(1) + '\r\n'); // (one separator: "echo. " prints an empty line)
  }
  do_type(a) {
    const p = this.m.dos.resolve(a.trim()), data = a.trim() && !p.error && !p.device ? this.m.dos.readFile(p.letter, p.path) : null;
    this.print(!a.trim() ? 'Required parameter missing\r\n' : data ? text(data).split('\x1a')[0] : `File not found - ${a.trim()}\r\n`);
  }
  do_set(a) {
    a = a.trimStart();
    if (!a) { for (const [k, v] of this.s.env) this.print(`${k}=${v}\r\n`); return; }
    const i = a.indexOf('=');
    if (i < 1) this.print('Syntax error\r\n'); else this.set(a.slice(0, i), a.slice(i + 1));
  }
  do_path(a) {
    const v = a.replace(/^[\s=]+/, '').trim();
    if (!v) this.print(this.get('PATH') ? `PATH=${this.get('PATH')}\r\n` : 'No Path\r\n');
    else this.set('PATH', v === ';' ? '' : v.toUpperCase());
  }
  do_prompt(a) { this.set('PROMPT', a.replace(/^[\s=]+/, '')); }
  do_shift() { this.s.frames.at(-1).params.shift(); }
  do_lh(a) { return this.program(a.trimStart()); } // (there's no upper memory: it loads low, as DOS does then)
  do_loadhigh(a) { return this.do_lh(a); }
  do_call(a) {
    a = a.trimStart();
    const m = /^([a-z]+)\b/i.exec(a);
    return m && COMMANDS.has(m[1].toLowerCase()) ? this.command(a) : this.redirected(a, (cmd) => this.program(cmd, true));
  }
  do_cd(a) {
    const dos = this.m.dos, dir = a.trim();
    if (!dir) { this.print(this.cwd() + '\r\n'); return; }
    if (/^[a-z]:$/i.test(dir) && dos.drives[dir[0].toUpperCase()]) { this.print(this.cwd(dir[0].toUpperCase()) + '\r\n'); return; }
    const drive = dos.drive;
    if (!dos.chdir(dir)) this.print('Invalid directory\r\n');
    dos.drive = drive; // (CD D:\X doesn't change the drive)
  }
  do_chdir(a) { this.do_cd(a); }
  drive(letter) { if (this.m.dos.drives[letter]) this.m.dos.drive = letter; else this.print('Invalid drive specification\r\n'); }
  do_goto(a) {
    const key = (s) => /^\s*:?\s*([^\s,;=:]*)/.exec(s)[1].toUpperCase().slice(0, 8); // (DOS compares 8 characters)
    const f = this.s.frames.at(-1), want = key(a);
    const i = f.lines.findIndex((l) => /^\s*:/.test(l) && key(l) === want);
    f.queue = [];
    if (i < 0 || !want) { this.print('Label not found\r\n'); this.s.frames.pop(); } else f.line = i + 1;
  }
  do_if(a) {
    let not = false, r;
    a = a.trimStart();
    while ((r = /^not\s+/i.exec(a))) { not = !not; a = a.slice(r[0].length); }
    let yes;
    if ((r = /^errorlevel[\s=]+(\d+)\s+/i.exec(a))) yes = this.s.level >= +r[1];
    else if ((r = /^exist\s+(\S+)\s+/i.exec(a))) yes = this.exists(r[1]);
    else if ((r = /^([^\s=]+)\s*==\s*([^\s=]+)\s+/.exec(a))) yes = r[1] === r[2];
    else { this.print('Syntax error\r\n'); return false; }
    return yes !== not && this.command(a.slice(r[0].length));
  }
  exists(name) {
    if (wild(name)) return this.m.dos.glob(name).length > 0;
    const p = this.m.dos.resolve(name);
    if (p.error) return false;
    if (!p.device) return p.drive.files.has(p.path);
    // (GAMES\NUL is how batch files ask whether a folder is there)
    const dir = this.m.dos.resolve(name.replace(/[^\\/:]*$/, '') || '.');
    return !dir.error && dir.drive.dirs.has(dir.path);
  }
  do_for(a) {
    const r = /^\s*%(\S)\s+in\s*\(([^)]*)\)\s*do\s+(.*)$/is.exec(a);
    if (!r) { this.print('Syntax error\r\n'); return; }
    const items = r[2].split(/[\s,;=]+/).filter(Boolean).flatMap((x) => (wild(x) ? this.m.dos.glob(x).map((n) => x.replace(/[^\\/:]*$/, '') + n) : [x]));
    this.s.frames.at(-1).queue.unshift(...items.map((x) => r[3].split('%' + r[1]).join(x)));
  }

  /* ------------------------------------------------------------ waiting for a key */

  do_pause() {
    this.print('Press any key to continue . . .');
    const started = this.start(PAUSE, { name: 'PAUSE', path: 'C:\\COMMAND.COM', helper: 'pause' });
    return started;
  }
  /** CHOICE [/C[:]keys] [/N] [/S] [/T[:]key,seconds] [text] */
  do_choice(a) {
    let keys = 'YN', list = true, any = true, limit = null, said = '';
    const r = /^\s*((?:\/\S*\s*)*)(.*?)\s*$/s.exec(a);
    for (const sw of [...r[1].matchAll(/\/([^\s/]*)/g)].map((x) => x[1])) {
      const v = sw.slice(1).replace(/^:/, '');
      switch (sw[0]?.toLowerCase()) {
        case 'c': keys = v; break;
        case 'n': list = false; break;
        case 's': any = false; break;
        case 't': limit = /^(.),(\d{1,2})$/.exec(v); if (!limit) said = 'Invalid time-out'; break;
        default: said = `Invalid switch - /${sw}`;
      }
    }
    if (any) keys = keys.toUpperCase();
    const def = limit ? keys.indexOf(any ? limit[1].toUpperCase() : limit[1]) : 0;
    if (!keys) said = 'No choices';
    if (def < 0) said = 'The time-out key is not one of the choices';
    if (said) { this.error(`CHOICE: ${said}\r\n`); this.s.level = 255; return false; }
    const text = r[2].replace(/^"(.*)"$/s, '$1');
    this.print(text + (list ? `${text ? ' ' : ''}[${[...keys].join(',')}]?` : ''));
    return this.ask(keys, { any, def, ticks: limit ? Math.round(+limit[2] * 18.2065) : 0xffff, helper: 'choice' });
  }
  ask(keys, { any = true, def = 0, ticks = 0xffff, helper, then = null }) {
    const data = Uint8Array.of(...CHOICE, ticks & 255, ticks >> 8, def, any ? 1 : 0, keys.length, ...[...keys].map((c) => c.charCodeAt(0)));
    return this.start(data, { name: 'CHOICE', path: 'C:\\DOS\\CHOICE.COM', helper, then });
  }

  /* ------------------------------------------------------------ files */

  /** The names in a command's text, without its /switches. */
  names(a) { return a.replace(/\/[a-z-]+/gi, ' ').split(/[\s,;=]+/).filter(Boolean); }
  /** A folder's path for names in it ("GAMES\\"), or null. */
  folder(name) {
    const p = this.m.dos.resolve(name);
    return p.error || p.device || !p.drive.dirs.has(p.path) ? null : { ...p, at: p.path ? p.path + '\\' : '' };
  }
  /** All files of a folder, as a pattern ("C:" is the drive's current folder). */
  static allIn(dir) { return dir + (/[:\\/]$/.test(dir) ? '' : '\\') + '*.*'; }
  /** The name that a pattern such as *.BAK makes of `name`. */
  static rename(pattern, name) {
    const part = (p, n) => { let out = ''; for (let i = 0; i < p.length; i++) { if (p[i] === '*') return out + n.slice(i); out += p[i] === '?' ? n[i] ?? '' : p[i]; } return out; };
    const [pn, pe] = pattern.toUpperCase().split('.'), [n, e = ''] = name.split('.');
    const ext = part(pe ?? '', e);
    return part(pn, n) + (ext ? '.' + ext : '');
  }

  /** COPY a [b], COPY a+b c, with * and ?, /B, /A; other switches make no difference */
  do_copy(a) {
    const dos = this.m.dos, binary = /\/b\b/i.test(a), ascii = /\/a\b/i.test(a);
    const [first, ...rest] = this.names(a.replace(/\s*\+\s*/g, '+'));
    if (!first) { this.print('Required parameter missing\r\n'); return; }
    if (rest.length > 1) { this.print('Too many parameters\r\n'); return; }
    const done = (n) => this.print(`${String(n).padStart(9)} file(s) copied\r\n`);
    const groups = first.split('+').filter(Boolean), joined = groups.length > 1;
    if (groups.some((g) => dos.resolve(g).device === 'CON')) { this.print('COPY CON is not supported\r\n'); return; }
    const files = groups.flatMap((g) => {
      const dir = this.folder(g);
      return dir ? dos.globFiles(Batch.allIn(g)) : dos.resolve(g).device ? [{ name: g.toUpperCase(), device: true }] : dos.globFiles(g);
    });
    if (!files.length) { this.print(`File not found - ${groups[0].toUpperCase()}\r\n`); done(0); return; }
    const read = (f) => (f.device ? new Uint8Array(0) : dos.readFile(f.letter, f.path));
    const target = rest[0] ?? (joined ? groups[0] : '.'), dir = this.folder(target), t = dos.resolve(target);
    const base = target.slice(target.search(/[^\\/:]*$/)), into = dir ?? this.folder(target.slice(0, target.length - base.length) || '.');
    const put = (name, data, mtime) => {
      if (t.device) return true;
      const path = into && into.at + name, old = path && into.drive.files.get(path);
      if (!into || !isDosName(name) || into.drive.dirs.has(path) || (old && old.attr & 1)) { this.print(old ? 'Access denied\r\n' : 'File creation error\r\n'); return false; }
      into.drive.put(path, data, undefined, mtime); dos.changed(into.letter, path);
      return true;
    };
    if (joined || (files.length > 1 && !dir && !wild(base) && !t.device)) {
      // several files into one: text files up to their ^Z, and one at the end (unless /B)
      const parts = files.map(read).map((d) => { const z = binary ? -1 : d.indexOf(26); return z < 0 ? d : d.subarray(0, z); });
      const data = new Uint8Array(parts.reduce((n, d) => n + d.length, binary ? 0 : 1));
      let at = 0;
      for (const d of parts) { data.set(d, at); at += d.length; }
      if (!binary) data[at] = 26;
      done(put(dir ? files[0].name : base.toUpperCase(), data) ? 1 : 0);
      return;
    }
    let n = 0;
    for (const f of files) {
      if (wild(first) || files.length > 1) this.print(f.name + '\r\n');
      const name = dir ? f.name : wild(base) ? Batch.rename(base, f.name) : base.toUpperCase();
      if (!t.device && into && !f.device && into.drive === f.drive && into.at + name === f.path) { this.print('File cannot be copied onto itself\r\n'); break; }
      let data = read(f);
      if (ascii) { const z = data.indexOf(26); if (z >= 0) data = data.subarray(0, z); }
      if (!put(name, data, f.device ? undefined : f.drive.files.get(f.path).mtime)) break;
      n++;
    }
    done(n);
  }
  do_del(a) {
    const [name, ...more] = this.names(a), sw = /\/([a-z]+)/i.exec(a);
    if (sw) { this.print(`Invalid switch - /${sw[1].toUpperCase()}\r\n`); return false; }
    if (!name) { this.print('Required parameter missing\r\n'); return false; }
    if (more.length) { this.print('Too many parameters\r\n'); return false; }
    const dir = this.folder(name), all = dir ? Batch.allIn(name) : name;
    // everything in a folder: DOS asks
    if (/(^|[\\:])\*\.\*$/.test(all)) {
      this.print('All files in directory will be deleted!\r\nAre you sure (Y/N)?');
      return this.ask('YN', { helper: 'del', then: all });
    }
    this.delete(all);
    return false;
  }
  do_erase(a) { return this.do_del(a); }
  delete(pattern) {
    const files = this.m.dos.globFiles(pattern);
    if (!files.length) this.print('File not found\r\n');
    for (const f of files) {
      if (f.drive.files.get(f.path).attr & 1) this.print(`${f.name}\r\nAccess denied\r\n`);
      else this.m.dos.remove(f.letter, f.path);
    }
  }
  do_ren(a) {
    const dos = this.m.dos, [from, to, more] = this.names(a);
    if (!to || more) { this.print(more ? 'Too many parameters\r\n' : 'Required parameter missing\r\n'); return; }
    if (/[\\/:]/.test(to)) { this.print('Invalid filename or file not found\r\n'); return; }
    const files = dos.globFiles(from);
    if (!files.length) this.print('Duplicate file name or file not found\r\n');
    for (const f of files) {
      const name = Batch.rename(to, f.name), path = f.path.slice(0, f.path.length - f.name.length) + name;
      if (!isDosName(name) || f.drive.exists(path)) { this.print('Duplicate file name or file not found\r\n'); return; }
      f.drive.move(f.path, path);
      dos.changed(f.letter, f.path); dos.changed(f.letter, path);
    }
  }
  do_rename(a) { this.do_ren(a); }
  do_md(a) {
    const [name] = this.names(a), p = name ? this.m.dos.resolve(name) : null;
    if (!p) this.print('Required parameter missing\r\n');
    else if (p.error || p.device || !this.m.dos.mkdir(p.letter, p.path)) this.print('Unable to create directory\r\n');
  }
  do_mkdir(a) { this.do_md(a); }
  do_rd(a) {
    const [name] = this.names(a), dir = name ? this.folder(name) : null, dos = this.m.dos;
    if (!name) this.print('Required parameter missing\r\n');
    else if (!dir || !dir.path || !dir.drive.empty(dir.path)) this.print('Invalid path, not directory,\r\nor directory not empty\r\n');
    else if ((dos.cwd[dir.letter] + '\\').startsWith(dir.at)) this.print('Attempt to remove current directory - ' + name.toUpperCase() + '\r\n');
    else dos.remove(dir.letter, dir.path);
  }
  do_rmdir(a) { this.do_rd(a); }
}
