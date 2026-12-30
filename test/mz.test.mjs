// MZ (.exe) output: FASM's `format MZ` (differential against fasm 1.73.32, byte for byte) and NASM's -f obj syntax
// (`segment name`, `segment stack stack`, `..start:`, `seg label`) with the output format set from pasm.json.
// Set FASM=/path/to/fasm if fasm is not on the PATH.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { skipUnless, FASM } from './helpers.mjs';

const w = (b, o) => b[o] | (b[o + 1] << 8);
const header = (b) => ({
  lastPage: w(b, 2), pages: w(b, 4), relocs: w(b, 6), paras: w(b, 8), minalloc: w(b, 0x0a), maxalloc: w(b, 0x0c),
  ss: w(b, 0x0e), sp: w(b, 0x10), ip: w(b, 0x14), cs: w(b, 0x16), relocAt: w(b, 0x18),
});
const relocs = (b) => Array.from({ length: w(b, 6) }, (_, i) => [w(b, 0x1e + 4 * i), w(b, 0x1c + 4 * i)]); // [seg, off]

const FASM_PROGRAMS = {
  'hello, far call, stack size': `format MZ
entry main:start
stack 100h
segment main
start:  mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        call far main:sub1
        mov ax, 4c00h
        int 21h
sub1:   retf
segment text
msg db 'Hello$'
buf rb 20`,
  'stack seg:label, heap': `format MZ
entry cseg:start
stack stk:top
heap 10
segment cseg
start: mov ax, 1
 ret
segment stk
 rw 64
top:`,
  'no entry, no stack (defaults)': `format MZ
segment s1
start: mov ax, 1
 ret`,
  'code before the first segment': `format MZ
 mov ax, 4c00h
 int 21h
segment two
 dw two`,
  'segment values: mov, push, add, dw, dd, jmp far': `format MZ
entry s1:start
segment s1
start: mov ax, s2
 push s2
 push s1
 add ax, s2
 sub bx, s1
 mov word [bx], s2
 mov cx, s2+1
 jmp s2:far2
 rb 10
segment s2
far2: dw s1, s2, 5
 dd s1:start
 db 1
 rb 100`,
  'local labels and @@ in segments': `format MZ
segment a
main:
.loop: dec cx
 jnz .loop
@@: jmp @b
segment b
other:
.loop: jmp .loop
 dw a`,
  'relocations above 64 KB': `format MZ
segment s1
 db 40000 dup 1
segment s2
 db 40000 dup 2
segment s3
 db 3
 dw s1
segment s4
 db 30000 dup 4
 dw s2`,
  'file size a multiple of 512': `format MZ
segment s1
 db 480 dup 7`,
  'heap 0, reserved data in the middle is stored': `format MZ
heap 0
segment s1
 rb 30
 db 1
segment s2
 rw 10`,
};

describe('MZ output: the same bytes as fasm', { skip: skipUnless(FASM) }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'pocketasm-mz-'));
  for (const [name, src] of Object.entries(FASM_PROGRAMS)) {
    it(name, () => {
      const f = join(dir, 'a.asm'), o = join(dir, 'a.exe');
      writeFileSync(f, src + '\n');
      const r = spawnSync(FASM, [f, o]);
      assert.equal(r.status, 0, String(r.stdout) + r.stderr);
      const mine = assemble(src, { syntax: 'fasm' });
      assert.deepEqual(mine.errors, []);
      assert.equal(mine.format, 'mz');
      assert.deepEqual([...mine.bytes], [...readFileSync(o)]);
    });
  }
});

