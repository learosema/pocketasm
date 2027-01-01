// describe.js: what a disassembled program does, as comments in its source.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { disassembleToSource } from '../js/disasm-source.js';
import { textFrom } from '../js/describe.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { EXAMPLES } from '../js/examples.js';
import { ok } from './helpers.mjs';

/** The source made from a program (NASM source of a .COM, or FASM source of an .EXE); it assembles to the same bytes. */
const made = (src, syntax = 'nasm') => {
  const bytes = Uint8Array.from(ok(syntax === 'nasm' ? 'org 100h\n' + src : src, { syntax }).bytes);
  const out = disassembleToSource(bytes, { org: syntax === 'nasm' ? 0x100 : 0 });
  assert.ok(out.ok);
  assert.deepEqual([...assemble(out.text, { syntax: 'nasm' }).bytes], [...bytes], out.text);
  return { ...out, bytes };
};
const comments = (text, re) => text.split('\n').filter((l) => re.test(l)).map((l) => (/; (.*)$/.exec(l) ?? [])[1] ?? null);

describe('describing code: interrupts and ports', () => {
  it('DOS, BIOS, mouse, EMS and XMS functions, with their parameters where they are known', () => {
    const { text } = made(`mov ax, 13h
 int 10h
 mov ax, 4F02h
 mov bx, 4101h
 int 10h
 mov ax, 3509h
 int 21h
 mov ax, 3D00h
 mov dx, name
 int 21h
 mov ah, 9
 mov dx, hello
 int 21h
 mov bx, 1
 mov ah, 40h
 int 21h
 mov bx, [100h]
 mov ah, 40h
 int 21h
 mov ax, 3
 int 33h
 mov ah, 43h
 int 67h
 mov ax, 4310h
 int 2Fh
 mov ax, 4C02h
 int 21h
name db 'LEVEL1.DAT', 0
hello db 13, 10, 'Hello', 13, 10, '$'`);
    assert.deepEqual(comments(text, /^ +int /), ['BIOS video: set the video mode 13h (320x200, 256 colours)', 'BIOS video: VESA: set the video mode 101h',
      'DOS: get an interrupt vector 09h (keyboard)', 'DOS: open a file to read: "LEVEL1.DAT"', 'DOS: write a text: "Hello..."', 'DOS: write to the screen (standard output)',
      'DOS: write to a file', 'mouse: get the position and buttons', 'EMS: allocate pages', "XMS: get the driver's address", 'DOS: end the program, exit code 2']);
  });

  it('ports, through DX and as a number; the register behind an index port; video memory', () => {
    const { text } = made(`mov dx, 3C8h
 mov al, 0
 out dx, al
 inc dx
 out dx, al
 mov dx, 3C4h
 mov ax, 0F02h
 out dx, ax
 in al, 60h
 out 43h, al
 mov dx, 1234h
 out dx, al
 mov ax, 0A000h
 mov es, ax
 ret`);
    assert.deepEqual(comments(text, /^ +(in|out|mov +es,) /), ['VGA: palette index', 'VGA: palette data', 'VGA: sequencer: map mask (planes to write) = 0Fh', 'keyboard: scan code', 'timer: mode', null, 'ES = graphics memory']);
  });

  it('only where the value is known: kept through a loop, lost where paths disagree, after a call and an unknown change', () => {
    const { text } = made(` mov dx, 3DAh
wait1: in al, dx
 test al, 8
 jz wait1
 mov ah, 2
 cmp byte [80h], 0
 je same
 mov ah, 9
same: int 21h
 mov ah, 2
 call sub1
 int 21h
 mov ah, 2
 add ah, [80h]
 int 21h
 ret
sub1: ret`);
    assert.deepEqual(comments(text, /^ +in /), ['VGA: status (retrace); probably waits for the vertical retrace']);
    assert.deepEqual(comments(text, /^ +int /), [null, null, null]);
  });

  it('a .COM and an .EXE start with AX = 0; a segment the loader fixes up is no number', () => {
    assert.deepEqual(comments(made('mov al, 13h\n int 10h\n ret').text, /^ +int /), ['BIOS video: set the video mode 13h (320x200, 256 colours)']);
    // (the segment with the name is at paragraph 40h, which as a number would be the BIOS data)
    const { text } = made(`format MZ\nentry main:start\nstack 100h\nsegment main\nstart: mov ax, d0\n mov ds, ax\n mov dx, name\n mov ax, 3D02h\n int 21h\n mov ax, 4C00h\n int 21h\n db 1000 dup 1\nsegment d0\nname db 'A.B', 0`, 'fasm');
    assert.match(text, /mov +ax, seg_0040/);
    assert.deepEqual(comments(text, /^ +mov +ds, ax/), [null]);
    assert.deepEqual(comments(text, /^ +int /), ['DOS: open a file to read and write: "A.B"', 'DOS: end the program, exit code 0']);
  });
});

