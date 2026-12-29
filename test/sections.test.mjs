// The sections of a source (js/sections.js): routines, long data blocks, segments; from the text alone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sections, sectionAt, LONG_DATA } from '../js/sections.js';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';

const short = (src) => sections(src).map((s) => `${s.kind} ${s.name} ${s.start}-${s.end}${s.about ? ': ' + s.about : ''}`);
const rows = (n, line = '  db 1, 2, 3') => Array(n).fill(line).join('\n');

describe('sections of a source', () => {
  it('routines: from the comment above the label to the last instruction; labels to jump to aren\'t any', () => {
    assert.deepEqual(short(`org 100h

; ---- main program ----
start:
  call print
again:
  mov ah, 0
  int 16h
  jnz again
.x: jmp done

done:
  ret

; Prints the text at SI
; (ends with 0)
print:
  lodsb
  test al, al
  jz ready
  jmp print
ready:
  ret
text db 'hi; call no', 0
`), ['code start 3-10: main program', 'code done 12-13', 'code print 15-23: Prints the text at SI (ends with 0)']);
  });
  it('a called label is a routine, also when the code above runs into it', () => {
    assert.deepEqual(short('a:\n mov ax, 1\nb: ; twice\n inc ax\n ret\n call b\n call near c\nc:\n ret'), ['code a 1-2', 'code b 3-7: twice', 'code c 8-9']);
  });
  it('code without a label at the top; prefixes and local labels aren\'t names', () => {
    assert.deepEqual(short(' org 100h\nmain equ 5\nx = 3\n mov ax, 1\n int 21h\n\nes: lodsb\n rep movsb\n@@: loop @b\n ret'), ['code (start) 4-10']);
  });
  it('a program that ends with INT 21h: what comes after it is a new routine', () => {
    assert.deepEqual(short('s:\n mov ax, 4C00h\n int 21h\n\nirq:\n iret'), ['code s 1-3', 'code irq 5-6']);
    assert.deepEqual(short('s:\n mov ah, 9\n int 21h\n\nmore:\n ret'), ['code s 1-6']);
  });
  it(`data from ${LONG_DATA} lines on; short items count together; data inside a routine belongs to it`, () => {
    assert.deepEqual(short(`s:\n ret\na db 1\n; the map\nmap:\n${rows(20)}\nb db 2`), ['code s 1-2', 'data map 4-25: the map']);
    assert.deepEqual(short(`s:\n ret\n${Array.from({ length: 18 }, (_, i) => `v${i} dw 0`).join('\n')}`), ['code s 1-2', 'data v0 3-20: data, 18 lines']);
    assert.deepEqual(short(`s:\n jmp [t]\nt dw a, b\n${rows(20)}\na:\n ret`), ['code s 1-25']);
    assert.deepEqual(short(rows(15)), []);
  });
  it('macros are left out', () => {
    assert.deepEqual(short('%macro m 1\nin:\n mov ax, %1\n%endmacro\ns:\n m 1\n ret'), ['code s 5-7']);
    assert.deepEqual(short('macro m a {\nin:\n mov ax, a\n}\ns:\n m 1\n ret'), ['code s 5-7']);
  });
  it('segments are the outer level', () => {
    const list = sections(`segment code\ns:\n ret\n\nf:\n ret\n\nsegment data\n${rows(16)}\n`);
    assert.deepEqual(list.map((s) => [s.name, s.kind, s.level, s.start, s.end, s.about]), [
      ['code', 'segment', 0, 1, 6, '2 routines'], ['s', 'code', 1, 2, 3, ''], ['f', 'code', 1, 5, 6, ''],
      ['data', 'segment', 0, 8, 24, 'data'], ['data', 'data', 1, 9, 24, 'data, 16 lines']]);
    assert.deepEqual([1, 2, 4, 5, 7, 9, 99].map((n) => list[sectionAt(list, n)]?.name), ['code', 's', 'code', 'f', undefined, 'data', undefined]);
  });
  it('a source made from an .EXE: its segments, with the routines and their descriptions', () => {
    const exe = assemble('format MZ\nentry main:start\nsegment main\nstart: call pr\n mov ax, 4C00h\n int 21h\npr: mov ah, 9\n int 21h\n ret\nsegment other\n db 1, 2, 3\n mov ax, main');
    const list = sections(disassembleToSource(exe.bytes, { org: 0, name: 'T.EXE' }).text);
    const seg = list.findIndex((s) => s.kind === 'segment');
    assert.match(list[seg].name, /^s_0000$/);
    assert.equal(list[seg].about, '2 routines');
    assert.match(list[seg + 2].about, /^DOS: write a text\. Called from 1 place/);
  });
});
