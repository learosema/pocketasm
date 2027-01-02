// similar.js - how alike two routines are (#123): for a library routine built by another compiler version or for another
// memory model, or changed a little, which fingerprints.js (same bytes) doesn't find.
//
// Each instruction is reduced to what stays the same then: its mnemonic and the kind of its operands, without addresses
// and register numbers. A routine is the set of its runs of 3 such instructions; the score of two is the share of runs they
// have in common (0 .. 1, Dice). For a short list to compare, only the 32 smallest hashes of the runs are kept (a
// "bottom-k sketch"), which estimates that share. tools/gen-fingerprints.mjs makes the libraries' sketches.

const RUN = 3, KEPT = 32;
/** Shorter routines are too easily alike. */
export const MIN_INSTRUCTIONS = 12;
/** From this score on a routine is worth a comment: on the compilers' libraries, 85-95 % of such matches name the right
 * routine (the others mostly a twin of it, findfirst for dos_findfirst), and unrelated code hardly ever gets there. */
export const ALIKE = 0.8;

/** An instruction as disasm() writes it, without what changes between builds: `mov ax,[bp+0x6]` -> `mov r,wA`. */
export function token(text) {
  // (prefixes belong to the mnemonic: `rep es movsb`)
  const [, mnem, rest = ''] = /^((?:(?:rep\w*|lock|[c-g]s|ss|o16|o32|a16|a32) )*\S+)(?: (.*))?$/.exec(text.replace(/\b(short|near|strict|far) /g, ''));
  if (/^(j|loop|call)/.test(mnem) && !rest.includes('[')) return mnem;
  if (/^ret/.test(mnem)) return 'ret';
  const ops = rest ? rest.split(',') : [];
  if (ops.length === 2 && ops[0] === ops[1] && /^(xor|sub)$/.test(mnem)) return mnem + ' zero';
  return mnem + ' ' + ops.map((o) => {
    let m;
    if ((m = /^(?:(byte|word|dword) )?\[(.*)\]$/.exec(o))) { // A: an argument, L: a local, P: through a pointer, M: at a fixed address
      return (m[1]?.[0] ?? '') + (/bp\+/.test(m[2]) ? 'A' : /bp-/.test(m[2]) ? 'L' : /bx|si|di/.test(m[2]) ? 'P' : 'M');
    }
    if (/^e?(ax|bx|cx|dx|si|di|bp|sp)$/.test(o)) return 'r';
    if (/^[abcd][lh]$/.test(o)) return 'h';
    if (/^[cdefgs]s$/.test(o)) return 'S';
    const v = /^(?:byte |word |dword )?[+-]?(0x[0-9a-f]+|\d+)$/.exec(o);
    return v ? (Number(v[1]) < 0x100 ? String(Number(v[1])) : 'I') : 'x'; // (a large number is as often an address)
  }).join(',');
}

/** FNV-1a, mixed, 16 bits. */
function hash(s) {
  let a = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) a = Math.imul(a ^ s.charCodeAt(i), 0x01000193);
  return Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) >>> 16;
}

/** A routine's instructions (disasm() texts) -> { size: how many runs, sketch: ascending hashes }; null if too short. */
export function features(texts) {
  const tokens = [];
  for (const t of texts) {
    if (t === 'nop') continue;
    const k = token(t);
    if (k === 'call' && tokens.at(-1) === 'push S') tokens.pop(); // a far call the linker made `push cs / call near`
    tokens.push(k);
  }
  if (tokens.length < MIN_INSTRUCTIONS) return null;
  const times = new Map(), hashes = new Set();
  let size = 0;
  for (let i = 0; i + RUN <= tokens.length; i++, size++) {
    const run = tokens.slice(i, i + RUN).join(';'), n = times.get(run) ?? 0; // (a run that comes twice counts twice)
    times.set(run, n + 1);
    hashes.add(hash(run + '#' + n));
  }
  return { size, sketch: [...hashes].sort((a, b) => a - b).slice(0, KEPT) };
}

/** The score of two routines' features. */
export function score(a, b) {
  const x = a.sketch, y = b.sketch;
  let i = 0, j = 0, seen = 0, both = 0;
  for (; seen < KEPT && (i < x.length || j < y.length); seen++) {
    const p = i < x.length ? x[i] : 0x10000, q = j < y.length ? y[j] : 0x10000;
    if (p === q) { both++; i++; j++; } else if (p < q) i++; else j++;
  }
  return seen ? (2 * both) / (seen + both) : 0; // (Jaccard, the share of the union, as Dice)
}

/* routines this different in size can't reach the score */
const near = (a, b) => 2 * Math.min(a.size, b.size) >= ALIKE * (a.size + b.size);

/** features() as text, for the data file: base64 of 2 bytes a hash. */
export const packSketch = (sketch) => btoa(String.fromCharCode(...sketch.flatMap((v) => [v >> 8, v & 0xff])));
const unpackSketch = (text) => { const b = atob(text); return Array.from({ length: b.length / 2 }, (_, i) => (b.charCodeAt(2 * i) << 8) | b.charCodeAt(2 * i + 1)); };

/**
 * For looking routines up: [[name, size, packed sketch]] -> { match(features): { name, score } of the most alike, from
 * ALIKE on, or null }. Two names that are equally alike are both given; with more, it says nothing.
 */
export function similarIndex(entries) {
  const list = entries.map(([name, size, packed]) => ({ name, size, sketch: unpackSketch(packed) }));
  return {
    match(f) {
      let best = ALIKE, names = new Set();
      for (const e of list) {
        if (!near(f, e)) continue;
        const s = score(f, e);
        if (s > best) { best = s; names = new Set(); }
        if (s === best) names.add(e.name);
      }
      return names.size && names.size <= 2 ? { name: [...names].join(' or '), score: best } : null;
    },
  };
}

/**
 * Comments about which routines of a program are alike: routines: Map position -> features, names: position -> label,
 * library: similarIndex() of the libraries; named: positions that already have a library's name.
 * Returns Map position -> comment.
 */
export function alike(routines, names, library, named = new Set()) {
  const out = new Map(), before = [];
  const percent = (s) => Math.floor(s * 100) + '%';
  for (const [p, f] of [...routines].sort((a, b) => a[0] - b[0])) {
    if (!f) continue;
    if (!named.has(p)) {
      const known = library.match(f);
      if (known) out.set(p, `similar to ${known.name} (${percent(known.score)}), a routine of a compiler's library`);
      else {
        let best = ALIKE, other = null;
        for (const o of before) if (near(f, o.f)) { const s = score(f, o.f); if (s > best || (!other && s === best)) { best = s; other = o.p; } }
        if (other !== null) out.set(p, `nearly the same as ${names.get(other)} (${percent(best)})`);
      }
    }
    before.push({ p, f });
  }
  return out;
}
