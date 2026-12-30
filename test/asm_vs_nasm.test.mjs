// Differential test: assemble ~13,800 one-line programs with nasm and with js/asm.js and compare the bytes.
import { describe, it } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import assert from 'node:assert/strict';
import { skipUnless } from './helpers.mjs';
import { makeTool, compareLines, compareJumps, formatDiffs } from './differential.mjs';

import { lines, nasmFar } from './instr_lines.mjs';

const jumpLines = [...lines].filter((l) => /^(jmp|call|j[a-z]+|loop[a-z]*) (short |near )?(target|\$.*)$|^j(mp|z) \$/.test(l));
const arr = [...lines].filter((l) => !jumpLines.includes(l));

// Known, intentional differences:
const KNOWN = new Set([
  // PocketASM refuses `mov cs, r16` (it is an invalid opcode on 286+; fasm refuses it too)
  ...['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'].map((r) => `mov cs, ${r}`),
  // xchg is symmetric: PocketASM encodes the operands in the other order (same as fasm), nasm swaps them
  ...['cx', 'dx', 'sp', 'bp', 'si', 'di'].map((r) => `xchg bx, ${r}`),
  ...['al', 'cl', 'dl', 'ah', 'ch', 'dh', 'bh'].map((r) => `xchg ${r}, bl`),
]);

const nasm = makeTool({
  name: 'nasm', cmd: 'nasm', args: (f, o) => ['-f', 'bin', f, '-o', o], syntax: 'nasm',
  header: ['bits 16', 'target equ 0x234', 'org 0x100'], mineHeader: ['target equ 0x234', 'org 0x100'],
  toRef: (s) => s
    .replace(/^(jmp|call) (\d+h):(\d+h)$/, '$1 0x$2:0x$3')
    .replace(/^dd 1234h:5678h$/, 'dd 0x12345678'), // far pointer: offset 5678h first, then segment 1234h
});

// the same lines in 32-bit code (bits 32): the operand and address size prefixes swap roles
const nasm32 = makeTool({
  name: 'nasm32', cmd: 'nasm', args: (f, o) => ['-f', 'bin', f, '-o', o], syntax: 'nasm',
  header: ['bits 32', 'target equ 0x234', 'org 0x100'], mineHeader: ['bits 32', 'target equ 0x234', 'org 0x100'],
  toRef: (s) => nasm.toRef(s),
});

describe('assembler vs nasm (instruction variants)', { skip: skipUnless('nasm', ['-v']) }, () => {
  it(`encodes ${arr.length} instructions like nasm`, () => {
    const r = compareLines(nasm, arr);
    const unexpected = r.diffs.filter((d) => !KNOWN.has(d.line));
    assert.ok(r.total > arr.length * 0.9, `only ${r.total} of ${arr.length} lines compared, ${r.rejected} rejected by nasm`);
    assert.equal(unexpected.length, 0, formatDiffs(unexpected, 'nasm'));
  });

  it(`encodes far jumps and near ones through memory (${nasmFar.length}) like nasm, with every size, and so does their FASM version`, () => {
    for (const [tool, bits] of [[nasm, 16], [nasm32, 32]]) {
      const r = compareLines(tool, nasmFar);
      assert.equal(r.total, nasmFar.length);
      assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'nasm'));
      for (const line of nasmFar) {
        const src = `bits ${bits}\ntarget equ 0x234\norg 100h\n${line}\n`, a = assemble(src, { syntax: 'nasm' }), b = assemble(nasmToFasm(src));
        assert.deepEqual([b.errors, [...b.bytes].sort()], [[], [...a.bytes].sort()], `${bits}-bit ${line}`); // (FASM: 67h before 66h)
      }
    }
  });

  it(`picks the same jump sizes as nasm (${jumpLines.length} jumps × 4 distances)`, () => {
    const r = compareJumps(nasm, jumpLines);
    assert.ok(r.total > 0);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'nasm'));
  });

  it(`encodes the ${arr.length} instructions like nasm in 32-bit code (bits 32)`, () => {
    const r = compareLines(nasm32, arr);
    const unexpected = r.diffs.filter((d) => !KNOWN.has(d.line));
    assert.ok(r.total > arr.length * 0.9, `only ${r.total} of ${arr.length} lines compared, ${r.rejected} rejected by nasm`);
    assert.equal(unexpected.length, 0, formatDiffs(unexpected, 'nasm'));
  });

  it('picks the same jump sizes as nasm in 32-bit code (bits 32)', () => {
    const r = compareJumps(nasm32, jumpLines);
    assert.ok(r.total > 0);
    assert.equal(r.diffs.length, 0, formatDiffs(r.diffs, 'nasm'));
  });
});

