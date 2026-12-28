// mouse.cpp - an INT 33h mouse driver (the Microsoft mouse driver's functions). The UI moves the mouse (absolute,
// from the pointer over the screen, or relative, with Pointer Lock) and presses its buttons; the cursor is drawn by
// the UI on top of the picture (it never changes video memory). Event handlers (0Ch, 14h) run like an interrupt:
// when the CPU accepts interrupts, it enters a small x86 stub in the BIOS (F000:E200) that saves the registers, gets
// the event (far stub 1), calls the handler far, and returns with IRET, so the debugger can step through it.
#include "machine.h"
#include <cstring>

namespace pa {

namespace {
constexpr uint32_t STUB_OFF = 0xe200, HANDLER_PTR = 0xe2f0; // F000:E200 the stub, F000:E2F0 the handler (far pointer)
constexpr double MOUSE_TICK_GAP = 256; // instructions
const uint8_t STUB[] = {
  0x60, 0x1e, 0x06,                         // pusha, push ds, push es
  0x9a, 0xf1, 0xfe, 0x00, 0xf0,             // call far F000:FEF1 (the event into AX, BX, CX, DX, SI, DI)
  0x2e, 0xff, 0x1e, 0xf0, 0xe2,             // call far [cs:E2F0] (the program's handler)
  0x9a, 0xf2, 0xfe, 0x00, 0xf0,             // call far F000:FEF2 (done)
  0x07, 0x1f, 0x61, 0xcf,                   // pop es, pop ds, popa, iret
};
// the default graphics cursor: the arrow (screen mask = AND, cursor mask = XOR)
const uint16_t ARROW[32] = {
  0x3fff, 0x1fff, 0x0fff, 0x07ff, 0x03ff, 0x01ff, 0x00ff, 0x007f, 0x003f, 0x001f, 0x01ff, 0x10ff, 0x30ff, 0xf87f, 0xf87f, 0xfcff,
  0x0000, 0x4000, 0x6000, 0x7000, 0x7800, 0x7c00, 0x7e00, 0x7f00, 0x7f80, 0x7c00, 0x6c00, 0x4600, 0x0600, 0x0300, 0x0300, 0x0000,
};
inline int32_t clampi(int32_t v, int32_t lo, int32_t hi) { return v < lo ? lo : v > hi ? hi : v; }
} // namespace

/** The virtual screen the driver reports coordinates in: 640 × 200 in text mode and mode 13h, like the real driver. */
void Machine::mouseDims(int32_t &w, int32_t &h) const {
  if (videoKind() != V_TEXT) { w = gfxWidth() <= 320 ? 640 : int32_t(gfxWidth()); h = int32_t(gfxHeight()); }
  else { w = 640; h = int32_t(rows()) * 8; } // 40 columns too: a cell is 16 wide then
}

/** Driver state as after INT 33h AX=0000h (also at machine reset; `installed` says whether a program uses the mouse). */
void Machine::mouseReset() {
  const uint8_t inst = mouse.installed;
  const int32_t x = mouse.x, y = mouse.y;
  const uint32_t b = mouse.buttons;
  std::memset(&mouse, 0, sizeof mouse);
  mouse.installed = inst;
  mouse.shown = -1;
  int32_t w, h;
  mouseDims(w, h);
  mouse.maxX = w - 1; mouse.maxY = h - 1;
  mouse.x = x ? x : w / 2; mouse.y = y ? y : (videoKind() != V_TEXT ? h / 2 : (h / 2) & ~7);
  mouse.buttons = b;
  mouse.ratioX = 8; mouse.ratioY = 16;
  mouse.textScreen = 0x77ff; mouse.textCursor = 0x7700;
  std::memcpy(mouse.masks, ARROW, sizeof ARROW);
  mouse.sensX = mouse.sensY = mouse.dblSpeed = 50;
  mouseSnap();
}

void Machine::mouseInit() {
  std::memset(&mouse, 0, sizeof mouse);
  mouseReset();
  const uint32_t bios = uint32_t(BIOS_SEG) << 4;
  std::memcpy(mem + bios + STUB_OFF, STUB, sizeof STUB);
  mem[bios + BIOS_BASE + 0x33] = 0x90; // not an IRET: programs check the vector's first byte for a driver
}

/** Keeps x/y inside the range (text mode: whole cells; 640-wide graphics: even x, like the real driver). */
void Machine::mouseClamp() {
  mouse.x = clampi(mouse.x, mouse.minX, mouse.maxX);
  mouse.y = clampi(mouse.y, mouse.minY, mouse.maxY);
}

void Machine::mouseEvent(uint32_t bits) {
  if (mouse.handlerMask & bits && (mouse.handlerSeg | mouse.handlerOff)) { mouse.pending |= bits; nextEvent = 0; }
}

/** Grid of the reported coordinates: whole text cells, or even x in 640-wide 256-colour modes. */
static int32_t snap(int32_t v, int32_t grid) { return grid > 1 ? v - (v % grid) : v; }

void Machine::mouseMoveTo(double fx, double fy) {
  int32_t w, h;
  mouseDims(w, h);
  const bool gfx = videoKind() != V_TEXT;
  const int32_t gx = gfx ? (gfxWidth() <= 320 ? 2 : 1) : 640 / int32_t(cols() ? cols() : 80), gy = gfx ? 1 : 8;
  const int32_t nx = snap(clampi(int32_t(fx * w), 0, w - 1), gx), ny = snap(clampi(int32_t(fy * h), 0, h - 1), gy);
  const int32_t ox = mouse.x, oy = mouse.y;
  // mickeys: the movement in the mouse's own units (8 pixels = ratio mickeys)
  const int32_t mx = (nx - ox) * int32_t(mouse.ratioX) / 8, my = (ny - oy) * int32_t(mouse.ratioY) / 8;
  mouse.mickX += mx; mouse.mickY += my; mouse.rawX += mx; mouse.rawY += my;
  mouse.x = nx; mouse.y = ny;
  mouseClamp();
  if (mouse.x != ox || mouse.y != oy || mx || my) mouseEvent(1);
}

void Machine::mouseMoveBy(double dx, double dy) {
  const int32_t mx = int32_t(dx), my = int32_t(dy);
  if (!mx && !my) return;
  mouse.mickX += mx; mouse.mickY += my; mouse.rawX += mx; mouse.rawY += my;
  mouse.fracX += dx * 8 / mouse.ratioX; mouse.fracY += dy * 8 / mouse.ratioY;
  const int32_t px = int32_t(mouse.fracX), py = int32_t(mouse.fracY);
  mouse.fracX -= px; mouse.fracY -= py;
  mouse.x += px; mouse.y += py;
  mouseClamp();
  mouseEvent(1);
}

void Machine::mouseButtons(uint32_t b) {
  b &= 7;
  const uint32_t changed = b ^ mouse.buttons;
  mouse.buttons = b;
  uint32_t ev = 0;
  for (int i = 0; i < 3; i++) {
    if (!(changed & (1u << i))) continue;
    if (b & (1u << i)) { mouse.pressCount[i]++; mouse.pressX[i] = mouse.x; mouse.pressY[i] = mouse.y; ev |= 2u << (2 * i); }
    else { mouse.releaseCount[i]++; mouse.relX[i] = mouse.x; mouse.relY[i] = mouse.y; ev |= 4u << (2 * i); }
  }
  if (ev) mouseEvent(ev);
}

/** The state the UI draws the cursor with (pa_mouse_info). */
void Machine::mouseSnap() {
  int32_t w, h;
  mouseDims(w, h);
  int32_t *o = mouseInfo;
  o[0] = mouse.installed; o[1] = mouse.shown >= 0 && !mouse.disabled; o[2] = mouse.x; o[3] = mouse.y; o[4] = w; o[5] = h;
  o[6] = mouse.hotX; o[7] = mouse.hotY; o[8] = mouse.textScreen; o[9] = mouse.textCursor; o[10] = int32_t(mouse.buttons);
  for (int i = 0; i < 32; i++) o[11 + i] = mouse.masks[i];
}

/** Far stubs 1 (an event for the handler) and 2 (the handler returned). */
void Machine::mouseFar(int n) {
  if (n == 1) {
    cpu.setReg(0, 2, mouse.pending & mouse.handlerMask);
    cpu.setReg(3, 2, mouse.buttons); cpu.setReg(1, 2, uint32_t(mouse.x)); cpu.setReg(2, 2, uint32_t(mouse.y));
    cpu.setReg(6, 2, uint32_t(mouse.rawX)); cpu.setReg(7, 2, uint32_t(mouse.rawY));
    mouse.pending = 0;
  } else mouse.busy = 0;
}

/**
 * Can an event go to the handler now? Not while the handler runs, and not while the timer's or the keyboard's interrupt
 * is in service (before its EOI): the mouse's IRQ has a lower priority, so the PIC holds it back, also after an STI.
 */
bool Machine::mouseReady() const { return mouse.pending && !mouse.busy && !(pic.isr & 7); }

/** Called from events(): runs the handler (through the stub) when an event waits and the CPU accepts interrupts. */
bool Machine::mouseDeliver() {
  if (!mouseReady() || !(cpu.fl & IF)) return false;
  // A timer tick that is due during the handler's first instructions goes first (one tick, so a fast timer can't hold
  // the mouse up). Handlers that switch to a stack of their own often have a gap before they mark themselves busy, and
  // timer interrupts that call the same handler (animated pointers: The Incredible Machine 2) crash in it.
  const double tick = nextTick - cpu.icount;
  if (tick > 0 && tick < MOUSE_TICK_GAP && (!mouseHold || mouseHold == nextTick)) { mouseHold = nextTick; return false; }
  mouseHold = 0;
  const uint32_t h = (uint32_t(BIOS_SEG) << 4) + HANDLER_PTR;
  wr16(h, mouse.handlerOff); wr16(h + 2, mouse.handlerSeg);
  mouse.busy = 1;
  cpu.halted = 0;
  cpu.intrTo(BIOS_SEG, STUB_OFF);
  return true;
}

bool Machine::int33() {
  uint32_t *r = cpu.r;
  const uint32_t ax = r[0] & 0xffff, bx = r[3] & 0xffff, cx = r[1] & 0xffff, dx = r[2] & 0xffff;
  auto set = [&](int reg, uint32_t v) { cpu.setReg(reg, 2, v & 0xffff); };
  // reading the mouse, showing its cursor or setting a handler: the program uses the mouse, also when it never resets
  // the driver (some only check that there is one)
  if (ax == 0 || ax == 1 || ax == 3 || ax == 5 || ax == 6 || ax == 0x0b || ax == 0x0c || ax == 0x14 || ax == 0x21) mouse.installed = 1;
  switch (ax) {
    case 0x00: case 0x21:
      mouseReset();
      set(0, 0xffff); set(3, 2);
      break;
    case 0x01: if (mouse.shown < 0) mouse.shown++; break;
    case 0x02: mouse.shown--; break;
    case 0x03: set(3, mouse.buttons); set(1, uint32_t(mouse.x)); set(2, uint32_t(mouse.y)); break;
    case 0x04: mouse.x = int16_t(cx); mouse.y = int16_t(dx); mouseClamp(); break;
    case 0x05: case 0x06: {
      const uint32_t i = bx > 2 ? 0 : bx;
      set(0, mouse.buttons);
      if (ax == 5) { set(3, mouse.pressCount[i]); set(1, uint32_t(mouse.pressX[i])); set(2, uint32_t(mouse.pressY[i])); mouse.pressCount[i] = 0; }
      else { set(3, mouse.releaseCount[i]); set(1, uint32_t(mouse.relX[i])); set(2, uint32_t(mouse.relY[i])); mouse.releaseCount[i] = 0; }
      break;
    }
    case 0x07: case 0x08: {
      const int32_t a = int16_t(cx), b = int16_t(dx);
      if (ax == 7) { mouse.minX = a < b ? a : b; mouse.maxX = a < b ? b : a; }
      else { mouse.minY = a < b ? a : b; mouse.maxY = a < b ? b : a; }
      mouseClamp();
      break;
    }
    case 0x09:
      mouse.hotX = int16_t(bx); mouse.hotY = int16_t(cx);
      for (int i = 0; i < 32; i++) mouse.masks[i] = uint16_t(cpu.rw(ES, dx + 2 * i));
      break;
    case 0x0a: if (bx == 0) { mouse.textScreen = uint16_t(cx); mouse.textCursor = uint16_t(dx); } break; // (a hardware cursor: kept software)
    case 0x0b: set(1, uint32_t(mouse.mickX)); set(2, uint32_t(mouse.mickY)); mouse.mickX = mouse.mickY = 0; break;
    case 0x0c: mouse.handlerMask = cx; mouse.handlerOff = dx; mouse.handlerSeg = cpu.s[ES]; mouse.pending = 0; break;
    case 0x0f: mouse.ratioX = cx ? cx : 8; mouse.ratioY = dx ? dx : 16; break;
    case 0x10: break; // conditional off: the cursor stays (it's drawn by the UI over the picture)
    case 0x13: mouse.dblSpeed = dx; break;
    case 0x14: {
      const uint32_t m = mouse.handlerMask, o = mouse.handlerOff, s = mouse.handlerSeg;
      mouse.handlerMask = cx; mouse.handlerOff = dx; mouse.handlerSeg = cpu.s[ES]; mouse.pending = 0;
      set(1, m); set(2, o); cpu.s[ES] = uint16_t(s);
      break;
    }
    case 0x15: set(3, sizeof mouse); break;
    case 0x16: for (uint32_t i = 0; i < sizeof mouse; i++) cpu.wb(ES, dx + i, reinterpret_cast<uint8_t *>(&mouse)[i]); break;
    case 0x17: {
      const uint8_t busy = mouse.busy;
      for (uint32_t i = 0; i < sizeof mouse; i++) reinterpret_cast<uint8_t *>(&mouse)[i] = cpu.rb(ES, dx + i);
      mouse.busy = busy; mouse.pending = 0;
      break;
    }
    case 0x1a: mouse.sensX = bx; mouse.sensY = cx; mouse.dblSpeed = dx; break;
    case 0x1b: set(3, mouse.sensX); set(1, mouse.sensY); set(2, mouse.dblSpeed); break;
    case 0x1d: mouse.page = bx; break;
    case 0x1e: set(3, mouse.page); break;
    case 0x1f: mouse.disabled = 1; cpu.s[ES] = BIOS_SEG; set(3, BIOS_BASE + 0x33); break;
    case 0x20: mouse.disabled = 0; break;
    case 0x24: set(3, 0x0805); set(1, 0x0400); break; // version 8.05, PS/2 mouse
    case 0x26: { int32_t w, h; mouseDims(w, h); set(3, 0); set(1, uint32_t(w - 1)); set(2, uint32_t(h - 1)); break; }
    default: break;
  }
  mouseSnap();
  return true;
}

} // namespace pa
