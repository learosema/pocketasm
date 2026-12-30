// x86.js - constants shared by the UI and the emulator core facade

export const CF = 1, PF = 4, AF = 16, ZF = 64, SF = 128, TF = 256, IF = 512, DF = 1024, OF = 2048;
export const ES = 0, CS = 1, SS = 2, DS = 3, FS = 4, GS = 5;
export const BIOS_SEG = 0xf000;
export const BIOS_BASE = 0xff00; // F000:FF00 + n is the default handler stub of interrupt n
export const MEM_SIZE = 0x100000 + 16;

export const DOS_SEG = 0x01a2; // where the first DOS program gets its PSP (as in DOSBox), unless pasm.json's run.segment says something else
export const DOS_SEG_MIN = 0xa0, DOS_SEG_MAX = 0x9000;
/** A segment as in pasm.json ("1000h", "0x1000" or the number 4096): null if there is none, NaN if it isn't one. */
export function parseSegment(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim(), m = /^(?:0x([0-9a-f]+)|([0-9a-f]+)h)$/i.exec(s);
  const n = m ? parseInt(m[1] ?? m[2], 16) : typeof v === 'number' ? v : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 0xffff ? n : NaN;
}

export const hex4 = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');

// PC scan codes (set 1) by KeyboardEvent.code
const SCANCODES = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17,
  KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d, KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21,
  KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36,
  AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a, F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44, F11: 0x57, F12: 0x58,
  ArrowUp: 0x48, ArrowLeft: 0x4b, ArrowRight: 0x4d, ArrowDown: 0x50, Home: 0x47, PageUp: 0x49, End: 0x4f, PageDown: 0x51, Insert: 0x52, Delete: 0x53,
};
export const keyToScancode = (code) => SCANCODES[code] || 0;

/** ASCII code for a KeyboardEvent.key (0 for keys without one). */
export function keyToAscii(key) {
  if (key.length === 1) return key.charCodeAt(0) & 0xff;
  return { Enter: 13, Backspace: 8, Escape: 27, Tab: 9 }[key] || 0;
}
