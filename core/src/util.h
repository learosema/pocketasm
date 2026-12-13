// util.h - tiny helpers (the core is built without the C/C++ standard library's I/O and formatting)
#pragma once
#include <cstdint>

namespace pa {

/** Appends text to a fixed, always NUL-terminated buffer. */
class Str {
public:
  Str(char *buf, int cap) : b(buf), cap(cap) { b[0] = 0; }
  Str &add(const char *t) { while (*t && n < cap - 1) b[n++] = *t++; b[n] = 0; return *this; }
  Str &hex(uint32_t v, int digits) {
    for (int i = digits - 1; i >= 0; i--) ch("0123456789ABCDEF"[(v >> (i * 4)) & 15]);
    return *this;
  }
  Str &num(int64_t v) {
    if (v < 0) { ch('-'); v = -v; }
    char t[24]; int k = 0;
    do { t[k++] = char('0' + v % 10); v /= 10; } while (v);
    while (k) ch(t[--k]);
    return *this;
  }
private:
  void ch(char c) { if (n < cap - 1) { b[n++] = c; b[n] = 0; } }
  char *b;
  int cap, n = 0;
};

} // namespace pa