describe('describing code: routines', () => {
  it('what a routine does itself, through others, and how many places call it', () => {
    const { text } = made(` call load
 call load
 call pal
 ret
load: mov ax, 3D00h
 int 21h
 call close
 ret
close: mov ah, 3Eh
 int 21h
 ret
pal: mov dx, 3C8h
 out dx, al
 ret
`);
    const before = (label) => text.split('\n')[text.split('\n').findIndex((l) => l.startsWith(label)) - 1];
    assert.equal(before('loc_0100:'), '; Through routines it calls: DOS: open a file, close a file. VGA: palette index');
    assert.equal(before('loc_010a:'), '; DOS: open a file. Through routines it calls: DOS: close a file. Called from 2 places');
    assert.equal(before('loc_0113:'), '; DOS: close a file. Called from 1 place');
    assert.equal(before('loc_0118:'), '; VGA: palette index. Called from 1 place');
  });

  it('long lists are cut; routines that call each other are no problem', () => {
    const { text } = made(` call a1\n ret\na1: ${[0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x41].map((f) => ` mov ah, ${f}\n int 21h\n`).join('')} call b1\n ret\nb1: call a1\n ret`);
    assert.match(text, /^; DOS: create a directory, remove a directory, change the directory, create a file, open a file, close a file, \.\.\./m);
  });
});

describe('describing code: the values', () => {
  const R = ['al', 'ah', 'bl', 'bh', 'cl', 'ch', 'dl', 'dh'];
  /** Runs a .COM step by step and compares every register value describe.js claims with the machine's. */
  const compare = (bytes, states, steps, note) => {
    const m = new Machine();
    m.load(bytes, 0x100);
    const cs = m.cpu.s[1];
    let claims = 0;
    for (let i = 0; i < steps && !m.exited; i++) {
      const st = m.cpu.s[1] === cs ? states.get(m.cpu.ip) : null;
      if (st) for (let k = 0; k < 10; k++) {
        if (st[k] === null) continue;
        claims++;
        const v = k === 8 ? m.cpu.s[3] : k === 9 ? m.cpu.s[0] : (m.cpu.r[[0, 3, 1, 2][k >> 1]] >>> ((k & 1) * 8)) & 0xff;
        if (v !== st[k]) assert.fail(`${R[k] ?? (k === 8 ? 'ds' : 'es')} at ${m.cpu.ip.toString(16)}: claimed ${st[k]}, is ${v}\n${note}`);
      }
      m.stepOne();
    }
    return claims;
  };

  it('are what the machine really has (random programs)', () => {
    let seed = 7, claims = 0;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const pick = (a) => a[rnd(a.length)], r16 = () => pick(['ax', 'bx', 'cx', 'dx']), r8 = () => pick(R);
    for (let round = 0; round < 100; round++) {
      let labels = 0;
      const body = (k, depth) => {
        const o = [];
        for (let i = 0; i < 9; i++) switch (rnd(12)) {
          case 0: case 1: o.push(`mov ${r16()}, ${rnd(65536)}`); break;
          case 2: o.push(`mov ${r8()}, ${rnd(256)}`); break;
          case 3: o.push(`mov ${r16()}, ${r16()}`, `mov ${r8()}, ${r8()}`); break;
          case 4: o.push(`${pick(['inc', 'dec', 'not', 'neg'])} ${pick([r16, r8])()}`); break;
          case 5: { const r = r16(); o.push(`${pick(['xor', 'sub', 'add', 'and'])} ${r}, ${pick([r, r16()])}`); break; }
          case 6: o.push(`xchg ${pick([`${r16()}, ${r16()}`, `${r8()}, ${r8()}`])}`); break;
          case 7: if (depth < 2) { const l = `l${labels++}`; o.push(`test byte [flags], ${1 << rnd(8)}`, `${pick(['jz', 'jnz'])} ${l}`, ...body(k, depth + 1), `${l}:`); } break;
          case 8: if (k < 3) o.push(`call r${k + 1 + rnd(3 - k)}`); break;
          case 9: { const r = r16(); o.push(`push ${r16()}`, `pop ${r}`); break; }
          case 10: o.push(pick(['cbw', 'cwd', 'lodsb', 'mul bl', 'mov ah, 30h\nint 21h', 'cld\nmov cx, 3\nrep lodsb', 'mov eax, 12345678h', 'lea bx, [si+3]', 'mov es, ax'])); break;
          case 11: if (depth < 2) { const l = `l${labels++}`; o.push('inc byte [flags]', 'push cx', 'mov cx, 2', `${l}:`, 'push cx', ...body(k, 2).filter((x) => !/call/.test(x)), 'pop cx', `loop ${l}`, 'pop cx'); } break;
        }
        return o;
      };
      const src = [...body(0, 0), 'mov ax, 4C00h', 'int 21h', ...[1, 2, 3].flatMap((k) => [`r${k}:`, ...body(k, 0), 'ret']), `flags db ${rnd(256)}`].join('\n');
      const { bytes, states } = made(src);
      claims += compare(bytes, states, 1500, src);
    }
    assert.ok(claims > 15000, `${claims} claims`);
  });

  it('are what the machine really has (the example programs)', () => {
    let programs = 0;
    for (const e of EXAMPLES) {
      if (e.id === 'qb-fill') continue; // (a routine for QuickBASIC: it returns to a caller that isn't there)
      const r = assemble(e.code ?? e.source ?? e.src ?? '', { syntax: 'nasm' });
      if (!r.ok || r.bytes.length < 5 || r.bytes[0] === 0x4d) continue;
      const bytes = Uint8Array.from(r.bytes);
      compare(bytes, disassembleToSource(bytes, { org: 0x100 }).states, 20000, e.id);
      programs++;
    }
    assert.ok(programs > 8, `${programs} programs`);
  });
});

