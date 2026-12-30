// DOS memory and processes: the memory blocks (INT 21h 48h/49h/4Ah, 52h), EXEC (4Bh) and the return code (4Dh),
// TSRs (31h, INT 27h) and the autoexec programs that run before the program.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../js/core/machine.js';
import { assemble } from '../js/asm.js';
import { parseSegment } from '../js/x86.js';
import { ok } from './helpers.mjs';

const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const asm = (src, opts) => ok(src, opts);

/** Loads `src` (a .COM) with `files` on drive C: and autoexec programs, runs it until it ends. */
function run(src, { files = {}, autoexec = [], budget = 5_000_000 } = {}) {
  const r = asm(src);
  const m = new Machine();
  for (const [name, data] of Object.entries(files)) m.dos.drives.C.put(name, data);
  m.load(r.bytes, r.org, { autoexec });
  const res = m.run(budget);
  const at = (name) => (m.loadSeg << 4) + r.symbols.get(name).v;
  const word = (name) => m.mem[at(name)] | (m.mem[at(name) + 1] << 8);
  return { m, r, res, word, byte: (name) => m.mem[at(name)] };
}

/** The memory blocks from the first MCB (52h's list of lists): [{ seg, sig, owner, size }]. */
function blocks(m) {
  const w = (a) => m.mem[a] | (m.mem[a + 1] << 8);
  let seg = 0x0162;
  const out = [];
  for (let n = 0; n < 100; n++) {
    const a = seg << 4, sig = String.fromCharCode(m.mem[a]);
    out.push({ seg, sig, owner: w(a + 1), size: w(a + 3) });
    if (sig !== 'M') break;
    seg += w(a + 3) + 1;
  }
  return out;
}

const CHILD = asm(`org 100h
  mov ah, 9
  mov dx, msg
  int 21h
  mov ah, 40h            ; the command line from the PSP
  mov bx, 1
  xor ch, ch
  mov cl, [80h]
  mov dx, 81h
  int 21h
  mov ax, 4C07h
  int 21h
msg db 'child:$'`).bytes;

// a TSR: INT 60h returns AX = 1234h; keeps only the code up to resident_end
const TSR = asm(`org 100h
  mov ax, 2560h
  mov dx, handler
  int 21h
  mov ah, 9
  mov dx, msg
  int 21h
  mov dx, (resident_end + 15) / 16
  mov ax, 3100h
  int 21h
handler:
  mov ax, 1234h
  iret
resident_end:
msg db 'TSR loaded. $'`).bytes;

