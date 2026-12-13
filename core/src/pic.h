// pic.h - 8259A programmable interrupt controller (master; ports 20h/21h)
#pragma once
#include <cstdint>

namespace pa {

class Pic {
public:
  uint8_t irr = 0;     // interrupt request register
  uint8_t isr = 0;     // in-service register
  uint8_t imr = 0xb8;  // interrupt mask register (BIOS default: IRQ 3, 4, 5, 7 masked)
  uint8_t base = 8;    // vector of IRQ 0

  void reset() { irr = 0; isr = 0; imr = 0xb8; base = 8; step = 0; readIsr = false; autoEoi = false; }

  /** An edge on an IRQ line. */
  void raise(int irq) { irr |= uint8_t(1 << irq); }

  /** The IRQ the CPU would get now (highest priority, unmasked, not blocked by one in service), or -1. */
  int pending() const {
    const uint8_t req = irr & ~imr;
    if (!req) return -1;
    for (int p = 0; p < 8; p++) {
      if (isr & (1 << p)) return -1; // an IRQ of the same or higher priority is in service
      if (req & (1 << p)) return p;
    }
    return -1;
  }

  /** The CPU acknowledges `irq` (INTA): it moves from IRR to ISR. Returns its vector. */
  int acknowledge(int irq) {
    irr &= uint8_t(~(1 << irq));
    if (!autoEoi) isr |= uint8_t(1 << irq);
    return base + irq;
  }

  void eoi() { for (int p = 0; p < 8; p++) if (isr & (1 << p)) { isr &= uint8_t(~(1 << p)); return; } }
  void eoi(int irq) { isr &= uint8_t(~(1 << irq)); }
  bool inService(int irq) const { return isr & (1 << irq); }
  bool masked(int irq) const { return imr & (1 << irq); }

  void write(uint32_t port, uint32_t v) {
    if (!(port & 1)) {
      if (v & 0x10) { // ICW1: start initialization
        step = 1; needIcw4 = v & 1; single = v & 2;
        imr = 0; isr = 0; irr = 0; readIsr = false; autoEoi = false;
      } else if ((v & 0x18) == 0) { // OCW2
        switch (v >> 5) {
          case 1: case 5: eoi(); break;           // non-specific EOI (also with rotation)
          case 3: case 7: eoi(int(v & 7)); break; // specific EOI
          default: break;                         // rotation / priority commands: ignored
        }
      } else if ((v & 0x18) == 8) { // OCW3
        if (v & 2) readIsr = v & 1;
      }
      return;
    }
    switch (step) {
      case 1: base = uint8_t(v & 0xf8); step = single ? (needIcw4 ? 3 : 0) : 2; break;
      case 2: step = needIcw4 ? 3 : 0; break;            // ICW3 (cascading): ignored
      case 3: autoEoi = v & 2; step = 0; break;          // ICW4
      default: imr = uint8_t(v); break;                  // OCW1
    }
  }

  uint32_t read(uint32_t port) const { return (port & 1) ? imr : readIsr ? isr : irr; }

private:
  int step = 0;
  bool needIcw4 = false, single = false, readIsr = false, autoEoi = false;
};

} // namespace pa
