// machine.js - a tiny DOS-like PC: memory, VGA (text mode + mode 13h + DAC), keyboard, timer, BIOS/DOS services

import { CPU, CS, DS, ES, SS, IF, BIOS_SEG, BIOS_BASE, CF, ZF } from './cpu.js';

const TEXT_BASE = 0xb8000;
const VGA_BASE = 0xa0000;

/** The default VGA palette (6-bit components), generated algorithmically. */
export function defaultPalette() {
  const p = new Uint8Array(768);
  const set = (i, r, g, b) => { p[i * 3] = r; p[i * 3 + 1] = g; p[i * 3 + 2] = b; };
  const ega = [[0, 0, 0], [0, 0, 42], [0, 42, 0], [0, 42, 42], [42, 0, 0], [42, 0, 42], [42, 21, 0], [42, 42, 42],
    [21, 21, 21], [21, 21, 63], [21, 63, 21], [21, 63, 63], [63, 21, 21], [63, 21, 63], [63, 63, 21], [63, 63, 63]];
  ega.forEach((c, i) => set(i, ...c));
  [0, 5, 8, 11, 14, 17, 20, 24, 28, 32, 36, 40, 45, 50, 56, 63].forEach((v, i) => set(16 + i, v, v, v));
  const levels = [[0, 16, 31, 47, 63], [31, 39, 47, 55, 63], [45, 49, 54, 58, 63], [0, 7, 14, 21, 28], [14, 17, 21, 24, 28],
    [20, 22, 24, 26, 28], [0, 4, 8, 12, 16], [8, 10, 12, 14, 16], [11, 12, 13, 15, 16]];
  levels.forEach((lv, g) => {
    const mn = lv[0], mx = lv[4];
    for (let i = 0; i < 24; i++) {
      const seg = Math.floor(i / 4), j = i % 4;
      let r, gg, b;
      switch (seg) {
        case 0: r = lv[j]; gg = mn; b = mx; break;
        case 1: r = mx; gg = mn; b = lv[4 - j]; break;
        case 2: r = mx; gg = lv[j]; b = mn; break;
        case 3: r = lv[4 - j]; gg = mx; b = mn; break;
        case 4: r = mn; gg = mx; b = lv[j]; break;
        default: r = mn; gg = lv[4 - j]; b = mx;
      }
      set(32 + g * 24 + i, r, gg, b);
    }
  });
  return p;
}

// PC scan codes (set 1) by KeyboardEvent.code
const SCANCODES = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
  Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17,
  KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d, KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21,
  KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a, Backslash: 0x2b,
  KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36,
  AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a, F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  ArrowUp: 0x48, ArrowLeft: 0x4b, ArrowRight: 0x4d, ArrowDown: 0x50, Home: 0x47, PageUp: 0x49, End: 0x4f, PageDown: 0x51, Insert: 0x52, Delete: 0x53,
};
export const keyToScancode = (code) => SCANCODES[code] || 0;

export class Machine {
  constructor() {
    this.mem = new Uint8Array(0x100000 + 16);
    this.cpu = new CPU(this.mem, {
      portIn: (p, sz) => this.portIn(p, sz),
      portOut: (p, sz, v) => this.portOut(p, sz, v),
      hle: (cpu, n) => this.hle(n),
    });
    this._ipf = 20000; // instructions per virtual video frame (70 Hz)
    this.breakpoints = new Set();
    this.onOutput = null;
    this.stopOnInt3 = true;
    this.reset();
  }

  /** Instructions per virtual video frame. Changing it rescales the pending timer tick, so it applies at once. */
  get ipf() { return this._ipf; }
  set ipf(v) {
    const old = this._ipf;
    this._ipf = v;
    const icount = this.cpu.icount;
    if (old && this.nextTick > icount) {
      this.nextTick = icount + (this.nextTick - icount) * (v / old);
      this.nextEvent = Math.min(this.nextEvent, this.nextTick);
    }
  }