describe('DOS memory blocks', () => {
  it('4Ah: shrinking twice, then growing again joins the free blocks (Borland C\'s heap, MadTV)', () => {
    // a shrink leaves a free block right before the last one ('Z'); the next resize joins them first, which used to
    // end the walk past the end of memory: "MCB chain destroyed" (error 7), so the game's malloc returned NULL
    const { m, res, word, byte } = run(`org 100h
  push cs
  pop es
  mov ah, 4Ah
  mov bx, 1000h
  int 21h
  adc byte [fails], 0
  mov ah, 4Ah
  mov bx, 1100h           ; grow
  int 21h
  adc byte [fails], 0
  mov ah, 4Ah
  mov bx, 10C0h           ; shrink: a free block after it, then the rest ('Z')
  int 21h
  adc byte [fails], 0
  mov ah, 4Ah
  mov bx, 1080h           ; shrink again
  int 21h
  adc byte [fails], 0
  mov ah, 4Ah
  mov bx, 1100h           ; grow: joins the free blocks first
  int 21h
  adc byte [fails], 0
  mov ah, 48h             ; the largest free block: everything after the program's block
  mov bx, 0FFFFh
  int 21h
  mov [big], bx
  ret
big dw 0
fails db 0`);
    assert.equal(res, 'exit');
    assert.equal(byte('fails'), 0, 'every 4Ah call succeeds');
    assert.equal(word('big'), 0x9fff - (m.loadSeg + 0x1100) - 1, 'one free block up to the top of conventional memory');
  });

  it('a .COM program owns all memory: 48h fails until it shrinks with 4Ah, then allocates, frees', () => {
    const { res, word, byte } = run(`org 100h
  mov ah, 48h
  mov bx, 100h
  int 21h
  mov [err1], ax
  mov [big1], bx
  setc [cf1]
  push cs
  pop es
  mov ah, 4Ah
  mov bx, 1000h
  int 21h
  setc [cf2]
  mov ah, 48h
  mov bx, 100h
  int 21h
  mov [seg1], ax
  mov ah, 48h
  mov bx, 0FFFFh
  int 21h
  mov [big2], bx
  mov es, [seg1]
  mov ah, 49h
  int 21h
  setc [cf3]
  mov ax, es              ; not the start of a block
  inc ax
  mov es, ax
  mov ah, 49h
  int 21h
  mov [err4], ax
  setc [cf4]
  mov ah, 4Ah             ; growing back (the block after it is free)
  push cs
  pop es
  mov bx, 2000h
  int 21h
  setc [cf5]
  ret
err1 dw 0
big1 dw 0
seg1 dw 0
big2 dw 0
err4 dw 0
cf1 db 0
cf2 db 0
cf3 db 0
cf4 db 0
cf5 db 0`);
    assert.equal(res, 'exit');
    assert.equal(byte('cf1'), 1);
    assert.equal(word('err1'), 8, 'not enough memory');
    assert.equal(word('big1'), 0, 'no free block');
    assert.equal(byte('cf2'), 0);
    assert.equal(word('seg1'), 0x11a3, 'right after the program\'s 64 KB (and its MCB)');
    assert.equal(word('big2'), 0x9fff - 0x11a3 - 0x100 - 1, 'the largest free block');
    assert.equal(byte('cf3'), 0, 'freed');
    assert.equal(byte('cf4'), 1, 'not a block');
    assert.equal(word('err4'), 9);
    assert.equal(byte('cf5'), 0);
  });

  it('starts with a chain up to 9FFFh; 52h points to the first block; the program is at 01A2h', () => {
    const { m, res, word } = run(`org 100h
  mov ah, 52h
  int 21h
  mov ax, [es:bx-2]
  mov [first], ax
  ret
first dw 0`);
    assert.equal(res, 'exit');
    assert.equal(word('first'), 0x0162);
    assert.equal(m.loadSeg, 0x01a2);
    const b = blocks(m);
    assert.equal(b.at(-1).sig, 'Z');
    assert.equal(b.at(-1).seg + b.at(-1).size + 1, 0x9fff);
  });
});

describe('the load segment (pasm.json run.segment)', () => {
  const start = (org, code, options) => { const r = assemble(`org ${org}\n${code}\n  jmp $`), m = new Machine(); m.load(r.bytes, r.org, options); return m; };

  it('a DOS program gets the PSP at 01A2h, or at the segment that was asked for, with the shell right before it', () => {
    for (const [segment, seg] of [[undefined, 0x01a2], [null, 0x01a2], [0x1000, 0x1000], [0xa0, 0xa0], [0x9000, 0x9000]]) {
      const m = start('100h', '  nop', { segment });
      assert.deepEqual([...m.cpu.s].slice(0, 4), [seg, seg, seg, seg]);
      assert.deepEqual([m.loadSeg, m.cpu.ip, m.cpu.r[2]], [seg, 0x100, seg], 'DX = CS');
      const mcb = (seg - 1) << 4;
      assert.equal(m.mem[mcb + 1] | (m.mem[mcb + 2] << 8), seg, 'its memory block');
    }
    assert.equal(start('100h', '  nop').loadSeg, 0x01a2, 'the next load is back at the default');
  });

  it('a DOS program can\'t be loaded over the BIOS data or above 9000h', () => {
    for (const segment of [0, 0x9f, 0x9001, 0xffff]) assert.throws(() => start('100h', '  nop', { segment }), /00A0h to 9000h/);
  });

  it('boot sectors and raw code: 0000:7C00 and 1000h, or another segment such as 07C0:0000', () => {
    const at = (m) => [m.cpu.s[1], m.cpu.ip, m.loadBase];
    assert.deepEqual(at(start('7C00h', '  nop')), [0, 0x7c00, 0x7c00]);
    assert.deepEqual(at(start('0', '  nop')), [0x1000, 0, 0x10000]);
    const m = start('0', '  mov al, [x]\n  jmp $\nx db 42', { segment: 0x07c0 });
    assert.deepEqual(at(m), [0x07c0, 0, 0x7c00]);
    m.run(100);
    assert.equal(m.cpu.r[0] & 0xff, 42, 'DS is the segment, too');
  });

  it('reads segments as "1000h", "0x1000" or a number', () => {
    for (const v of ['1000h', '1000H', '0x1000', ' 1000h ', 4096]) assert.equal(parseSegment(v), 0x1000);
    for (const v of [undefined, null, '']) assert.equal(parseSegment(v), null);
    for (const v of ['1000', 'cs', '10000h', -1, 1.5, true]) assert.ok(Number.isNaN(parseSegment(v)), String(v));
  });
});

