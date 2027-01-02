// What a command interpreter such as FreeDOS's COMMAND.COM needs from DOS: redirecting the standard handles (> < and
// pipes), the allocation strategy (INT 21h/58h), canonical names (60h) and the switch character (37h).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { ok } from './helpers.mjs';

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Runs the DOS program `src` to its end: { m, out: what it printed, file(name): a file's text }. */
function run(src, files = {}) {
  const m = new Machine(), c = m.dos.drives.C;
  for (const [n, data] of Object.entries(files)) c.put(n, enc(data));
  m.load(ok(`org 100h\n${src}`).bytes, 0x100, {});
  let r = 'ok';
  for (let i = 0; i < 100 && r === 'ok'; i++) r = m.run(1e5);
  assert.equal(r, 'exit', m.output);
  const file = (n) => { const f = c.get(n); return f && String.fromCharCode(...f.data.subarray(0, f.size)); };
  return { m, out: m.output.replace(/\r/g, ''), file };
}

/** Opens `name` (3Ch: creates it, 3Dh: reads it) as handle `std`, keeping the old handle in BX = [old]. */
const redirect = (std, fn) => `
  mov ah, 45h
  mov bx, ${std}
  int 21h
  mov [old], ax
  mov ah, ${fn}
  xor cx, cx
  mov al, 0
  mov dx, name
  int 21h
  mov bx, ax
  mov cx, ${std}
  mov ah, 46h
  int 21h
  mov ah, 3Eh
  int 21h`;
const restore = (std) => `
  mov bx, [old]
  mov cx, ${std}
  mov ah, 46h
  int 21h`;
const DATA = "old dw 0\nname db 'F.TXT', 0\n";
const EXIT = 'mov ax, 4C00h\nint 21h\n';

describe('redirected standard output', () => {
  it('takes what 02h, 06h and 09h write, until handle 1 is the console again', () => {
    const r = run(`${redirect(1, '3Ch')}
      mov ah, 2
      mov dl, 'a'
      int 21h
      mov ah, 6
      mov dl, 'b'
      int 21h
      mov ah, 9
      mov dx, text
      int 21h
      ${restore(1)}
      mov ah, 9
      mov dx, text
      int 21h
      ${EXIT}
      text db 'cd$'\n${DATA}`);
    assert.equal(r.file('F.TXT'), 'abcd');
    assert.match(r.out, /^cd/);
    assert.doesNotMatch(r.out, /ab/);
  });
  it('also when handle 1 is closed and a file opened in its place', () => {
    const r = run(`mov ah, 3Eh
      mov bx, 1
      int 21h
      mov ah, 3Ch
      xor cx, cx
      mov dx, name
      int 21h
      mov ah, 2
      mov dl, 'x'
      int 21h
      ${EXIT}\n${DATA}`);
    assert.equal(r.file('F.TXT'), 'x');
  });
});

describe('redirected standard input', () => {
  /** Copies standard input to the output with 08h until the end (1Ah). */
  const copy = `more: mov ah, 8
    int 21h
    cmp al, 1Ah
    je done
    mov dl, al
    mov ah, 2
    int 21h
    jmp more
    done:`;
  it('is what 08h reads, with 1Ah at the end', () => {
    assert.equal(run(`${redirect(0, '3Dh')}\n${copy}\n${EXIT}\n${DATA}`, { 'F.TXT': 'hello' }).out.split('\n')[0], 'hello');
  });
  it('is what 0Ah reads, line by line, and 0Bh says whether there is more', () => {
    const r = run(`${redirect(0, '3Dh')}
      call line
      call line
      mov ah, 0Bh
      int 21h
      add al, '1'
      mov dl, al
      mov ah, 2
      int 21h
      ${EXIT}
      line: mov ah, 0Ah
      mov dx, buf
      int 21h
      mov bl, [buf + 1]
      xor bh, bh
      mov byte [bx + buf + 2], '$'
      mov ah, 9
      mov dx, buf + 2
      int 21h
      mov ah, 2
      mov dl, '|'
      int 21h
      ret
      buf db 20, 0\n times 21 db 0\n${DATA}`, { 'F.TXT': 'one\r\ntwo\r\n' });
    assert.match(r.out, /^one\|two\|/);
  });
  it('the keyboard again once handle 0 is restored', () => {
    const r = run(`${redirect(0, '3Dh')}
      ${restore(0)}
      mov ah, 0Bh
      int 21h
      add al, '1'
      mov dl, al
      mov ah, 2
      int 21h
      ${EXIT}\n${DATA}`, { 'F.TXT': 'x' });
    assert.match(r.out, /^1/); // no key pressed
  });
});

describe('INT 21h/58h: allocation strategy', () => {
  /** Allocates 10h paragraphs with strategy BX and prints H (above 8000h) or L. */
  const where = (strategy) => `mov ax, 5801h
    mov bx, ${strategy}
    int 21h
    mov ah, 48h
    mov bx, 10h
    int 21h
    mov dl, 'L'
    cmp ax, 8000h
    jb show${strategy}
    mov dl, 'H'
    show${strategy}: mov ah, 2
    int 21h`;
  const shrink = 'mov sp, 200h\nmov ah, 4Ah\nmov bx, 20h\nint 21h';
  it('last fit takes the end of memory, first fit the start', () => {
    assert.match(run(`${shrink}\n${where(2)}\n${where(0)}\n${EXIT}`).out, /^HL/);
  });
  it('reads back, and answers about upper memory like a DOS without any', () => {
    const r = run(`mov ax, 5801h
      mov bx, 82h
      int 21h
      stc
      mov ax, 5800h
      int 21h
      jc bad
      cmp ax, 82h
      jne bad
      mov ax, 5802h
      int 21h
      jc bad
      or al, al
      jnz bad
      mov ax, 5803h
      mov bx, 1
      int 21h
      jnc bad
      mov dl, 'y'
      jmp show
      bad: mov dl, 'n'
      show: mov ah, 2
      int 21h
      ${EXIT}`);
    assert.match(r.out, /^y/);
  });
});

describe('INT 21h/60h and 37h', () => {
  const truename = (path) => run(`mov ah, 60h
    mov si, src
    mov di, dst
    int 21h
    jc bad
    mov si, dst
    next: lodsb
    or al, al
    jz done
    mov dl, al
    mov ah, 2
    int 21h
    jmp next
    bad: mov dl, '!'
    mov ah, 2
    int 21h
    done: ${EXIT}
    src db '${path}', 0\n dst: times 128 db 0`).out.split('\n')[0];
  it('gives the full name, also of a file that is not there', () => {
    assert.equal(truename('new.txt'), 'C:\\NEW.TXT');
    assert.equal(truename('.\\a\\..\\b.c'), 'C:\\B.C');
    assert.equal(truename('c:/x'), 'C:\\X');
  });
  it('turns * into ?s', () => {
    assert.equal(truename('*.txt'), 'C:\\????????.TXT');
    assert.equal(truename('ab*.*'), 'C:\\AB??????.???');
  });
  it('fails for a directory that is not there in a pattern', () => {
    assert.equal(truename('nodir\\x\\..\\..\\..\\*.*'), '!');
  });
  it('the switch character is /', () => {
    assert.match(run(`mov ax, 3700h\nint 21h\nmov ah, 2\nint 21h\n${EXIT}`).out, /^\//);
  });
});
