// fingerprints.js: routines of runtime libraries (.LIB, OMF) recognised in a program by their bytes (#123).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprints, matcher, readLib, routineName } from '../js/fingerprints.js';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';
import { ok } from './helpers.mjs';

/* a library with one module: a code segment with two public routines; the word at `fix` is filled in by the linker */
const record = (type, body) => [type, (body.length + 1) & 0xff, (body.length + 1) >> 8, ...body, 0];
const text = (s) => [s.length, ...Buffer.from(s)];
const word = (v) => [v & 0xff, v >> 8];
function library(code, publics, fixups = []) {
  const module = [
    ...record(0x80, text('test')),
    ...record(0x96, [...text(''), ...text('_TEXT'), ...text('CODE')]),
    ...record(0x98, [0x48, ...word(code.length), 2, 3, 1]),
    ...record(0x90, [0, 1, ...publics.flatMap(([name, at]) => [...text(name), ...word(at), 0])]),
    ...record(0xa0, [1, ...word(0), ...code]),
    ...record(0x9c, fixups.flatMap((at) => [0xc4 | (at >> 8), at & 0xff, 0x56, 1])), // offset16, segment-relative
    ...record(0x8a, [0]),
  ];
  const page = 512, out = new Uint8Array(page * (2 + Math.ceil(module.length / page)));
  out.set([0xf0, (page - 3) & 0xff, (page - 3) >> 8]);
  out.set(module, page);
  out.set([0xf1], out.length - page);
  return out;
}

// _fill: fills CX bytes at ES:DI, and counts in a variable whose address the linker puts in
const FILL = `push ax
  push cx
  push di
  cld
  xor al, al
  rep stosb
  inc word [count]
  pop di
  pop cx
  pop ax
  ret`;
const routine = [...ok('org 0\n' + FILL.replace('[count]', '[0]'), { syntax: 'nasm' }).bytes];
const fix = routine.indexOf(0x06) + 1; // (inc word [0]: FF 06 00 00)

describe('library fingerprints', () => {
  const lib = library([...routine, 0x90, 0xc3], [['_fill_', 0], ['tiny', routine.length + 1]], [fix]);
  const entries = fingerprints(readLib(lib));

  it('reads the routines of an OMF library; short ones are left out, names become labels', () => {
    assert.deepEqual(entries.map(([name, length, ranges]) => [name, length, ranges]), [['fill', routine.length, [fix, 2]]]);
    assert.equal(routineName('@ios@clear$qi'), 'ios_clear_qi');
    assert.throws(() => readLib(new Uint8Array([1, 2, 3])), /not an OMF library/);
  });
  it('matches the routine with any address filled in, not a changed one', () => {
    const m = matcher(entries), found = [...routine];
    found.splice(fix, 2, 0x34, 0x12);
    assert.equal(m.match(Uint8Array.from([0x90, ...found]), 1), 'fill');
    found[0] = 0x53;
    assert.equal(m.match(Uint8Array.from(found), 0), null);
    assert.equal(m.match(Uint8Array.from(routine.slice(0, 5)), 0), null);
  });
  it('names the routine in source made from an .EXE, which still assembles to the same bytes', () => {
    const src = `..start:
  mov ax, data
  mov ds, ax
  mov es, ax
  mov di, buf
  mov cx, 4
  call fill
  mov ax, 4C00h
  int 21h
fill:
  ${FILL}
segment data
count dw 0
buf times 4 db 1`;
    const bytes = Uint8Array.from(ok(src, { syntax: 'nasm', format: 'mz' }).bytes);
    const out = disassembleToSource(bytes, { org: 0, library: matcher(entries) });
    assert.ok(out.ok);
    assert.match(out.text, /; fill: a routine of a compiler's library/);
    assert.match(out.text, /call +fill_0000_\w{4}/);
    assert.deepEqual([...assemble(out.text, { syntax: 'nasm' }).bytes], [...bytes]);
  });
});
