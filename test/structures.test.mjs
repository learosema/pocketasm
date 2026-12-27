// Structures: NASM's struc and istruc, FASM's struc and virtual.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

const PT = 'struc pt\n.x: resw 1\n.y: resw 1\nendstruc\n', PXY = 'struc pt a,b {\n .x dw a\n .y dw b\n}\n';
// [source, bytes or error]: the bytes are the same as nasm's and fasm's, which also refuse what's an error here
const NASM = [
  [PT + ' db pt, pt.x, pt.y, pt_size', '00000204'],
  [' db pt.y, pt_size\n' + PT, '0204'],
  ['struc pt\n.x resw 1\n.y resb 3\nendstruc\n db pt.y, pt_size', '0205'],
  ['struc pt\nx: resw 1\ny: resb 1\nendstruc\n db x, y, pt_size', '000203'],
  ['struc pt\nendstruc\n db pt_size', '00'],
  ['STRUC pt\n.x: resw 1\nENDSTRUC\n db pt_size', '02'],
  ['struc pt, 4\n.x: resw 1\nendstruc\n db pt, pt.x, pt_size', '040402'],
  ['struc pt, -4\n.x: resw 1\n.y: resw 1\nendstruc\n db pt.x, pt.y, pt_size', 'fcfe04'],
  ['struc pt, 3\n.x: resb 1\n alignb 4\n.y: resd 1\nendstruc\n db pt.y, pt_size', null],
  ['struc pt\n.x: times 3 resb 1\n.y: resb 1\nendstruc\n db pt.y', '03'],
  ['struc pt\n.x: resw 1\n.n equ $-.x\n.s equ $-$$\n.y: resb $\nendstruc\n db pt.n, pt.s, pt_size', '020204'],
  [PT + 'struc rc\n.a: resb pt_size\n.b: resb pt_size\nendstruc\n db rc.b, rc_size, rc.b+pt.y', '040806'],
  // the program goes on where it was; local labels belong to the struc's name
  ['org 100h\n db 1\n' + PT + 'a: db a-$$, $-$$', '010101'],
  ['main: db 1\n' + PT + '.a: db 2\n db pt.a-$$', '010201'],
  ['main: db 1\n' + PT + '.a: db 2\n db main.a-$$', "7: undefined symbol 'main.a'"],
  ['struc pt\n.x: db 1\nendstruc', "2: a 'struc' has no contents: only resb, resw, ... can be in it"],
  ['endstruc', "1: 'endstruc' without 'struc'"],
  [PT + ' mov ax, [bx+pt.y]\n mov byte [bx+pt.x+1], pt_size', '8b4702c6470104'],
  // istruc
  [PT + ' db 9\np: istruc pt\n at pt.x, dw 5\n at pt.y, dw 6\niend\n db p-$$', '090500060001'],
  [PT + 'p istruc pt\n at .y, dw 6\niend\n db p-$$', '0000060000'],
  [PT + 'istruc pt\niend\n db 9', '0000000009'],
  [PT + 'istruc pt\n at pt.y\n dw 6\niend', '00000600'],
  [PT + 'istruc pt\n at .x, dw 1,2\niend', '01000200'],
  [PT + 'istruc pt\n at .x, resb 2\n at .y, times 2 db 7\niend', '00000707'],
  ['struc pt\n.s: resb 4\n.y: resb 1\nendstruc\nistruc pt\n at pt.s, db "a,"\n at pt.y, db 7\niend', '612c000007'],
  ['struc pt, 3\n.x: resw 1\n.y: resw 1\nendstruc\nistruc pt\n at pt.y, dw 9\niend', '00000900'],
  [PT + 'p: istruc pt\n.q: at .y, dw 6\niend\n.a: db p.q-$$, p.a-$$', '000006000004'],
  [PT + 'istruc pt\n at pt.y, dw 6\n at pt.x, dw 6\niend', "7: 'at pt.x': there's already something at that place"],
  ['struc pt\n.x: resb 1\nendstruc\nistruc pt\n at .x, dw 6\niend', "6: the data is 1 byte longer than 'pt'"],
  [PT + 'istruc pt\n at .q, db 1\niend', "6: undefined symbol 'pt.q'"],
  ['iend', "1: 'iend' without 'istruc'"],
  // with macros
  ['%macro f 1\n.%1: resw 1\n%endmacro\nstruc pt\n f x\n f y\nendstruc\n db pt.y', '02'],
  ['%macro mk 1\nstruc %1\n.a: resb 1\n.b: resb 1\nendstruc\n%endmacro\n mk q\n db q.b, q_size', '0102'],
  [PT + '%macro new 2\n%1: istruc pt\n at .x, dw %2\n iend\n%endmacro\n new a, 5\n new b, 6\n db b-a', '050000000600000004'],
  [PT + '%rep 2\n istruc pt\n at pt.x, db 1\n at pt.y, db 2\n iend\n%endrep\n times pt_size db 3', '010002000100020003030303'],
  ['struc pt, 3\n.x: resw 1\n.s equ $-$$\nendstruc\n db pt.s', '05'],
  // absolute: labels outside of the program, up to the next section
  [' db 1\nabsolute 10h\na: resw 1\nb: resb 1\nsection .text\n db a, b\nc: db c-$$', '01101203'],
  ['[absolute 10h]\na: resw 1\nb: resb 1\n[section .text]\n db a, b', '1012'],
  [' mov ax,[b]\nabsolute 200h\na: resw 1\nb: resw 1', 'a10202'],
  ['org 100h\n mov ax,[b]\nend_:\nabsolute end_\na: resw 1\nb: resw 1', 'a10501'],
  [' db 1,2\n mov ax,[b]\nabsolute $\na: resw 1\nb: resw 1', '0102a10700'],
  ['absolute 10h\na: resb 1\nabsolute 20h\nb: resb 1\nsegment .text\n db a,b', '1020'],
  ['absolute 10h\na: resb 3\nn equ $-$$\nm equ $-a\nsection .text\n db n,m', '1303'],
  ['absolute 11h\nv:\n.a: resb 1\n alignb 4\n.b: times 3 resb 1\nc:\nsection .text\n db v.b, c', '1417'],
  ['absolute 10h\na: resb 1\n' + PT + 'b: resb 1\nsection .text\n db a,b,pt.y', '101002'],
  ['absolute 10h\na: resb 1\nsection .text\norg 100h\nc: db a\n dw c', '100001'],
  ['absolute 10h\n db 1', "2: nothing can be put at an 'absolute' address: only resb, resw, ... can be in it"],
  ['absolute 10h\n nop', "2: nothing can be put at an 'absolute' address: only resb, resw, ... can be in it"],
];
const FASM_SYNTAX = [
  ['org 100h\n' + PXY + 'p pt 1,2\n mov ax,[p.y]\n db p-100h', '01000200a1020100'],
  [' dw p.y\n' + PXY + 'p pt 1,2', '040001000200'],
  ['struc pt a=5,b* {\n .x dw a\n .y db b\n}\np pt ,2', '050002'],
  ['struc pt {\n . dw 1\n .x db 2\n}\np pt\n db p, p.x\n mov [p],5', '0100020002c70600000500'],
  ['struc t { db 1\n . db 2 }\np t\n db p', '010201'],
  ['struc t { .: dw 1 }\np t\n db p', '010000'],
  ['struc t { .x dw .\n}\np t', "3: undefined symbol 'p'"],
  ['struc t { .x dw 1 }\np t\np t', "3: symbol 'p' is already defined"],
  ["struc s [d] {\n common\n . db d\n .size = $ - .\n}\nm s 'ab',0\n db m.size", '61620003'],
  ['struc pt a {\n local l\n l: db a\n .x dw l\n}\np pt 3', '030000'],
  ['struc t v { irp q, 1,2 \\{ .x\\#q db q \\} }\np t 1\n db p.x2', '010201'],
  ['struc pt n { .f#n db 1 }\np pt 3\n db p.f3', '0100'],
  ['struc t { .e equ 5\n db .e }\np t', '05'],
  ['struc pt a,b {\n .x db a\n .y db b\n}\nstruc rc a,b,c,d {\n .p pt a,b\n .q pt c,d\n}\nr rc 1,2,3,4\n db r.q.y', '0102030403'],
  ['main:\nstruc pt a { .x db a }\n.p pt 1\n db main.p.x', '0100'],
  ['struc pt a { .x db a }\nq: p pt 1\n db p.x-q', '0100'],
  ['struc pt a { .x db a }\nmacro mk n,v { n pt v }\n mk p,3\n db p.x', '0300'],
  // a macro of the same name; its own name inside is what it was before
  ['struc pt a { .x db a }\nmacro pt a { db a,a }\np pt 1\n pt 2', '010202'],
  ['struc pt a { .x db a }\nstruc pt a { .x pt a\n .z db 9 }\np pt 1', '0109'],
  ['struc db [d] { common\n . db d\n .n = $-. }\ns db 1,2\n db s.n', '010202'],
  ['struc pt a { .x db a }\n pt 3', '2: *'],
  ['struc pt a { .x db a }\np pt 1,2', "2: struc 'pt' takes at most 1 parameter, not 2"],
  // virtual
  [PXY + 'virtual at 0\n pt pt ?,?\n sizeof.pt = $\nend virtual\n mov ax,[bx+pt.y]\n db sizeof.pt', '8b470204'],
  ['virtual at 5\n a db ?\n b dw 7\n c = $-$$\nend virtual\n db a,b,c', '050603'],
  ['org 100h\n dw 1\nvirtual\n a db 1,2,3\n n = $\nend virtual\n db n-a, a-100h', '01000302'],
  ['virtual at 0\n db 1\n virtual at 9\n a db ?\n end virtual\n n = $\nend virtual\n db n,a', '0109'],
  ['virtual at 0\n if 1\n a dw ?\n end if\n b:\nend virtual\n repeat 2\n db b\n end repeat', '0202'],
  ['virtual at 3\n db ?\n align 4\n a:\nend virtual\n db a', '04'],
  ['virtual at bx\n b dw ?\n c dw ?\n s = $-b\nend virtual\n mov ax,[c+si]\n mov ax,c-b\n mov ax,[es:c]\n mov [c],1\n db s', '8b4002b80200268b4702c74702010004'],
  ['virtual at bx+si+4\n b dw ?\nend virtual\n mov ax,[b+1]', '8b4005'],
  ['virtual at bp+4\n .a dw ?\n .b dw ?\nend virtual\n mov ax,[.b]\n lea si,[.a+si]', '8b46068d7204'],
  ['virtual at eax\n b dw ?\n c dw ?\nend virtual\n mov ax,[c]', '678b4002'],
  ['virtual at bx\n a dw ?\nend virtual\nvirtual at si\n b dw ?\nend virtual\n mov ax,[a+b]', '8b00'],
  ['virtual at bx\n b dw ?\nend virtual\n mov ax,b', "4: 'b' has a register in its address (from 'virtual at'): it only works in [ ]"],
  ['end virtual', "1: 'end virtual' without 'virtual'"],
  ['virtual at 0\n db 1', "1: 'virtual' without 'end virtual'"],
];

