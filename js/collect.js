// collect.js - makes files of the programs inside a program. Demos often have one program per part, scrambled behind the
// main one, and load them with a loader of their own. No tool can undo each demo's scrambling, but when a part starts, it
// lies in memory as it is, and it starts like any DOS program: with a PSP that's current, DS and ES pointing to it.
// The core stops there (Machine::startsAt), and this writes the program back as a file.
//
// The loader needed the part's .exe header, and it's usually still somewhere in memory: the entry point and the stack in
// it are the ones the part starts with. With it, the file is exact: its relocations are undone. Without it, the image is
// written as it lies there, for the segment it was loaded at (packed programs relocate themselves later: fine for them).
// Programs started with INT 21h/4Bh are files already, and aren't collected.

import { word } from './packers.js';

const TOP = 0xa0000;
const PSP = 0x100; // bytes
const MAX_READS = 4096;
const paras = (n) => Math.ceil(n / 16);

/**
 * The .exe header in memory that belongs to the program about to start: { at, size, image (bytes), relocs (offsets) }, or null.
 * There can be more than one, and parts of one (Second Reality's loader reads the first 32 bytes, then the whole header
 * elsewhere): the relocations tell. Each is a segment in the program, and none comes twice.
 */
function findHeader(mem, { base, cs, ip, ss, sp }) {
  let best = null;
  for (let at = mem.indexOf(ss & 0xff); at >= 0 && at < TOP; at = mem.indexOf(ss & 0xff, at + 1)) {
    const h = at - 0x0e;
    if (h < 0 || word(mem, at) !== ss || word(mem, h + 0x14) !== ip || word(mem, h + 0x16) !== cs) continue;
    if (((word(mem, h + 0x10) - sp) & 0xffff) > 4) continue; // (DOS and loaders push a word or two first)
    const size = word(mem, h + 8) * 16, last = word(mem, h + 2), count = word(mem, h + 6), table = word(mem, h + 0x18);
    const image = word(mem, h + 4) * 512 - (last ? 512 - last : 0) - size;
    if (size < 0x20 || last >= 512 || image <= 0 || base * 16 + image > TOP || h + size > TOP) continue;
    if (((cs * 16 + ip) & 0xfffff) >= image || (count && (table < 0x1c || table + count * 4 > size))) continue;
    const relocs = Array.from({ length: count }, (_, i) => word(mem, h + table + i * 4) + word(mem, h + table + i * 4 + 2) * 16);
    if (!relocs.every((r) => r + 1 < image)) continue;
    const memory = paras(image) + word(mem, h + 0x0a), odd = relocs.filter((r) => ((word(mem, base * 16 + r) - base) & 0xffff) > memory).length + count - new Set(relocs).size;
    if (odd * 10 <= count && (!best || odd < best.odd)) best = { at: h, size, image, relocs, odd };
  }
  return best;
}

/** Where the bytes that were read from files to `start` end, or 0 if none were read there. */
function endOfReads(reads, start) {
  let end = 0;
  for (const [from, to] of reads) {
    if (from <= start && to > start) end = to; // (the last time it was read)
    else if (end && from <= end && to > end) end = to;
  }
  return end;
}

/**
 * The program that `m` is about to start, as a file: { bytes, exe, image (where the image starts in the file), placed }.
 * placed: the segment its addresses are for, if they couldn't be made relative again; else null.
 * reads: what was read from files so far, [[from, to], ...] (linear addresses), for programs without a header.
 */
export function programAt(m, reads = []) {
  const { mem, cpu } = m, psp = cpu.s[3], start = psp * 16 + PSP, base = psp + PSP / 16, sp = cpu.sp;
  const rel = (seg) => (seg - base) & 0xffff;
  const at = { base, cs: rel(cpu.s[1]), ip: cpu.ip, ss: rel(cpu.s[2]), sp };
  const h = findHeader(mem, at);
  if (h) {
    const bytes = new Uint8Array(h.size + h.image);
    bytes.set(mem.subarray(h.at, h.at + h.size));
    bytes.set(mem.subarray(start, start + h.image), h.size);
    bytes[0] = 0x4d; bytes[1] = 0x5a; // (demos write something else there, against curious eyes)
    for (const r of h.relocs) {
      const v = word(bytes, h.size + r) - base;
      bytes[h.size + r] = v & 0xff; bytes[h.size + r + 1] = (v >> 8) & 0xff;
    }
    return { bytes, exe: true, image: h.size, placed: null };
  }
  const com = cpu.s[1] === psp && cpu.s[2] === psp && cpu.ip === 0x100;
  const stack = cpu.s[2] * 16 + sp, entry = cpu.s[1] * 16 + cpu.ip;
  let end = Math.min(endOfReads(reads, start), TOP);
  if (end <= entry) { // (unpacked or copied there: all up to the stack or the end of its memory)
    end = stack > entry ? stack : word(mem, psp * 16 + 2) * 16;
    if (end <= entry || end > TOP) end = TOP;
    while (end > entry + 1 && !mem[end - 1]) end--;
  }
  if (com) return { bytes: mem.slice(start, Math.min(end, start + 0xff00)), exe: false, image: 0, placed: null };
  const image = mem.subarray(start, end), size = 0x20, bytes = new Uint8Array(size + image.length);
  const memory = Math.max(paras(image.length), stack > start ? paras(stack - start) : 0);
  [0x5a4d, bytes.length % 512, Math.ceil(bytes.length / 512), 0, size / 16, memory - paras(image.length), 0xffff, at.ss, sp, 0, at.ip, at.cs, 0x1c, 0]
    .forEach((v, i) => { bytes[i * 2] = v & 0xff; bytes[i * 2 + 1] = v >> 8; });
  bytes.set(image, size);
  return { bytes, exe: true, image: size, placed: base };
}

/**
 * Collects the programs that the one running in `m` starts, from now on: calls found(program) (see programAt) for each,
 * in the order they start, once for each program however often it starts. Returns a function that ends it.
 */
export function collectPrograms(m, found) {
  const seen = [];
  let reads = [];
  m.dos.onRead = (from, n) => {
    const last = reads[reads.length - 1];
    if (last && last[1] === from) last[1] += n;
    else { reads.push([from, from + n]); if (reads.length > MAX_READS) reads = reads.slice(MAX_READS / 2); }
  };
  m.onStart = () => {
    const p = programAt(m, reads), image = p.bytes.subarray(p.image);
    if (seen.some((s) => s.length === image.length && s.every((v, i) => v === image[i]))) return;
    seen.push(image);
    found(p);
  };
  return () => { m.onStart = null; m.dos.onRead = null; };
}
