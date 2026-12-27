// Differential test: assemble ~13,800 one-line programs with nasm and with js/asm.js and compare the bytes.
import { describe, it } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assemble } from '../js/asm.js';
import assert from 'node:assert/strict';
import { skipUnless } from './helpers.mjs';
import { makeTool, compareLines, compareJumps, formatDiffs } from './differential.mjs';

import { lines } from './instr_lines.mjs';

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
    .replace(/^(jmp|call) far dword (\[.*\])$/, '$1 far $2')
    .replace(/^(jmp|call) (\d+h):(\d+h)$/, '$1 0x$2:0x$3')
    .replace(/^dd 1234h:5678h$/, 'dd 0x12345678'), // far pointer: offset 5678h first, then segment 1234h
});

// the same lines in 32-bit code (bits 32): the operand and address size prefixes swap roles
const nasm32 = makeTool({
  name: 'nasm32', cmd: 'nasm', args: (f, o) => ['-f', 'bin', f, '-o', o], syntax: 'nasm',
  header: ['bits 32', 'target equ 0x234', 'org 0x100'], mineHeader: ['bits 32', 'target equ 0x234', 'org 0x100'],
  toRef: (s) => nasm.toRef(s.replace(/^(jmp|call) far dword (\[.*\])$/, '$1 word far $2')), // 16:16 in 32-bit code
});

describe('assembler vs nasm (instruction variants)', { skip: skipUnless('nasm', ['-v']) }, () => {
  it(`encodes ${arr.length} instructions like nasm`, () => {
    const r = compareLines(nasm, arr);
    const unexpected = r.diffs.filter((d) => !KNOWN.has(d.line));
    assert.ok(r.total > arr.length * 0.9, `only ${r.total} of ${arr.length} lines compared, ${r.rejected} rejected by nasm`);
    assert.equal(unexpected.length, 0, formatDiffs(unexpected, 'nasm'));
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
