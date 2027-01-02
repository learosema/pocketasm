// classify.js: code or data, for bytes that nothing visible leads to (#123).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { probability, region } from '../js/classify.js';
import { MODEL } from '../js/classify-model.js';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';
import { ok } from './helpers.mjs';

// routines reached only through a table in the data, without the usual push bp / mov bp, sp
const ROUTINES = [
  `  push ax\n  push cx\n  push di\n  mov ax, 0A000h\n  mov es, ax\n  xor di, di\n  mov cx, 32000\n  xor ax, ax\n  rep stosw\n  pop di\n  pop cx\n  pop ax\n  ret`,
  `  mov dx, 3DAh\n.a:\n  in al, dx\n  test al, 8\n  jnz .a\n.b:\n  in al, dx\n  test al, 8\n  jz .b\n  ret`,
  `  push bx\n  mov bx, ax\n  xor ax, ax\n.next:\n  cmp byte [bx], 0\n  je .done\n  inc bx\n  inc ax\n  jmp .next\n.done:\n  pop bx\n  ret`,
  `  or cx, cx\n  jz .out\n.copy:\n  mov al, [si]\n  mov [di], al\n  inc si\n  inc di\n  dec cx\n  jnz .copy\n.out:\n  ret`,
  `  mov ah, 9\n  int 21h\n  mov ah, 8\n  int 21h\n  cmp al, 27\n  jne .no\n  stc\n  ret\n.no:\n  clc\n  ret`,
];
// what follows the code in its segment and isn't code
const DATA = [
  `  db 'Press any key to continue, or ESC to quit the program.', 13, 10, '$'`,
  `  dw 0, 25, 50, 75, 98, 121, 142, 162, 181, 198, 213, 226, 237, 245, 251, 255, 256`,
  `  db 0, 0, 63, 0, 63, 0, 63, 63, 63, 0, 0, 63, 0, 63, 42, 21, 0, 63, 63, 63`,
  `  db 18h, 3Ch, 7Eh, 0FFh, 0FFh, 7Eh, 3Ch, 18h, 81h, 42h, 24h, 18h, 18h, 24h, 42h, 81h`,
];
const source = `..start:
  mov ax, data
  mov ds, ax
  call [table]
  mov ax, 4C00h
  int 21h
${ROUTINES.map((r, i) => `routine${i}:\n${r}\n`).join('')}${DATA.map((d, i) => `data${i}:\n${d}\n`).join('')}
segment data
table dw ${ROUTINES.map((_, i) => `routine${i}`).join(', ')}`;

describe('code or data', () => {
  const built = ok(source, { syntax: 'nasm', format: 'mz' });
  const bytes = Uint8Array.from(built.bytes);

  it('finds code called through pointers, and leaves the data behind it alone', () => {
    const out = disassembleToSource(bytes, { org: 0 });
    assert.ok(out.ok);
    const header = (bytes[8] | (bytes[9] << 8)) * 16, at = (name) => built.symbols.get(name).v;
    const found = new Set(out.instructions.flatMap(([p, len]) => Array.from({ length: len }, (_, k) => p + k)));
    // fixed limits: every routine, and hardly a byte of the data
    for (let i = 0; i < ROUTINES.length; i++) assert.ok(found.has(at(`routine${i}`)), `routine${i} not found`);
    let wrong = 0;
    for (let p = at('data0'); header + p < bytes.length && p < at('data0') + 128; p++) if (found.has(p)) wrong++;
    assert.ok(wrong <= 4, `${wrong} bytes of data taken as code`);
    assert.deepEqual([...assemble(out.text, { syntax: 'nasm' }).bytes], [...bytes]);
  });
  it('finds routines that only a table leads to, also behind data', () => {
    const between = ROUTINES.map((r, i) => `data${i}:\n${DATA[i % DATA.length]}\nroutine${i}:\n${r}\n`).join('');
    const built = ok(`..start:\n  mov ax, data\n  mov ds, ax\n  call [table]\n  mov ax, 4C00h\n  int 21h\n${between}segment data\ntable dw ${ROUTINES.map((_, i) => `routine${i}`).join(', ')}`, { syntax: 'nasm', format: 'mz' });
    const out = disassembleToSource(Uint8Array.from(built.bytes), { org: 0 });
    assert.ok(out.ok);
    const starts = new Set(out.instructions.map(([p]) => p));
    const missed = ROUTINES.map((_, i) => `routine${i}`).filter((n) => !starts.has(built.symbols.get(n).v));
    assert.deepEqual(missed, []);
  });
  it('gives code a high probability and text a low one', () => {
    const chance = (code) => {
      const r = region({ at: (p) => code[p] ?? 0, N: code.length, insns: new Map(), owner: new Int32Array(code.length).fill(-1), relocAt: new Set() }, 0, 0);
      return r ? probability(r.features, MODEL) : 0;
    };
    for (const r of ROUTINES) assert.ok(chance(ok(`org 0\nr:\n${r}`, { syntax: 'nasm' }).bytes) > 0.5, r);
    for (const d of DATA) assert.ok(chance(ok(`org 0\n${d}\n  ret`, { syntax: 'nasm' }).bytes) < 0.5, d);
  });
  it('says nothing of bytes that can\'t be code', () => {
    const env = (code) => ({ at: (p) => code[p] ?? 0, N: code.length, insns: new Map(), owner: new Int32Array(code.length).fill(-1), relocAt: new Set() });
    assert.equal(region(env([0x90, 0x90]), 0, 0), null); // runs out of the program
    assert.equal(region(env([0xeb, 0x40, 0xc3]), 0, 0), null); // jumps out of it
  });
});
