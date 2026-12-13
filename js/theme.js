// theme.js - the colour theme: 'system' (follows the OS), 'dark', 'light' or 'blue'. A small script in index.html applies
// the stored choice before the first paint; this module changes it and follows the OS setting while 'system' is chosen.

export const THEMES = ['system', 'dark', 'light', 'blue'];
const KEY = 'pocketasm.theme';
const light = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;

export function themePreference() {
  try { const t = localStorage.getItem(KEY); return THEMES.includes(t) ? t : 'system'; } catch { return 'system'; }
}

/** The theme actually shown for a preference. */
export const resolveTheme = (pref) => (pref === 'system' ? (light?.matches ? 'light' : 'dark') : pref);

function apply() {
  const t = resolveTheme(themePreference());
  document.documentElement.dataset.theme = t;
  // the browser UI (address bar, PWA title bar) takes the colour of the app's header
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = getComputedStyle(document.querySelector('header') || document.documentElement).backgroundColor;
}

export function setTheme(pref) {
  if (!THEMES.includes(pref)) pref = 'system';
  try { if (pref === 'system') localStorage.removeItem(KEY); else localStorage.setItem(KEY, pref); } catch { /* storage unavailable */ }
  apply();
}

light?.addEventListener('change', () => { if (themePreference() === 'system') apply(); });
apply();
