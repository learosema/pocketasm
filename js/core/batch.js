// batch.js - runs DOS batch files (.bat) as COMMAND.COM does: the lines in order, each program until it ends.
//
// The machine calls next() when no program runs: it works through the lines until one starts a program ('started'),
// until the batch file ends ('done'), or for a while ('more': an endless loop of lines must not block the emulator).
// Variables live here; every program gets a copy in its environment block. A line can also name a source file
// (DRIVERS\TSR.ASM): the app assembles those before the start and passes them as `sources`.
//
// The state is plain data (save(), restore()), so a saved state can continue in the middle of a batch file.

const MAX_LINES = 1000;   // lines per next()
const MAX_CALLS = 32;     // nested call
const ENV_BYTES = 380;    // of a program's 512-byte environment block (the rest: the program's path)
const LATER = new Set(['pause', 'choice', 'copy', 'del', 'erase', 'ren', 'rename', 'md', 'mkdir', 'rd', 'rmdir']);
const COMMANDS = new Set(['echo', 'rem', 'cls', 'type', 'set', 'path', 'prompt', 'if', 'goto', 'for', 'call', 'shift', 'cd', 'chdir', 'exit',
  'lh', 'loadhigh', ...LATER]);
const SOURCE = /\.(asm|s|nasm|fasm)$/i;
const text = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s; };
const wild = (s) => /[*?]/.test(s);

export class Batch {
  /**
   * m: the Machine. path: the batch file ('C:\\START.BAT'), args: its command line.
   * sources: [{ path (as DOS sees the file), key (the app's name for it), bytes, exe, error }].
   */
  constructor(m, { path, args = '', sources = [] }) {
    this.m = m;
    this.s = { frames: [], echo: true, env: [], level: 0, programs: [], program: null, reason: '', sources };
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
  static restore(m, s) { const b = Object.create(Batch.prototype); b.m = m; b.s = structuredClone(s); return b; }

  get running() { return !!this.s.program; }
  get done() { return !this.s.program && !this.s.frames.length; }
  /** For the UI: the line that runs, the program, and where programs made from source are ([{ key, base }]). */
  get info() {
    const f = this.s.frames.at(-1);
    return { file: f?.file ?? '', line: f?.line ?? 0, program: this.s.program?.name ?? '', done: this.done,
      programs: this.s.programs.filter((p) => p.key).map(({ key, base }) => ({ key, base })) };
  }

  /* ------------------------------------------------------------ lines */

  enter(file, name, args) {
    const lines = text(file.data).split('\x1a')[0].split(/\r\n|\n|\r/);
    if (lines.at(-1) === '') lines.pop();
    this.s.frames.push({ file: file.path.slice(file.path.lastIndexOf('\\') + 1), lines, line: 0, params: [name, ...args.split(/[\s,;=]+/).filter(Boolean)], queue: [] });
  }

  /** Runs lines until a program starts: 'started', 'done', or 'more' (call again). */
  next() {
    for (let n = 0; n < MAX_LINES; n++) {
      const f = this.s.frames.at(-1);
      if (!f) return 'done';
      // (the rest of a FOR comes before the next line)
      if (f.queue.length) { if (this.command(f.queue.shift(), true)) return 'started'; continue; }
      if (f.line >= f.lines.length) { this.s.frames.pop(); continue; }
      const line = f.lines[f.line++];
      if (/^\s*:/.test(line)) continue; // a label
      if (this.command(this.expand(line, f), true)) return 'started';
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
    if (show && this.s.echo && !quiet) this.print(`\r\n${this.prompt()}${line}\r\n`);
    const { cmd, out } = this.redirect(line);
    if (cmd === null) return false;
    const m = /^([a-z]+)(?![a-z0-9_\-$~!#&@])(.*)$/is.exec(cmd), name = m?.[1].toLowerCase();
    // (ECHO.COM is a program, ECHO. a command; so is CD..)
    if (m && COMMANDS.has(name) && !/^\.(com|exe|bat)\b/i.test(m[2])) {
      if (!out) return !!this[`do_${LATER.has(name) ? 'later' : name}`](m[2], name);
      // a command's output into a file
      const print = this.print;
      let s = '';
      this.print = (t) => { s += t; };
      try { return !!this[`do_${LATER.has(name) ? 'later' : name}`](m[2], name); } finally { this.print = print; this.write(out, s); }
    }
    if (/^[a-z]:\s*$/i.test(cmd)) { this.drive(cmd[0].toUpperCase()); return false; }
    return this.program(cmd);
  }

  /** Takes > file, >> file and < file off a command: { cmd, out: { name, append } }; cmd null: not possible. */
  redirect(line) {
    if (/^rem(\s|$)/i.test(line)) return { cmd: line };
    let out = null;
    const cmd = line.replace(/(>>?|<)\s*([^\s<>|]*)/g, (all, op, name) => { if (op !== '<') out = { name, append: op === '>>' }; return ''; });
    if (cmd.includes('|')) { this.print('Pipes ( | ) are not supported\r\n'); return { cmd: null }; }
    return { cmd, out };
  }
  write({ name, append }, s) {
    const p = this.m.dos.resolve(name || '?');
    if (p.device) { if (p.device !== 'NUL') this.print(s); return; }
    const old = append && !p.error ? this.m.dos.readFile(p.letter, p.path) : null;
    const data = Uint8Array.from((old ? text(old) : '') + s, (c) => c.charCodeAt(0));
    if (p.error || !this.m.dos.writeFile(p.letter, p.path, data)) this.print('File creation error\r\n');
  }

  /* ------------------------------------------------------------ output and variables */

  print(s) {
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
    if (!f) { this.print('Bad command or file name\r\n'); return false; }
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
    const m = this.m, e = m._exec(data);
    if (e) { this.print(e === 8 ? 'Program too big to fit in memory\r\n' : `Error in EXE file\r\n`); return false; }
    const psp = m.x.pa_get_psp();
    this.environment(psp);
    m.setProgramPath(src ? path.replace(SOURCE, src.exe ? '.EXE' : '.COM') : path, psp);
    m.setCommandLine(rest, psp);
    m.dos.nextProgram(psp);
    this.s.program = { name: f.path.slice(f.path.lastIndexOf('\\') + 1), psp };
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
    this.s.level = code;
    if (!resident) this.s.programs = this.s.programs.filter((p) => p.psp !== this.s.program.psp);
    this.s.program = null;
  }
  /** The batch file can't go on: it ends, and `reason` says why. */
  stop(reason) {
    this.print(reason + '\r\n');
    this.s.reason = reason; this.s.frames = [];
    return false;
  }

  /* ------------------------------------------------------------ commands: (the text after the name) */

  do_later(_, name) { this.print(`${name.toUpperCase()} is not supported yet\r\n`); }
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
    return m && COMMANDS.has(m[1].toLowerCase()) ? this.command(a) : this.program(a, true);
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
}