  reset() {
    const m = this.mem;
    m.fill(0);
    const cpu = this.cpu;
    cpu.reset();
    // interrupt vector table: every vector points to its stub in the BIOS segment, which holds an IRET
    for (let n = 0; n < 256; n++) {
      m[n * 4] = (BIOS_BASE + n) & 0xff; m[n * 4 + 1] = (BIOS_BASE + n) >> 8;
      m[n * 4 + 2] = BIOS_SEG & 0xff; m[n * 4 + 3] = BIOS_SEG >> 8;
      m[(BIOS_SEG << 4) + BIOS_BASE + n] = 0xcf;
    }
    this.exited = false;
    this.exitCode = 0;
    this.stopReason = '';
    this.mode = 0x03;
    this.cursorX = 0; this.cursorY = 0; this.textAttr = 0x07;
    this.pal = defaultPalette();
    this.dacWriteIdx = 0; this.dacReadIdx = 0; this.dacPhase = 0; this.dacReadPhase = 0; this.pelMask = 0xff;
    this.keyBuf = [];
    this.scanQueue = [];
    this.lastScan = 0;
    this.keyShift = 0;
    this.nextTick = 0;
    this.ticks = 0;
    this.vframes = 0;
    this.hooked9 = false;
    this.output = '';
    this.clearText();
    this.skipBreakpointOnce = false;
    this.paletteVersion = 0;
    this.nextEvent = 0;
    this.timerPending = false;
    this.until = null;
  }

  /** Load an assembled program. org 0x100 -> .COM style, 0x7C00 -> boot sector style, anything else: raw at 1000:org */
  load(bytes, org) {
    this.reset();
    const cpu = this.cpu;
    let seg = 0x1000;
    if (org === 0x7c00) seg = 0;
    const base = (seg << 4) + org;
    if (base + bytes.length > 0x9ffff) throw new Error('Program does not fit into conventional memory');
    this.mem.set(bytes, base);
    for (let i = 0; i < 6; i++) cpu.s[i] = seg;
    cpu.ip = org;
    if (org === 0x100) {
      // PSP: INT 20h at offset 0, empty command line, return address 0000 on the stack
      this.mem[(seg << 4)] = 0xcd; this.mem[(seg << 4) + 1] = 0x20;
      this.mem[(seg << 4) + 0x80] = 0; this.mem[(seg << 4) + 0x81] = 0x0d;
      cpu.r[4] = 0xfffe;
      this.mem[(seg << 4) + 0xfffe] = 0; this.mem[(seg << 4) + 0xffff] = 0;
    } else {
      cpu.r[4] = org === 0x7c00 ? 0x7c00 : 0xfffe;
    }
    cpu.s[SS] = seg;
    cpu.fl = 0x202;
    this.loadBase = base;
    this.loadSeg = seg;
  }

  /* ------------------------------------------------------------ text screen */

  clearText() {
    for (let i = 0; i < 4000; i += 2) { this.mem[TEXT_BASE + i] = 0x20; this.mem[TEXT_BASE + i + 1] = 0x07; }
    this.cursorX = 0; this.cursorY = 0;
  }

  putChar(ch) {
    const m = this.mem;
    if (ch === 7) return;
    if (ch === 8) { if (this.cursorX > 0) this.cursorX--; return; }
    if (ch === 13) { this.cursorX = 0; return; }
    if (ch === 10) { this.cursorY++; }
    else {
      const o = TEXT_BASE + (this.cursorY * 80 + this.cursorX) * 2;
      m[o] = ch; m[o + 1] = this.textAttr;
      if (++this.cursorX >= 80) { this.cursorX = 0; this.cursorY++; }
    }
    if (this.cursorY >= 25) {
      m.copyWithin(TEXT_BASE, TEXT_BASE + 160, TEXT_BASE + 4000);
      for (let i = 3840; i < 4000; i += 2) { m[TEXT_BASE + i] = 0x20; m[TEXT_BASE + i + 1] = this.textAttr; }
      this.cursorY = 24;
    }
  }

  setMode(mode) {
    mode &= 0x7f;
    if (mode === 0x13) {
      this.mode = 0x13;
      this.mem.fill(0, VGA_BASE, VGA_BASE + 64000);
    } else {
      this.mode = 0x03;
      this.clearText();
    }
    this.pal = defaultPalette();
    this.paletteVersion++;
  }

  /* ------------------------------------------------------------ keyboard and timer */

  /** Called by the UI on key events. `code` is KeyboardEvent.code, `key` KeyboardEvent.key. */
  key(code, key, down) {
    const sc = keyToScancode(code);
    if (sc) {
      this.scanQueue.push(down ? sc : sc | 0x80);
      this.nextEvent = 0;
    }
    if (!down) return;
    let ascii = 0;
    if (key.length === 1) ascii = key.charCodeAt(0) & 0xff;
    else if (key === 'Enter') ascii = 13; else if (key === 'Backspace') ascii = 8; else if (key === 'Escape') ascii = 27; else if (key === 'Tab') ascii = 9;
    this.keyBuf.push(((sc || 0) << 8) | ascii);
    if (this.keyBuf.length > 15) this.keyBuf.shift();
  }

