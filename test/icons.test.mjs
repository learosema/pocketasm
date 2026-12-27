// Icons are SVG (js/icons.js), never Unicode symbols: those depend on the fonts, and some are missing on some systems.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ICON_NAMES, icon } from '../js/icons.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
// the UI's own files (not the examples, snippets or the CP437 table, where these characters are content)
const UI = ['index.html', 'style.css', 'js/app.js', 'js/explorer.js', 'js/landing.js', 'js/editor.js', 'js/help.js', 'js/theme.js', 'js/about.js'];
// arrows, technical symbols, geometric shapes, dingbats, emoji, ×, •, ⓘ
const SYMBOL = /[←-⇿⌀-⏿■-◿☀-➿•×ⓘ\u{1f300}-\u{1faff}]/u;

describe('icons', () => {
  it('uses no Unicode symbols as icons in the UI code (comments aside)', () => {
    const found = [];
    for (const f of UI) {
      read(f).split('\n').forEach((line, i) => {
        // (comments aside, and "2×" as a size label is text, not an icon)
        const code = line.replace(/\/\/.*$|\/\*.*?\*\/|<!--.*?-->/g, '').replace(/\d×/g, '');
        const m = SYMBOL.exec(code);
        if (m) found.push(`${f}:${i + 1}: ${m[0]}`);
      });
    }
    assert.deepEqual(found, []);
  });

  it('has every icon that the markup asks for', () => {
    const wanted = [...read('index.html').matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1]);
    const used = [...UI.map(read).join('\n').matchAll(/iconEl\('([^']+)'|iconLabel\([^,]+, '([^']+)'/g)].map((m) => m[1] || m[2]);
    assert.deepEqual([...wanted, ...used].filter((n) => !ICON_NAMES.includes(n)), []);
    assert.match(icon('play'), /^<svg class="ic" viewBox="0 0 16 16"[^>]*aria-hidden="true"/);
  });
});