describe('MZ output', () => {
  it('FASM: the header fields', () => {
    const r = assemble(FASM_PROGRAMS['hello, far call, stack size'], { syntax: 'fasm' });
    assert.deepEqual(header(r.bytes), { lastPage: 86, pages: 1, relocs: 2, paras: 3, minalloc: 0x11, maxalloc: 0xffff, ss: 4, sp: 0x100, ip: 0, cs: 0, relocAt: 0x1c });
    assert.deepEqual(relocs(r.bytes), [[0, 1], [0, 0x0f]]);
    // statements know their segment and their place in the image (for the debugger)
    const call = r.stmts.find((s) => s.bytes[0] === 0x9a);
    assert.equal(call.addr, 0x0c);
    assert.equal(call.lin, 0x0c);
    const msg = r.stmts.find((s) => s.bytes[0] === 0x48);
    assert.deepEqual([msg.addr, msg.lin, msg.seg], [0, 0x20, 1]);
  });

  it('NASM: segments, ..start, seg, a stack segment (like nasm -f obj)', () => {
    const src = `segment code
..start:
        mov ax, data
        mov ds, ax
        mov ax, seg msg
        mov dx, msg
        mov ah, 9
        int 21h
.done:  mov ax, 4c00h
        int 21h

segment data
msg     db 'Hello$'

segment stack stack
        resb 256`;
    const r = assemble(src, { syntax: 'nasm', format: 'mz' });
    assert.deepEqual(r.errors, []);
    assert.equal(r.format, 'mz');
    const h = header(r.bytes);
    assert.deepEqual([h.cs, h.ip, h.ss, h.sp], [0, 0, 3, 256]); // code: 20 bytes -> data at 2, stack at 3
    assert.deepEqual(relocs(r.bytes), [[0, 1], [0, 6]]);
    const img = r.bytes.slice(h.paras * 16);
    assert.deepEqual([...img.slice(0, 9)], [0xb8, 0x02, 0x00, 0x8e, 0xd8, 0xb8, 0x02, 0x00, 0xba]);
    assert.equal(img.length, 0x26, 'the stack segment (reserved only) is not stored');
    assert.equal(h.minalloc, 3 + 16 - 3);
  });

  it('NASM and FASM give the same .exe for the same program', () => {
    const nasm = assemble(`segment main
..start: mov ax, text
 mov ds, ax
 call far main:sub1
 mov ax, 4c00h
 int 21h
sub1: retf
segment text
msg db 'Hi$'`, { syntax: 'nasm', format: 'mz' });
    const fasm = assemble(`format MZ
entry main:start
segment main
start: mov ax, text
 mov ds, ax
 call far main:sub1
 mov ax, 4c00h
 int 21h
sub1: retf
segment text
msg db 'Hi$'`, { syntax: 'fasm' });
    assert.deepEqual(nasm.errors, []);
    assert.deepEqual([...nasm.bytes], [...fasm.bytes]);
  });

  it('NASM: without the MZ format, segments are ignored as before (flat binary)', () => {
    const r = assemble('org 100h\nsegment code\n mov ax, 1\n ret', { syntax: 'nasm' });
    assert.deepEqual(r.errors, []);
    assert.equal(r.format, undefined);
    assert.deepEqual([...r.bytes], [0xb8, 1, 0, 0xc3]);
  });

  it('explains what is wrong', () => {
    const e = (src, opts) => assemble(src, opts).errors.map((x) => x.msg).join('; ');
    assert.match(e('mov ax, seg x\nx: ret', { syntax: 'nasm' }), /'seg' needs the MZ/);
    assert.match(e('..start: ret', { syntax: 'nasm' }), /'\.\.start' needs the MZ/);
    assert.match(e('segment a\n ret', { syntax: 'nasm', format: 'mz' }), /no entry point/);
    assert.match(e('format MZ\nsegment a\n db a', { syntax: 'fasm' }), /needs a word/);
    assert.match(e('format MZ\nsegment a\n mov ax, [a]', { syntax: 'fasm' }), /cannot be a memory address/);
    assert.match(e('format MZ\nsegment a\n mov ax, a*2', { syntax: 'fasm' }), /only be added to or subtracted/);
    assert.match(e('format PE\n ret', { syntax: 'fasm' }), /only 'format binary' and 'format MZ'/);
    assert.match(e('format MZ\nsegment a\n mov al, a', { syntax: 'fasm' }), /16-bit operand|out of range|sizes/);
  });

  it('a label named like a directive still works outside MZ', () => {
    const r = assemble('org 100h\nstack: dw stack\nheap db 1\n', { syntax: 'fasm' });
    assert.deepEqual(r.errors, []);
    assert.deepEqual([...r.bytes], [0, 1, 1]);
  });
});