  vectorHooked(n) { return !(this.mem[n * 4 + 2] === (BIOS_SEG & 0xff) && this.mem[n * 4 + 3] === (BIOS_SEG >> 8) && this.mem[n * 4] === ((BIOS_BASE + n) & 0xff) && this.mem[n * 4 + 1] === ((BIOS_BASE + n) >> 8)); }

  /** Hardware events that depend on the instruction counter (timer ticks, keyboard IRQ). */
  events() {
    const cpu = this.cpu;
    const period = this.ipf * (70 / 18.2);
    if (cpu.icount >= this.nextTick) {
      this.ticks++;
      this.nextTick = cpu.icount + period;
      this.timerPending = true;
    }
    if (cpu.fl & IF) {
      if (this.scanQueue.length) {
        this.lastScan = this.scanQueue.shift();
        if (this.vectorHooked(9)) { cpu.halted = false; cpu.intr(9); return; }
      }
      if (this.timerPending) {
        this.timerPending = false;
        if (this.vectorHooked(8)) { cpu.halted = false; cpu.intr(8); return; }
        if (this.vectorHooked(0x1c)) { cpu.halted = false; cpu.intr(0x1c); return; }
      }
    }
    if (!this.vectorHooked(9)) while (this.scanQueue.length) this.lastScan = this.scanQueue.shift();
    this.nextEvent = Math.min(this.nextTick, cpu.icount + 2000);
  }

  /* ------------------------------------------------------------ ports */

  portIn(p, sz) {
    if (sz === 2) return this.portIn(p, 1) | (this.portIn(p + 1, 1) << 8);
    if (sz === 4) return (this.portIn(p, 2) | (this.portIn(p + 2, 2) << 16)) >>> 0;
    switch (p) {
      case 0x60: return this.lastScan;
      case 0x61: return 0;
      case 0x3c6: return this.pelMask;
      case 0x3c7: return 0;
      case 0x3c8: return this.dacWriteIdx;
      case 0x3c9: {
        const v = this.pal[this.dacReadIdx * 3 + this.dacReadPhase];
        if (++this.dacReadPhase === 3) { this.dacReadPhase = 0; this.dacReadIdx = (this.dacReadIdx + 1) & 0xff; }
        return v;
      }
      case 0x3da: {
        // vertical retrace is active during the last 10% of each virtual video frame
        const t = this.cpu.icount % this.ipf;
        const vr = t > this.ipf * 0.9 ? 8 : 0;
        const dd = vr || ((t >> 4) & 1) ? 1 : 0;
        return vr | dd;
      }
      case 0x40: return this.cpu.icount & 0xff;
      default: return 0xff;
    }
  }

  portOut(p, sz, v) {
    if (sz === 2) { this.portOut(p, 1, v & 0xff); this.portOut(p + 1, 1, (v >> 8) & 0xff); return; }
    if (sz === 4) { this.portOut(p, 2, v & 0xffff); this.portOut(p + 2, 2, v >>> 16); return; }
    switch (p) {
      case 0x3c6: this.pelMask = v; break;
      case 0x3c7: this.dacReadIdx = v; this.dacReadPhase = 0; break;
      case 0x3c8: this.dacWriteIdx = v; this.dacPhase = 0; break;
      case 0x3c9:
        this.pal[this.dacWriteIdx * 3 + this.dacPhase] = v & 63;
        this.paletteVersion++;
        if (++this.dacPhase === 3) { this.dacPhase = 0; this.dacWriteIdx = (this.dacWriteIdx + 1) & 0xff; }
        break;
      default: break;
    }
  }

  /* ------------------------------------------------------------ BIOS / DOS services (host side) */

  stop(reason) { this.exited = true; this.stopReason = reason; }

