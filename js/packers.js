// packers.js - recognises packed DOS programs (unpack.js unpacks them), and names the unpacked file.

import { isExe } from './core/dosfs.js';

const text = (bytes, at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
export const word = (b, at) => b[at] | (b[at + 1] << 8);

// how LZEXE's unpacker starts: it copies itself up. Other tools change or remove the marker in the header.
const LZEXE = [0x06, 0x0e, 0x1f, 0x8b, 0x0e, 0x0c, 0x00, 0x8b, 0xf1, 0x4e, 0x89, 0xf7, 0x8c, 0xdb, 0x03, 0x1e, 0x0a, 0x00, 0x8e, 0xc3];

/** The packer that made the file ('LZEXE', ...), or null if it's none of the known ones. */
export function packerOf(bytes) {
  const exe = isExe(bytes), start = exe ? word(bytes, 8) * 16 : 0;
  if (exe && /^LZ(09|91)$/.test(text(bytes, 0x1c, 4))) return 'LZEXE';
  const head = text(bytes, 0, Math.min(bytes.length, start + 0x400));
  if (/PKLITE/i.test(head)) return 'PKLITE';
  if (/UPX!/.test(head)) return 'UPX';
  if (exe) {
    const entry = start + ((word(bytes, 0x16) * 16 + word(bytes, 0x14)) & 0xfffff);
    if (LZEXE.every((v, i) => bytes[entry + i] === v)) return 'LZEXE';
    if (text(bytes, entry - 2, 2) === 'RB' && /Packed file is corrupt/.test(text(bytes, entry, 0x200))) return 'EXEPACK';
  }
  if (/diet/.test(head.slice(0, 0x100)) || (exe && /diet/.test(text(bytes, start, 0x100)))) return 'DIET';
  return null;
}

/** GAME.EXE -> GAME_U.EXE, longname.com -> longna_u.com: a DOS name has at most 8 characters. */
export function unpackedName(name) {
  const [, stem, ext] = /^(.*?)(\.[^.]*)?$/.exec(name);
  return stem.slice(0, 6) + (/[a-z]/.test(stem) ? '_u' : '_U') + (ext ?? '');
}

const OTHER_FORMATS = /^(NE|LE|LX|PE|W3|W4|P2|P3|BW)/; // (the program's other part: Windows, OS/2, DOS extenders)
/** The bytes behind the program in an .exe file (DOS doesn't load them), or 0 when they belong to the program in another format. */
export function dataBehind(bytes) {
  if (!isExe(bytes) || bytes.length < 0x40) return 0;
  const last = word(bytes, 2), size = word(bytes, 4) * 512 - (last ? 512 - last : 0), next = word(bytes, 0x3c) + word(bytes, 0x3e) * 0x10000;
  if (OTHER_FORMATS.test(text(bytes, size, 2)) || (word(bytes, 0x18) >= 0x40 && OTHER_FORMATS.test(text(bytes, next, 2)))) return 0;
  return Math.max(0, bytes.length - size);
}

/** The folder next to an .exe where the programs inside it go: SECOND.EXE -> SECOND_P, a DOS name too. */
export function partsFolder(name) {
  const stem = name.replace(/\.[^.]*$/, '');
  return stem.slice(0, 6) + (/[a-z]/.test(stem) ? '_p' : '_P');
}
