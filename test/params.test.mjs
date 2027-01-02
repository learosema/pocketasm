// params.js: what parameters a disassembled program's routines take (#262).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parameters, isWatcom } from '../js/params.js';
import { disassembleToSource } from '../js/disasm-source.js';
import { disasm } from '../js/disasm.js';
import { ok } from './helpers.mjs';

/** What parameters() says about the routine at label `r` of a program: `main` calls it, names: label -> library name. */
function told(src, names = {}, label = 'r', watcom = false) {
  const r = ok('org 100h\n' + src);
  const insns = new Map(), at = (l) => r.symbols.get(l).v;
  for (let p = 0x100; p < 0x100 + r.bytes.length;) {
    const d = disasm((k) => r.bytes[p - 0x100 + k] ?? 0, p);
    insns.set(p, { text: d.text, len: d.len, to: d.target });
    p += d.len;
  }
  const starts = new Set([0x100, ...[...insns.values()].filter((i) => i.text.startsWith('call')).map((i) => i.to)]);
  return (parameters(insns, starts, 0x100, new Map(Object.entries(names).map(([l, n]) => [at(l), n])), watcom).get(at(label)) ?? []).join('\n');
}
const frame = (body, ret = 'ret') => `r:\n push bp\n mov bp, sp\n ${body}\n pop bp\n ${ret}\n`;

describe("routines' parameters: how many and who removes them", () => {
  it("Pascal's convention: ret N; the first parameter is pushed first", () => {
    const text = told(` call r\n ret\n${frame('mov ax, [bp+8]\n add ax, [bp+6]\n mov al, [bp+4]', 'ret 6')}`);
    assert.equal(text, "Near, 6 bytes of parameters, which it removes (Pascal's convention)\n"
      + 'Parameter 1, [bp+8]: word\nParameter 2, [bp+6]: word\nParameter 3, [bp+4]: byte');
  });
  it("C's convention: the caller removes them, the first is pushed last", () => {
    const text = told(` push ax\n push ax\n call r\n add sp, 4\n mov bx, ax\n ret\n${frame('mov ax, [bp+4]\n add ax, [bp+6]')}`);
    assert.equal(text, "Near, 4 bytes of parameters, which the caller removes (C's convention)\nReturns a value in AX\n"
      + 'Parameter 1, [bp+4]: word\nParameter 2, [bp+6]: word');
  });
  it('a far routine, a result in DX:AX, and bytes nothing reads', () => {
    const text = told(` call r\n mov [100h], ax\n mov [102h], dx\n ret\n${frame('mov ax, [bp+6]\n xor dx, dx', 'retf 6')}`);
    assert.match(text, /^Far, 6 bytes[^\n]*\nReturns a value in DX:AX\nParameter 1, \[bp\+8\]: 4 bytes not read here\nParameter 2, \[bp\+6\]: word$/);
  });
  it('no result where the caller sets AX anew, and nothing for a routine without parameters', () => {
    assert.doesNotMatch(told(` call r\n xor ax, ax\n ret\n${frame('mov ax, [bp+4]', 'ret 2')}`), /Returns/);
    assert.equal(told(' call r\n ret\nr:\n mov ax, 1\n ret\n'), '');
  });
});

describe("routines' parameters: what kind", () => {
  const pascal = (body, n) => told(` call r\n ret\n${frame(body, 'ret ' + n)}`).split('\n').slice(1);
  it('far pointers, written through or only read', () => {
    assert.deepEqual(pascal('les di, [bp+8]\n mov word [es:di], 0\n lds si, [bp+4]\n mov al, [si]', 8),
      ['Parameter 1, [bp+8]: a far pointer, written through (a var parameter, or a result)', 'Parameter 2, [bp+4]: a far pointer']);
  });
  it('near pointers', () => {
    assert.deepEqual(pascal('mov bx, [bp+4]\n mov ax, [bx]\n mov si, [bp+6]\n mov [si], ax', 4),
      ['Parameter 1, [bp+6]: a near pointer, written through (a var parameter, or a result)', 'Parameter 2, [bp+4]: a near pointer']);
  });
  it("32-bit numbers, Turbo Pascal's real and FPU operands", () => {
    assert.deepEqual(pascal('mov ax, [bp+4]\n mov dx, [bp+6]', 4), ['Parameter 1, [bp+4]: a 32-bit number']);
    assert.deepEqual(pascal('mov ax, [bp+4]\n mov bx, [bp+6]\n mov dx, [bp+8]', 6), ['Parameter 1, [bp+4]: a real']);
    assert.deepEqual(pascal('fld qword [bp+4]', 8), ['Parameter 1, [bp+4]: a double']);
  });
  it("a nested procedure's link to the routine around it", () => {
    assert.deepEqual(pascal('mov di, [bp+4]\n inc word [ss:di-2]', 2), ['Parameter 1, [bp+4]: the frame of the routine around this one']);
  });
});