  /** Handles a software interrupt whose vector still points to the default stub. Returns false to block. */
  hle(n) {
    const cpu = this.cpu;
    const r = cpu.r;
    const ah = (r[0] >>> 8) & 0xff, al = r[0] & 0xff;
    const carry = (on) => cpu.setStackedFlags(CF, on ? CF : 0);
    switch (n) {
      case 0: this.stop('Divide error (INT 0)'); return true;
      case 3: return true;
      case 0x10: return this.int10(ah, al);
      case 0x16: {
        if (ah === 0 || ah === 0x10) {
          if (!this.keyBuf.length) { cpu.waiting = true; return false; }
          const k = this.keyBuf.shift();
          cpu.setReg(0, 2, k);
        } else if (ah === 1 || ah === 0x11) {
          if (this.keyBuf.length) { cpu.setReg(0, 2, this.keyBuf[0]); cpu.setStackedFlags(ZF, 0); } else cpu.setStackedFlags(ZF, ZF);
        } else if (ah === 2) cpu.setReg(0, 1, this.keyShift);
        return true;
      }
      case 0x1a:
        if (ah === 0) {
          const t = this.ticks >>> 0;
          cpu.setReg(1, 2, t >>> 16); cpu.setReg(2, 2, t & 0xffff); cpu.setReg(0, 1, 0);
        }
        return true;
      case 0x20: this.stop('Program terminated (INT 20h)'); this.exitCode = 0; return true;
      case 0x21: return this.int21(ah, al, carry);
      case 0x15:
        if (ah === 0x86) return true; // wait: ignored
        carry(true); return true;
      case 0x11: cpu.setReg(0, 2, 0x0021); return true;
      case 0x12: cpu.setReg(0, 2, 640); return true;
      default: return true;
    }
  }

  int10(ah, al) {
    const cpu = this.cpu;
    const r = cpu.r;
    switch (ah) {
      case 0x00: this.setMode(al); break;
      case 0x02: this.cursorY = (r[2] >>> 8) & 0xff; this.cursorX = r[2] & 0xff; break;
      case 0x03: cpu.setReg(2, 2, (this.cursorY << 8) | this.cursorX); cpu.setReg(1, 2, 0x0607); break;
      case 0x06: case 0x07: { // scroll window
        const lines = al, attr = (r[3] >>> 8) & 0xff;
        const top = (r[1] >>> 8) & 0xff, left = r[1] & 0xff, bottom = (r[2] >>> 8) & 0xff, right = r[2] & 0xff;
        const m = this.mem;
        const n = lines === 0 ? 99 : lines;
        for (let k = 0; k < n && k <= bottom - top + 1; k++) {
          for (let y = ah === 6 ? top : bottom; ah === 6 ? y <= bottom : y >= top; y += ah === 6 ? 1 : -1) {
            const src = ah === 6 ? y + 1 : y - 1;
            for (let x = left; x <= right; x++) {
              const o = TEXT_BASE + (y * 80 + x) * 2;
              if (lines !== 0 && src >= top && src <= bottom) { const s = TEXT_BASE + (src * 80 + x) * 2; m[o] = m[s]; m[o + 1] = m[s + 1]; }
              else { m[o] = 0x20; m[o + 1] = attr; }
            }
          }
          if (lines === 0) break;
        }
        break;
      }
      case 0x08: { const o = TEXT_BASE + (this.cursorY * 80 + this.cursorX) * 2; cpu.setReg(0, 2, (this.mem[o + 1] << 8) | this.mem[o]); break; }
      case 0x09: case 0x0a: {
        const cnt = r[1] & 0xffff;
        const attr = ah === 9 ? r[3] & 0xff : -1;
        for (let i = 0; i < cnt; i++) {
          const o = TEXT_BASE + (this.cursorY * 80 + ((this.cursorX + i) % 80)) * 2;
          this.mem[o] = al; if (attr >= 0) this.mem[o + 1] = attr;
        }
        break;
      }
      case 0x0c: // put pixel
        if (this.mode === 0x13) { const x = r[1] & 0xffff, y = r[2] & 0xffff; if (x < 320 && y < 200) this.mem[VGA_BASE + y * 320 + x] = al; }
        break;
      case 0x0d:
        if (this.mode === 0x13) { const x = r[1] & 0xffff, y = r[2] & 0xffff; cpu.setReg(0, 1, x < 320 && y < 200 ? this.mem[VGA_BASE + y * 320 + x] : 0); }
        break;
      case 0x0e: this.putChar(al); break;
      case 0x0f: cpu.setReg(0, 2, (80 << 8) | this.mode); cpu.setReg(3, 1, 0); break;
      case 0x10: this.int10Palette(al); break;
      case 0x13: { // write string: AL=mode, BL=attr, CX=len, DH/DL=row/col, ES:BP=string
        const len = r[1] & 0xffff;
        const save = [this.cursorX, this.cursorY];
        this.cursorY = (r[2] >>> 8) & 0xff; this.cursorX = r[2] & 0xff;
        let p = r[5] & 0xffff;
        for (let i = 0; i < len; i++) {
          const ch = cpu.rb(ES, p++);
          if (al & 2) { this.textAttr = cpu.rb(ES, p++); } else this.textAttr = r[3] & 0xff;
          this.putChar(ch);
        }
        this.textAttr = 0x07;
        if (!(al & 1)) { this.cursorX = save[0]; this.cursorY = save[1]; }
        break;
      }
      default: break;
    }
    return true;
  }

