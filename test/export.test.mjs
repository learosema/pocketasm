import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { base85Encode, base85Decode, qbasicBase85 } from '../js/export.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { EXAMPLES } from '../js/examples.js';
import { BUILTIN_SNIPPETS } from '../js/snippets.js';
import { SNIPPET_DOCS, firstSentence } from '../js/snippet-docs.js';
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

describe('snippet pages', () => {
  it('every built-in snippet is described, and points to others that exist', () => {
    const ids = BUILTIN_SNIPPETS.map((s) => s.id);
    assert.deepEqual(Object.keys(SNIPPET_DOCS).sort(), [...ids].sort());
    for (const [id, d] of Object.entries(SNIPPET_DOCS)) {
      assert.ok(d.text.length > 20 && d.changes, id);
      assert.deepEqual(d.see.filter((x) => x === id || !ids.includes(x)), [], id);
    }
    assert.equal(firstSentence('Reads 3.5 bytes. Then more.'), 'Reads 3.5 bytes.');
    assert.equal(firstSentence('no end'), 'no end');
  });
});
