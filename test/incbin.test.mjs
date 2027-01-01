// NASM's incbin and FASM's file: the bytes of a file, as the real assemblers put them in.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemble } from '../js/asm.js';
import { nasmToFasm } from '../js/nasm.js';
import { FASM, ok, skipUnless } from './helpers.mjs';

const data = Uint8Array.from({ length: 40 }, (_, i) => i * 7);
const binary = (name) => (name === 'd.bin' ? data : null);
const NASM = ['incbin "d.bin"', "incbin 'd.bin', 30", 'incbin "d.bin", 4, 3', 'incbin "d.bin", 38, 10', 'incbin "d.bin", 50',
  'a: incbin "d.bin", 1, 2\n dw a', 'b incbin "d.bin", 1, 2\n dw b', 'times 2 incbin "d.bin", 0, 2', 'file: db 1\n mov ax, [file]'];
const FASM_SRC = ["file 'd.bin'", "file 'd.bin':30", "file 'd.bin':4,3", "file 'd.bin',5", "a: file 'd.bin':1,2\n dw a", "a file 'd.bin':1,2\n mov al, [a]", "times 2 file 'd.bin':0,2"];

/** What the real assembler makes of `src`, with d.bin beside it. */
function real(cmd, args, src) {
  const dir = mkdtempSync(join(tmpdir(), 'incbin-'));
  writeFileSync(join(dir, 'd.bin'), data);
  writeFileSync(join(dir, 'a.asm'), src + '\n');
  const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr + src);
  return readFileSync(join(dir, 'a.bin')).toString('hex');
}
const mine = (src, syntax) => Buffer.from(ok('org 100h\n' + src, { syntax, binary }).bytes).toString('hex');

describe('incbin and file', () => {
  it('NASM: incbin, as nasm does it', { skip: skipUnless('nasm', ['-v']) }, () => {
    for (const src of NASM) assert.equal(mine(src, 'nasm'), real('nasm', ['-f', 'bin', '-o', 'a.bin', 'a.asm'], 'org 100h\n' + src), src);
  });
  it('FASM: file, as fasm does it', { skip: skipUnless(FASM) }, () => {
    for (const src of FASM_SRC) assert.equal(mine(src, 'fasm'), real(FASM, ['a.asm', 'a.bin'], 'org 100h\n' + src), src);
  });
  it('is file after the conversion to FASM', { skip: skipUnless(FASM) }, () => {
    for (const src of NASM.filter((s) => !/, 38, 10|, 50|\[file\]|^file/.test(s))) { // (FASM refuses what is outside of the file)
      const fasm = nasmToFasm('org 100h\n' + src);
      assert.equal(mine(fasm.replace('org 100h', ''), 'fasm'), mine(src, 'nasm'), fasm);
    }
  });
  it('says what is wrong', () => {
    const msg = (src, opts = { syntax: 'nasm', binary }) => assemble(src, opts).errors[0]?.msg;
    assert.match(msg('incbin "no.bin"'), /'no\.bin' not found/);
    assert.match(msg('incbin d.bin'), /a name in quotes/);
    assert.match(msg('incbin "d.bin"', { syntax: 'nasm' }), /not available here/);
    assert.match(msg("file 'd.bin':39,5", { syntax: 'fasm', binary }), /outside of the file/);
  });
  it('leaves file and incbin free as names, as before', () => {
    for (const syntax of ['fasm', 'nasm']) ok('org 100h\nfile db 5\n  mov al, [file]\n  mov dx, file', { syntax });
    ok('org 100h\nincbin db 5\n  mov al, [incbin]', { syntax: 'fasm' });
  });
  it('takes a megabyte', () => {
    const big = new Uint8Array(1 << 20).fill(5);
    const r = ok('incbin "big"\ndb 1', { syntax: 'nasm', binary: () => big });
    assert.deepEqual([r.bytes.length, r.bytes[big.length - 1], r.bytes[big.length]], [big.length + 1, 5, 1]);
  });
});