  int10Palette(al) {
    const cpu = this.cpu, r = cpu.r;
    switch (al) {
      case 0x10: { const i = r[3] & 0xffff & 0xff; this.pal[i * 3] = (r[2] >>> 8) & 63; this.pal[i * 3 + 1] = (r[1] >>> 8) & 63; this.pal[i * 3 + 2] = r[1] & 63; this.paletteVersion++; break; }
      case 0x12: { // set block: BX=first, CX=count, ES:DX=table of RGB triplets
        let p = r[2] & 0xffff;
        const first = r[3] & 0xffff, cnt = r[1] & 0xffff;
        for (let k = 0; k < cnt && first + k < 256; k++) for (let c = 0; c < 3; c++) this.pal[(first + k) * 3 + c] = cpu.rb(ES, p++) & 63;
        this.paletteVersion++;
        break;
      }
      case 0x15: { const i = r[3] & 0xff; cpu.setReg(6, 1, this.pal[i * 3]); cpu.setReg(5, 1, this.pal[i * 3 + 1]); cpu.setReg(1, 1, this.pal[i * 3 + 2]); break; }
      case 0x17: {
        let p = r[2] & 0xffff;
        const first = r[3] & 0xffff, cnt = r[1] & 0xffff;
        for (let k = 0; k < cnt && first + k < 256; k++) for (let c = 0; c < 3; c++) cpu.wb(ES, p++, this.pal[(first + k) * 3 + c]);
        break;
      }
      default: break;
    }
  }

  int21(ah, al, carry) {
    const cpu = this.cpu, r = cpu.r;
    switch (ah) {
      case 0x00: this.stop('Program terminated (INT 21h/00h)'); break;
      case 0x01: case 0x07: case 0x08: {
        if (!this.keyBuf.length) { cpu.waiting = true; return false; }
        const k = this.keyBuf.shift();
        cpu.setReg(0, 1, k & 0xff);
        if (ah === 1) this.putChar(k & 0xff);
        break;
      }
      case 0x02: this.dosChar(r[2] & 0xff); break;
      case 0x06: {
        const dl = r[2] & 0xff;
        if (dl === 0xff) { if (this.keyBuf.length) { cpu.setReg(0, 1, this.keyBuf.shift() & 0xff); cpu.setStackedFlags(ZF, 0); } else { cpu.setReg(0, 1, 0); cpu.setStackedFlags(ZF, ZF); } }
        else this.dosChar(dl);
        break;
      }
      case 0x09: { let p = r[2] & 0xffff; for (let i = 0; i < 65536; i++) { const c = cpu.rb(DS, p++); if (c === 0x24) break; this.dosChar(c); } break; }
      case 0x0b: cpu.setReg(0, 1, this.keyBuf.length ? 0xff : 0); break;
      case 0x0c: cpu.setReg(0, 1, 0); break;
      case 0x25: { const a = al * 4; this.mem[a] = r[2] & 0xff; this.mem[a + 1] = (r[2] >>> 8) & 0xff; this.mem[a + 2] = cpu.s[DS] & 0xff; this.mem[a + 3] = cpu.s[DS] >> 8; break; }
      case 0x35: { const a = al * 4; cpu.setReg(3, 2, this.mem[a] | (this.mem[a + 1] << 8)); cpu.s[ES] = this.mem[a + 2] | (this.mem[a + 3] << 8); break; }
      case 0x2c: { const d = new Date(); cpu.setReg(1, 2, (d.getHours() << 8) | d.getMinutes()); cpu.setReg(2, 2, (d.getSeconds() << 8) | Math.floor(d.getMilliseconds() / 10)); break; }
      case 0x2a: { const d = new Date(); cpu.setReg(1, 2, d.getFullYear()); cpu.setReg(2, 2, ((d.getMonth() + 1) << 8) | d.getDate()); cpu.setReg(0, 1, d.getDay()); break; }
      case 0x30: cpu.setReg(0, 2, 0x0005); cpu.setReg(3, 2, 0); cpu.setReg(1, 2, 0); break; // DOS 5.0
      case 0x4c: this.exitCode = al; this.stop(`Program terminated (exit code ${al})`); break;
      case 0x48: case 0x49: case 0x4a: carry(false); break;
      default: carry(true); cpu.setReg(0, 2, 1); break; // unsupported function
    }
    return true;
  }

