// fingerprints.js - recognises routines of compilers' runtime libraries in a program by their bytes (#123).
//
// A library (.LIB, the OMF format of Borland, Microsoft and Watcom compilers) holds object modules. Each public symbol in
// a code segment starts a routine, up to the next one. The bytes the linker fills in (fixups: addresses, segments) are
// left out; a hash of the others is the routine's fingerprint. A routine of a program that has the same one is that
// library routine. tools/gen-fingerprints.mjs makes them from the libraries on a developer's computer; only names and
// hashes are in PocketASM, no library code.

/** Shorter routines, or ones with fewer fixed bytes, are too easily the same by chance. */
const MIN_LENGTH = 16, MIN_FIXED = 12;
/** What a fixup covers, by its location type (bytes). */
const LOC_SIZE = { 0: 1, 1: 2, 2: 2, 3: 4, 4: 1, 5: 2, 9: 4, 11: 6, 13: 4 };

/** The object modules of a .LIB: [{ segments: [{ name, class, data, masked: Set }], publics: [{ name, seg, offset }] }]. */
export function readLib(bytes) {
  if (bytes[0] !== 0xf0) throw new Error('not an OMF library');
  const page = (bytes[1] | (bytes[2] << 8)) + 3;
  const modules = [];
  let mod = null, names = [], last = null;
  for (let p = page; p + 3 <= bytes.length;) {
    const type = bytes[p], len = bytes[p + 1] | (bytes[p + 2] << 8), end = p + 3 + len - 1; // (the checksum ends it)
    if (type === 0xf1) break;
    let q = p + 3;
    const u8 = () => bytes[q++];
    const u16 = () => u8() | (u8() << 8);
    const u32 = () => (u16() | (u16() << 16)) >>> 0;
    const index = () => { const a = u8(); return a & 0x80 ? ((a & 0x7f) << 8) | u8() : a; };
    const text = () => { const n = u8(); let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(u8()); return s; };
    const wide = type & 1; // 32-bit offsets
    const offset = () => (wide ? u32() : u16());
    switch (type & 0xfe) {
      case 0x80: mod = { segments: [], publics: [] }; names = []; last = null; break; // THEADR
      case 0x96: while (q < end) names.push(text()); break; // LNAMES
      case 0x98: { // SEGDEF
        const attr = u8();
        if (attr >> 5 === 0) q += 3;
        const length = offset() || (attr & 2 ? 0x10000 : 0), name = names[index() - 1], cls = names[index() - 1];
        const usable = length <= 0x10000;
        mod?.segments.push({ name, class: cls, data: new Uint8Array(usable ? length : 0), masked: new Set(), bad: !usable });
        break;
      }
      case 0x90: case 0xb6: { // PUBDEF, LPUBDEF
        index();
        const seg = index();
        if (seg === 0) q += 2;
        while (q < end) { const name = text(), at = offset(); index(); mod?.publics.push({ name, seg: seg - 1, offset: at }); }
        break;
      }
      case 0xa0: { // LEDATA
        const seg = mod?.segments[index() - 1], at = offset();
        if (seg && at + (end - q) <= seg.data.length) { seg.data.set(bytes.subarray(q, end), at); last = { seg, at }; } else last = null;
        break;
      }
      case 0xa2: { const seg = mod?.segments[index() - 1]; if (seg) seg.bad = true; last = null; break; } // LIDATA: repeated data
      case 0x9c: // FIXUPP
        while (q < end) {
          const a = u8();
          if (!(a & 0x80)) { const frame = a & 0x40, method = (a >> 2) & 7; if (!frame || method < 3) index(); continue; } // a thread
          const loc = (a >> 2) & 15, at = ((a & 3) << 8) | u8(), fix = u8();
          if (!(fix & 0x80) && ((fix >> 4) & 7) < 3) index();
          if (!(fix & 0x08)) index();
          if (!(fix & 0x04)) offset();
          if (last) for (let i = 0; i < (LOC_SIZE[loc] ?? 4); i++) last.seg.masked.add(last.at + at + i);
        }
        break;
      case 0x8a: // MODEND: the next module starts at a page boundary
        if (mod) modules.push(mod);
        mod = null;
        p = Math.ceil((p + 3 + len) / page) * page;
        continue;
    }
    p += 3 + len;
  }
  return modules;
}

