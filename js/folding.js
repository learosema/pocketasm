// folding.js - the text behind the editor's text field while parts of it are folded, and its undo history (no DOM here).
//
// A text field can't hide lines, so it holds only the visible ones; FoldedText has the whole text and knows which place in
// the field is which place in the text. Offsets and lines count from 0; "visible" ones are the field's.

/** The last index in a sorted array whose value is <= x. */
function lastUpTo(list, x) {
  let lo = 0, hi = list.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (list[mid] <= x) lo = mid; else hi = mid - 1; }
  return lo;
}
function startsOf(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

export class FoldedText {
  constructor(text = '') { this.set(text); }
  set(text) {
    this.text = text; this.starts = startsOf(text);
    this.sections = []; // what can be folded: { line (with the label: stays visible), start, end, about }
    this.folds = [];    // the folded ones of them
    this.layout();
  }
  get lineCount() { return this.starts.length; }
  lineAt(offset) { return lastUpTo(this.starts, offset); }
  line(n) { return this.text.slice(this.starts[n], n + 1 < this.starts.length ? this.starts[n + 1] - 1 : this.text.length); }

  /** The visible lines after a change: rows (row -> line; null: all are visible) and the field's text. */
  layout() {
    this.outer = []; // the folds that aren't inside another one, in order
    for (const f of [...this.folds].sort((a, b) => a.start - b.start || b.end - a.end)) if (!this.outer.length || f.start > this.outer.at(-1).end) this.outer.push(f);
    if (!this.outer.length) { this.rows = null; this.visible = this.text; this.vstarts = this.starts; return; }
    this.rows = [];
    let n = 0;
    for (const f of this.outer) { while (n < f.start) this.rows.push(n++); this.rows.push(f.line); n = f.end + 1; }
    while (n < this.lineCount) this.rows.push(n++);
    this.visible = this.rows.map((l) => this.line(l)).join('\n');
    this.vstarts = startsOf(this.visible);
  }
  get rowCount() { return this.rows ? this.rows.length : this.lineCount; }
  lineOfRow(row) { return this.rows ? this.rows[row] : row; }
  /** The outermost fold that a line is in (its visible line too), or undefined. */
  foldAt(line) { return this.outer.find((f) => line >= f.start && line <= f.end); }
  rowOf(line) { return this.rows ? lastUpTo(this.rows, this.foldAt(line)?.line ?? line) : line; }

  /** Offsets: from the field to the text, and back (a hidden place: the end of its fold's visible line). */
  full(v) { if (!this.rows) return v; const r = lastUpTo(this.vstarts, v); return this.starts[this.rows[r]] + v - this.vstarts[r]; }
  vis(o) {
    if (!this.rows) return o;
    const line = this.lineAt(o), f = this.foldAt(line), row = this.rowOf(line);
    if (f && f.line !== line) return row + 1 < this.vstarts.length ? this.vstarts[row + 1] - 1 : this.visible.length;
    return this.vstarts[row] + o - this.starts[line];
  }

  /**
   * What a change of the field's text (now `after`, the cursor behind what was inserted) is in the text: { a, b, ins }. The
   * cursor tells apart what the texts alone don't: which of two equal lines is the new one.
   */
  change(after, cursor) {
    const before = this.visible;
    let tail = after.length - cursor;
    if (tail > before.length || !before.endsWith(after.slice(cursor))) {
      tail = 0;
      while (tail < before.length && tail < after.length && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    }
    const most = Math.min(before.length, after.length) - tail;
    let a = 0;
    while (a < most && before[a] === after[a]) a++;
    const b = before.length - tail, ins = after.slice(a, after.length - tail), end = this.full(b);
    // the line break beside a fold is the one next to its hidden lines: these stay
    return { a: before.slice(a, b) === '\n' ? end - 1 : this.full(a), b: end, ins };
  }

  /**
   * Replaces text; folds that the change touches open, and the others move along. `stay`: not the fold on whose
   * visible line it is. True if one opened. */
  replace(a, b, ins, stay = false) {
    const from = this.lineAt(a), to = this.lineAt(b), delta = ins.split('\n').length - 1 - (to - from);
    this.text = this.text.slice(0, a) + ins + this.text.slice(b);
    this.starts = startsOf(this.text);
    const apart = (s) => s.end < from || s.start > to;
    const around = (s) => s.start <= from && s.end >= to && !(s.line > from && s.line <= to); // (it only grows or shrinks)
    const folds = this.folds.filter((f) => apart(f) || (stay && !delta && f.line === from && from === to)), opened = folds.length < this.folds.length;
    this.sections = this.sections.filter((s) => apart(s) || around(s));
    for (const s of this.sections) {
      if (s.start > to) { s.start += delta; s.line += delta; s.end += delta; } else if (s.end >= to) { s.end += delta; if (s.line > to) s.line += delta; }
    }
    this.folds = folds;
    this.layout();
    return opened;
  }

  /** The sections were found anew ({ line, start, end } from 1, sections.js): folds that still are one stay. */
  setSections(list) {
    const next = list.map((s) => ({ ...s, line: s.line - 1, start: s.start - 1, end: s.end - 1 })).filter((s) => s.end > s.start);
    const byLine = new Map(next.map((s) => [s.line, s]));
    this.folds = this.folds.map((f) => byLine.get(f.line)).filter(Boolean);
    this.sections = next;
    const was = this.visible, rows = this.rows;
    this.layout();
    return was !== this.visible || String(rows) !== String(this.rows);
  }
  sectionOn(line) { return this.sections.find((s) => s.line === line); }
  toggle(s) { this.folds = this.folds.includes(s) ? this.folds.filter((f) => f !== s) : [...this.folds, s]; this.layout(); }
  /** The innermost section around a line that isn't folded yet. */
  toFold(line) { return this.sections.filter((s) => s.start <= line && line <= s.end && !this.folds.includes(s)).at(-1); }
  /** Opens every fold that a line is in. True if there was one. */
  openAt(line) {
    const n = this.folds.length;
    this.folds = this.folds.filter((f) => line < f.start || line > f.end);
    if (n === this.folds.length) return false;
    this.layout();
    return true;
  }
  foldAll(on) { this.folds = on ? [...this.sections] : []; this.layout(); }
}

const STEPS = 1000, PAUSE = 1000; // undo steps kept; typing goes into one step until a pause of this many ms

/** The changes of a text, to take back and to do again. */
export class History {
  constructor() { this.clear(); }
  clear() { this.done = []; this.undone = []; this.at = 0; }
  add(a, del, ins, now = Date.now()) {
    const last = this.done.at(-1), soon = now - this.at < PAUSE && !this.undone.length;
    this.undone = []; this.at = now;
    if (last && soon && !del && last.a + last.ins.length === a && last.typed && ins.length === 1 && ins !== '\n') { last.ins += ins; return; }
    if (last && soon && !ins && !last.ins && del.length === 1 && a + 1 === last.a) { last.a = a; last.del = del + last.del; return; } // (Backspace)
    this.done.push({ a, del, ins, typed: !del && ins.length === 1 });
    if (this.done.length > STEPS) this.done.shift();
  }
  /** The next change to make: { a, b, ins }, or null. */
  undo() { const c = this.done.pop(); if (!c) return null; this.undone.push(c); this.at = 0; return { a: c.a, b: c.a + c.ins.length, ins: c.del }; }
  redo() { const c = this.undone.pop(); if (!c) return null; this.done.push(c); this.at = 0; return { a: c.a, b: c.a + c.del.length, ins: c.ins }; }
}