describe("routines' parameters: meaning, from library routines they're passed to", () => {
  const src = (body, ret) => ` call r\n ret\n${frame(body, ret)}goto:\n retf 4\nline:\n ret\n`;
  it('Turbo Pascal: directly, and "probably" through arithmetic', () => {
    const text = told(src('mov al, [bp+6]\n xor ah, ah\n push ax\n mov ax, [bp+4]\n inc ax\n push ax\n push cs\n call goto', 'ret 4'), { goto: 'Crt_GotoXY' });
    assert.match(text, /\[bp\+6\]: byte \(Crt_GotoXY's column\)\n.*\[bp\+4\]: word \(probably Crt_GotoXY's row\)$/);
  });
  it('C pushes last to first', () => {
    const text = told(src('push word [bp+6]\n push word 2\n push word 1\n push word [bp+4]\n call line\n add sp, 8', 'ret'), { line: 'line' });
    assert.match(text, /\[bp\+4\]: word \(line's x1\)\n\[bp\+6\]: word \(line's y2\)$/);
  });
  it("a library routine's own parameters are listed by name", () => {
    assert.match(told(src('', 'ret 4').replace('goto:', 'x:'), { r: 'Crt_GotoXY' }), /\nParameters: column, row$/);
  });
});

describe("routines' parameters: Watcom's registers", () => {
  const regs = (routine, names) => told(` call r\n ret\nr:\n ${routine}\nf:\n mov bx, ax\n ret\n`, names, 'r', true).split('\n');
  it('what is read before it is set; a pushed register that is popped again is only saved', () => {
    assert.deepEqual(regs('push bx\n push si\n mov si, ax\n mov [si], dl\n pop si\n pop bx\n ret'),
      ["Near, parameters in registers (Watcom's convention)", 'Parameter 1, AX: a near pointer, written through', 'Parameter 2, DL: byte']);
  });
  it('pairs: far pointers (through ES or DS) and 32-bit numbers', () => {
    assert.deepEqual(regs('mov ds, cx\n mov cl, [bx]\n mov es, dx\n mov si, ax\n mov byte [es:si], 0\n ret').slice(1),
      ['Parameter 1, DX:AX: a far pointer, written through', 'Parameter 2, CX:BX: a far pointer']);
    assert.deepEqual(regs('add ax, bx\n adc dx, cx\n ret').slice(1), ['Parameter 1, DX:AX: a 32-bit number', 'Parameter 2, CX:BX: a 32-bit number']);
  });
  it('the rest on the stack, after the registers, in ascending order', () => {
    assert.deepEqual(regs('push bp\n mov bp, sp\n add ax, dx\n add ax, bx\n add ax, cx\n add ax, [bp+4]\n pop bp\n ret 2').slice(0, 2),
      ["Near, parameters in registers, and 2 bytes on the stack, which it removes (Watcom's convention)", 'Parameter 1, AX: word']);
  });
  it('through the routines it calls, with their names for the parameters', () => {
    assert.deepEqual(regs('jmp f').slice(1), ['Parameter 1, AX: word']);
    assert.deepEqual(regs('call delay\n ret\ndelay:\n push ax\n pop ax\n mov cx, ax\n ret', { delay: 'delay' }).slice(1), []);
    assert.deepEqual(regs('mov si, ax\n call delay\n ret\ndelay:\n mov cx, ax\n ret', { delay: 'delay' }).slice(1), ["Parameter 1, AX: word (delay's milliseconds)"]);
  });
  it('only in a program with Watcom\'s runtime', () => {
    assert.equal(told(' call r\n ret\nr:\n mov bx, ax\n ret\n'), '');
    assert.ok(isWatcom(new TextEncoder().encode('..Open Watcom C/C++16 Run-Time system')));
    assert.ok(!isWatcom(new TextEncoder().encode('Borland C++ - Copyright 1991')));
  });
});

describe("routines' parameters in the source", () => {
  it('are comments above the routine; the source still assembles to the same bytes', () => {
    const bytes = Uint8Array.from(ok(`org 100h\n mov ax, 1\n push ax\n call r\n int 20h\n${frame('mov dx, [bp+4]', 'ret 2')}`).bytes);
    const out = disassembleToSource(bytes, { org: 0x100 });
    assert.ok(out.ok);
    assert.match(out.text, /\n;[^\n]*Near, 2 bytes of parameters, which it removes[^\n]*\n(;[^\n]*\n)*?loc_/);
    assert.match(out.text, /Parameter 1, \[bp\+4\]: word/);
  });
});
