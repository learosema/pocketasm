// sections.js - the sections of a source: its routines, long data blocks and segments, for the list of sections (and later
// for folding). Read from the text alone, so it works while the source has errors, and for NASM and FASM alike.

export const LONG_DATA = 16; // lines: a shorter data block isn't a section

const NAME = '[A-Za-z_$?@][\\w$?@.#~]*';
const LABEL = new RegExp(`^\\s*(${NAME}|\\.\\.?[\\w$?@.#~]+|%%[\\w.]+)\\s*:(?!:)\\s*(.*)$`);
const DATA = /^(?:d[bwdqtu]|du|file|incbin|r[bwdqt]|res[bwdqt]|times\s.*?\bd[bwdqt])\b/i;
const NAMED_DATA = new RegExp(`^\\s*(${NAME})\\s+((?:d[bwdqtu]|du|file|incbin|r[bwdqt]|res[bwdqt]|times)\\b.*)$`, 'i');
const SEGMENT = /^\s*(?:segment|section)\s+([^\s,]+)/i;
const EXE_SEGMENT = /^\s*(s_[0-9a-f]{4,}):\s*$/i; // (in sources made from an .EXE: disasm-source.js)
// lines that are neither code nor data
const OTHER = /^(?:[%}{]|(?:org|use(?:16|32)|bits|cpu|format|entry|stack|heap|include|align|alignb|global|extern|common|default|absolute|group|define|restore|label|if|else|end|repeat|while|break|virtual|local|import|export|public|extrn|istruc|iend|at)\b|\S+\s+equ\b|[\w.$?@]+\s*=)/i;
const REGISTER = /^[cdefgs]s$/i; // (es: is a prefix)
const NO_NAME = /^(?:rep(?:n?[ez])?|lock)$/i; // (rep db ...: not a label)

