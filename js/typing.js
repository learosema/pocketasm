// typing.js - text from a device's on-screen keyboard as key presses of the emulated PC. Phones often report no usable
// key in `keydown`, so the app reads what changed in a hidden text field, and these functions turn it into keys.
import { UNI_TO_CP437 } from './cp437.js';

/** What the hidden field holds before the cursor: something for Backspace to delete. (No letters: no word suggestions.) */
export const FILLER = '- - - - - - - - ';

// US layout: the character without and with Shift
const PAIRS = { Backquote: '`~', Minus: '-_', Equal: '=+', BracketLeft: '[{', BracketRight: ']}', Backslash: '\\|', Semicolon: ';:', Quote: '\'"',
  Comma: ',<', Period: '.>', Slash: '/?' };
const KEYS = new Map([[' ', { code: 'Space', key: ' ' }], ['\n', { code: 'Enter', key: 'Enter' }], ['\t', { code: 'Tab', key: 'Tab' }], ['\b', { code: 'Backspace', key: 'Backspace' }]]);
const pair = (code, [plain, shifted]) => { KEYS.set(plain, { code, key: plain }); KEYS.set(shifted, { code, key: shifted, shift: true }); };
for (const [code, chars] of Object.entries(PAIRS)) pair(code, chars);
[...'1234567890'].forEach((d, i) => pair('Digit' + d, [d, '!@#$%^&*()'[i]]));
for (const c of 'abcdefghijklmnopqrstuvwxyz') pair('Key' + c.toUpperCase(), [c, c.toUpperCase()]);
// what keyboards make of plain characters
const PLAIN = { '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u201e': '"', '\u2013': '-', '\u2014': '-', '\u00a0': ' ', '\u2026': '...' };

/**
 * The key for a character: { code, key, shift }. One that isn't on a US keyboard but in code page 437 (ä) has no code,
 * like Alt with digits on a PC; null: the PC doesn't have it.
 */
export function charKey(ch) {
  const k = KEYS.get(ch);
  if (k) return k;
  const b = UNI_TO_CP437.get(ch);
  return b >= 128 ? { code: '', key: String.fromCharCode(b) } : null;
}

/** The characters typed when the field's text changed from `before` to `after`; '\b' for each deleted one. */
export function typedText(before, after) {
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same++;
  return '\b'.repeat([...before.slice(same)].length) + after.slice(same).replace(/\r\n?/g, '\n');
}

/**
 * Presses keys one after the other, each for a moment, so programs that watch the keys themselves see them too.
 * send(code, key, down); shiftHeld(): Shift is already down; onKey(): after each character.
 */
export class Typist {
  constructor({ send, shiftHeld = () => false, onKey = () => {}, hold = 30, later = (f, ms) => setTimeout(f, ms) }) {
    Object.assign(this, { send, shiftHeld, onKey, hold, later });
    this.queue = []; this.busy = false;
  }
  type(text) {
    for (const c of text) for (const ch of PLAIN[c] ?? c) { const k = charKey(ch); if (k) this.queue.push(k); }
    if (!this.busy) this.next();
  }
  /** Presses a key after what was typed before it. */
  press(code, key) { this.queue.push({ code, key }); if (!this.busy) this.next(); }
  /** Forgets what wasn't typed yet. */
  clear() { this.queue = []; }
  next() {
    const k = this.queue.shift();
    this.busy = !!k;
    if (!k) return;
    const shift = k.shift && !this.shiftHeld();
    if (shift) this.send('ShiftLeft', '', true);
    this.send(k.code, k.key, true);
    this.later(() => {
      this.send(k.code, k.key, false);
      if (shift) this.send('ShiftLeft', '', false);
      this.onKey();
      this.next();
    }, this.hold);
  }
}
