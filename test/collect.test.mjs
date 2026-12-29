// Collecting the programs inside a program (js/collect.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collectPrograms } from '../js/collect.js';
import { Machine } from '../js/core/machine.js';
import { Drive } from '../js/core/dosfs.js';
import { dataBehind, partsFolder } from '../js/packers.js';
import { asm, word, part, demo, demoExe } from './parts_demo.mjs';

function run(com, { files = {}, collect = true, jit = false } = {}) {
  const m = new Machine(), d = new Drive(), found = [];
  for (const [name, bytes] of Object.entries(files)) d.put(name, bytes);
  m.dos.mount('C', d);
  m.jitEnabled = jit;
  m.load(com, 0x100);
  const stop = collect ? collectPrograms(m, (p) => found.push(p)) : null;
  assert.equal(m.run(3e6), 'exit', m.cpu.error);
  stop?.();
  return { found, output: m.output };
}

describe('collecting the programs inside a program', () => {
  const PART = part('one'), IMAGE = PART.subarray(word(PART, 8) * 16);

  it('a part with relocations is the same file again, also with the JIT', () => {
    assert.ok(word(PART, 6) > 1);
    for (const jit of [false, true]) {
      const { found, output } = run(demo(PART), { jit });
      assert.equal(output, 'one ');
      assert.equal(found.length, 1);
      assert.deepEqual(found[0].bytes, PART);
      assert.ok(found[0].exe);
      assert.equal(found[0].placed, null);
    }
  });

  it('without the signature (demos hide it), and with an incomplete copy of the header before the real one', () => {
    const hidden = PART.slice(); hidden[0] = 0xeb; hidden[1] = 0xfa;
    assert.deepEqual(run(demo(hidden, { header: 'twice' })).found.map((p) => p.bytes), [PART]);
  });

  it('a part that starts more than once is one file', () => {
    const { found, output } = run(demo(PART, { times: 3 }));
    assert.equal(output, 'one one one ');
    assert.equal(found.length, 1);
  });

  it('no header in memory: the image as it was read from the file, for its place in memory', () => {
    const { found, output } = run(demo(PART, { header: 'wiped', from: 'file' }), { files: { 'DATA.BIN': IMAGE } });
    assert.equal(output, 'one ');
    const [{ bytes, image, placed }] = found;
    assert.equal(bytes.length - image, IMAGE.length);
    for (const at of [0x0e, 0x14, 0x16]) assert.equal(word(bytes, at), word(PART, at));
    const at = word(PART, word(PART, 0x18)) + word(PART, word(PART, 0x18) + 2) * 16;
    assert.equal(word(bytes, image + at) - placed, word(IMAGE, at));
  });

  it('no header, and not read from a file: up to the stack', () => {
    const [{ bytes, image, placed }] = run(demo(PART, { header: 'wiped' })).found;
    assert.ok(placed);
    assert.ok(bytes.length - image >= IMAGE.length - 16 && bytes.length - image < IMAGE.length + 512);
  });

  it('a program started with INT 21h/4Bh is a file already; nothing is collected unless asked for', () => {
    const start = asm(`org 100h
 mov bx, 1000h
 mov ah, 4Ah
 int 21h
 mov [pb+4], cs
 mov dx, name_
 mov bx, pb
 mov ax, 4B00h
 int 21h
 mov ax, 4C00h
 int 21h
name_ db 'C:\\PART.EXE', 0
pb dw 0, 80h, 0, 5Ch, 0, 6Ch, 0
`);
    const { found, output } = run(start, { files: { 'PART.EXE': PART } });
    assert.equal(output, 'one ');
    assert.deepEqual(found, []);
    assert.equal(run(demo(PART), { collect: false }).output, 'one ');
  });

  it('stepping over the start collects too', () => {
    const m = new Machine(), found = [];
    m.load(demo(PART), 0x100);
    collectPrograms(m, (p) => found.push(p));
    for (let i = 0; i < 20000 && !found.length; i++) m.stepOne();
    assert.deepEqual(found.map((p) => p.bytes), [PART]);
  });

  it('data behind the program of an .exe, but not its other half for Windows or a DOS extender', () => {
    const com = demo(PART), exe = demoExe(com, 70000);
    assert.equal(dataBehind(exe), 70000);
    assert.equal(dataBehind(demoExe(com)), 0);
    assert.equal(dataBehind(com), 0);
    const end = 32 + com.length;
    const bound = exe.slice(); bound[end] = 0x42; bound[end + 1] = 0x57; // (BW: DOS/4GW's)
    assert.equal(dataBehind(bound), 0);
    const le = exe.slice(); le[0x18] = 0x40; le[0x3c] = 0x00; le[0x3d] = 0xf0; le[0x3e] = 0; le[0x3f] = 0; le[0xf000] = 0x4c; le[0xf001] = 0x45;
    assert.equal(dataBehind(le), 0);
    assert.equal(partsFolder('SECOND.EXE'), 'SECOND_P');
    assert.equal(partsFolder('longname.exe'), 'longna_p');
  });
});
