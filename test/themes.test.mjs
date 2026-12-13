// The colour themes in style.css: every text colour has enough contrast (WCAG AA, 4.5:1) against the surfaces it's used on.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');

/** The custom properties declared in the block with this selector. */
function block(selector) {
  const a = css.indexOf(selector + ' {');
  assert.ok(a >= 0, `${selector} not found in style.css`);
  const body = css.slice(a + selector.length + 2, css.indexOf('\n}', a));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

const base = block(':root, :root[data-theme=dark]');
const THEMES = {
  dark: base,
  light: { ...base, ...block(':root[data-theme=light]') },
  blue: { ...base, ...block(':root[data-theme=blue]') },
};

function resolve(theme, value) {
  for (let i = 0; i < 10 && /var\(/.test(value); i++) value = value.replace(/var\((--[\w-]+)\)/g, (_, k) => theme[k]);
  return value;
}
function rgb(v) {
  let m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) return [...m[1]].map((c) => parseInt(c + c, 16));
  m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  throw new Error(`not an opaque colour: ${v}`);
}
const lum = (c) => {
  const [r, g, b] = c.map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a, b) {
  const [l1, l2] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

// [text, background] token pairs as the stylesheet uses them
const PAIRS = [
  ['--fg', '--bg'], ['--fg', '--bg2'], ['--fg', '--bg3'], ['--dim', '--bg'], ['--dim', '--bg2'], ['--dim', '--bg3'],
  ['--accent', '--bg'], ['--accent', '--bg3'],
  ['--on-chrome', '--chrome'], ['--chrome-dim', '--chrome'], ['--chrome-ok', '--chrome'], ['--chrome-err', '--chrome'],
  ['--on-btn', '--btn'], ['--on-primary', '--primary'], ['--on-bp', '--bp'],
  ['--ok', '--bg'], ['--err', '--bg2'], ['--warn', '--bg'],
  ['--ed-fg', '--bg2'], ['--syn-c', '--bg2'], ['--syn-s', '--bg2'], ['--syn-n', '--bg2'], ['--syn-k', '--bg2'],
  ['--syn-d', '--bg2'], ['--syn-r', '--bg2'], ['--syn-l', '--bg2'],
];

describe('themes', () => {
  for (const [name, theme] of Object.entries(THEMES)) {
    it(`${name}: text has at least 4.5:1 contrast`, () => {
      const low = PAIRS.map(([f, b]) => [f, b, contrast(resolve(theme, theme[f]), resolve(theme, theme[b]))])
        .filter(([, , c]) => c < 4.5).map(([f, b, c]) => `${f} on ${b}: ${c.toFixed(2)}`);
      assert.deepEqual(low, []);
    });
  }

  it('offers every theme of the stylesheet in the settings', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const t of ['system', ...Object.keys(THEMES)]) assert.match(html, new RegExp(`name="theme" value="${t}"`));
  });
});