  dosChar(c) {
    this.putChar(c);
    this.output += String.fromCharCode(c);
    if (this.onOutput) this.onOutput(c);
  }

  /* ------------------------------------------------------------ running */

  get running() { return !this.exited && !this.cpu.error; }

  /**
   * Executes up to `budget` instructions. Returns 'ok' | 'breakpoint' | 'until' | 'exit' | 'error' | 'halt' | 'wait'.
   * After stopping in front of a breakpoint (or a step-over target), the next run() executes that instruction
   * instead of stopping at the same address again, so "continue" works directly.
   */
  run(budget) {
    const cpu = this.cpu;
    cpu.waiting = false;
    const limit = cpu.icount + budget;
    let first = this.skipBreakpointOnce;
    this.skipBreakpointOnce = false;
    if (this.nextEvent === undefined) this.nextEvent = 0;
    const bps = this.breakpoints;
    while (cpu.icount < limit) {
      if (cpu.icount >= this.nextEvent) this.events();
      if (cpu.halted && !cpu.error) {
        if ((cpu.fl & IF) && (this.scanQueue.length || this.vectorHooked(8) || this.vectorHooked(0x1c))) {
          cpu.icount += 500; // idle until an interrupt arrives
          this.events();
          if (cpu.halted) continue;
        } else return 'halt';
      }
      if (cpu.error) return 'error';
      if (this.until && cpu.ip === this.until.ip && cpu.s[CS] === this.until.cs && cpu.sp >= this.until.sp) { this.until = null; this.skipBreakpointOnce = true; return 'until'; }
      if (bps.size && !first && bps.has(cpu.linIP())) { this.until = null; this.skipBreakpointOnce = true; return 'breakpoint'; }
      first = false;
      cpu.step();
      if (this.exited) return 'exit';
      if (cpu.breakHit) { cpu.breakHit = false; if (this.stopOnInt3) return 'breakpoint'; }
      if (cpu.waiting) return 'wait';
    }
    return cpu.error ? 'error' : 'ok';
  }

  /** Executes exactly one instruction (a `rep` string instruction counts as one). */
  stepOne() { this.skipBreakpointOnce = true; return this.run(1); }

  /**
   * Step over calls and interrupts. Executes the current instruction; if it entered a subroutine, arms an
   * `until` condition that run() honours (returns 'until' when control is back at `nextAddr`).
   */
  stepOver(nextAddr) {
    const cpu = this.cpu;
    const startSp = cpu.sp, startCs = cpu.s[CS];
    const r = this.stepOne();
    if (r !== 'ok') return r;
    if (cpu.sp >= startSp || (cpu.s[CS] === startCs && cpu.ip === nextAddr)) return 'ok';
    this.until = { cs: startCs, ip: nextAddr, sp: startSp };
    return 'running';
  }

  /* ------------------------------------------------------------ rendering */

  /** Draw the current screen into an ImageData of the right size. Returns {width,height}. */
  size() { return this.mode === 0x13 ? { width: 320, height: 200 } : { width: 640, height: 400 }; }

  renderMode13(img) {
    const d = new Uint32Array(img.data.buffer);
    if (this.paletteVersion !== this.lastPalVersion || !this.pal32) {
      this.pal32 = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        const r = this.pal[i * 3], g = this.pal[i * 3 + 1], b = this.pal[i * 3 + 2];
        this.pal32[i] = (255 << 24) | (((b << 2) | (b >> 4)) << 16) | (((g << 2) | (g >> 4)) << 8) | ((r << 2) | (r >> 4));
      }
      this.lastPalVersion = this.paletteVersion;
    }
    const p = this.pal32, m = this.mem, mask = this.pelMask;
    for (let i = 0; i < 64000; i++) d[i] = p[m[VGA_BASE + i] & mask];
  }

  /** Text attribute colours come from the DAC (EGA attribute mapping). */
  textColor(i) {
    const map = [0, 1, 2, 3, 4, 5, 20, 7, 56, 57, 58, 59, 60, 61, 62, 63];
    const k = map[i & 15];
    const e = (v) => (v << 2) | (v >> 4);
    return `rgb(${e(this.pal[k * 3])},${e(this.pal[k * 3 + 1])},${e(this.pal[k * 3 + 2])})`;
  }
}
