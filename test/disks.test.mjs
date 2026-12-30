// Which drive letters a project's disks get (js/disks.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { placeDisks, projectLetters, freeLetter } from '../js/disks.js';

describe('disks: drive letters', () => {
  const at = (letters, taken = []) => placeDisks(letters.map((letter) => ({ letter })), new Set(taken)).map((x) => x.letter);
  it('keeps each disk\'s letter; the project\'s own drives come first', () => {
    assert.deepEqual(at(['D', 'F']), ['D', 'F']);
    assert.deepEqual(at(['D'], ['D']), ['E']);
    assert.deepEqual(at(['D', 'E'], ['D']), ['F', 'E'], 'the one that has to move takes a free letter, not another disk\'s');
    assert.deepEqual(at(['D', 'D']), ['D', 'E']);
    assert.deepEqual(at(['D'], [...'DEFGHIJKLMNOPQRSTUVWXYZ']), [null]);
  });
  it('reads the letters of pasm.json', () => {
    assert.deepEqual([...projectLetters({ drives: { 'd:': 'a', F: 'b' } })], ['D', 'F']);
    assert.deepEqual([...projectLetters({ drives: 'broken' })], []);
    assert.equal(freeLetter(new Set(['D', 'F'])), 'E');
  });
});