describe('%pragma pocketasm regs', () => {
  const OPS = ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp', 'mov'], PAIRS = ['al, bh', 'ax, bx', 'ecx, edx'];
  const all = OPS.flatMap((op) => PAIRS.map((p) => `${op} ${p}`));
  const hex = (src) => { const r = assemble(src, { syntax: 'nasm' }); assert.deepEqual(r.errors, []); return Buffer.from(r.bytes).toString('hex'); };

  it('r,rm: the other encoding from that line on; rm,r: back; only between registers', () => {
    assert.equal(hex('mov ax, bx\n%pragma pocketasm regs r,rm ; note\nmov ax, bx\nxor cl, dh\nmov [bx], ax\nadd ax, [bx]\nadd [bx], ax\ntest ax, bx\n%pragma pocketasm regs rm, r\nmov ax, bx\n'),
      '89d8' + '8bc3' + '32ce' + '8907' + '0307' + '0107' + '85d8' + '89d8');
    assert.equal(hex('%macro m 0\n%pragma pocketasm regs r,rm\nmov ax, bx\n%endmacro\nm\n'), '8bc3', 'in a macro');
  });
  it('other pragmas are ignored, an unknown pocketasm one is an error with its line', () => {
    assert.equal(hex('%pragma limit x\nmov ax, bx\n'), '89d8');
    const r = assemble('nop\n%pragma pocketasm regz r,rm\n', { syntax: 'nasm' });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].line, 2);
  });
  it('becomes a comment when the source is converted to FASM', () => {
    const fasm = nasmToFasm('%pragma pocketasm regs r,rm ; note\nmov ax, bx\n');
    assert.match(fasm, /^; %pragma pocketasm regs r,rm +; note\nmov ax, bx\n$/);
    assert.deepEqual(assemble(fasm, { syntax: 'fasm' }).errors, []);
  });
  it('nasm reads the line without a warning, and disassembles both encodings to the same text', { skip: skipUnless('nasm', ['-v']) }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'pragma-')), src = `%pragma pocketasm regs r,rm\n${all.join('\n')}\n`;
    writeFileSync(join(dir, 'a.asm'), src);
    const n = spawnSync('nasm', ['-w+all', '-f', 'bin', '-o', join(dir, 'a.bin'), join(dir, 'a.asm')], { encoding: 'utf8' });
    assert.equal(n.status, 0, n.stderr);
    assert.equal(n.stderr, '');
    const text = (f) => { const d = spawnSync('ndisasm', ['-b16', f], { encoding: 'utf8' }); assert.equal(d.status, 0, d.stderr); return d.stdout.trim().split('\n').map((l) => l.slice(28).trim()); };
    writeFileSync(join(dir, 'b.bin'), Buffer.from(hex(src), 'hex'));
    assert.notEqual(hex(src), readFileSync(join(dir, 'a.bin')).toString('hex'));
    assert.deepEqual(text(join(dir, 'b.bin')), text(join(dir, 'a.bin')));
    assert.equal(text(join(dir, 'b.bin')).length, all.length);
  });
});

describe('strict (NASM: an immediate keeps the size as written)', { skip: skipUnless('nasm', ['-v']) }, () => {
  it('encodes like nasm', () => {
    const src = ['org 100h', ...['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp'].flatMap((op) => ['ax', 'bx', 'word [bx]'].flatMap((d) => [`${op} ${d}, strict word 5`, `${op} ${d}, strict byte 5`, `${op} ${d}, 5`])),
      'cmp eax, strict dword 5', 'add ecx, strict dword -1', 'push strict word 5', 'push strict byte 5', 'push strict dword 5', 'imul ax, bx, strict word 3', 'cmp ax, strict word l', 'l:'].join('\n') + '\n';
    const dir = mkdtempSync(join(tmpdir(), 'strict-'));
    writeFileSync(join(dir, 'a.asm'), src);
    const n = spawnSync('nasm', ['-f', 'bin', '-o', join(dir, 'a.bin'), join(dir, 'a.asm')], { encoding: 'utf8' });
    assert.equal(n.status, 0, n.stderr);
    const r = assemble(src, { syntax: 'nasm' });
    assert.deepEqual(r.errors, []);
    assert.equal(Buffer.from(r.bytes).toString('hex'), readFileSync(join(dir, 'a.bin')).toString('hex'));
  });
});
