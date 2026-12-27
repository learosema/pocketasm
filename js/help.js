// help.js - the in-app help: renders the Markdown pages in docs/ and finds the topic for F1 in the editor.
// The renderer covers what the docs use: headings (with ids), paragraphs, lists, code blocks, tables, inline code,
// bold/italic and links. Table rows get data-keys (the code words of their first cell) and data-section (the slug of
// their ## heading), so F1 can jump to the row of an instruction, a directive, a port or an INT function.

export const HELP_PAGES = [
  ['index.md', 'Contents'], ['getting-started.md', 'Getting started'], ['projects.md', 'Projects'], ['assembler.md', 'Assembler'],
  ['instructions.md', 'Instructions'], ['machine.md', 'The machine'], ['bios-dos.md', 'BIOS and DOS'],
  ['debugger.md', 'Debugger'], ['export.md', 'Export'], ['snippets.md', 'Snippets and examples'],
];

/** Heading text -> anchor id (GitHub style: lower case, punctuation removed, spaces -> '-'). */
export const slug = (text) => text.toLowerCase().replace(/`/g, '').replace(/[^\w\- ]+/g, '').trim().replace(/ /g, '-');

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(t) {
  const parts = t.split(/(`[^`]+`)/);
  return parts.map((p) => {
    if (/^`[^`]+`$/.test(p)) return `<code>${esc(p.slice(1, -1))}</code>`;
    return esc(p)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => `<a href="${href}"${/^https?:/.test(href) ? ' target="_blank" rel="noopener"' : ''}>${label}</a>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>');
  }).join('');
}

