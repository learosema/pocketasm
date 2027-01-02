// tools/tpu.mjs: the routines of a Turbo Pascal 7 unit, for their fingerprints (#123).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readTpu } from '../tools/tpu.mjs';
import { fingerprints, matcher } from '../js/fingerprints.js';

/* a unit "Demo" with one code block: Fill (a far call to fill in), a routine without a name, and an inline one */
function unit() {
  const u = new Uint8Array(0x200), w = (at, v) => { u[at] = v & 0xff; u[at + 1] = v >> 8; };
  const text = (at, s) => { u[at] = s.length; u.set(Buffer.from(s), at + 1); };
  u.set(Buffer.from('TPUQ'));
  const [own, hash, pmt, cmt, end, symbols] = [0x40, 0x60, 0x80, 0x98, 0xa0, 0xb0];
  const fill = [0x55, 0x89, 0xe5, 0x9a, 0, 0, 0, 0, 0xfc, 0x30, 0xc0, 0xf3, 0xaa, 0x8b, 0x46, 0x06, 0x01, 0xc1, 0x5d, 0xcb];
  const rest = [0x31, 0xc0, 0xcb];
  for (const [at, v] of [[0x08, own], [0x0a, hash], [0x0c, pmt], [0x0e, cmt], [0x10, end], [0x1c, symbols], [0x22, fill.length + rest.length], [0x26, 8]]) w(at, v);
  text(own + 3, 'Demo');
  w(hash, 2); w(hash + 2, 0x68); w(hash + 4, 0x74); // two chains
  w(0x68, 0); u[0x6a] = 0x52; text(0x6b, 'Fill'); u[0x70] = 1; w(0x72, 0);
  w(0x74, 0); u[0x76] = 0x52; text(0x77, 'Inl'); u[0x7b] = 2; w(0x7d, 16);
  w(pmt + 4, 0); w(pmt + 6, 0); w(pmt + 8 + 4, 0); w(pmt + 8 + 6, fill.length); w(pmt + 16 + 4, 0xffff);
  w(cmt + 2, fill.length + rest.length); w(cmt + 4, 8);
  u.set([...fill, ...rest], 0xb0);
  u.set([0, 0x30, 0, 0, 0, 0, 4, 0], 0xb0 + 0x20); // a far pointer at 4
  return { bytes: u.subarray(0, 0xb0 + 0x30), fill };
}

describe('Turbo Pascal units', () => {
  const { bytes, fill } = unit();

  it('reads the code blocks, the places the linker fills in, and the routines with their names', () => {
    const [m] = readTpu(bytes);
    assert.equal(m.unit, 'Demo');
    assert.deepEqual([...m.segments[0].masked], [4, 5, 6, 7]);
    assert.deepEqual(m.publics.map((p) => [p.name, p.offset]), [['Demo.Fill', 0], ['', fill.length]]);
    // two units after each other, as in TURBO.TPL
    assert.equal(readTpu(Uint8Array.from([...bytes, ...bytes])).length, 2);
    assert.throws(() => readTpu(new Uint8Array(64)), /not a Turbo Pascal 7 unit/);
  });
  it('makes fingerprints that find the routine where it is linked', () => {
    const found = fingerprints(readTpu(bytes));
    assert.deepEqual(found.map((e) => [e[0], e[1]]), [['Demo_Fill', fill.length]]);
    const program = Uint8Array.from(fill);
    program.set([0x34, 0x12, 0x78, 0x56], 4); // the far address
    assert.equal(matcher(found).match(program, 0), 'Demo_Fill');
  });
});
