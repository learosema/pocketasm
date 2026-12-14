// landing.js - the start screen: recent projects, new project, open a folder, import, start from an example.

import { listProjects, needsPermission } from './project.js';
import { iconEl } from './icons.js';

const $ = (id) => document.getElementById(id);

function ago(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 2) return 'yesterday';
  if (s < 86400 * 30) return `${Math.round(s / 86400)} days ago`;
  return new Date(ms).toLocaleDateString();
}

function button(text, onClick, cls = '') {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = text; if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * Shows the landing screen. `actions`: { open(meta), rename(meta), download(meta), forget(meta), remove(meta) }.
 * `examples`: [{ id, name }], `onExample(ex)`.
 */
export async function renderLanding({ actions, examples, onExample, current }) {
  const ul = $('ld-recent');
  const list = await listProjects();
  ul.textContent = '';
  if (!list.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No projects yet.'; ul.append(li); }
  for (const meta of list) {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'open';
    const b = document.createElement('b'); b.textContent = meta.name;
    const small = document.createElement('small');
    const where = meta.kind === 'folder' ? `Folder on this device · ${meta.handle?.name ?? meta.name}` : 'In this browser';
    small.textContent = `${where} · ${ago(meta.opened)}${meta.id === current ? ' · open' : ''}`;
    open.append(b, small);
    open.setAttribute('aria-label', `Open ${meta.name} (${where})`);
    open.addEventListener('click', () => actions.open(meta));
    if (await needsPermission(meta)) small.textContent += ' · click to allow access again';

    const menu = document.createElement('details');
    menu.className = 'menu';
    const sum = document.createElement('summary');
    sum.append(iconEl('more'));
    sum.setAttribute('aria-label', `More for ${meta.name}`);
    const box = document.createElement('div');
    box.append(button('Rename', () => { menu.open = false; actions.rename(meta); }));
    box.append(button('Download .zip', () => { menu.open = false; actions.download(meta); }));
    if (meta.kind === 'browser') box.append(button('Delete…', () => { menu.open = false; actions.remove(meta); }));
    else box.append(button('Remove from list', () => { menu.open = false; actions.forget(meta); }));
    menu.append(sum, box);
    li.append(open, menu);
    ul.append(li);
  }
  const ex = $('ld-examples');
  if (!ex.childElementCount) for (const e of examples) { const li = document.createElement('li'); li.append(button(e.name, () => onExample(e))); ex.append(li); }
}

// close an open ⋯ menu when clicking elsewhere
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('.ld-list details[open]')) if (!d.contains(e.target)) d.open = false;
});
