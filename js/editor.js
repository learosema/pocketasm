// editor.js - a small code editor: transparent textarea on top of a highlighted, line-numbered <pre> layer

import { FoldedText, History } from './folding.js';
import { icon } from './icons.js';
import { MNEMONICS, DIRECTIVES as ASM_DIRECTIVES, REGISTER_NAMES } from './asm.js';

const DIRECTIVES = new Set([...ASM_DIRECTIVES, 'bits', 'times', 'resb', 'resw', 'resd', 'section', 'segment', 'global', 'extern', 'cpu', 'alignb', 'equ', '%macro', '%imacro', '%rmacro', '%endmacro', '%unmacro', 'purge', '%idefine', '%iassign', '%push', '%pop', '%repl', '%strlen', '%substr', '%strcat', '%defstr', '%deftok', '%define', '%xdefine', '%assign', '%undef', '%rep', '%endrep', '%exitrep', 'endstruc', 'istruc', 'iend', 'absolute']);

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const TOKEN = /(;.*$)|("(?:[^"]*)"|'(?:[^']*)')|(\b(?:0x[0-9a-f]+|[0-9][0-9a-f]*h|[0-9]+|[01]+b)\b|\$[0-9a-f]+)|([A-Za-z_.@?$][\w.@?$]*)/gi;

export function highlightLine(line) {
  let out = '';
  let last = 0;
  let first = true;
  line.replace(TOKEN, (m, comment, str, num, word, idx) => {
    out += esc(line.slice(last, idx));
    last = idx + m.length;
    if (comment) out += `<i class="c">${esc(m)}</i>`;
    else if (str) out += `<i class="s">${esc(m)}</i>`;
    else if (num) out += `<i class="n">${esc(m)}</i>`;
    else {
      const lw = m.toLowerCase();
      const rest = line.slice(last);
      if (/^:/.test(rest) || (first && /^\S/.test(line) && !MNEMONICS.has(lw) && !DIRECTIVES.has(lw) && !REGISTER_NAMES.has(lw) && lw !== 'rep' && lw !== 'repe' && lw !== 'repne' && lw !== 'repz' && lw !== 'repnz' && lw !== 'lock' && lw !== 'macro'))
        out += `<i class="l">${esc(m)}</i>`;
      else if (MNEMONICS.has(lw) || ['rep', 'repe', 'repne', 'repz', 'repnz', 'lock'].includes(lw)) out += `<i class="k">${esc(m)}</i>`;
      else if (DIRECTIVES.has(lw) || ['byte', 'word', 'dword', 'far', 'near', 'short', 'ptr'].includes(lw)) out += `<i class="d">${esc(m)}</i>`;
      else if (REGISTER_NAMES.has(lw)) out += `<i class="r">${esc(m)}</i>`;
      else out += esc(m);
    }
    first = false;
    return m;
  });
  return out + esc(line.slice(last));
}

const AROUND = 100; // lines drawn above and below the visible ones

/**
 * The text field holds the visible lines only (folding.js): outside this class, use value, selection and select(), which are
 * about the whole text. Undo is the editor's own: changing the field's text, as folding does, clears the browser's.
 */
