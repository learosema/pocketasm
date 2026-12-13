import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base85Encode, base85Decode, qbasicBase85 } from '../js/export.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS, snippetText } from '../js/snippets.js';
import { snippetProgram } from './helpers.mjs';

describe('export', () => {
  describe('base85', () => {
    it('round-trips random data using only the QBasic-safe alphabet', () => {
      for (let n = 0; n < 300; n++) {
        const len = Math.floor(Math.random() * 40);
        const b = Uint8Array.from({ length: len }, () => Math.floor(Math.random() * 256));
        const e = base85Encode(b);
        assert.ok(!e.includes('"'));
        for (const ch of e) assert.ok(ch.charCodeAt(0) >= 35 && ch.charCodeAt(0) <= 119, `bad char ${ch}`);
        assert.deepEqual([...base85Decode(e, len)], [...b]);
      }
    });

    it('emits QBasic DATA lines', () => {
      assert.ok(qbasicBase85(new Uint8Array([1, 2, 3])).includes('DATA "'));
    });
  });
});

describe('built-in examples', () => {
  for (const ex of EXAMPLES) {
    it(`${ex.id} assembles and runs`, () => {
      const r = assemble(ex.code, { syntax: 'nasm' });
      assert.ok(r.ok, JSON.stringify(r.errors));
      const m = new Machine();
      m.load(r.bytes, r.org);
      const st = m.run(300000);
      assert.ok(['ok', 'wait', 'exit'].includes(st), `stopped with ${st}: ${m.cpu.error || m.stopReason || ''}`);
    });
  }
});

describe('built-in snippets', () => {
  for (const s of BUILTIN_SNIPPETS) {
    it(`${s.id} assembles`, () => {
      const r = assemble(snippetProgram(s), { syntax: 'nasm' });
      assert.deepEqual(r.errors, []);
    });
  }
});

describe('snippet insertion', () => {
  const skeleton = BUILTIN_SNIPPETS.find((s) => s.id === 'com-skeleton').code;

  it('inserts the whole template into an empty editor', () => {
    assert.equal(snippetText(skeleton, ''), skeleton);
    assert.equal(snippetText(skeleton, '  \n\n'), skeleton);
  });

  it('strips org/bits header lines when the editor already has code', () => {
    const t = snippetText(skeleton, 'org 100h\nnop\n');
    assert.doesNotMatch(t, /^\s*(org|bits)\b/m);
    assert.match(t, /^start:/);
    assert.match(t, /ret/);
  });

  it('strips FASM headers too and keeps comments', () => {
    assert.equal(snippetText('use16\norg 0\n; QBasic routine\n  retf 2\n', 'x'), '; QBasic routine\n  retf 2\n');
  });

  it('leaves plain code snippets alone', () => {
    const code = '        mov     ax, 0013h\n        int     10h\n';
    assert.equal(snippetText(code, 'org 100h'), code);
  });
});
