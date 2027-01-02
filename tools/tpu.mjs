// tpu.mjs - reads Borland/Turbo Pascal 7 units (.TPU, and a unit library such as TURBO.TPL, which is units one after the
// other) for their routines' fingerprints (../js/fingerprints.js), in the form of readLib()'s modules.
//
// A unit: a header of offsets, a symbol table, then the code, the typed constants and two tables of the places the linker
// fills in, each part starting at a multiple of 16. The code is in blocks (the block table: size, size of its places),
// and the procedure table says where each routine starts. A procedure's symbol has its name and its entry there.

const pad = (n) => (n + 15) & ~15;

export function readTpu(bytes) {
  const modules = [];
  for (let at = 0; at + 0x40 <= bytes.length;) {
    if (String.fromCharCode(...bytes.subarray(at, at + 4)) !== 'TPUQ') {
      if (!at) throw new Error('not a Turbo Pascal 7 unit');
      break;
    }
    const w = (o) => bytes[at + o] | (bytes[at + o + 1] << 8);
    const name = (o) => String.fromCharCode(...bytes.subarray(at + o + 1, at + o + 1 + bytes[at + o]));
    const [symbols, code, consts, places, constPlaces] = [0x1c, 0x22, 0x24, 0x26, 0x28].map(w);
    const codeAt = pad(symbols), placesAt = codeAt + pad(code) + pad(consts);
    const size = placesAt + pad(places) + pad(constPlaces);
    if (!symbols || at + size > bytes.length) throw new Error('a unit with parts beyond its end');
    const unit = name(w(8) + 3);

    const blocks = [];
    for (let p = w(0x0e), from = at + codeAt, fix = at + placesAt; p + 8 <= w(0x10); p += 8) {
      const length = w(p + 2), fixes = w(p + 4);
      const seg = { class: 'CODE', data: bytes.slice(from, from + length), masked: new Set(), bad: false };
      // 8 bytes a place: unit, kind, what it points to (4), where in the block; kind bits 4-5 = 3: a far pointer
      for (let r = fix; r + 8 <= fix + fixes; r += 8) {
        const where = bytes[r + 6] | (bytes[r + 7] << 8);
        for (let i = 0; i < (((bytes[r + 1] >> 4) & 3) === 3 ? 4 : 2); i++) seg.masked.add(where + i);
      }
      blocks.push(seg);
      from += length; fix += fixes;
    }

    // the names: the hash table of the interface's symbols, each a chain of { next, kind, name, ... }
    const names = new Map(); // offset in the procedure table -> name
    const hash = w(0x0a);
    for (let i = 0; i <= w(hash) / 2; i++) {
      for (let p = w(hash + 2 + 2 * i), seen = 0; p && p < symbols && seen < 1000; p = w(p), seen++) {
        if (bytes[at + p + 2] !== 0x52) continue; // 'R': a procedure or function
        const after = p + 4 + bytes[at + p + 3];
        if (bytes[at + after] & 2) continue; // inline: its bytes are in the caller
        names.set(w(after + 2), name(p + 3));
      }
    }
    // the procedure table: where each routine starts, also those without a name (they end the one before)
    const publics = [];
    for (let p = w(0x0c); p + 8 <= w(0x0e); p += 8) {
      const seg = w(p + 4) / 8, offset = w(p + 6);
      if (!Number.isInteger(seg) || !blocks[seg]) continue;
      const known = names.get(p - w(0x0c));
      // (System's routines are the compiler's own, without names: they get the unit's)
      publics.push({ name: known ? `${unit}.${known}` : unit === 'System' ? unit : '', seg, offset });
    }
    publics.sort((a, b) => a.seg - b.seg || a.offset - b.offset || (a.name ? -1 : 1));
    modules.push({ unit, segments: blocks, publics });
    at += size;
  }
  return modules;
}