describe('EXEC', () => {
  const PARENT = `org 100h
  push cs
  pop es
  mov ah, 4Ah             ; make room
  mov bx, 1000h
  int 21h
  mov [params + 4], cs
  mov [sp_before], sp
  mov ax, 4B00h
  mov dx, fname
  mov bx, params
  int 21h
  setc [cf]
  mov [err], ax
  mov [sp_after], sp
  mov ah, 4Dh
  int 21h
  mov [code], ax
  mov ah, 51h
  int 21h
  mov [psp], bx
  mov ah, 9
  mov dx, back
  int 21h
  ret
fname db 'CHILD.COM', 0
params dw 0, tail, 0, 0, 0, 0, 0
tail db 4, ' a b', 13
back db '|back$'
sp_before dw 0
sp_after dw 0
code dw 0
err dw 0
psp dw 0
cf db 0`;

  it('runs a .COM program with a command line and returns; 4Dh gives its exit code', () => {
    const { m, res, word, byte } = run(PARENT, { files: { 'CHILD.COM': CHILD } });
    assert.equal(res, 'exit');
    assert.equal(m.output, 'child: a b|back');
    assert.equal(byte('cf'), 0);
    assert.equal(word('code'), 0x0007, 'AL = exit code, AH = 0: ended normally');
    assert.equal(word('sp_after'), word('sp_before'), 'the parent\'s stack is back');
    assert.equal(word('psp'), 0x01a2, 'the parent is the running program again');
    assert.equal(m.exitCode, 0, 'the parent\'s own exit');
    const b = blocks(m);
    assert.ok(!b.some((x) => x.owner !== 0 && x.owner > 0x01a2), 'the child\'s memory was freed');
  });

  it('runs an .exe program', () => {
    const exe = asm(`format MZ
entry main:start
segment main
start:  mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        mov ax, 4c03h
        int 21h
segment text
msg db 'exe$'`, { syntax: 'fasm' }).bytes;
    const { m, res, word } = run(PARENT.replace("'CHILD.COM'", "'CHILD.EXE'"), { files: { 'CHILD.EXE': exe } });
    assert.equal(res, 'exit');
    assert.equal(m.output, 'exe|back');
    assert.equal(word('code'), 3);
  });

  it('reports a missing file (AX = 2) and too little memory (AX = 8: the parent didn\'t shrink)', () => {
    const missing = run(PARENT, {});
    assert.equal(missing.byte('cf'), 1);
    assert.equal(missing.word('err'), 2);
    const full = run(PARENT.replace('mov bx, 1000h\n', 'mov bx, 9E40h\n'), { files: { 'CHILD.COM': CHILD } });
    assert.equal(full.byte('cf'), 1);
    assert.equal(full.word('err'), 8);
    assert.equal(full.m.output, '|back');
  });

  it('runs a TSR (INT 27h): it stays in memory, 4Dh says so (AH = 3), and its handler works afterwards', () => {
    const tsr27 = asm(`org 100h
  mov ax, 2560h
  mov dx, handler
  int 21h
  mov dx, resident_end
  int 27h
handler:
  mov ax, 1234h
  iret
resident_end:`).bytes;
    const { res, word } = run(PARENT.replace('  mov ah, 51h', '  int 60h\n  mov [v], ax\n  mov ah, 51h') + '\nv dw 0', { files: { 'CHILD.COM': tsr27 } });
    assert.equal(res, 'exit');
    assert.equal(word('code') >> 8, 3, 'stayed resident');
    assert.equal(word('v'), 0x1234);
  });

  it('loads an overlay (AL = 03h) at a segment', () => {
    const ovl = enc('OVERLAY!');
    const { res, m, byte, word } = run(`org 100h
  push cs
  pop es
  mov ah, 4Ah
  mov bx, 1000h
  int 21h
  mov ah, 48h
  mov bx, 10h
  int 21h
  mov [params], ax
  mov ax, 4B03h
  mov dx, fname
  mov bx, params
  int 21h
  setc [cf]
  ret
fname db 'DATA.OVL', 0
params dw 0, 0
cf db 0`, { files: { 'DATA.OVL': ovl } });
    assert.equal(res, 'exit');
    assert.equal(byte('cf'), 0);
    const seg = word('params');
    assert.equal(String.fromCharCode(...m.mem.slice(seg << 4, (seg << 4) + 8)), 'OVERLAY!');
  });
});