describe('running an .exe', () => {
  const runExe = (src, opts) => {
    const r = assemble(src, opts);
    assert.deepEqual(r.errors, []);
    const m = new Machine();
    m.load(r.bytes, r.org, { exe: true, cmdline: 'hello there' });
    return { m, res: m.run(1_000_000), r };
  };

  it('loads like DOS: relocated segments, far calls, SS:SP and CS:IP from the header, DS = ES = PSP', () => {
    const { m, res } = runExe(`format MZ
entry main:start
stack 200h
segment main
start:  mov [cs:psp], ds        ; DS is the PSP at the start
        mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        call far helper:shout
        mov ax, ss
        mov bx, sp
        mov es, [cs:psp]
        mov cl, [es:80h]        ; the command line's length
        mov ax, 4c07h
        int 21h
psp     dw 0
segment helper
shout:  push ds
        push cs
        pop ds
        mov dx, bang
        mov ah, 9
        int 21h
        pop ds
        retf
bang    db '!$'
segment text
msg     db 'Hello from an EXE$'`, { syntax: 'fasm' });
    assert.equal(res, 'exit');
    assert.equal(m.output, 'Hello from an EXE!');
    assert.equal(m.exitCode, 7);
    assert.equal(m.loadSeg, 0x01a2);
    assert.equal(m.cpu.r[1] & 0xff, ' hello there'.length);
  });

  it('runs a NASM (-f obj style) program with a stack segment', () => {
    const { m, res, r } = runExe(`segment code
..start:
        mov ax, seg msg
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        mov ax, ss
        mov [cs:ssv], ax
        mov [cs:spv], sp
        mov ax, 4c00h
        int 21h
ssv     dw 0
spv     dw 0
segment data
msg     db 'NASM EXE$'
segment stack stack
        resb 128`, { syntax: 'nasm', format: 'mz' });
    assert.equal(res, 'exit');
    assert.equal(m.output, 'NASM EXE');
    const seg = m.loadSeg + 0x10; // (the image, after the PSP)
    const rd = (name) => { const a = (seg << 4) + r.symbols.get(name).v; return m.mem[a] | (m.mem[a + 1] << 8); };
    // code: 32 bytes, data (msg) at paragraph 2, the stack segment at paragraph 3
    assert.equal(r.symbols.get('stack').v, 3);
    assert.equal(rd('ssv'), seg + 3);
    assert.equal(rd('spv'), 128);
  });

  it('rejects a file that is not an .exe', () => {
    const m = new Machine();
    assert.throws(() => m.load(new Uint8Array([0xb8, 0, 0x4c, 0xcd, 0x21]), 0, { exe: true }), /Not a valid \.exe/);
  });

  it('an .exe gets memory for its last page as a whole one, like DOS counts it', () => {
    // 32 bytes of header, 48 of program, minimum = maximum = 4 paragraphs: 32 - 2 + 4 paragraphs after the PSP
    const words = [0x5a4d, 80, 1, 0, 2, 4, 4, 0, 0x30, 0, 0, 0, 0x1c, 0], exe = new Uint8Array(80);
    words.forEach((v, i) => { exe[i * 2] = v & 0xff; exe[i * 2 + 1] = v >> 8; });
    const m = new Machine();
    m.load(exe, 0, { exe: true });
    assert.equal(w(m.mem, m.loadSeg * 16 + 2) - m.loadSeg, 0x10 + 30 + 4);
  });
});
