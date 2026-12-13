// dma.h - 8237 DMA controller (8-bit channels 0-3; ports 00h-0Fh, page registers 81h-87h)
#pragma once
#include <cstdint>

namespace pa {

class Dma {
public:
  struct Channel {
    uint16_t baseAddr = 0, baseCount = 0, addr = 0, count = 0;
    uint8_t page = 0;
    uint8_t mode = 0;     // bits 2-3 transfer type, 4 auto-init, 5 address decrement, 6-7 mode
    bool masked = true;
  };
  Channel ch[4];
  uint8_t status = 0;     // bits 0-3: terminal count reached (cleared when read)

  void reset() { for (auto &c : ch) c = Channel(); status = 0; flipFlop = false; }

  /** A device reads one byte through channel `n` (memory -> device). Returns false if the channel is masked. */
  bool read(int n, const uint8_t *mem, uint8_t &v) {
    Channel &c = ch[n];
    if (c.masked) return false;
    v = mem[(uint32_t(c.page) << 16) | c.addr];
    c.addr = uint16_t((c.mode & 0x20) ? c.addr - 1 : c.addr + 1);
    if (c.count-- == 0) { // terminal count
      status |= uint8_t(1 << n);
      if (c.mode & 0x10) { c.addr = c.baseAddr; c.count = c.baseCount; }
      else c.masked = true;
    }
    return true;
  }

  void write(uint32_t port, uint32_t v) {
    v &= 0xff;
    if (port < 8) {
      Channel &c = ch[port >> 1];
      const bool hi = flipFlop;
      flipFlop = !flipFlop;
      if (port & 1) { c.baseCount = hi ? uint16_t((c.baseCount & 0xff) | (v << 8)) : uint16_t((c.baseCount & 0xff00) | v); c.count = c.baseCount; }
      else { c.baseAddr = hi ? uint16_t((c.baseAddr & 0xff) | (v << 8)) : uint16_t((c.baseAddr & 0xff00) | v); c.addr = c.baseAddr; }
      return;
    }
    switch (port) {
      case 0x0a: ch[v & 3].masked = v & 4; break;                     // single mask
      case 0x0b: ch[v & 3].mode = uint8_t(v); break;                  // mode
      case 0x0c: flipFlop = false; break;                             // clear flip-flop
      case 0x0d: reset(); break;                                      // master clear (all masked)
      case 0x0e: for (auto &c : ch) c.masked = false; break;          // clear all masks
      case 0x0f: for (int i = 0; i < 4; i++) ch[i].masked = v & (1 << i); break;
      default: break;                                                 // 08h command, 09h request: ignored
    }
  }

  uint32_t read(uint32_t port) {
    if (port < 8) {
      Channel &c = ch[port >> 1];
      const uint16_t val = (port & 1) ? c.count : c.addr;
      const bool hi = flipFlop;
      flipFlop = !flipFlop;
      return hi ? val >> 8 : val & 0xff;
    }
    if (port == 0x08) { const uint8_t s = status; status &= 0xf0; return s; }
    return 0xff;
  }

  /** Page registers: 87h = channel 0, 83h = 1, 81h = 2, 82h = 3. */
  static int pageChannel(uint32_t port) { return port == 0x87 ? 0 : port == 0x83 ? 1 : port == 0x81 ? 2 : port == 0x82 ? 3 : -1; }

private:
  bool flipFlop = false;
};

} // namespace pa