describe('autoexec (TSRs before the program)', () => {
  const MAIN = `org 100h
  int 60h
  mov [v], ax
  mov ah, 51h
  int 21h
  mov [psp], bx
  ret
v dw 0
psp dw 0`;

  it('runs a TSR first: it stays resident, its handler serves the program, which loads above it', () => {
    const { m, res, word } = run(MAIN, { autoexec: [{ bytes: TSR, path: 'C:\\TSR.COM' }] });
    assert.equal(res, 'exit');
    assert.equal(word('v'), 0x1234);
    assert.equal(m.output, 'TSR loaded. ');
    const b = blocks(m);
    const tsr = b.find((x) => x.owner === 0x01a2 && x.seg === 0x01a1);
    assert.ok(tsr, 'the TSR\'s block is still there');
    const keep = Math.ceil((TSR.length + 0x100) / 16);
    assert.ok(tsr.size < keep, `it kept only the resident part (${tsr.size} paragraphs)`);
    assert.ok(word('psp') > 0x01a2 + tsr.size, 'the program is above it');
    assert.equal(m.loadSeg, word('psp'), 'the debugger knows where the program is');
    const name = String.fromCharCode(...m.mem.slice((0x01a1 << 4) + 8, (0x01a1 << 4) + 11));
    assert.equal(name, 'TSR', 'the MCB has the TSR\'s name');
  });

  it('gives an autoexec program its command line', () => {
    const { m } = run('org 100h\n  ret', { autoexec: [{ bytes: CHILD, cmdline: '/A220', path: 'C:\\CHILD.COM' }] });
    assert.equal(m.output, 'child: /A220');
  });

  it('refuses an autoexec program that waits for a key or never ends', () => {
    const r = asm('org 100h\n  mov ah, 1\n  mov ah, 0\n  int 16h\n  ret');
    const m = new Machine();
    assert.throws(() => m.load(r.bytes, r.org, { autoexec: [{ bytes: r.bytes, path: 'C:\\WAIT.COM' }] }), /C:\\WAIT\.COM waits for a key/);
    const loop = asm('org 100h\n  jmp $').bytes;
    m.autoexecBudget = 2e6;
    assert.throws(() => m.load(r.bytes, r.org, { autoexec: [{ bytes: loop, path: 'C:\\LOOP.COM' }] }), /still running after 2 million/);
  });
});

