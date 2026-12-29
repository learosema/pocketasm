// unpack.js - unpacks packed DOS programs (LZEXE, PKLITE, UPX, ...) by running them: the program's own unpacker does the
// work in a machine without screen and sound, and what's in memory when it jumps to the program is written as a new file.
//
// 1. An .exe is unpacked when it goes to another segment, with ES and DS as DOS sets them, to code that wasn't there after loading and isn't in the file
//    either (unpackers copy themselves to the end of the memory first: that copy is in the file as it is). A .com is
//    unpacked when it's back at 100h, with other code there.
// 2. It runs twice, at two segments: the words that differ by the distance are the ones DOS relocates.
// 3. The new .exe is loaded at a third segment and compared with what the packed one makes there.
// 4. A program can be packed twice (or packed, then protected): the same again, until it's no longer packed.
//    A layer that no packer's name gives away (Second Reality decrypts itself, 8 bytes at a time) shows in the same run:
//    it goes on after the first jump, and a later jump of the same kind to code written since then is the program's start.
// Data after the program in an .exe file (DOS doesn't load it, programs read it from their file) is kept, at the end again.

import { Machine } from './core/machine.js';
import { isExe } from './core/dosfs.js';
import { packerOf, word } from './packers.js';

const CHANGES = 'its memory is different each time, not only where it is loaded';
const STEPS = 60e6; // instructions an unpacker gets
const LAYERS = 4; // after the first one
const LATER = 4e6; // instructions a layer without a name gets to jump to the program
/** A resident program of `paras` paragraphs: what's loaded after it is that much higher up. */
const resident = (paras) => Uint8Array.of(0xba, paras & 0xff, paras >> 8, 0xb8, 0x00, 0x31, 0xcd, 0x21); // mov dx, paras / mov ax, 3100h / int 21h

/** Whether the 16 bytes of `mem` at `at` are in the file as they are. */
function inFile(file, mem, at) {
  const n = 16;
  for (let i = file.indexOf(mem[at]); i >= 0 && i + n <= file.length; i = file.indexOf(mem[at], i + 1)) {
    let k = 1;
    while (k < n && file[i + k] === mem[at + k]) k++;
    if (k === n) return true;
  }
  return false;
}

/**
 * Runs the packed program up to its own first instruction: { mem (from the PSP on), psp, fill, cs, ip, ss, sp, jumps }.
 * `jumps`: stop at this jump to new code (1: the first); without it, at the last one before the program calls DOS.
 */
function runUnpacker(bytes, shift, fill, jumps = 0) {
  const exe = isExe(bytes), m = new Machine();
  m.load(bytes, exe ? 0 : 0x100, { exe, autoexec: shift ? [{ bytes: resident(shift) }] : [] });
  const psp = m.loadSeg, { cpu } = m;
  // the memory after the program gets `fill`, up to its end or a .com's stack
  const loaded = (psp << 4) + 0x100 + (exe ? word(bytes, 4) * 512 - (word(bytes, 2) ? 512 - word(bytes, 2) : 0) - word(bytes, 8) * 16 : bytes.length);
  m.mem.fill(fill, loaded, exe ? Math.min(word(m.mem, (psp << 4) + 2) << 4, 0xa0000) : (cpu.s[2] << 4) + cpu.sp);
  let before = m.mem.slice(0, 0xa0000), found = null, until = STEPS;
  let cs = cpu.s[1];
  for (let n = 0; n < until; n++) {
    const pc = (cpu.s[1] << 4) + cpu.ip;
    if (found && m.mem[pc] === 0xcd && m.mem[pc + 1] === 0x21) break; // (the program itself runs)
    const r = m.stepOne();
    if (found && r !== 'ok' && r !== 'running') break;
    if (r !== 'ok' && r !== 'running') throw new Error(r === 'exit' ? 'the program ended before it was unpacked' : `the unpacker stopped (${cpu.error ?? r})`);
    const far = cpu.s[1] !== cs;
    if (!far && (exe || cpu.ip !== 0x100)) continue;
    cs = cpu.s[1];
    if (cs >= 0xa000 || cpu.s[0] !== psp || cpu.s[3] !== psp) continue; // (in DOS or the BIOS; a program starts with ES and DS = PSP)
    const at = (cs << 4) + cpu.ip;
    let changed = false;
    for (let k = 0; k < 16; k++) if (m.mem[at + k] !== before[at + k]) changed = true;
    if (!changed || (exe && inFile(bytes, m.mem, at))) continue;
    found = { mem: m.mem.slice(psp << 4, 0xa0000), psp, fill, cs, ip: cpu.ip, ss: cpu.s[2], sp: cpu.sp, jumps: (found?.jumps ?? 0) + 1 };
    if (!exe || found.jumps === jumps) return found;
    before = m.mem.slice(0, 0xa0000); until = n + LATER;
  }
  if (found && !jumps) return found;
  throw new Error('the program was not unpacked in time');
}

