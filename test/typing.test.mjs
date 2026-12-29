// Typing with a device's keyboard: characters as keys of a PC, changes of the hidden field, one key after the other.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { charKey, typedText, Typist, FILLER } from '../js/typing.js';

/** What a Typist sends for `text`, with time that passes by itself. */
function sent(text, opts = {}) {
  const log = [], timers = [];
  const t = new Typist({ send: (code, key, down) => log.push((down ? '+' : '-') + (code || key)), later: (f) => timers.push(f), ...opts });
  t.type(text);
  while (timers.length) timers.shift()();
  return log.join(' ');
}

describe('typing with a device\'s keyboard', () => {
  it('characters are the keys of a US keyboard, with Shift where it\'s needed', () => {
    assert.deepEqual(charKey('a'), { code: 'KeyA', key: 'a' });
    assert.deepEqual(charKey('A'), { code: 'KeyA', key: 'A', shift: true });
    assert.deepEqual(charKey('?'), { code: 'Slash', key: '?', shift: true });
    assert.deepEqual(charKey(')'), { code: 'Digit0', key: ')', shift: true });
    for (let c = 32; c < 127; c++) assert.ok(charKey(String.fromCharCode(c))?.code, String.fromCharCode(c));
  });
  it('other characters of code page 437 come without a key; the rest is left out', () => {
    assert.deepEqual(charKey('ä'), { code: '', key: '\x84' });
    assert.equal(charKey('😀'), null);
    assert.equal(sent('a😀b'), '+KeyA -KeyA +KeyB -KeyB');
  });
  it('typedText: what was typed or deleted, also when a word is replaced', () => {
    assert.equal(typedText(FILLER, FILLER + 'h'), 'h');
    assert.equal(typedText(FILLER + 'h', FILLER + 'he'), 'e');
    assert.equal(typedText(FILLER, FILLER.slice(0, -1)), '\b');
    assert.equal(typedText(FILLER + 'teh', FILLER + 'the '), '\b\bhe ');
    assert.equal(typedText(FILLER, FILLER + '\n'), '\n');
    assert.equal(typedText('x', 'x'), '');
  });
  it('presses one key after the other, with Shift around it unless it\'s down already', () => {
    assert.equal(sent('aB\n\b'), '+KeyA -KeyA +ShiftLeft +KeyB -KeyB -ShiftLeft +Enter -Enter +Backspace -Backspace');
    assert.equal(sent('B', { shiftHeld: () => true }), '+KeyB -KeyB');
    assert.equal(sent('“’'), '+ShiftLeft +Quote -Quote -ShiftLeft +Quote -Quote');
  });
});