describe('EXEC: each program its own handle table (round 7)', () => {
  // the parent opens DATA.TXT (inherited) and PRIV.TXT with bit 7 (private), starts CHILD.COM, which reads from
  // handle 5 (inherited: works) and closes it, tries handle 6 (private: not there); back in the parent, its handle 5
  // is still open (the child closed only its copy) and reads on from where the child left it (shared position)
  const PARENT = `org 100h
  mov ah, 4Ah
  mov bx, 1000h
  int 21h
  mov ax, 3D00h
  mov dx, data
  int 21h
  mov [h1], ax
  mov ax, 3D80h
  mov dx, priv
  int 21h
  mov [h2], ax
  mov [params + 4], cs
  mov ax, 4B00h
  mov dx, fname
  mov bx, params
  int 21h
  mov ah, 3Fh
  mov bx, [h1]
  mov cx, 1
  mov dx, buf
  int 21h
  setc [cf]
  mov ah, 2
  mov dl, [buf]
  int 21h
  ret
fname db 'CHILD.COM', 0
data db 'DATA.TXT', 0
priv db 'PRIV.TXT', 0
params dw 0, tail, 0, 0, 0, 0, 0
tail db 0, 13
h1 dw 0
h2 dw 0
buf db 0
cf db 0`;
  const CHILD2 = asm(`org 100h
  mov ah, 3Fh
  mov bx, 5
  mov cx, 2
  mov dx, buf
  int 21h
  mov ah, 40h
  mov bx, 1
  mov cx, 2
  mov dx, buf
  int 21h
  mov ah, 3Fh
  mov bx, 6
  mov cx, 1
  mov dx, buf
  int 21h
  mov dl, 'P'
  jnc .r
  mov dl, '-'
.r: mov ah, 2
  int 21h
  ret
buf db 0, 0`).bytes;

  it('a child gets the parent\'s files (not private ones); its files close when it ends, the parent\'s stay open', () => {
    const { m, res, word, byte } = run(PARENT, { files: { 'CHILD.COM': CHILD2, 'DATA.TXT': enc('ABC'), 'PRIV.TXT': enc('x') } });
    assert.equal(res, 'exit');
    assert.equal(word('h1'), 5);
    assert.equal(word('h2'), 6);
    assert.equal(m.output, 'AB-C', 'child read AB, had no handle 6; the parent read on: C');
    assert.equal(byte('cf'), 0);
    assert.equal(m.dos.handles[5].refs, 1, 'the child\'s copy was closed');
  });

  it('INT 21h/4B01h loads a program without running it: SS:SP and CS:IP in the parameter block, its PSP current', () => {
    const { m, res, word } = run(`org 100h
  mov ah, 4Ah
  mov bx, 1000h
  int 21h
  mov [params + 4], cs
  mov ax, 4B01h
  mov dx, fname
  mov bx, params
  int 21h
  cmp byte [ran], 0       ; the child ended: DOS continues here again
  jne .done
  setc [cf]
  mov ah, 51h
  int 21h
  mov [psp], bx
  mov byte [ran], 1
  ; jump into it like a debugger: its stack, then far to CS:IP; it ends with INT 20h and we come back after the 4B01h
  cli
  mov ss, [params + 10h]
  mov sp, [params + 0Eh]
  sti
  pop ax                  ; the initial AX on its stack
  mov ds, [psp]
  mov es, [cs:psp]
  jmp far [cs:params + 12h]
.done:
  mov ah, 51h
  int 21h
  mov [back], bx
  ret
fname db 'CHILD.COM', 0
params dw 0, tail, 0, 0, 0, 0, 0, 0, 0, 0, 0
tail db 0, 13
psp dw 0
back dw 0
ran db 0
cf db 0`, { files: { 'CHILD.COM': CHILD } });
    assert.equal(res, 'exit');
    assert.match(m.output, /^child:/, 'the loaded program ran once jumped to');
    assert.ok(word('psp') > 0x01a2, 'its PSP was the current one');
    assert.equal(word('back'), 0x01a2, 'after it ended, the parent is the current program again');
  });
});