/** The line without its comment, and the comment (without the ;). */
function split(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = ''; } else if (c === "'" || c === '"') quote = c; else if (c === ';') return [line.slice(0, i), line.slice(i + 1)];
  }
  return [line, ''];
}
/** A comment's text without lines drawn with - = * # ("---- data ----": data). */
const plain = (s) => s.replace(/[-=*#_~;+]{2,}/g, ' ').replace(/\s+/g, ' ').replace(/^[;\s]+/, '').trim();

/**
 * [{ name, kind: 'code' | 'data' | 'segment', line, start, end, about, level }], lines from 1, in their order: `line` has the
 * label; start to end are all its lines, with the comment above the label. level 1: inside a segment.
 *
 * A routine starts at a label (not a local one) that is called, that is the first code, or that nothing runs into from above and
 * that a comment or an empty line sets apart: other labels are places in a routine.
 */
export function sections(text) {
  const lines = text.split('\n'), called = new Set();
  for (const m of text.matchAll(/\bcall\s+(?:near\s+|far\s+|short\s+)?([A-Za-z_$?@][\w$?@.#~]*)/gi)) called.add(m[1]);
  const routines = [], data = [], segments = [];
  let from = -1, gap = true;  // the comment right above, an empty line above
  let pending = null;         // a label without anything after it yet
  let routine = null, coded = false, ended = true, before = '', skip = null;
  for (let i = 0; i < lines.length; i++) {
    let [code, comment] = split(lines[i]);
    code = code.trim();
    if (skip) { if (skip.test(code)) skip = null; continue; }
    if (!code) {
      if (comment.trim() || lines[i].includes(';')) { if (from < 0) from = i; } else { from = -1; gap = true; }
      continue;
    }
    if (/^%i?macro\b/i.test(code)) { skip = /^%endmacro\b/i; continue; }
    if (/^(?:macro|struc)\b/i.test(code) && !code.includes('}')) { skip = /\}|^endstruc\b/i; continue; }
    const above = from >= 0 ? from : i, apart = gap || from >= 0;
    from = -1; gap = false;
    const seg = SEGMENT.exec(code) ?? EXE_SEGMENT.exec(code);
    if (seg) {
      segments.push({ name: seg[1], kind: 'segment', line: i, start: above, about: aboutOf(lines, above, i, comment) });
      pending = routine = null; coded = false; ended = true;
      continue;
    }
    let own = null, m = LABEL.exec(code);
    if (m && !REGISTER.test(m[1])) { own = m[1]; code = m[2]; }
    else if ((m = NAMED_DATA.exec(code)) && !NO_NAME.test(m[1])) { own = m[1]; code = m[2]; }
    if (own && !/^[.%]|^@@|^\.\./.test(own)) {
      const label = { name: own, line: i, start: above, apart, about: aboutOf(lines, above, i, comment) };
      if (!pending) pending = label;
      else if (called.has(own) && !called.has(pending.name)) pending = { ...label, start: pending.start, apart: pending.apart, about: label.about || pending.about };
      else pending.about ||= label.about;
    }
    if (!code || OTHER.test(code)) continue;
    if (DATA.test(code)) {
      data.push({ at: i, label: pending, seg: segments.length, start: above, about: above < i ? aboutOf(lines, above, i, '') : '' });
      pending = null;
      continue;
    }
    // an instruction
    if (pending ? called.has(pending.name) || !coded || (ended && pending.apart) : !coded) {
      const l = pending ?? { name: '(start)', line: i, start: above, about: '' };
      routines.push(routine = { name: l.name, kind: 'code', line: l.line, start: l.start, end: i, about: l.about });
    }
    if (routine) routine.end = i;
    coded = true; pending = null;
    ended = /^(?:ret[nf]?|iret[dq]?|jmp)\b/i.test(code) || /^int\s+(?:0x20|20h|0x27|27h|32|39)$/i.test(code)
      || (/^int\s+(?:0x21|21h|33)$/i.test(code) && /^mov\s+a[hx]\s*,\s*(?:0x(?:4c|31)|4c|31[0-9a-f]*h)/i.test(before));
    before = code;
  }

  // the data between the routines: long blocks by themselves, short ones together
  const blocks = [];
  let block = null, last = null, r = 0;
  for (const d of data) {
    while (r < routines.length && routines[r].end < d.at) r++;
    if (r < routines.length && routines[r].start <= d.at) continue; // (inside a routine)
    if (last && (last.r !== r || last.seg !== d.seg)) block = null;
    if (d.label || !block) {
      const l = d.label ?? { name: 'data', line: d.at, start: d.start, about: d.about };
      blocks.push(block = { name: l.name, kind: 'data', line: l.line, start: l.start, end: d.at, about: l.about, after: `${r} ${d.seg}` });
    }
    block.end = d.at;
    last = { r, seg: d.seg };
  }
  const size = (b) => b.end - b.start + 1, long = [];
  let group = null;
  for (const b of blocks) {
    if (size(b) >= LONG_DATA) { long.push(b); group = null; continue; }
    if (group && group.after === b.after) group.end = b.end; else long.push(group = { ...b });
  }

  const all = [...routines, ...long.filter((b) => size(b) >= LONG_DATA)].sort((a, b) => a.line - b.line);
  const out = [];
  let k = 0;
  const add = (s, level) => out.push({ name: s.name, kind: s.kind, line: s.line + 1, start: s.start + 1, end: s.end + 1, about: s.about || (s.kind === 'data' ? `data, ${size(s)} lines` : ''), level });
  for (let i = 0; i <= segments.length; i++) {
    const until = segments[i]?.start ?? lines.length, inside = [];
    while (k < all.length && all[k].line < until) inside.push(all[k++]);
    if (i) {
      const s = segments[i - 1], n = inside.filter((x) => x.kind === 'code').length;
      s.end = until - 1;
      while (s.end > s.line && !lines[s.end].trim()) s.end--;
      add({ ...s, about: s.about || (n ? `${n} routine${n > 1 ? 's' : ''}` : 'data') }, 0);
    }
    for (const x of inside) add(x, i ? 1 : 0);
  }
  return out;
}

/** What the comment above a label says, else the one beside it. */
function aboutOf(lines, from, at, beside) {
  const above = lines.slice(from, at).map((l) => plain(l.trim())).filter(Boolean).join(' ');
  return above || plain(beside);
}

/** The innermost section that a line is in, as its index, or -1. */
export function sectionAt(list, line) {
  let found = -1;
  for (let i = 0; i < list.length && list[i].start <= line; i++) if (line <= list[i].end) found = i;
  return found;
}
