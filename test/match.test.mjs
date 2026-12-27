// FASM's match and define.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../js/asm.js';
import { skipUnless, reference, FASM } from './helpers.mjs';

// [source, bytes or error]: the bytes are fasm's, which also refuses what's an error here
const CASES = [
  ["match a+b, 1+2 { db a,b }", "0102"],
  ["match a+b, 12 { db a,b }\n db 9", "09"],
  ["match =ax, ax { db 1 }", "01"],
  ["match =ax, bx { db 1 }", ""],
  ["x equ 1,2\nmatch a=,b, x { db b,a }", "0201"],
  ["match a, 1 { db a }", "01"],
  ["match [a], [5] { db a }", "05"],
  ["match a-b, 1+2 { db 1 }\nelse match a+b, 1+2 { db 2 }", "2: unexpected 'a' in expression"],
  ["match a b, 1 2 3 { db a\n dw b }", "2: unexpected '3' in expression"],
  ["match a:b, 1:2:3 { db a }", "01"],
  ["match , { db 1 }", "01"],
  ["match any, { db 1 }\n db 2", "02"],
  ["macro m x {\n match a==b, x \\{ db b \\}\n match a+b, x \\{ db a \\}\n}\n m 3=4\n m 5+6", "0405"],
  ["match 'q' a, 'q' 5 { db a }", "05"],
  ["match =AX, ax { db 1 }", ""],
  ["define x 5\nmatch =5, x { db 1 }", "01"],
  ["match a+b, 1+2\n{\n db a\n db b\n}", "0102"],
  ["match a, 1 { local l\nl: db l }", "00"],
  ["match a, hello { db `a }", "68656c6c6f"],
  ["match a-b, 1+2 { db 1 }\nmatch a+b, 1+2 { db 2 }", "02"],
  ["match a b, 1 2 3 { dw `b }", "1: unexpected '3' in expression"],
  ["match a+b, 1+2+3 { db b }", "05"],
  ["match a=,b, 1,2 { db b }", "02"],
  ["match a + b , 1+2 { db a,b }", "0102"],
  ["match -a, -5 { db a }", "05"],
  ["y equ 1+2\nx equ y\nmatch a+b, x { db a }", "01"],
  ["x equ 7\nmacro m v { match =7, v \\{ db 1 \\} }\n m x", "01"],
  ["match a+b, 1+2 { match c, b \\{ db c \\} }", "02"],
  ["match a, 1,2,3 { db a }", "010203"],
  ["match a b, 1 { db 1 }\n db 2", "02"],
  ["l: match a, 5 { db a }", "05"],
  ["match ==, = { db 1 }", "01"],
  ["match =mov a, mov ax { push a }", "50"],
  ["define x y\ny equ 5\nmatch =y, x { db 1 }\nmatch =5, x { db 2 }", "01"],
  ["define x 5\n db x", "05"],
  ["match a, 5 { v equ a }\n db v", "05"],
  ["macro each list {\n define rest list\n rept 3 \\{\n  match a=,b, rest \\\\{ db a\n   define rest b \\\\}\n \\}\n}\n each <1,2,3,4>", "010203"],
  ["match a 'x' b, 1 'x' 2 { db a,b }", "0102"],
  ["match 1 a, 1 2 { db a }", "02"],
  ["match a+b, x+y { a#b: db 1\n db xy }", "0100"],
  ["match (a), (3) { db a }", "03"],
  ["match a+b { db 1 }", "1: match needs a pattern and a text: match a+b, 1+2"],
  ["match ,{ db 1 }", "01"],
  ["match a:=x, 1:2:x { db 1 }\n db 9", "0109"],
  ["match 1 a, 2 5 { db a,1 }", "0502"],
  ["match 1, 2 { db 1 }\n db 9", "0209"],
  ["match a+a, 1+2 { db a }", "02"],
  ["match 'q', \"q\" { db 1 }\n db 9", "0109"],
  ["match a, x  +  y { db `a }", "1: undefined symbol 'y'"],
  ["match a b c, 1 2 3 { db a,b,c }", "010203"],
  ["match a b+c, 1 2 +3 { db a,b,c }", "010203"],
  ["match ax, 5 { db ax }", "05"],
  ["match [a], [] { db 1 }\n db 9", "09"],
  ["define x 1\ndefine x 2\n db x\nrestore x\n db x", "0201"],
  ["define x\nmatch , x { db 1 }", "01"],
  ["x: define y 5\n db y", "05"],
  ["define x 1\ndefine x x+1\nmatch a+b, x { db 7 }", "07"],
  ["match a, <1,2> { db 1 }", "01"],
  ["match a, 5 { .x: db a }", "05"],
  ["macro m x { match a=,b, x \\{ m a\n m b \\} match =1, x \\{ db 1 \\} }\n m <1,1>", "3: unknown instruction 'm'"],
  ["macro let line {\n match a==b, line \\{ mov a, b \\}\n match a+b, line \\{ add a, b \\}\n}\n let ax = 5\n let ax + 5", "b8050083c005"],
];

const run = (src) => { const r = assemble(src + '\n', { syntax: 'fasm' }); return r.ok ? Buffer.from(r.bytes).toString('hex') : `${r.errors[0].line}: ${r.errors[0].msg}`; };

describe('FASM: match, define', () => {
  it('gives the bytes', () => { for (const [src, want] of CASES) assert.equal(run(src), want, src); });
  it('the same as fasm', { skip: skipUnless(FASM) }, () => {
    for (const [src, want] of CASES) if (/^\d+: /.test(want)) assert.throws(() => reference(FASM, [], src), undefined, src); else assert.equal(reference(FASM, [], src), want, src);
  });
  it("a pattern that fits in very many ways doesn't freeze the page", () => {
    const t = Date.now();
    run('match a+b+c+d+e+f+g=x, ' + Array(60).fill('1').join('+') + ' { db 1 }');
    assert.ok(Date.now() - t < 5000);
  });
});