/** Markdown -> HTML (for the docs/ pages; not a general Markdown implementation). */
export function renderMarkdown(md) {
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const out = [];
  let section = '';
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if ((m = /^```(\w*)/.exec(line))) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = /^(#{1,6}) (.+)$/.exec(line))) {
      const level = m[1].length, id = slug(m[2]);
      if (level <= 2) section = id;
      out.push(`<h${level} id="${id}">${inline(m[2])}</h${level}>`);
      i++;
      continue;
    }
    if (line.startsWith('|')) {
      const rows = [];
      for (; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i]);
      const cells = (r) => r.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
      const head = cells(rows[0]);
      let html = '<div class="tbl"><table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>';
      for (const r of rows.slice(2)) {
        const c = cells(r);
        const keys = [...c[0].matchAll(/`([^`]+)`/g)].map((k) => k[1].toLowerCase());
        if (!keys.length) keys.push(c[0].toLowerCase());
        html += `<tr data-section="${section}" data-keys="${esc(keys.join(' '))}">` + c.map((x) => `<td>${inline(x)}</td>`).join('') + '</tr>';
      }
      out.push(html + '</tbody></table></div>');
      continue;
    }
    if (/^\s*(?:[-*]|\d+\.) /.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      for (; i < lines.length && /^\s*(?:[-*]|\d+\.) /.test(lines[i]); i++) {
        let item = lines[i].replace(/^\s*(?:[-*]|\d+\.) /, '');
        while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !/^\s*(?:[-*]|\d+\.) /.test(lines[i + 1])) item += ' ' + lines[++i].trim();
        items.push(`<li>${inline(item)}</li>`);
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    const para = [];
    for (; i < lines.length && lines[i].trim() && !/^(#{1,6} |```|\||\s*(?:[-*]|\d+\.) )/.test(lines[i]); i++) para.push(lines[i].trim());
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

/* ------------------------------------------------------------ F1: the topic under the cursor */

const DIRECTIVE_KEYS = {
  org: 'org', bits: 'bits', use16: 'use16', db: 'db', dw: 'dw', dd: 'dd', resb: 'resb', resw: 'resw', resd: 'resd',
  rb: 'rb', rw: 'rw', rd: 'rd', times: 'times', dup: 'dup', equ: 'equ', '%define': '%define', '%assign': '%assign',
  align: 'align', alignb: 'alignb', '%macro': '%macro', '%endmacro': '%macro', macro: 'macro', section: 'section', absolute: 'absolute',
  global: 'global', extern: 'extern', cpu: 'cpu', if: 'if', else: 'if', end: 'if',
  ...Object.fromEntries(['%if', '%ifdef', '%ifndef', '%ifidn', '%ifidni', '%ifnum', '%ifid', '%ifstr', '%ifempty', '%ifmacro', '%elif', '%else', '%endif'].map((k) => [k, '%if'])),
  ...Object.fromEntries(['%rep', '%endrep', '%exitrep', 'repeat', 'while', 'break', 'rept', 'irp', 'irps', 'match'].map((k) => [k, '%rep'])),
  '%xdefine': '%define', '%idefine': '%define', '%ixdefine': '%define', '%iassign': '%assign',
  ...Object.fromEntries(['%push', '%pop', '%repl', '%ifctx'].map((k) => [k, '%push'])),
  ...Object.fromEntries(['%strlen', '%substr', '%strcat', '%defstr', '%deftok'].map((k) => [k, '%strlen'])),
  '%imacro': '%macro', '%rmacro': '%macro', '%unmacro': '%macro', purge: 'macro', restore: 'equ', define: 'equ',
  ...Object.fromEntries(['struc', 'endstruc', 'istruc', 'iend', 'virtual'].map((k) => [k, 'struc'])),
};
const CC = /^(?:o|no|b|c|nae|ae|nb|nc|e|z|ne|nz|be|na|a|nbe|s|ns|p|pe|np|po|l|nge|ge|nl|le|ng|g|nle)$/;

/** Parses a number like 21h, 0x21, 33, 0b1 (null if it isn't one). */
function num(t) {
  t = t.trim().toLowerCase();
  let m;
  if ((m = /^0x([0-9a-f]+)$/.exec(t))) return parseInt(m[1], 16);
  if ((m = /^([0-9][0-9a-f]*)h$/.exec(t))) return parseInt(m[1], 16);
  if ((m = /^([01]+)b$/.exec(t))) return parseInt(m[1], 2);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return null;
}
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0') + 'h';
const code = (line) => line.replace(/;.*$/, '').replace(/^\s*[A-Za-z_.@?$][\w.@$?]*:/, '').trim();

/**
 * The help topic for a source line: { page, section?, key? } (section: slug of a ## heading, key: a table row key).
 * `before` are the lines above it (to find AH for an INT, or DX for in/out).
 * `mnemonics` is the assembler's set of mnemonics.
 */
export function helpTopic(line, before = [], mnemonics = new Set()) {
  const c = code(line);
  const m = /^(%?[A-Za-z_.@?$][\w.@$?]*)\s*(.*)$/.exec(c);
  if (!m) return { page: 'index.md' };
  let word = m[1].toLowerCase();
  let rest = m[2];
  // "name db ..." / "name equ ...": the directive is the second word
  const second = /^(%?[A-Za-z_][\w]*)\b\s*(.*)$/.exec(rest);
  if (!mnemonics.has(word) && !DIRECTIVE_KEYS[word] && second && (DIRECTIVE_KEYS[second[1].toLowerCase()] || mnemonics.has(second[1].toLowerCase()))) {
    word = second[1].toLowerCase(); rest = second[2];
  }
  // a register's last value in the lines above: mov ah, 09h / mov ax, 4C00h / mov dx, 3C8h
  const lastValue = (reg) => {
    for (let k = before.length - 1; k >= Math.max(0, before.length - 15); k--) {
      const b = code(before[k]).toLowerCase();
      let r;
      if ((r = /^mov\s+(\w+)\s*,\s*([0-9a-fx]+h?)$/.exec(b))) {
        const v = num(r[2]);
        if (v === null) continue;
        if (r[1] === reg) return v;
        if (reg === 'ah' && r[1] === 'ax') return v >> 8;
      }
    }
    return null;
  };
  if (word === 'int') {
    const n = num(rest);
    if (n === null) return { page: 'bios-dos.md' };
    const section = `int-${n.toString(16).toLowerCase().padStart(2, '0')}h`;
    if (n === 0x10 || n === 0x21 || n === 0x16 || n === 0x1a) {
      const ah = lastValue('ah');
      return { page: 'bios-dos.md', section, key: ah === null ? undefined : hex2(ah).toLowerCase() };
    }
    return { page: 'bios-dos.md', section: 'other-bios-interrupts', key: hex2(n).toLowerCase() };
  }
  if ((word === 'in' || word === 'out') && rest) {
    const ops = rest.split(',').map((x) => x.trim().toLowerCase());
    const portOp = word === 'in' ? ops[1] : ops[0];
    const port = portOp === 'dx' ? lastValue('dx') : num(portOp || '');
    if (port !== null) return { page: 'machine.md', section: 'io-ports', key: port.toString(16).toLowerCase().padStart(2, '0') + 'h' };
    return { page: 'instructions.md', key: word };
  }
  if (DIRECTIVE_KEYS[word]) return { page: 'assembler.md', section: 'directives', key: DIRECTIVE_KEYS[word] };
  if (mnemonics.has(word)) {
    let key = word;
    if (/^j/.test(word) && CC.test(word.slice(1))) key = 'jcc';
    else if (/^set/.test(word) && CC.test(word.slice(3))) key = 'setcc';
    else if (/^cmov/.test(word) && CC.test(word.slice(4))) key = 'cmovcc';
    return { page: 'instructions.md', key };
  }
  return { page: 'index.md' };
}
