// dos.cpp - DOS memory and processes: the memory control block (MCB) chain, allocating, freeing and resizing memory
// (INT 21h 48h/49h/4Ah), starting programs (load time and INT 21h/4Bh EXEC), ending them (00h/4Ch/INT 20h, and
// staying resident with 31h/INT 27h) and the return code (4Dh).
#include "machine.h"
#include "util.h"
#include <cstring>

// The host side of the DOS functions (js/core/dosfs.js); here it hears about a child program ending (EV_CHILD_END).
extern "C" __attribute__((import_module("env"), import_name("host_dos"))) int32_t host_dos(int32_t ah);

namespace pa {

namespace {
// A small "shell" process owns the first block: its PSP, the master environment and the "list of lists" (52h).
// The blocks are laid out so that the first program's PSP is at 1000h, as before there were memory blocks.
constexpr uint32_t SHELL_PARAS = 0x1d;  // the shell's block: its PSP, then the master environment
constexpr uint32_t ENV_PARAS = 0x20;     // a program's environment block (512 bytes)
constexpr uint32_t MEM_TOP = 0x9fff;     // the end of conventional memory (640 KB; the last paragraph is DOS's: tiny intros take PSP:0002 for the screen)
constexpr uint32_t LOL_OFF = 0x42;       // the list of lists at the shell's PSP:0042 (the first MCB's segment at -2)
constexpr int MAX_BLOCKS = 4096;         // a longer chain is a broken one
constexpr uint32_t DOS_OWNER = 8;        // an MCB owner: DOS itself
constexpr int32_t EV_CHILD_END = 0x1000; // host_dos(): a program started with EXEC ended (the parent continues)

const char MASTER_ENV[] = "BLASTER=A220 I7 D1 T3\0COMSPEC=C:\\COMMAND.COM\0"; // (plus the final 0 of the string)
} // namespace

/* ------------------------------------------------------------ memory blocks */

uint32_t Machine::rd16(uint32_t a) const { return mem[a] | (mem[a + 1] << 8); }

/** Starts the chain: the shell's block, the rest of conventional memory free. Called by reset(). */
void Machine::dosInit() {
  const auto mcb = [&](uint32_t seg, char sig, uint32_t owner, uint32_t paras) {
    const uint32_t a = seg << 4;
    mem[a] = uint8_t(sig); wr16(a + 1, owner); wr16(a + 3, paras);
    std::memset(mem + a + 5, 0, 11);
  };
  // the shell goes right before the first program: its block, then the program's environment (each with its MCB)
  shellMcb = dosSeg - (1 + SHELL_PARAS + 1 + ENV_PARAS + 1);
  shellPsp = shellMcb + 1;
  const uint32_t shellEnv = shellPsp + 0x10;
  mcb(shellMcb, 'M', shellPsp, SHELL_PARAS);
  std::memcpy(mem + (shellMcb << 4) + 8, "COMMAND", 7);
  const uint32_t freeSeg = shellPsp + SHELL_PARAS;
  mcb(freeSeg, 'Z', 0, MEM_TOP - freeSeg - 1);
  // the shell's PSP: its own parent, the master environment
  const uint32_t psp = shellPsp << 4;
  mem[psp] = 0xcd; mem[psp + 1] = 0x20;
  wr16(psp + 2, MEM_TOP);
  wr16(psp + 0x16, shellPsp);
  wr16(psp + 0x2c, shellEnv);
  wr16(psp + LOL_OFF - 2, shellMcb);
  std::memcpy(mem + (shellEnv << 4), MASTER_ENV, sizeof MASTER_ENV);
  curPsp = shellPsp;
  execDepth = 0; kidCount = 0; dosScan = 0; startPsp = 0;
  stdoutRedirected = false;
  stdinFile = false;
  allocStrategy = 0;
  lastReturn = 0;
}

/** Walks the chain: calls f(mcbSeg) for each block until f returns false. Returns false if the chain is broken. */
template <typename F> bool Machine::eachBlock(F f) {
  uint32_t seg = shellMcb;
  for (int n = 0; n < MAX_BLOCKS; n++) {
    if (mem[seg << 4] != 'M' && mem[seg << 4] != 'Z') return false;
    if (!f(seg)) return true;
    if (mem[seg << 4] == 'Z') return true; // read again: f may have joined the last block to this one (mergeFree)
    seg += rd16((seg << 4) + 3) + 1;
    if (seg >= MEM_TOP) return false;
  }
  return false;
}

/** Joins each free block with the free blocks after it. */
bool Machine::mergeFree() {
  return eachBlock([&](uint32_t seg) {
    const uint32_t a = seg << 4;
    while (rd16(a + 1) == 0 && mem[a] == 'M') {
      const uint32_t next = seg + rd16(a + 3) + 1, b = next << 4;
      if ((mem[b] != 'M' && mem[b] != 'Z') || rd16(b + 1) != 0) break;
      mem[a] = mem[b];
      wr16(a + 3, rd16(a + 3) + rd16(b + 3) + 1);
    }
    return true;
  });
}

/** Splits block `seg` (MCB segment) after `paras` paragraphs if it is bigger; the rest becomes a free block. */
void Machine::splitBlock(uint32_t seg, uint32_t paras) {
  const uint32_t a = seg << 4, size = rd16(a + 3);
  if (size <= paras) return;
  const uint32_t rest = seg + paras + 1, b = rest << 4;
  mem[b] = mem[a]; wr16(b + 1, 0); wr16(b + 3, size - paras - 1);
  std::memset(mem + b + 5, 0, 11);
  mem[a] = 'M'; wr16(a + 3, paras);
}

/** By the strategy of INT 21h/58h (first fit unless a program changes it). Returns the block's segment (after its MCB), or 0 with the error code (7 broken chain, 8 too little memory). */
uint32_t Machine::memAlloc(uint32_t paras, uint32_t owner, uint32_t &largest, uint32_t &err) {
  largest = 0; err = 0;
  if (!mergeFree()) { err = 7; return 0; }
  const uint32_t strategy = allocStrategy & 0x0f; // 0 first fit, 1 best fit, 2 last fit
  uint32_t found = 0, foundSize = 0;
  eachBlock([&](uint32_t seg) {
    const uint32_t a = seg << 4, size = rd16(a + 3);
    if (rd16(a + 1) != 0) return true;
    if (size > largest) largest = size;
    if (size >= paras && (!found || strategy > 1 || size < foundSize)) { found = seg; foundSize = size; }
    return !(found && strategy == 0);
  });
  if (!found) { err = 8; return 0; }
  if (strategy > 1 && foundSize > paras) { // last fit: the block's end, the rest before it stays free
    splitBlock(found, foundSize - paras - 1);
    found += foundSize - paras;
  } else splitBlock(found, paras);
  wr16((found << 4) + 1, owner);
  return found + 1;
}

/** The MCB of the block at `seg`, or 0 if `seg` doesn't start a block of the chain. */
uint32_t Machine::blockMcb(uint32_t seg) {
  uint32_t hit = 0;
  eachBlock([&](uint32_t m) { if (m + 1 == seg) { hit = m; return false; } return m + 1 < seg; });
  return hit;
}

uint32_t Machine::memFree(uint32_t seg) {
  const uint32_t m = blockMcb(seg);
  if (!m) return 9;
  wr16((m << 4) + 1, 0);
  return 0;
}

/** Resizes the block at `seg`. Returns 0, or 7/8/9 (with `max` = the most it can grow to for 8). */
uint32_t Machine::memResize(uint32_t seg, uint32_t paras, uint32_t &max) {
  const uint32_t m = blockMcb(seg);
  max = 0;
  if (!m) return 9;
  const uint32_t a = m << 4, owner = rd16(a + 1);
  if (!mergeFree()) return 7;
  uint32_t size = rd16(a + 3);
  if (paras > size) { // grow into a free block right after it
    const uint32_t next = m + size + 1, b = next << 4;
    if (mem[a] == 'M' && rd16(b + 1) == 0) size += rd16(b + 3) + 1;
    max = size;
    if (paras > size) return 8;
    mem[a] = mem[b];
    wr16(a + 3, size);
  }
  splitBlock(m, paras);
  wr16(a + 1, owner);
  return 0;
}

void Machine::freeOwnedBy(uint32_t psp) {
  eachBlock([&](uint32_t m) { if (rd16((m << 4) + 1) == psp) wr16((m << 4) + 1, 0); return true; });
  mergeFree();
}

/* ------------------------------------------------------------ starting programs */

/**
 * Starts a program from `b` (len bytes; exe: an MZ file, else a .COM). The environment is a copy of the current
 * process's (or of `envSeg`'s if not 0), followed by the program's path ("C:\PROGRAM.COM"; the host writes the real
 * one). `tail`: the command line as in a PSP (length byte, text, CR), or null for an empty one.
 * fromGuest: called from INT 21h/4Bh, so the CPU is in the INT 21h stub: the parent is saved and continues when the
 * program ends. Otherwise the program becomes the main program (loadSeg/loadBase). Returns 0 or a DOS error code.
 */
uint32_t Machine::startProgram(const uint8_t *b, uint32_t len, bool exe, uint32_t envSeg, const uint8_t *tail, bool fromGuest, bool loadOnly) {
  if (fromGuest && execDepth >= MAX_EXEC) return 4;
  auto w = [&](uint32_t o) { return o + 1 < len ? uint32_t(b[o] | (b[o + 1] << 8)) : 0u; };
  uint32_t image = len, room = len, hdr = 0, minPara = 0, maxPara = 0xffff, nrel = 0, relAt = 0;
  if (exe) {
    if (len < 0x1c) return 11;
    const uint32_t pages = w(4), last = w(2);
    uint32_t size = pages * 512 - (last ? 512 - last : 0);
    if (size > len) size = len;
    hdr = w(8) * 16; nrel = w(6); relAt = w(0x18);
    if (hdr > size || relAt + nrel * 4 > len) return 11;
    image = size - hdr;
    room = pages * 512 > len + 511 ? image : pages * 512 - hdr; // (DOS counts the last page as a whole one: PKLITE's unpacker can need that)
    minPara = w(0x0a); maxPara = w(0x0c);
  } else if (len > 0xff00) return 8;
  // the environment
  const uint32_t from = envSeg ? envSeg : rd16((curPsp << 4) + 0x2c);
  uint32_t largest, err;
  const uint32_t env = memAlloc(ENV_PARAS, DOS_OWNER, largest, err); // (owned by the program below)
  if (!env) return err;
  {
    const uint32_t src = from << 4, dst = env << 4, cap = ENV_PARAS * 16 - 20;
    uint32_t n = 0;
    while (n < cap && !(mem[src + n] == 0 && (n == 0 || mem[src + n - 1] == 0))) { mem[dst + n] = mem[src + n]; n++; }
    if (n && mem[dst + n - 1] != 0) mem[dst + n++] = 0;
    mem[dst + n++] = 0;
    mem[dst + n++] = 1; mem[dst + n++] = 0;
    static const char name[] = "C:\\PROGRAM.COM";
    std::memcpy(mem + dst + n, name, sizeof name);
    if (exe) std::memcpy(mem + dst + n + 11, "EXE", 3);
  }
  // the program's block: a .COM gets the largest block, an .exe what its header asks for (at least its minimum)
  const uint32_t imagePara = (room + 15) / 16 + 0x10;
  uint32_t want = exe ? imagePara + maxPara : 0xffff;
  if (want > 0xffff) want = 0xffff;
  uint32_t psp = memAlloc(want, DOS_OWNER, largest, err);
  if (!psp) {
    const uint32_t need = exe ? imagePara + minPara : (len + 0x100 + 0x10 + 15) / 16;
    if (largest < need) { memFree(env); return 8; }
    psp = memAlloc(largest, DOS_OWNER, largest, err);
  }
  const uint32_t paras = rd16(((psp - 1) << 4) + 3);
  wr16(((psp - 1) << 4) + 1, psp);
  wr16(((env - 1) << 4) + 1, psp);
  // the PSP
  const uint32_t p = psp << 4;
  std::memset(mem + p, 0, 0x100);
  mem[p] = 0xcd; mem[p + 1] = 0x20;
  wr16(p + 2, psp + paras);
  for (int i = 0; i < 3; i++) { // INT 22h/23h/24h as they were (restored when it ends)
    wr16(p + 0x0a + 4 * i, rd16((0x22 + i) * 4));
    wr16(p + 0x0c + 4 * i, rd16((0x22 + i) * 4 + 2));
  }
  wr16(p + 0x16, curPsp);
  wr16(p + 0x2c, env);
  mem[p + 0x50] = 0xcd; mem[p + 0x51] = 0x21; mem[p + 0x52] = 0xcb; // far call PSP:0050 = INT 21h
  if (tail) { const uint32_t n = tail[0] > 126 ? 126 : tail[0]; mem[p + 0x80] = uint8_t(n); std::memcpy(mem + p + 0x81, tail + 1, n); mem[p + 0x81 + n] = 0x0d; }
  else { mem[p + 0x80] = 0; mem[p + 0x81] = 0x0d; }
  // the name in the MCB (DOS 4+): from the host's path later; "PROGRAM" for now
  std::memcpy(mem + ((psp - 1) << 4) + 8, "PROGRAM\0", 8);
  // the program itself, and its registers
  uint32_t cs, ip, ss, sp;
  if (exe) {
    const uint32_t seg = psp + 0x10;
    std::memcpy(mem + (seg << 4), b + hdr, image);
    for (uint32_t i = 0; i < nrel; i++) {
      const uint32_t at = ((seg + w(relAt + 4 * i + 2)) << 4) + w(relAt + 4 * i);
      if (at + 1 < MEM_SIZE) wr16(at, (rd16(at) + seg) & 0xffff);
    }
    jitWritten(seg << 4, image);
    cs = (seg + w(0x16)) & 0xffff; ip = w(0x14);
    ss = (seg + w(0x0e)) & 0xffff; sp = w(0x10);
  } else {
    std::memcpy(mem + p + 0x100, b, len);
    jitWritten(p + 0x100, len);
    cs = ss = psp; ip = 0x100;
    sp = paras >= 0x1000 ? 0xfffe : paras * 16 - 2;
    wr16((ss << 4) + sp, 0); // ret goes to PSP:0000 (INT 20h)
  }
  if (fromGuest) {
    // the parent continues after its INT 21h when the program ends: keep its registers (inside the stub, with
    // its IRET frame on its stack) and its stack frame
    Exec &e = execStack[execDepth++];
    std::memcpy(e.r, cpu.r, sizeof e.r);
    std::memcpy(e.s, cpu.s, sizeof e.s);
    e.ip = cpu.ip; e.fl = cpu.fl; e.psp = curPsp;
    const uint32_t f = (uint32_t(cpu.s[SS]) << 4) + cpu.sp();
    for (int i = 0; i < 6; i++) e.frame[i] = mem[(f + i) & 0xfffff];
    // INT 22h: where the parent continues (as DOS sets it)
    wr16(p + 0x0a, rd16(f)); wr16(p + 0x0c, rd16(f + 2));
  }
  if (fromGuest && loadOnly) {
    // INT 21h/4B01h (load, don't run: for debuggers): the parent goes on; the loaded program's PSP is the current one,
    // its registers go into the parameter block (SS:SP with the initial AX on the stack). When it ends (after the
    // debugger jumped into it), the parent continues after this INT 21h, as with 4B00h.
    sp = (sp - 2) & 0xffff;
    wr16((ss << 4) + sp, 0);
    loadedRegs[0] = ss; loadedRegs[1] = sp; loadedRegs[2] = cs; loadedRegs[3] = ip;
    curPsp = psp;
    return 0;
  }
  for (int i = 0; i < 6; i++) cpu.s[i] = uint16_t(psp);
  cpu.s[CS] = uint16_t(cs); cpu.s[SS] = uint16_t(ss);
  // the registers MS-DOS starts a program with (tiny intros count on them)
  cpu.r[0] = 0; cpu.r[1] = 0xff; cpu.r[3] = 0; cpu.r[2] = psp; cpu.r[5] = 0x91c; cpu.r[6] = ip; cpu.r[7] = sp;
  if (fromGuest) {
    // the stub's IRET goes to the program's entry point
    sp = (sp - 6) & 0xffff;
    const uint32_t f = (ss << 4) + sp;
    wr16(f, ip); wr16(f + 2, cs); wr16(f + 4, 0x202);
    cpu.ip = BIOS_BASE + 0x21; cpu.s[CS] = BIOS_SEG;
  } else {
    cpu.ip = ip;
    cpu.fl = 0x202;
    loadSeg = psp;
    loadBase = exe ? (psp + 0x10) << 4 : (p + 0x100);
  }
  cpu.setSp(sp);
  curPsp = psp;
  return 0;
}

/** INT 21h/4Bh AL=03h: loads an overlay at `seg` (an .exe gets its relocations with `reloc` added). Returns 0 or an error. */
uint32_t Machine::loadOverlay(const uint8_t *b, uint32_t len, bool exe, uint32_t seg, uint32_t reloc) {
  uint32_t hdr = 0, image = len, nrel = 0, relAt = 0;
  auto w = [&](uint32_t o) { return o + 1 < len ? uint32_t(b[o] | (b[o + 1] << 8)) : 0u; };
  if (exe) {
    if (len < 0x1c) return 11;
    uint32_t size = w(4) * 512 - (w(2) ? 512 - w(2) : 0);
    if (size > len) size = len;
    hdr = w(8) * 16; nrel = w(6); relAt = w(0x18);
    if (hdr > size || relAt + nrel * 4 > len) return 11;
    image = size - hdr;
  }
  if ((seg << 4) + image > MEM_TOP << 4) return 8;
  std::memcpy(mem + (seg << 4), b + hdr, image);
  for (uint32_t i = 0; i < nrel; i++) {
    const uint32_t at = ((seg + w(relAt + 4 * i + 2)) << 4) + w(relAt + 4 * i);
    if (at + 1 < MEM_SIZE) wr16(at, (rd16(at) + reloc) & 0xffff);
  }
  jitWritten(seg << 4, image);
  return 0;
}

/* ------------------------------------------------------------ programs started without EXEC */

/** INT 21h/50h makes `psp` current: a program may start there soon, unless it's the way back to the one that runs. */
void Machine::awaitStart(uint32_t psp) {
  if (!collecting || psp == curPsp) return; // (55h, then 50h with the same PSP)
  const bool back = psp == loadSeg || psp == shellPsp || psp == rd16((curPsp << 4) + 0x16);
  startPsp = back || (psp << 4) + 0x100 > MEM_TOP << 4 ? 0 : psp;
}

/** A far jump to `sel` while startPsp is set: does the program start? (DS and ES at its PSP, CS in its memory; the loader and its interrupt handlers are elsewhere.) */
bool Machine::startsAt(uint32_t sel) const {
  const uint32_t top = rd16((startPsp << 4) + 2);
  return cpu.s[DS] == startPsp && cpu.s[ES] == startPsp && sel >= startPsp && sel < (top > startPsp && top < MEM_TOP ? top : MEM_TOP);
}

/* ------------------------------------------------------------ ending programs */

/**
 * The current program ends with `code` (4Ch's AL). resident: it stays in memory with `keep` paragraphs (31h, INT 27h).
 * A program started with EXEC returns to its parent; the main program stops the machine with `reason`.
 */
void Machine::endProgram(uint32_t code, bool resident, uint32_t keep, const char *reason) {
  const uint32_t psp = curPsp, p = psp << 4;
  startPsp = 0;
  lastReturn = (code & 0xff) | (resident ? 0x300 : 0);
  if (resident) {
    uint32_t max;
    memResize(psp, keep < 6 ? 6 : keep, max);
  } else freeOwnedBy(psp);
  for (int i = 0; i < 3; i++) { // INT 22h/23h/24h back as they were before the program
    wr16((0x22 + i) * 4, rd16(p + 0x0a + 4 * i));
    wr16((0x22 + i) * 4 + 2, rd16(p + 0x0c + 4 * i));
  }
  for (int k = kidCount - 1; k >= 0; k--) {
    if (kids[k].psp != psp) continue;
    // a PSP made with 55h: on to its terminate address, the parent current again, on the parent's stack
    const Kid kid = kids[k];
    kids[k] = kids[--kidCount];
    curPsp = kid.parent;
    // (INT 21h returns through the BIOS stub's iret: it pops the terminate address from the parent's stack)
    const uint32_t sp = (kid.sp - 6) & 0xffff, f = (uint32_t(kid.ss) << 4) + sp;
    wr16(f, rd16(p + 0x0a)); wr16(f + 2, rd16(p + 0x0c)); wr16(f + 4, cpu.fl & 0xffff);
    cpu.loadSeg(SS, kid.ss); cpu.setReg(4, 2, sp);
    return;
  }
  if (execDepth == 0) {
    curPsp = shellPsp;
    exitCode = int32_t(code & 0xff);
    stop(reason);
    return;
  }
  const Exec &e = execStack[--execDepth];
  std::memcpy(cpu.r, e.r, sizeof e.r);
  std::memcpy(cpu.s, e.s, sizeof e.s);
  cpu.ip = e.ip; cpu.fl = e.fl;
  curPsp = e.psp;
  const uint32_t f = (uint32_t(cpu.s[SS]) << 4) + cpu.sp();
  for (int i = 0; i < 6; i++) mem[(f + i) & 0xfffff] = e.frame[i];
  cpu.setStackedFlags(CF, 0); // EXEC succeeded
  host_dos(EV_CHILD_END | (resident ? 1 : 0)); // (a resident program keeps its files open)
}

/* ------------------------------------------------------------ batch files (js/core/batch.js) */

void Machine::dosPrint(const uint8_t *s, uint32_t len) { for (uint32_t i = 0; i < len; i++) dosChar(s[i]); }

/** Clears the screen as COMMAND.COM's CLS does, the cursor at the top left. */
void Machine::dosCls() {
  uint32_t save[8];
  std::memcpy(save, cpu.r, sizeof save);
  cpu.r[0] = 0x0600; cpu.r[1] = 0; cpu.r[2] = 0x184f; cpu.r[3] = 0x0700;
  int10(6, 0);
  cpu.r[0] = 0x0200; cpu.r[2] = 0; cpu.r[3] = 0;
  int10(2, 0);
  std::memcpy(cpu.r, save, sizeof save);
}

/* ------------------------------------------------------------ INT 21h */

/** The memory and process functions. Returns false if `ah` isn't one of them. */
bool Machine::int21Process(uint32_t ah, uint32_t al) {
  uint32_t *r = cpu.r;
  auto fail = [&](uint32_t code) { cpu.setReg(0, 2, code); cpu.setStackedFlags(CF, CF); };
  switch (ah) {
    case 0x00: endProgram(0, false, 0, "Program terminated (INT 21h/00h)"); return true;
    case 0x31: endProgram(al, true, r[2] & 0xffff, "Program stayed resident (INT 21h/31h)"); return true;
    case 0x4c: {
      char m[64];
      Str(m, sizeof m).add("Program terminated (exit code ").num(al).add(")");
      endProgram(al, false, 0, m);
      return true;
    }
    case 0x4d: cpu.setReg(0, 2, lastReturn); lastReturn = 0; cpu.setStackedFlags(CF, 0); return true;
    case 0x51: case 0x62: cpu.setReg(3, 2, curPsp); return true;
    case 0x50: awaitStart(r[3] & 0xffff); curPsp = r[3] & 0xffff; return true; // set the current PSP
    case 0x55: { // create a child PSP at DX (a copy of the current one, memory top SI); it becomes the current PSP
      const uint32_t np = r[2] & 0xffff, to = np << 4, from = curPsp << 4;
      if (to + 0x100 > MEM_SIZE) return true;
      std::memmove(mem + to, mem + from, 0x100);
      jitWritten(to, 0x100);
      wr16(to + 2, r[6] & 0xffff);
      for (int i = 0; i < 3; i++) { wr16(to + 0x0a + 4 * i, rd16((0x22 + i) * 4)); wr16(to + 0x0c + 4 * i, rd16((0x22 + i) * 4 + 2)); }
      wr16(to + 0x16, curPsp);
      if (kidCount < 8) kids[kidCount++] = { uint16_t(np), uint16_t(curPsp), cpu.s[SS], uint16_t(cpu.sp() + 6) }; // (the stack before INT 21h)
      curPsp = np;
      if (collecting) startPsp = np;
      return true;
    }
    case 0x58: // the allocation strategy, and the link to upper memory blocks (there are none in the chain)
      if (al == 0) cpu.setReg(0, 2, allocStrategy);
      else if (al == 1) allocStrategy = uint16_t(r[3] & 0xffff);
      else if (al == 2) cpu.setReg(0, 1, 0);
      else if (al != 3 || (r[3] & 0xffff)) { fail(1); return true; }
      cpu.setStackedFlags(CF, 0);
      return true;
    case 0x52: cpu.s[ES] = uint16_t(shellPsp); cpu.setReg(3, 2, LOL_OFF); return true;
    case 0x48: {
      uint32_t largest, err;
      const uint32_t seg = memAlloc(r[3] & 0xffff, curPsp, largest, err);
      if (!seg) { fail(err); if (err == 8) cpu.setReg(3, 2, largest); return true; }
      cpu.setReg(0, 2, seg); cpu.setStackedFlags(CF, 0);
      return true;
    }
    case 0x49: { const uint32_t e = memFree(cpu.s[ES]); if (e) fail(e); else { mergeFree(); cpu.setStackedFlags(CF, 0); } return true; }
    case 0x4a: {
      uint32_t max;
      const uint32_t e = memResize(cpu.s[ES], r[3] & 0xffff, max);
      if (e) { fail(e); if (e == 8) cpu.setReg(3, 2, max); return true; }
      cpu.setStackedFlags(CF, 0);
      return true;
    }
    default: return false;
  }
}

} // namespace pa
