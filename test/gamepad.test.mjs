// Game controllers as keys: the mapping (default + pasm.json) and the key events from button changes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GamepadInput, resolveMap, keyOf, DEFAULT_MAP, BUTTONS, KEY_CHOICES } from '../js/gamepad.js';
import { keyToScancode } from '../js/x86.js';

const pad = (pressed = [], axes = [0, 0]) => ({ id: 'Test pad', buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: pressed.includes(i) })), axes });

describe('game controller', () => {
  it('maps the default buttons to keys the emulated keyboard knows', () => {
    for (const code of Object.values(DEFAULT_MAP)) if (code !== 'none') assert.ok(keyToScancode(code), code);
    for (const code of Object.keys(KEY_CHOICES)) if (code !== 'none') assert.ok(keyToScancode(code), `${code} has a scan code`);
    assert.deepEqual(Object.keys(DEFAULT_MAP).sort(), Object.keys(BUTTONS).sort());
  });

  it('takes the project mapping over the default, ignoring what it does not know', () => {
    const m = resolveMap({ a: 'KeyZ', b: 'none', bogus: 'KeyQ', x: 'NotAKey', y: 7 });
    assert.equal(m.a, 'KeyZ');
    assert.equal(m.b, 'none');
    assert.equal(m.x, DEFAULT_MAP.x);
    assert.equal(m.y, DEFAULT_MAP.y);
    assert.equal(resolveMap(undefined).a, 'Space');
  });

  it('sends a key down when a button is pressed and up when released, once', () => {
    let pads = [pad()];
    const events = [];
    const g = new GamepadInput((code, key, down) => events.push(`${code}:${key}:${down ? 'down' : 'up'}`), { getPads: () => pads });
    g.poll();
    assert.deepEqual(events, []);
    pads = [pad([0, 1])]; g.poll(); g.poll();
    assert.deepEqual(events, ['Space: :down', 'ControlLeft:ControlLeft:down']);
    pads = [pad([1])]; g.poll();
    assert.deepEqual(events.slice(2), ['Space: :up']);
  });

  it('follows the left stick like the d-pad, and releases everything when the controller goes away', () => {
    let pads = [pad([], [-0.9, 0.8])];
    const events = [];
    const g = new GamepadInput((code, key, down) => events.push(`${code}:${down}`), { getPads: () => pads });
    g.poll();
    assert.deepEqual(events.sort(), ['ArrowDown:true', 'ArrowLeft:true']);
    pads = [null]; g.poll();
    assert.deepEqual(events.slice(2).sort(), ['ArrowDown:false', 'ArrowLeft:false']);
  });

  it('a new mapping releases the held keys first', () => {
    const pads = [pad([0])];
    const events = [];
    const g = new GamepadInput((code, key, down) => events.push(`${code}:${down}`), { getPads: () => pads });
    g.poll();
    g.setMap(resolveMap({ a: 'KeyJ' }));
    g.poll();
    assert.deepEqual(events, ['Space:true', 'Space:false', 'KeyJ:true']);
  });

  it('gives the BIOS the ASCII of letters, digits, Space and Enter', () => {
    assert.deepEqual(['KeyQ', 'Digit7', 'Space', 'Enter', 'ShiftLeft'].map(keyOf), ['q', '7', ' ', 'Enter', 'ShiftLeft']);
  });
});
