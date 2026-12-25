// disasm-source.js: an executable becomes source that assembles back to exactly the same bytes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';
import { EXAMPLES } from '../js/examples.js';
import { lines } from './instr_lines.mjs';
import { SIMD_BY_MN } from '../js/simd.js';
import { BUILTIN_SNIPPETS as SNIPPETS } from '../js/snippets.js';
import { ok, snippetProgram } from './helpers.mjs';

const roundTrip = (bytes, org = 0x100) => {
  const out = disassembleToSource(bytes, { org });
  const r = assemble(out.text, { syntax: 'nasm' });
  assert.deepEqual(r.errors, [], out.text);
  assert.deepEqual([...r.bytes], [...bytes], 'the same bytes');
  assert.ok(out.ok);
  return out;
};

describe('disassembling to source', () => {
  it('a small program: labels for jumps, calls, data and an interrupt handler; text in quotes', () => {
    const r = ok(`org 100h
  mov ah, 9
  mov dx, msg
  int 21h
  mov ax, 2509h
  mov dx, handler
  int 21h
  call sub1
  mov ax, [count]
  mov ax, 4C00h
  int 21h
sub1: inc word [count]
  ret
handler: iret
msg db 'Hello, world!', 13, 10, '$'
count dw 7
`);
    const out = roundTrip(r.bytes);
    assert.match(out.text, /mov {5}dx, dat_\w+/, 'the message is a label');
    assert.match(out.text, /call {4}loc_\w+/);
    assert.match(out.text, /mov {5}dx, loc_\w+/, 'the handler is code (found through INT 21h AH=25h)');
    assert.match(out.text, /^loc_\w+:\n {8}iret$/m);
    assert.match(out.text, /db 'Hello, world!'/);
    assert.equal(out.asDb, 0);
  });

  it('an instruction the assembler encodes differently becomes db with the instruction as a comment', () => {
    // 8B C3 is mov ax, bx too (the assembler writes 89 D8); EB 00 is a short jmp, E9 00 00 a near one
    const bytes = Uint8Array.from([0x8b, 0xc3, 0xe9, 0x00, 0x00, 0xb8, 0x00, 0x4c, 0xcd, 0x21]);
    const out = roundTrip(bytes);
    assert.match(out.text, /db 0x8b, 0xc3 {2}; mov ax,bx/);
    assert.match(out.text, /jmp {5}near loc_0105/);
    assert.equal(out.asDb, 1);
  });

  it('code it can’t follow stays data; bytes after the end of the program too', () => {
    // jmp [table]: the targets aren't followed
    const bytes = Uint8Array.from([0xff, 0x26, 0x06, 0x01, 0xcd, 0x20, 0x04, 0x01, 0x90, 0xc3, 0xff, 0xff]);
    const out = roundTrip(bytes);
    assert.match(out.text, /jmp {5}\[dat_0106\]/);
  });

  it('a prefix the text doesn\u2019t show (67h AC is lodsb too) becomes db; the plain lodsb stays', () => {
    const out = roundTrip(Uint8Array.from([0xac, 0x67, 0xac, 0xac, 0xc3]));
    assert.match(out.text, /db 0x67, 0xac {2}; lodsb/);
    assert.equal(out.asDb, 1);
  });

  it('a big file: thousands of short forward jumps stay short (written as short)', () => {
    let src = 'org 100h\n';
    for (let i = 0; i < 3000; i++) src += `  cmp ax, ${i}\n  jz .n${i}\n  inc ax\n.n${i}:\n`;
    src += '  ret\n';
    const out = roundTrip(ok(src).bytes);
    assert.equal(out.asDb, 0);
    assert.match(out.text, /jz {6}short loc_\w+/);
  });

  for (const ex of EXAMPLES) {
    it(`the example “${ex.id}” comes back byte for byte`, () => {
      const r = assemble(ex.code, { syntax: ex.syntax || 'nasm' });
      if (!r.ok || r.format === 'mz' || r.org !== 0x100) return; // .COM programs
      roundTrip(r.bytes);
    });
  }

  it('every snippet program comes back byte for byte', () => {
    let n = 0;
    for (const s of SNIPPETS) {
      const r = assemble(snippetProgram(s), { syntax: 'nasm' });
      if (!r.ok || r.org !== 0x100 || !r.bytes.length) continue;
      roundTrip(r.bytes); n++;
    }
    assert.ok(n > 20, `${n} snippets`);
  });

  it('round-trips every MMX/SSE/SSE2 form of the differential tests (as instructions, not db)', () => {
    const simd = [...lines].filter((l) => SIMD_BY_MN.has(l.split(' ')[0]) && !/target/.test(l));
    const r = assemble('org 100h\n' + simd.join('\n') + '\nret\n', { syntax: 'nasm' });
    assert.equal(r.errors.length, 0);
    const out = disassembleToSource(r.bytes, { org: 0x100 });
    const text = typeof out === 'string' ? out : out.source ?? out.text;
    const back = assemble(text, { syntax: 'nasm' });
    assert.deepEqual([...back.bytes], [...r.bytes]);
    assert.equal((text.match(/^\s*db /gm) || []).length, 0);
  });
});
