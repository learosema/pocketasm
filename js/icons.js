// icons.js - the app's icons, as inline SVG (no Unicode symbols: their look depends on the fonts, and some are missing).
// 16x16 grid, drawn with currentColor. In HTML: <span data-icon="play"></span>, filled by fillIcons().

const S = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
const PATHS = {
  play: '<path d="M4.5 2.5v11l9-5.5z" fill="currentColor"/>',
  keyboard: `<rect ${S} x="1.5" y="4" width="13" height="8" rx="1.5"/><path ${S} d="M4.5 6.8h.1M7 6.8h.1M9.5 6.8h.1M12 6.8h-.4M5.5 9.4h5"/>`,
  pause: '<rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor"/><rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor"/>',
  build: `<path ${S} d="M3 5.5 6.5 2l4.5 4.5-2 2L7.5 7 6 8.5zM8.2 7.8l5.3 5.3"/>`,
  stepInto: `<path ${S} d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13.5h10"/>`,
  stepOver: `<path ${S} d="M2.5 10a5.5 5.5 0 0 1 10.6-2M13.5 4v4.2H9.3"/><circle cx="8" cy="13" r="1.3" fill="currentColor"/>`,
  restart: `<path ${S} d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v3.2h3.2"/>`,
  sound: `<path ${S} d="M2.5 6h2.5l3.5-3v10l-3.5-3H2.5z"/><path ${S} d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4"/>`,
  mute: `<path ${S} d="M2.5 6h2.5l3.5-3v10l-3.5-3H2.5z"/><path ${S} d="M11 6l3.5 4M14.5 6 11 10"/>`,
  settings: `<path ${S} d="M6.33 3.29L6.47 1.17H9.53L9.67 3.29A5 5 0 0 1 11.25 4.2L13.15 3.26L14.68 5.91L12.92 7.09A5 5 0 0 1 12.92 8.91L14.68 10.09L13.15 12.74L11.25 11.8A5 5 0 0 1 9.67 12.71L9.53 14.83H6.47L6.33 12.71A5 5 0 0 1 4.75 11.8L2.85 12.74L1.32 10.09L3.08 8.91A5 5 0 0 1 3.08 7.09L1.32 5.91L2.85 3.26L4.75 4.2A5 5 0 0 1 6.33 3.29z"/><circle ${S} cx="8" cy="8" r="2"/>`,
  help: `<circle ${S} cx="8" cy="8" r="6.5"/><path ${S} d="M6.2 6.2a1.9 1.9 0 1 1 2.6 1.8c-.6.3-.8.7-.8 1.3v.4M8 11.6v.1"/>`,
  close: `<path ${S} d="M4 4l8 8M12 4l-8 8"/>`,
  sections: `<path ${S} d="M2.5 3.5h7M5.5 8h8M5.5 12.5h6M2.5 8h.1M2.5 12.5h.1"/>`,
  chevronDown: `<path ${S} d="M4 6l4 4 4-4"/>`,
  chevronRight: `<path ${S} d="M6 4l4 4-4 4"/>`,
  more: '<circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/>',
  plus: `<path ${S} d="M8 3v10M3 8h10"/>`,
  arrowLeft: `<path ${S} d="M13 8H3M7 4 3 8l4 4"/>`,
  arrowUp: `<path ${S} d="M8 13V3M4 7l4-4 4 4"/>`,
  arrowDown: `<path ${S} d="M8 3v10M4 9l4 4 4-4"/>`,
  arrowRight: `<path ${S} d="M3 8h10M9 4l4 4-4 4"/>`,
  newFile: `<path ${S} d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z"/><path ${S} d="M9 1.5v4h4M8 8v4M6 10h4"/>`,
  newFolder: `<path ${S} d="M1.5 4a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/><path ${S} d="M8 7v4.5M5.75 9.25h4.5"/>`,
  upload: `<path ${S} d="M8 10.5V2M4.5 5.5 8 2l3.5 3.5M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2"/>`,
  info: `<circle ${S} cx="8" cy="8" r="6.5"/><path ${S} d="M8 7.25V11.5M8 4.75v.01"/>`,
  dot: '<circle cx="8" cy="8" r="3" fill="currentColor"/>',
  files: `<path ${S} d="M1.5 4a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1V13a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/>`,
  snippets: `<path ${S} d="M5.5 2.5c-1.5 0-2 .7-2 2v1.5c0 1-.5 1.5-1.5 2 1 .5 1.5 1 1.5 2v1.5c0 1.3.5 2 2 2M10.5 2.5c1.5 0 2 .7 2 2v1.5c0 1 .5 1.5 1.5 2-1 .5-1.5 1-1.5 2v1.5c0 1.3-.5 2-2 2"/>`,
  debug: `<rect ${S} x="4.5" y="4.5" width="7" height="9" rx="3.5"/><path ${S} d="M8 4.5V2.5M6 3 5 1.5M10 3l1-1.5M4.5 8H2M11.5 8H14M4.8 11.5l-2 1.5M11.2 11.5l2 1.5M8 7.5v5"/>`,
  export: `<path ${S} d="M8 2v8.5M4.5 7 8 10.5 11.5 7M2.5 13.5h11"/>`,
  screen: `<rect ${S} x="1.5" y="2.5" width="13" height="9" rx="1"/><path ${S} d="M5.5 14h5M8 11.5V14"/>`,
  fullscreen: `<path ${S} d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>`,
  states: `<path ${S} d="M2.5 3.5a1 1 0 0 1 1-1h7.5l2.5 2.5v7.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/><path ${S} d="M5 2.5v3h5v-3M5 13.5v-4h6v4"/>`,
  chip: `<rect ${S} x="3.5" y="3.5" width="9" height="9" rx="1"/><path ${S} d="M6 1.5v2M10 1.5v2M6 12.5v2M10 12.5v2M1.5 6h2M1.5 10h2M12.5 6h2M12.5 10h2"/>`,
  ret: `<path ${S} d="M13 3v4.5a2 2 0 0 1-2 2H3.5M6.5 6.5 3.5 9.5l3 3"/>`,
};

/** SVG markup of an icon (decorative: aria-hidden; give the button a text label). */
export function icon(name, size = 16) {
  const p = PATHS[name];
  if (!p) throw new Error(`no icon '${name}'`);
  return `<svg class="ic" viewBox="0 0 16 16" width="${size}" height="${size}" aria-hidden="true" focusable="false">${p}</svg>`;
}

/** An icon as a DOM element. */
export function iconEl(name, size = 16) {
  const t = document.createElement('template');
  t.innerHTML = icon(name, size);
  return t.content.firstChild;
}

/** Replaces <span data-icon="name" [data-size="n"]> placeholders with their SVG. */
export function fillIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    el.replaceWith(iconEl(el.dataset.icon, +el.dataset.size || 16));
  }
}

export const ICON_NAMES = Object.keys(PATHS);