/** memcpy_ (Watcom), _memcpy (C) -> memcpy: as a label can have it. */
export function routineName(symbol) {
  const name = symbol.replace(/^_+|_+$/g, '').replace(/\W+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return /^\d/.test(name) ? '_' + name : name;
}

/** Two FNV-1a hashes side by side: 64 bits. The masked bytes don't count. */
function hash(bytes, from, length, masked) {
  let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < length; i++) {
    const x = masked(i) ? 0x100 : bytes[from + i];
    a = Math.imul(a ^ x, 0x01000193);
    b = Math.imul(b ^ x, 0x01000197);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/**
 * The routines of library modules: { name, data (their code segment), at, length, masked: the positions in data that
 * the linker fills in }.
 */
export function* libraryRoutines(modules) {
  for (const { segments, publics } of modules) {
    for (const [i, seg] of segments.entries()) {
      if (seg.bad || !/CODE$/i.test(seg.class ?? '')) continue;
      // a far call (9A) may be linked as `nop / push cs / call near`: the opcode isn't fixed either
      const masked = new Set(seg.masked);
      for (const p of seg.masked) if (seg.data[p - 1] === 0x9a && [0, 1, 2, 3].every((k) => seg.masked.has(p + k))) masked.add(p - 1);
      const starts = publics.filter((x) => x.seg === i && x.offset < seg.data.length).sort((a, b) => a.offset - b.offset);
      for (const [n, s] of starts.entries()) {
        if (n && starts[n - 1].offset === s.offset) continue;
        let end = starts.slice(n + 1).find((x) => x.offset > s.offset)?.offset ?? seg.data.length;
        while (end > s.offset && !masked.has(end - 1) && (seg.data[end - 1] === 0 || seg.data[end - 1] === 0x90)) end--; // padding
        const name = routineName(s.name);
        if (name) yield { name, data: seg.data, at: s.offset, length: end - s.offset, masked };
      }
    }
  }
}

/**
 * The routines of library modules as fingerprints: [[name, length, [start, length, ...] of the masked bytes, hash,
 * where to look it up (see keysAt), hash of the first MIN_LENGTH bytes]].
 */
export function fingerprints(modules) {
  const found = new Map(); // what is hashed -> entry, or null: routines of different names look the same
  for (const { name, data, at, length, masked } of libraryRoutines(modules)) {
    const ranges = [];
    let fixed = 0;
    for (let k = 0; k < length; k++) {
      if (!masked.has(at + k)) fixed++;
      else if (ranges.length && ranges.at(-2) + ranges.at(-1) === k) ranges[ranges.length - 1]++;
      else ranges.push(k, 1);
    }
    if (length < MIN_LENGTH || fixed < MIN_FIXED) continue;
    const h = hash(data, at, length, (k) => masked.has(at + k)), key = `${length} ${ranges} ${h}`;
    const old = found.get(key);
    const [three, one, none] = keysAt(data, at);
    const first = masked.has(at) ? none : masked.has(at + 1) || masked.has(at + 2) ? one : three;
    if (old === undefined) found.set(key, [name, length, ranges, h, first, hash(data, at, MIN_LENGTH, (k) => masked.has(at + k))]);
    else if (old && old[0] !== name) found.set(key, null);
  }
  return [...found.values()].filter(Boolean);
}

/** For looking routines up: fingerprints() -> { match(bytes, at): the name of the routine that starts there, or null }. */
export function matcher(entries) {
  // where to look it up -> which of the first bytes are masked -> the hash of the others -> routines. (Thousands of
  // routines start alike, with push bp / mov bp, sp: only the few with the same first MIN_LENGTH bytes are compared.)
  const index = new Map();
  for (const [name, length, ranges, h, first, prefix] of entries) {
    const masked = new Set();
    for (let i = 0; i < ranges.length; i += 2) for (let k = 0; k < ranges[i + 1]; k++) masked.add(ranges[i] + k);
    const shape = [...masked].filter((k) => k < MIN_LENGTH).join();
    if (!index.has(first)) index.set(first, new Map());
    const shapes = index.get(first);
    if (!shapes.has(shape)) shapes.set(shape, { masked, list: new Map() });
    const { list } = shapes.get(shape);
    if (!list.has(prefix)) list.set(prefix, []);
    list.get(prefix).push({ name, length, masked, h });
  }
  return {
    match(bytes, at) {
      let best = null;
      if (at + MIN_LENGTH > bytes.length) return null;
      for (const key of keysAt(bytes, at)) {
        for (const { masked, list } of index.get(key)?.values() ?? []) {
          for (const e of list.get(hash(bytes, at, MIN_LENGTH, (k) => masked.has(k))) ?? []) {
            if ((best && e.length <= best.length) || at + e.length > bytes.length) continue;
            if (hash(bytes, at, e.length, (k) => e.masked.has(k)) === e.h) best = e;
          }
        }
      }
      return best?.name ?? null;
    },
  };
}
/* a routine is looked up by its first 3 bytes, by the first one where the others are masked, else among the rest */
const keysAt = (bytes, at) => [(bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2], -1 - bytes[at], -1000];
