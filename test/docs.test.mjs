// The documentation in docs/ stays in sync with the code: the generated instruction list, the INT functions the
// machine handles, the examples, and the links between the pages.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { instructionsMarkdown, instructionsPath } from '../tools/gen-instructions.mjs';
import { EXAMPLES } from '../js/examples.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { slug, HELP_PAGES } from '../js/help.js';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const docs = readdirSync(new URL('docs/', root)).filter((f) => f.endsWith('.md'));

/** The function numbers (case 0x..) handled in a part of a source file. */
function cases(file, from, to) {
  const src = read(file);
  const a = src.indexOf(from), b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `${from} … ${to} not found in ${file}`);
  return [...new Set([...src.slice(a, b).matchAll(/case (0x[0-9a-f]+):/g)].map((m) => parseInt(m[1], 16)))];
}
/** The AH values in the tables of a section ("## INT 21h …" up to the next "## "). */
function rows(md, heading) {
  const a = md.indexOf(heading);
  assert.ok(a >= 0, `${heading} not found`);
  const b = md.indexOf('\n## ', a + 1);
  return new Set([...md.slice(a, b < 0 ? undefined : b).matchAll(/^\| ([0-9A-F]{2})h \|/gm)].map((m) => parseInt(m[1], 16)));
}
const h2 = (n) => n.toString(16).toUpperCase().padStart(2, '0') + 'h';

describe('documentation', () => {
  it('has an up-to-date instruction list (npm run docs:instructions)', () => {
    assert.equal(readFileSync(instructionsPath, 'utf8'), instructionsMarkdown);
  });

  it('documents every INT 21h function the machine handles', () => {
    const handled = [...cases('core/src/machine.cpp', 'bool Machine::int21(', 'int Machine::lineEdit('),
      ...cases('core/src/dos.cpp', 'bool Machine::int21Process(', '} // namespace pa'),
      ...cases('js/core/dosfs.js', 'int21(ah, m) {', '\n  create(')].filter((n) => n < 0x100);
    const documented = rows(read('docs/bios-dos.md'), '## INT 21h');
    const missing = handled.filter((ah) => !documented.has(ah)).map(h2);
    assert.deepEqual(missing, [], 'missing in docs/bios-dos.md');
  });

  it('documents every INT 10h function the machine handles', () => {
    const handled = cases('core/src/machine.cpp', 'bool Machine::int10(', 'void Machine::int10Font(');
    const documented = rows(read('docs/bios-dos.md'), '## INT 10h: video');
    assert.deepEqual(handled.filter((ah) => !documented.has(ah)).map(h2), [], 'missing in docs/bios-dos.md');
  });

  it('documents every INT 10h AH=11h (font) function the machine handles', () => {
    const handled = cases('core/src/machine.cpp', 'void Machine::int10Font(', 'void Machine::int10Palette(');
    const documented = rows(read('docs/bios-dos.md'), '## INT 10h AH=11h');
    assert.deepEqual(handled.filter((al) => !documented.has(al)).map(h2), [], 'missing in docs/bios-dos.md');
  });

  it('the protected mode example runs, wherever DOS loads it', () => {
    const code = /```nasm\n([^`]*jmp     dword 08h:pm32[^`]*)```/.exec(read('docs/machine.md'))[1];
    for (const segment of [null, 0x1000, 0x2345]) {
      const r = assemble('org 100h\n' + code, { syntax: 'nasm' }), m = new Machine();
      assert.deepEqual(r.errors, []);
      m.load(r.bytes, r.org, { segment });
      m.run(10000);
      assert.equal(m.cpu.error, null);
      assert.equal(m.mem[0xb8000], 0x50);
    }
  });

  it('lists every example', () => {
    const md = read('docs/snippets.md');
    assert.deepEqual(EXAMPLES.filter((e) => !md.includes(`| ${e.name} |`)).map((e) => e.name), []);
  });

  it('offers every page in the help and caches it for offline use', () => {
    assert.deepEqual(docs.filter((f) => !HELP_PAGES.some(([p]) => p === f)), [], 'not in HELP_PAGES (js/help.js)');
    const sw = read('sw.js');
    assert.deepEqual(docs.filter((f) => !sw.includes(`'docs/${f}'`)), [], 'not in the service worker\'s SHELL');
  });

  it('caches every app module for offline use', () => {
    const sw = read('sw.js');
    const files = [...readdirSync(new URL('js/', root)).map((f) => 'js/' + f), ...readdirSync(new URL('js/core/', root)).map((f) => 'js/core/' + f)]
      .filter((f) => /\.(js|wasm)$/.test(f));
    assert.deepEqual(files.filter((f) => !sw.includes(`'${f}'`)), [], 'not in the service worker\'s SHELL');
  });

  it('has working links between the pages (files and #anchors)', () => {
    const anchors = Object.fromEntries(docs.map((f) => [f, new Set([...read('docs/' + f).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])))]));
    const broken = [];
    for (const f of docs) {
      for (const [, target] of read('docs/' + f).matchAll(/\]\(([^)]+)\)/g)) {
        if (/^https?:/.test(target)) continue;
        const [file, anchor] = target.split('#');
        const page = file || f;
        if (!anchors[page]) broken.push(`${f}: ${target} (no such page)`);
        else if (anchor && !anchors[page].has(anchor)) broken.push(`${f}: ${target} (no such heading)`);
      }
    }
    assert.deepEqual(broken, []);
  });
});
