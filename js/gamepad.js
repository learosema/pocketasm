// gamepad.js - a game controller (Gamepad API, "standard" layout) as keys of the emulated PC. The mapping is per
// project (pasm.json "gamepad": { button: KeyboardEvent.code or "none" }), over the default below.

/** Buttons of the standard layout: name -> button indices (the d-pad also follows the left stick). */
export const BUTTONS = {
  up: [12], down: [13], left: [14], right: [15],
  a: [0], b: [1], x: [2], y: [3], l: [4], r: [5], select: [8], start: [9],
};
export const BUTTON_LABELS = {
  up: 'D-pad up', down: 'D-pad down', left: 'D-pad left', right: 'D-pad right', a: 'A', b: 'B', x: 'X', y: 'Y',
  l: 'L (shoulder)', r: 'R (shoulder)', select: 'Select / Back', start: 'Start',
};
export const DEFAULT_MAP = {
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  a: 'Space', b: 'ControlLeft', x: 'AltLeft', y: 'ShiftLeft', l: 'none', r: 'ShiftRight', select: 'Escape', start: 'Enter',
};
/** Keys a button can be: KeyboardEvent.code -> label. */
export const KEY_CHOICES = {
  none: '(nothing)', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Space: 'Space', Enter: 'Enter',
  Escape: 'Esc', Tab: 'Tab', Backspace: 'Backspace', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', ControlLeft: 'Ctrl', AltLeft: 'Alt',
  ...Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => ['Key' + c, c])),
  ...Object.fromEntries([...'0123456789'].map((c) => ['Digit' + c, c])),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['F' + (i + 1), 'F' + (i + 1)])),
};

/** The mapping of a project: the default, with pasm.json's "gamepad" entries (valid ones) over it. */
export function resolveMap(config) {
  const map = { ...DEFAULT_MAP };
  const c = config && typeof config === 'object' ? config : {};
  for (const [k, v] of Object.entries(c)) if (k in BUTTONS && typeof v === 'string' && v in KEY_CHOICES) map[k] = v;
  return map;
}

/** KeyboardEvent.key for a code (what the BIOS needs for the ASCII value). */
export function keyOf(code) {
  if (code === 'Space') return ' ';
  if (/^Key[A-Z]$/.test(code)) return code[3].toLowerCase();
  if (/^Digit\d$/.test(code)) return code[5];
  return { Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace' }[code] || code;
}

/**
 * Polls the controllers and turns button changes into key events: send(code, key, down). poll() is called once per
 * frame; getPads defaults to navigator.getGamepads.
 */
export class GamepadInput {
  constructor(send, { getPads = () => (navigator.getGamepads ? [...navigator.getGamepads()] : []) } = {}) {
    this.send = send;
    this.getPads = getPads;
    this.map = { ...DEFAULT_MAP };
    this.held = new Map(); // code -> held (by any button of any pad)
  }

  setMap(map) { this.releaseAll(); this.map = map; }

  releaseAll() {
    for (const [code, on] of this.held) if (on) this.send(code, keyOf(code), false);
    this.held.clear();
  }

  /** The names of the connected controllers. */
  connected() { return this.getPads().filter(Boolean).map((p) => p.id); }

  poll() {
    const want = new Map();
    for (const pad of this.getPads()) {
      if (!pad) continue;
      const pressed = (i) => !!pad.buttons[i]?.pressed;
      const ax = pad.axes?.[0] ?? 0, ay = pad.axes?.[1] ?? 0;
      const stick = { left: ax < -0.5, right: ax > 0.5, up: ay < -0.5, down: ay > 0.5 };
      for (const [name, idx] of Object.entries(BUTTONS)) {
        const code = this.map[name];
        if (!code || code === 'none') continue;
        if (idx.some(pressed) || stick[name]) want.set(code, true);
        else if (!want.has(code)) want.set(code, false);
      }
    }
    for (const [code, on] of want) {
      if (!!this.held.get(code) === on) continue;
      this.held.set(code, on);
      this.send(code, keyOf(code), on);
    }
    // a controller that went away: its keys come up
    for (const [code, on] of this.held) if (on && !want.has(code)) { this.held.set(code, false); this.send(code, keyOf(code), false); }
  }
}