/** Where the program ends: before the first 16 bytes from `from` on that nobody wrote (a and b: two runs), else at `limit`. */
function endOf(a, b, from, limit) {
  let run = 0;
  for (let i = from; i < limit; i++) { run = unused(a, b, i) ? run + 1 : 0; if (run === 16) return i - 15; }
  while (limit > from && unused(a, b, limit - 1)) limit--;
  return limit;
}
const unused = (a, b, i) => a.mem[i] === a.fill && b.mem[i] === b.fill;

/**
 * Unpacks a packed .exe or .com. Returns { bytes: the new file, exe, relocs: how many, extra: bytes of data kept after the
 * program, still: the packer of a layer that couldn't be unpacked, or null }; throws an Error that says why it can't.
 * Takes a second or so.
 */
export function unpack(file) {
  const size = isExe(file) ? word(file, 4) * 512 - (word(file, 2) ? 512 - word(file, 2) : 0) : file.length;
  const data = file.subarray(size);
  let out = unpackLayer(file.subarray(0, size)), still = packerOf(out.bytes);
  for (let n = 0; still && n < LAYERS; n++) {
    try { out = unpackLayer(out.bytes); } catch { break; }
    still = packerOf(out.bytes);
  }
  const bytes = new Uint8Array(out.bytes.length + data.length);
  bytes.set(out.bytes);
  bytes.set(data, out.bytes.length);
  return { ...out, bytes, extra: data.length, still };
}

/** Unpacks one layer of a file without data after the program. */
function unpackLayer(file) {
  const a = runUnpacker(file, 0, 0xa5);
  if (a.jumps > 1) try { return imageOf(file, a); } catch { /* (the later jump wasn't the program's start) */ }
  return imageOf(file, a.jumps > 1 ? runUnpacker(file, 0, 0xa5, 1) : a);
}
/** The new file from the unpacker's run `a`, checked with two more runs elsewhere in memory. */
function imageOf(file, a) {
  const b = runUnpacker(file, 0x111, 0x5a, a.jumps), delta = b.psp - a.psp;
  if (!isExe(file)) {
    const end = endOf(a, b, 0x100, a.sp < 0x100 ? 0x10000 : a.sp), bytes = a.mem.slice(0x100, end);
    if (bytes.some((v, i) => v !== b.mem[0x100 + i] && !unused(a, b, 0x100 + i))) throw new Error(CHANGES);
    return { bytes: bytes.map((v, i) => (unused(a, b, 0x100 + i) ? 0 : v)), exe: false, relocs: 0 };
  }
  const paras = (n) => Math.ceil(n / 16), body = 0x100; // (the image starts after the PSP)
  const header = word(file, 8), packedImage = word(file, 4) * 32 - header * 16 - (word(file, 2) ? 512 - word(file, 2) : 0);
  const memory = Math.max(paras(packedImage) + word(file, 0x0a), a.ss - a.psp - 16 + paras(a.sp || 0x10000)); // what it needs, in paragraphs
  const stack = (a.ss - a.psp) * 16, end = endOf(a, b, (a.cs - a.psp) * 16 + a.ip, Math.min(a.mem.length, body + memory * 16));
  const image = a.mem.slice(body, end), relocs = [];
  for (let i = 0; i < image.length; i++) {
    if (a.mem[body + i] === b.mem[body + i]) continue;
    if (unused(a, b, body + i)) { image[i] = 0; continue; }
    if (i + body >= stack && i + body < stack + (a.sp || 0x10000)) continue; // (below the stack pointer: left over)
    if (((word(b.mem, body + i) - word(a.mem, body + i)) & 0xffff) !== delta) throw new Error(CHANGES);
    const v = (word(image, i) - a.psp - 16) & 0xffff;
    image[i] = v & 0xff; image[i + 1] = v >> 8;
    relocs.push(i++);
  }
  const size = paras(0x1c + relocs.length * 4) * 16, out = new Uint8Array(size + image.length);
  const put = (at, v) => { out[at] = v & 0xff; out[at + 1] = (v >> 8) & 0xff; };
  [0x5a4d, out.length % 512, Math.ceil(out.length / 512), relocs.length, size / 16, Math.max(0, memory - paras(image.length)), word(file, 0x0c),
    a.ss - a.psp - 16, a.sp, 0, a.ip, a.cs - a.psp - 16, 0x1c, 0].forEach((v, i) => put(i * 2, v));
  relocs.forEach((at, i) => { put(0x1c + i * 4, at & 0xf); put(0x1e + i * 4, at >> 4); });
  out.set(image, size);
  // the new file at a third place must give the same as the packed one there
  const c = runUnpacker(file, 0x57, 0, a.jumps), m = new Machine();
  m.load(out, 0, { exe: true, autoexec: [{ bytes: resident(0x57) }] });
  const same = m.loadSeg === c.psp && m.cpu.s[1] === c.cs && m.cpu.ip === c.ip && m.cpu.s[2] === c.ss && m.cpu.sp === c.sp;
  for (let i = 0, at = (c.psp << 4) + body; same && i < image.length; i++) {
    if (m.mem[at + i] !== c.mem[body + i] && !(i + body >= stack && i + body < stack + (a.sp || 0x10000))) throw new Error(CHANGES);
  }
  if (!same) throw new Error('the unpacked program starts differently');
  return { bytes: out, exe: true, relocs: relocs.length };
}
