// similar.js: routines that are nearly the same as a library's or as another of the program (#123).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { alike, features, packSketch, score, similarIndex, token } from '../js/similar.js';
import { SIMILAR } from '../js/similar-data.js';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';
import { ok } from './helpers.mjs';

// fills a rectangle of the screen; `color` is where the colour comes from, `row` a row's length
const fill = (name, color, row = 320) => `${name}:
  push bp
  mov bp, sp
  push es
  push di
  mov ax, 0A000h
  mov es, ax
  mov di, [bp+4]
  mov dx, [bp+6]
  mov ax, ${color}
  cld
.row:
  mov cx, [bp+8]
  push di
  rep stosb
  pop di
  add di, ${row}
  dec dx
  jnz .row
  pop di
  pop es
  pop bp
  ret`;
const other = `other:
  mov ah, 3Dh
  mov dx, 100h
  int 21h
  jc .no
  mov bx, ax
  mov ah, 3Fh
  mov cx, 512
  int 21h
  mov ah, 3Eh
  int 21h
  clc
  ret
.no:
  xor ax, ax
  stc
  ret`;
const program = (...routines) => `..start:\n${routines.map((r) => `  call ${r.split(':')[0]}`).join('\n')}\n  mov ax, 4C00h\n  int 21h\n${routines.join('\n')}`;
const exe = (src) => Uint8Array.from(ok(src, { syntax: 'nasm', format: 'mz' }).bytes);
const of = (src) => features(src.split('\n').map((l) => l.trim()));

describe('similar routines', () => {
  it('reduces an instruction to what stays the same from one build to the next', () => {
    assert.equal(token('mov ax,[bp+0x6]'), token('mov si,[bp+0x8]'));
    assert.equal(token('mov ax,[0x1234]'), token('mov dx,[es:0x99]'));
    assert.equal(token('jnz short 0x12'), 'jnz');
    assert.equal(token('xor ax,ax'), 'xor zero');
    assert.equal(token('rep es movsb'), 'rep es movsb ');
    assert.equal(token('add di,0x140'), 'add r,I');
    assert.notEqual(token('int 0x21'), token('int 0x10'));
    assert.notEqual(token('mov ax,[bp+0x4]'), token('mov ax,[bp-0x4]'));
  });
  it('scores the same instructions 1, unrelated ones low, and short routines not at all', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `mov ax,${i}`);
    assert.equal(score(features(lines), features(lines)), 1);
    assert.ok(score(features(lines), features(Array.from({ length: 60 }, (_, i) => `push ${i}`))) < 0.1);
    assert.equal(features(lines.slice(0, 11)), null);
    // a far call the linker made push cs / call near is a far call
    assert.deepEqual(features([...lines, 'push cs', 'call 0x10']), features([...lines, 'call 0x12:0x34']));
  });
  it('comments a routine that is nearly a library one, or nearly another of the program', () => {
    const src = program(fill('red', 4), fill('blue', 1, 640), other);
    const bytes = exe(src);
    const out = disassembleToSource(bytes, { org: 0, library: { match: () => null }, similar: similarIndex([]) });
    assert.ok(out.ok);
    assert.equal(out.text.match(/; nearly the same as loc_0000_\w{4} \(\d+%\)/g)?.length, 1);
    assert.doesNotMatch(out.text, /similar to/);
    assert.deepEqual([...assemble(out.text, { syntax: 'nasm' }).bytes], [...bytes]);

    // the red one, taken for a library's
    const red = features(['push bp', 'mov bp,sp', 'push es', 'push di', 'mov ax,0xa000', 'mov es,ax', 'mov di,[bp+0x4]', 'mov dx,[bp+0x6]', 'mov ax,0x4', 'cld',
      'mov cx,[bp+0x8]', 'push di', 'rep stosb', 'pop di', 'add di,0x140', 'dec dx', 'jnz 0x0', 'pop di', 'pop es', 'pop bp', 'ret']);
    const known = disassembleToSource(bytes, { org: 0, library: { match: () => null }, similar: similarIndex([['fillrect', red.size, packSketch(red.sketch)]]) });
    assert.match(known.text, /; similar to fillrect \(100%\), a routine of a compiler's library/);
  });
  it('gives both names of two equally alike, and none of more', () => {
    const f = of(fill('x', 4));
    const entry = (name) => [name, f.size, packSketch(f.sketch)];
    assert.deepEqual(similarIndex([entry('a'), entry('b')]).match(f), { name: 'a or b', score: 1 });
    assert.equal(similarIndex([entry('a'), entry('b'), entry('c')]).match(f), null);
    assert.equal(alike(new Map([[0, null]]), new Map(), similarIndex([])).size, 0);
  });
  it('has the libraries\' routines', () => {
    assert.ok(SIMILAR.length > 5000);
    for (const [name, size, packed] of SIMILAR) assert.ok(name && size >= 10 && /^[A-Za-z0-9+/]+=*$/.test(packed), name);
  });
});