it('the text at an address: up to its end or the end of the line, 40 characters at most, nothing that is no text', () => {
  const from = (s, end) => textFrom((i) => (i < s.length ? s.charCodeAt(i) : undefined), end);
  assert.equal(from('A.TXT\0rest', 0), 'A.TXT');
  assert.equal(from('\r\nOne\r\nTwo$', 0x24), 'One...');
  assert.equal(from('x'.repeat(60) + '$', 0x24), 'x'.repeat(40) + '...');
  for (const s of ['\0', '\x01ab\0', 'no end']) assert.equal(from(s, 0), null);
});

describe('describing code: patterns, marked as guesses', () => {
  const guesses = (src) => comments(made(src).text, /probably|Probably/);
  it('waiting for the retrace, setting the palette, copying and clearing the screen, the timer', () => {
    const found = guesses(`call show
 mov al, 36h
 out 43h, al
 mov al, 0
 out 40h, al
 out 40h, al
 ret
show:
 mov ax, 0A000h
 mov es, ax
 mov dx, 3DAh
wait1:
 in al, dx
 test al, 8
 jz wait1
 xor ax, ax
 mov cx, 32000
 rep stosw
 mov si, 200h
 mov cx, 32000
 rep movsw
 mov dx, 3C9h
 mov cx, 768
pal:
 lodsb
 out dx, al
 loop pal
 ret`).join('\n');
    for (const what of ['waits for the vertical retrace', 'clears the screen', 'copies a block to the screen', 'sets the palette', 'changes how often the timer ticks']) assert.match(found, new RegExp(`probably ${what}`));
    assert.match(found, /Probably: waits for the vertical retrace, clears the screen, copies a block to the screen, \.\.\./);
    assert.equal(found.match(/probably changes how often/g).length, 1);
  });
  it('none where the pattern is not complete', () => {
    assert.deepEqual(guesses(`mov dx, 3DAh
 in al, dx
 test al, 8
 mov dx, 3C9h
 out dx, al
 mov cx, 10
 rep movsw
 rep stosb
 ret`), []);
  });
});
