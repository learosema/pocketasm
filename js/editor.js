// editor.js - a small code editor: transparent textarea on top of a highlighted, line-numbered <pre> layer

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

export class Editor {
  constructor(root, { onChange, onBreakpoint } = {}) {
    this.onChange = onChange;
    this.onBreakpoint = onBreakpoint;
    this.breakpoints = new Set(); // line numbers (1-based)
    this.errors = new Map(); // line -> message
    this.current = 0;
    root.classList.add('editor');
    root.innerHTML = '<div class="ed-scroll"><div class="ed-gutter"></div><div class="ed-body"><pre class="ed-hl" aria-hidden="true"></pre><textarea class="ed-ta" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" wrap="off" aria-label="Assembly source"></textarea></div></div>';
    this.scroll = root.querySelector('.ed-scroll');
    this.gutter = root.querySelector('.ed-gutter');
    this.hl = root.querySelector('.ed-hl');
    this.ta = root.querySelector('.ed-ta');
    this.ta.addEventListener('input', () => { this.render(); this.onChange && this.onChange(this.value); });
    this.ta.addEventListener('keydown', (e) => this.key(e));
    this.gutter.addEventListener('click', (e) => {
      const el = e.target.closest('[data-line]');
      if (el) this.toggleBreakpoint(+el.dataset.line);
    });
    this.lineH = 0;
    this.lines = [''];
    this.first = this.last = 0; // the drawn lines (0-based, last exclusive)
    this.scroll.addEventListener('scroll', () => this.paint());
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.paint()).observe(this.scroll); // (also when a hidden editor appears)
  }

  get value() { return this.ta.value; }
  set value(v) { this.ta.value = v; this.render(); }

  key(e) {
    const ta = this.ta;
    if (e.key === 'Tab') {
      e.preventDefault();
      this.insert(e.shiftKey ? '' : '        ', e.shiftKey);
    } else if (e.key === 'Enter') {
      // keep the indentation of the current line
      const before = ta.value.slice(0, ta.selectionStart);
      const ln = before.slice(before.lastIndexOf('\n') + 1);
      const ind = /^[ \t]*/.exec(ln)[0];
      if (ind) { e.preventDefault(); this.insert('\n' + ind); }
    }
  }

  /** Insert text at the cursor (replacing the selection) and notify listeners. */
  insert(text, outdent = false) {
    const ta = this.ta;
    if (outdent) {
      const ls = ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      const m = /^ {1,8}/.exec(ta.value.slice(ls));
      if (!m) return;
      const caret = Math.max(ls, ta.selectionStart - m[0].length);
      ta.setRangeText('', ls, ls + m[0].length, 'preserve');
      ta.setSelectionRange(caret, caret);
    } else {
      ta.focus();
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
    }
    this.render();
    this.onChange && this.onChange(this.value);
  }

  /** Insert a multi-line snippet below the cursor line, or in place of the cursor line if that is empty. */
  insertSnippet(code) {
    const ta = this.ta;
    const v = ta.value, s = ta.selectionStart;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    let le = v.indexOf('\n', s); if (le < 0) le = v.length;
    const empty = /^\s*$/.test(v.slice(ls, le));
    const text = code.replace(/\n+$/, '') + '\n';
    let from, to, ins = text;
    if (empty) { from = ls; to = Math.min(v.length, le + 1); }
    else { from = to = Math.min(v.length, le + 1); if (le === v.length) ins = '\n' + text; }
    ta.setRangeText(ins, from, to, 'end');
    this.render();
    this.onChange && this.onChange(this.value);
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

  /** 1-based line number of the caret. */
  cursorLine() { return this.ta.value.slice(0, this.ta.selectionStart).split('\n').length; }

  /**
   * Mark the line that is about to execute. Only toggles classes (cheap enough to call while running).
   * With `reveal`, scrolls it into view; while a program runs freely, callers pass false so the user can scroll.
   */
  setCurrent(line, reveal = true) {
    line = line || 0;
    if (line !== this.current) {
      const drawn = (n) => (n ? [this.gutter.children[n - 1 - this.first], this.hl.children[n - 1 - this.first]] : []);
      for (const el of drawn(this.current)) el?.classList.remove('cur');
      for (const el of drawn(line)) el?.classList.add('cur');
      this.current = line;
    }
    if (line && reveal) this.reveal(line);
  }

  reveal(line) {
    const lh = this.lineHeight();
    const top = (line - 1) * lh;
    const sc = this.scroll;
    if (top < sc.scrollTop + lh) sc.scrollTop = Math.max(0, top - lh * 2);
    else if (top + lh * 2 > sc.scrollTop + sc.clientHeight) sc.scrollTop = top - sc.clientHeight / 2;
  }

  goto(line, col = 0) {
    const lines = this.value.split('\n');
    let pos = 0;
    for (let i = 0; i < line - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(pos + col, pos + col);
    this.reveal(line);
  }

  /** Puts the cursor on a line near the top of the view; without `focus`, a phone's keyboard stays closed. */
  jump(line, { focus = true, above = 0 } = {}) {
    const pos = this.lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
    if (focus) this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(pos, pos);
    this.scroll.scrollTo(0, Math.max(0, line - 2 - above) * this.lineHeight());
  }

  lineHeight() {
    if (!this.lineH) this.lineH = parseFloat(getComputedStyle(this.ta).lineHeight) || 20;
    return this.lineH;
  }

  /** The text or the marks changed. */
  render() {
    const lines = this.lines = this.ta.value.split('\n');
    let longest = 0;
    for (const l of lines) if (l.length > longest) longest = l.length;
    const height = lines.length * this.lineHeight() + 'px';
    this.gutter.style.height = this.hl.style.height = this.ta.style.height = height;
    this.gutter.style.width = `calc(${String(lines.length).length}ch + 16px)`; // (as wide as the last number, wherever it's scrolled to)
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
    let g = '', h = '';
    for (let i = first; i < last; i++) {
      const no = i + 1;
      const cls = (this.breakpoints.has(no) ? ' bp' : '') + (this.errors.has(no) ? ' err' : '') + (this.current === no ? ' cur' : '');
      g += `<div class="gl${cls}" data-line="${no}">${no}</div>`;
      h += `<div class="hl${cls}">${highlightLine(this.lines[i]) || ' '}</div>`;
    }
    this.gutter.style.paddingTop = this.hl.style.paddingTop = first * lh + 'px';
    this.gutter.innerHTML = g;
    this.hl.innerHTML = h;
  }
}