const run = (src, opts) => { const r = assemble(src + '\n', opts); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };
const check = (list, syntax) => { for (const [src, want] of list) if (want === '2: *') assert.match(run(src, { syntax }), /^2: /, src); else if (want) assert.equal(run(src, { syntax }), want, src); };
const compare = (list, syntax, cmd, args) => { for (const [src, want] of list) if (want && /^\d+: /.test(want)) assert.throws(() => reference(cmd, args, src), undefined, src); else assert.equal(reference(cmd, args, src), want ?? run(src, { syntax }), src); };

describe('structures', () => {
  it('NASM: struc, istruc', () => check(NASM, 'nasm'));
  it('the same as nasm', { skip: skipUnless('nasm', ['-v']) }, () => compare(NASM, 'nasm', 'nasm', ['-f', 'bin', '-o']));
  it("NASM: a struc or istruc that isn't closed is an error (nasm leaves the rest of the program out)", () => {
    assert.equal(run('struc pt\n.x: resw 1', { syntax: 'nasm' }), "1: 'struc' without 'endstruc'");
    assert.equal(run(PT + 'istruc pt', { syntax: 'nasm' }), "5: 'istruc' without 'iend'");
  });
  it('FASM: struc, virtual', () => check(FASM_SYNTAX, 'fasm'));
  it('the same as fasm', { skip: skipUnless(FASM) }, () => compare(FASM_SYNTAX, 'fasm', FASM, []));
  it('NASM to FASM: absolute is a virtual, closed at the next section or the end', () => {
    const src = ' db 1\nabsolute 10h ; there\na: resw 1\n' + PT + 'b: resb 1\nsection .text\n db a, b\n[absolute 200h]\nc: resw 1\nabsolute c+4\nd: resb 1\n', all = src + 'section .text\n dw d\n';
    for (const [s, want] of [[src, '011010'], [all, '0110100402']]) {
      assert.equal(run(s, { syntax: 'nasm' }), want);
      const fasm = nasmToFasm(s);
      assert.equal(run(fasm, { syntax: 'fasm' }), want, fasm);
      if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), want, fasm);
      if (!skipUnless('nasm', ['-v'])) assert.equal(reference('nasm', ['-f', 'bin', '-o'], s), want);
    }
  });
  it('.exe: absolute ends at the next segment', () => {
    const src = (s) => `segment code\n..start:\n mov ax, 10h\n mov ah, 4Ch\n int 21h\n${s}segment data\nd: db 1\nsegment stack stack\n resb 64\n`;
    const plain = run(src(''), { syntax: 'nasm', format: 'mz' });
    assert.match(plain, /^4d5a/);
    assert.equal(run(src('absolute 10h\na: resw 8\n').replace('ax, 10h', 'ax, a'), { syntax: 'nasm', format: 'mz' }), plain);
  });
  it('.exe: a struc in a segment takes no room there', () => {
    const src = (s) => `segment code\n..start:\n${s} mov ax, 4\n mov dx, seg d\n mov ah, 4Ch\n int 21h\nsegment data\nd: db 1\nsegment stack stack\n resb 64\n`;
    const plain = run(src(''), { syntax: 'nasm', format: 'mz' });
    assert.match(plain, /^4d5a/);
    assert.equal(run(src(PT).replace('mov ax, 4', 'mov ax, pt_size'), { syntax: 'nasm', format: 'mz' }), plain);
  });
  it('NASM to FASM: virtual at 0, zeros up to the members', () => {
    const src = `struc point ; a point
.x: resw 1
.y: resw 1
endstruc
%macro new 2
%1: istruc point
 at .y, dw %2 ; only y
 iend
%endmacro
%macro pair 1
struc %1
.a: resb 1
.b: resb 1
endstruc
%endmacro
 pair q
 new p, 7
 istruc point
 at point.x, dw 1
 iend
 mov ax, [bx+point.y]
 db point_size, q.b, q_size, p
`, want = '00000700' + '01000000' + '8b4702' + '04010200';
    const fasm = nasmToFasm(src);
    assert.match(nasmToFasm('%macro m 1 ; rest\n dw %1\n resb 2\n%endmacro\n'), /^ dw rest\n rb 2\n\}$/m); // (a parameter's name is no directive)
    assert.match(fasm, /^virtual at 0\npoint: +; a point\n\.x: rw 1\n/);
    assert.equal(run(src, { syntax: 'nasm' }), want);
    assert.equal(run(fasm, { syntax: 'fasm' }), want, fasm);
    if (!skipUnless(FASM)) assert.equal(reference(FASM, [], fasm), want, fasm);
  });
});