export class Editor {
  constructor(root, { onChange, onBreakpoint } = {}) {
    this.onChange = onChange;
    this.onBreakpoint = onBreakpoint;
    this.breakpoints = new Set(); // line numbers (1-based)
    this.errors = new Map(); // line -> message
    this.current = 0;
    this.doc = new FoldedText();
    this.history = new History();
    root.classList.add('editor');
    root.innerHTML = '<div class="ed-scroll"><div class="ed-gutter"></div><div class="ed-body"><pre class="ed-hl" aria-hidden="true"></pre><textarea class="ed-ta" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Assembly source"></textarea></div></div>';
    this.scroll = root.querySelector('.ed-scroll');
    this.gutter = root.querySelector('.ed-gutter');
    this.hl = root.querySelector('.ed-hl');
    this.ta = root.querySelector('.ed-ta');
    this.ta.addEventListener('input', () => this.typed());
    // Phones' keyboards compose words: until one is finished, the field's text must not be set, so a fold opens after it.
    this.composing = false;
    this.ta.addEventListener('compositionstart', () => { this.composing = true; });
    this.ta.addEventListener('compositionend', () => { this.composing = false; this.open(this.cursorLine()); this.onChange?.(this.value); });
    this.ta.addEventListener('keydown', (e) => this.key(e));
    this.ta.addEventListener('beforeinput', (e) => { // (the browser's menus, a shaken iPhone)
      if (e.inputType === 'historyUndo') { e.preventDefault(); this.undo(); } else if (e.inputType === 'historyRedo') { e.preventDefault(); this.redo(); }
    });
    for (const type of ['copy', 'cut']) this.ta.addEventListener(type, (e) => this.copy(e, type === 'cut'));
    this.ta.addEventListener('click', (e) => { const line = this.pillAt(e); if (line) this.toggleFold(line); });
    this.ta.addEventListener('mousemove', (e) => { this.ta.style.cursor = this.pillAt(e) ? 'pointer' : ''; });
    this.gutter.addEventListener('click', (e) => {
      const el = e.target.closest('[data-line]');
      if (!el) return;
      const line = +el.dataset.line, f = this.doc.foldAt(line - 1);
      const arrow = e.target.closest('.fold') && this.doc.sectionOn(line - 1);
      // (a mark that stands for a hidden line: open the fold to show it)
      if (arrow || (f && !this.breakpoints.has(line) && this.marks(f, line).trim())) this.toggleFold(line); else this.toggleBreakpoint(line);
    });
    this.lineH = 0;
    this.lines = ['']; // the visible lines
    this.first = this.last = 0; // the drawn ones (0-based, last exclusive)
    this.scroll.addEventListener('scroll', () => this.paint());
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.paint()).observe(this.scroll); // (also when a hidden editor appears)
  }

  get value() { return this.doc.text; }
  set value(v) {
    v = v.replace(/\r\n?/g, '\n'); // (as the text field does)
    this.doc.set(v); this.history.clear();
    this.ta.value = v;
    this.render();
  }

  /** The selection in the whole text. */
  get selection() { return { start: this.doc.full(this.ta.selectionStart), end: this.doc.full(this.ta.selectionEnd) }; }
  select(start, end = start) { this.ta.setSelectionRange(this.doc.vis(start), this.doc.vis(end)); }

  key(e) {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
    if (((e.ctrlKey && e.shiftKey && !e.altKey) || (e.metaKey && e.altKey)) && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
      e.preventDefault();
      this.foldHere(e.code === 'BracketLeft');
      return;
    }
    const { start } = this.selection, text = this.value;
    if (e.key === 'Tab') {
      e.preventDefault();
      this.insert(e.shiftKey ? '' : '        ', e.shiftKey);
    } else if (e.key === 'Enter' && !mod) {
      // keep the indentation of the current line
      const ind = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))[0];
      if (ind) { e.preventDefault(); this.insert('\n' + ind); this.follow(); }
    }
  }

  /* ------------------------------------------------------------ changes */

  /** The field's text changed: by typing, pasting, dropping, an on-screen keyboard. */
  typed() {
    const now = this.ta.value;
    if (now !== this.doc.visible) {
      const { a, b, ins } = this.doc.change(now, this.ta.selectionEnd);
      this.history.add(a, this.value.slice(a, b), ins);
      this.doc.replace(a, b, ins, this.composing);
      if (this.doc.visible !== now) this.sync(a + ins.length); // (a fold opened)
    }
    this.render();
    this.onChange?.(this.value);
  }
  /** Replaces text by the app, as a step to undo; the cursor goes to `cursor` (else behind the new text). */
  replace(a, b, ins, { cursor = a + ins.length, step = true } = {}) {
    if (step) this.history.add(a, this.value.slice(a, b), ins);
    this.doc.replace(a, b, ins);
    this.sync(cursor);
    this.render();
    this.onChange?.(this.value);
  }
  /** The field shows the visible lines (they changed), with this selection of the whole text. */
  sync(start, end = start) {
    if (this.ta.value !== this.doc.visible) this.ta.value = this.doc.visible;
    this.select(start, end);
  }
  undo() { this.takeBack(this.history.undo()); }
  redo() { this.takeBack(this.history.redo()); }
  takeBack(c) {
    if (!c || this.ta.readOnly) return;
    this.replace(c.a, c.b, c.ins, { step: false });
    this.reveal(this.cursorLine());
  }
  /** Copies hidden lines too when the selection goes across them. */
  copy(e, cut) {
    const { start, end } = this.selection, text = this.value.slice(start, end);
    if (!e.clipboardData || start === end || text === this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd)) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
    if (cut && !this.ta.readOnly) this.replace(start, end, '');
  }

  /** Insert text at the cursor (replacing the selection) and notify listeners. */
  insert(text, outdent = false) {
    const { start, end } = this.selection;
    if (outdent) {
      const ls = this.value.lastIndexOf('\n', start - 1) + 1;
      const m = /^ {1,8}/.exec(this.value.slice(ls, ls + 8));
      if (m) this.replace(ls, ls + m[0].length, '', { cursor: Math.max(ls, start - m[0].length) });
      return;
    }
    this.ta.focus();
    this.replace(start, end, text);
  }

  /** Insert a multi-line snippet below the cursor line, or in place of the cursor line if that is empty. */
  insertSnippet(code) {
    const v = this.value, s = this.selection.start;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const f = this.doc.foldAt(this.doc.lineAt(s)); // (below a folded part, not into it)
    let le = v.indexOf('\n', f ? this.doc.starts[f.end] : s); if (le < 0) le = v.length;
    const empty = /^\s*$/.test(v.slice(ls, le));
    const text = code.replace(/\n+$/, '') + '\n';
    let from, to, ins = text;
    if (empty) { from = ls; to = Math.min(v.length, le + 1); }
    else { from = to = Math.min(v.length, le + 1); if (le === v.length) ins = '\n' + text; }
    this.replace(from, to, ins);
  }

  setErrors(list) {
    this.errors = new Map(list.map((e) => [e.line, e.msg]));
    this.render();
  }

  toggleBreakpoint(n) {
    if (this.breakpoints.has(n)) this.breakpoints.delete(n); else this.breakpoints.add(n);
    this.render();
    this.onBreakpoint && this.onBreakpoint(this.breakpoints);
  }

  /** 1-based line and column of the caret. */
  cursorLine() { return this.doc.lineAt(this.selection.start) + 1; }
  cursorColumn() { const { start } = this.selection; return start - this.doc.starts[this.doc.lineAt(start)] + 1; }

  /* ------------------------------------------------------------ folding (lines from 1) */

  /** What can be folded: the sections of the text (sections.js). */
  setSections(list) {
    if (this.composing) return; // (they come again after it)
    const { start, end } = this.selection;
    if (this.doc.setSections(list)) this.sync(start, end);
    this.render();
  }
  get folded() { return this.doc.folds.length > 0; }
  /** Folds change in f(); the line `keep` stays where it is on the screen. */
  refold(f, keep = this.top) {
    const { start, end } = this.selection, y = (this.doc.rowOf(keep - 1) * this.lineHeight()) - this.scroll.scrollTop;
    f();
    this.sync(start, end);
    this.render();
    this.scroll.scrollTop = this.doc.rowOf(keep - 1) * this.lineHeight() - y;
    this.paint(true);
  }
  /** Folds or opens the section whose label is on this line. */
  toggleFold(line) { const s = this.doc.sectionOn(line - 1); if (s) this.refold(() => this.doc.toggle(s), line); }
  /** Folds the section around the cursor, or opens the one that the cursor is on. */
  foldHere(on) {
    const line = this.cursorLine(), s = on ? this.doc.toFold(line - 1) : this.doc.foldAt(line - 1);
    if (s) this.refold(() => this.doc.toggle(s), s.line + 1);
  }
  foldAll(on) { if (on || this.folded) this.refold(() => this.doc.foldAll(on)); }
  /** Opens the folds that hide a line. */
  open(line) { if (this.doc.foldAt(line - 1)) this.refold(() => this.doc.openAt(line - 1)); }
  /** The line at the top of the view, to come back to it. */
  get top() { return this.doc.lineOfRow(Math.min(this.doc.rowCount - 1, Math.max(0, Math.floor(this.scroll.scrollTop / this.lineHeight())))) + 1; }
  set top(line) { this.scroll.scrollTop = this.doc.rowOf(line - 1) * this.lineHeight(); }
  /** The classes for the marks on a line; a folded part's line has those of its hidden lines. */
  marks(fold, no) {
    const inside = (n) => n === no || (fold && n > fold.start && n <= fold.end + 1);
    const any = (list) => { if (!fold) return list.has(no); for (const n of list.keys()) if (inside(n)) return true; return false; };
    return (any(this.breakpoints) ? ' bp' : '') + (any(this.errors) ? ' err' : '') + (this.current && inside(this.current) ? ' cur' : '');
  }
  /** The line whose "10 lines" is under the pointer. */
  pillAt(e) {
    if (!this.folded) return 0;
    const row = Math.floor((e.clientY - this.ta.getBoundingClientRect().top) / this.lineHeight());
    const r = this.hl.children[row - this.first]?.querySelector('.pill')?.getBoundingClientRect();
    return r && e.clientX >= r.left - 4 && e.clientX <= r.right + 4 ? this.doc.lineOfRow(row) + 1 : 0;
  }

  /**
   * Mark the line that is about to execute. Only toggles classes (cheap enough to call while running).
   * With `reveal`, scrolls it into view; while a program runs freely, callers pass false so the user can scroll.
   */
  setCurrent(line, reveal = true) {
    line = line || 0;
    if (line && reveal) this.open(line);
    if (line !== this.current) {
      if (this.folded) { this.current = line; this.paint(true); } else {
        const drawn = (n) => (n ? [this.gutter.children[n - 1 - this.first], this.hl.children[n - 1 - this.first]] : []);
        for (const el of drawn(this.current)) el?.classList.remove('cur');
        for (const el of drawn(line)) el?.classList.add('cur');
        this.current = line;
      }
    }
    if (line && reveal) this.reveal(line);
  }

  /** Scrolls a line into view, and opens the fold that it's in. */
  reveal(line) {
    this.open(line);
    const lh = this.lineHeight();
    const top = this.doc.rowOf(line - 1) * lh;
    const sc = this.scroll;
    if (top < sc.scrollTop + lh) sc.scrollTop = Math.max(0, top - lh * 2);
    else if (top + lh * 2 > sc.scrollTop + sc.clientHeight) sc.scrollTop = top - sc.clientHeight / 2;
  }

  /** Keeps the cursor's line in view, with a line below it: scrolls no further than needed. */
  follow() {
    const lh = this.lineHeight(), top = this.doc.rowOf(this.cursorLine() - 1) * lh, sc = this.scroll;
    if (top < sc.scrollTop) sc.scrollTop = top;
    else if (top + lh * 2 > sc.scrollTop + sc.clientHeight) sc.scrollTop = Math.min(top, top + lh * 2 - sc.clientHeight);
  }

  goto(line, col = 0) {
    line = Math.min(line, this.doc.lineCount);
    this.open(line);
    this.ta.focus({ preventScroll: true });
    this.select(this.doc.starts[line - 1] + col);
    this.reveal(line);
  }

  /** Puts the cursor on a line near the top of the view; without `focus`, a phone's keyboard stays closed. */
  jump(line, { focus = true, above = 0 } = {}) {
    this.open(line);
    if (focus) this.ta.focus({ preventScroll: true });
    this.select(this.doc.starts[line - 1]);
    this.scroll.scrollTo(0, Math.max(0, this.doc.rowOf(line - 1) - 1 - above) * this.lineHeight());
  }

  lineHeight() {
    if (!this.lineH) this.lineH = parseFloat(getComputedStyle(this.ta).lineHeight) || 20;
    return this.lineH;
  }

  /** The text or the marks changed. */
  render() {
    const lines = this.lines = this.doc.visible.split('\n');
    let longest = 0;
    for (const l of lines) if (l.length > longest) longest = l.length;
    const height = lines.length * this.lineHeight() + 'px';
    this.gutter.style.height = this.hl.style.height = this.ta.style.height = height;
    this.gutter.style.width = `calc(${String(this.doc.lineCount).length}ch + 14px + var(--fold))`; // (as wide as the last number, wherever it's scrolled to)
    this.ta.style.width = `calc(${longest + 4}ch)`;
    this.hl.style.minWidth = this.ta.style.width;
    this.paint(true);
  }

  /** Draws the lines in view and some around them (a big file has 100,000 lines); the padding stands for those above. */
  paint(force = false) {
    const lh = this.lineHeight(), n = this.lines.length;
    const top = Math.floor(this.scroll.scrollTop / lh), bottom = top + Math.ceil((this.scroll.clientHeight || 800) / lh);
    if (!force && (top >= this.first || !this.first) && (bottom <= this.last || this.last === n)) return;
    const first = this.first = Math.max(0, Math.min(top, n) - AROUND), last = this.last = Math.min(n, bottom + AROUND);
    const foldable = new Map(this.doc.sections.map((s) => [s.line, s]));
    let g = '', h = '';
    for (let i = first; i < last; i++) {
      const line = this.doc.lineOfRow(i), no = line + 1, s = foldable.get(line), f = s && this.doc.folds.includes(s) ? s : null;
      const cls = this.marks(f, no) + (f ? ' folded' : '');
      g += `<div class="gl${cls}" data-line="${no}">${no}<span class="fold"${s ? ` title="${f ? 'Open' : 'Fold'}"` : ''}>${s ? icon(f ? 'chevronRight' : 'chevronDown', 12) : ''}</span></div>`;
      h += `<div class="hl${cls}">${highlightLine(this.lines[i]) || ' '}${f ? `<span class="pill">${f.end - f.start + 1} lines</span><i class="c">${esc(/^data(, \d+ lines)?$/.test(f.about) ? 'data' : f.about)}</i>` : ''}</div>`;
    }
    this.gutter.style.paddingTop = this.hl.style.paddingTop = first * lh + 'px';
    this.gutter.innerHTML = g;
    this.hl.innerHTML = h;
  }
}
