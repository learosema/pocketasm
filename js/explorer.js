// explorer.js - the project's file tree (VS Code style): open files, create, rename, delete, upload, download.

import { baseOf, parentOf, joinPath, isValidName, isTextFile, CONFIG_FILE } from './project.js';
import { isDosName } from './core/dosfs.js';
import { CP437 } from './cp437.js';
import { iconEl } from './icons.js';

const $ = (id) => document.getElementById(id);
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');

/**
 * host: { project(), activePath(), mainPath(), openFile(path), openExe(path), setMain(path), download(name, data), status(msg, cls) }
 */
export class Explorer {
  constructor(host) {
    this.host = host;
    this.expanded = new Set(['']);
    this.sel = null;
    this.timer = 0;
    $('ex-newfile').addEventListener('click', () => this.create(false));
    $('ex-newdir').addEventListener('click', () => this.create(true));
    $('ex-upload').addEventListener('click', () => $('ex-file').click());
    $('ex-file').addEventListener('change', (e) => this.upload([...e.target.files]).finally(() => { e.target.value = ''; }));
    $('ex-rename').addEventListener('click', () => this.rename());
    $('ex-delete').addEventListener('click', () => this.remove());
    $('ex-download').addEventListener('click', () => { const p = this.host.project(); if (p && this.sel && p.files.has(this.sel)) this.host.download(baseOf(this.sel), p.read(this.sel)); });
    $('ex-main').addEventListener('click', () => { if (this.sel) this.host.setMain(this.sel); });
    $('ex-run').addEventListener('click', () => { if (this.sel) this.host.runFile(this.sel); });
  }

  reset() { this.expanded = new Set(['']); this.sel = null; this.render(); }
  refreshSoon() { clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), 100); }

  /** The folder new files go to: the selected folder, or the folder of the selected file; else the project root. */
  targetDir() {
    const p = this.host.project();
    const s = this.sel;
    if (!p || !s || !p.exists(s)) return '';
    return p.dirs.has(s) ? s : parentOf(s);
  }

  select(path) {
    this.sel = path;
    for (let d = parentOf(path); d; d = parentOf(d)) this.expanded.add(d);
    this.render();
  }

  render() {
    const p = this.host.project();
    const ul = $('ex-tree');
    ul.textContent = '';
    $('ex-title').textContent = 'Files'; // the project's name is in the header
    if (!p) return;
    const active = this.host.activePath(), main = this.host.mainPath();
    const add = (dir, depth, dosOk) => {
      for (const e of p.list(dir)) {
        const li = document.createElement('li');
        li.setAttribute('role', 'treeitem');
        const b = document.createElement('button');
        b.type = 'button';
        b.style.paddingLeft = `${8 + depth * 14}px`;
        const dos = dosOk && isDosName(e.name);
        // changed by a program in an untrusted folder (a folder: something in it)
        const changed = p.untrusted && (p.overlay.has(e.path) || (e.dir && [...p.overlay.keys()].some((k) => k.startsWith(e.path + '/'))));
        b.className = (e.path === this.sel ? 'sel ' : '') + (e.path === active ? 'open ' : '') + (dos ? '' : 'nodos ') + (changed ? 'changed' : '');
        const tw = document.createElement('span'); tw.className = 'tw'; tw.setAttribute('aria-hidden', 'true');
        if (e.dir) tw.append(iconEl(this.expanded.has(e.path) ? 'chevronDown' : 'chevronRight', 12));
        const fn = document.createElement('span'); fn.className = 'fn'; fn.textContent = e.name;
        b.append(tw, fn);
        if (e.path === main) { const m = document.createElement('span'); m.className = 'badge'; m.append(iconEl('play', 10), ' main'); b.append(m); }
        if (changed) { const c = document.createElement('span'); c.className = 'chg'; c.append(iconEl('dot', 10)); b.append(c); }
        if (!e.dir) { const s = document.createElement('span'); s.className = 'fs'; s.textContent = size(e.size); b.append(s); }
        if (e.dir) li.setAttribute('aria-expanded', this.expanded.has(e.path) ? 'true' : 'false');
        b.title = dos ? `C:\\${e.path.replace(/\//g, '\\').toUpperCase()}` : `${e.path}: not visible to DOS programs (not an 8.3 name)`;
        if (changed) b.title += ' · changed by a program (in the copy only)';
        b.addEventListener('click', () => this.click(e));
        li.append(b);
        ul.append(li);
        if (e.dir && this.expanded.has(e.path)) add(e.path, depth + 1, dos);
      }
    };
    add('', 0, true);
    if (!ul.childElementCount) ul.innerHTML = '<li class="empty">No files yet.</li>';
    this.renderSelection();
  }

  click(e) {
    if (e.dir) {
      if (this.expanded.has(e.path) && this.sel === e.path) this.expanded.delete(e.path); else this.expanded.add(e.path);
      this.sel = e.path;
      this.render();
      return;
    }
    this.sel = e.path;
    const p = this.host.project();
    if (isTextFile(e.path, p.read(e.path))) this.host.openFile(e.path);
    else if (/\.(com|exe|img)$/i.test(e.path)) this.host.openExe(e.path); // its disassembly, in a tab of its own
    this.render();
  }

  renderSelection() {
    const p = this.host.project();
    const box = $('ex-sel');
    if (!p || !this.sel || !p.exists(this.sel)) { box.hidden = true; this.sel = p?.exists(this.sel) ? this.sel : null; return; }
    box.hidden = false;
    const isFile = p.files.has(this.sel);
    $('ex-name').textContent = this.sel + (isFile ? ` · ${size(p.read(this.sel).length)}` : '/');
    $('ex-download').hidden = !isFile;
    $('ex-main').hidden = !isFile || !/\.(asm|s|nasm|fasm|com|exe|img|bat)$/i.test(this.sel) || this.sel === this.host.mainPath();
    $('ex-run').hidden = !isFile || !/\.(com|exe|img|bat)$/i.test(this.sel); // a program: run it (it becomes the main file)
    const pre = $('ex-preview');
    if (!isFile || isTextFile(this.sel, p.read(this.sel))) { pre.hidden = true; return; }
    // binary: a hex dump of the start (text files open in the editor)
    const data = p.read(this.sel);
    let text = '';
    for (let i = 0; i < Math.min(data.length, 512); i += 16) {
      const row = [...data.subarray(i, i + 16)];
      text += hex(i, 4) + '  ' + row.map((v) => hex(v, 2)).join(' ').padEnd(48) + ' ' + row.map((v) => (v >= 32 && v < 127 ? String.fromCharCode(v) : v >= 128 ? CP437[v] : '.')).join('') + '\n';
    }
    pre.textContent = text + (data.length > 512 ? '…' : '');
    pre.hidden = false;
  }

  create(dir) {
    const p = this.host.project();
    if (!p) return;
    const where = this.targetDir();
    const name = (prompt(`${dir ? 'Folder' : 'File'} name${where ? ` (in ${where})` : ''}:`, dir ? '' : 'new.asm') || '').trim();
    if (!name) return;
    const parts = name.replace(/\\/g, '/').split('/');
    if (!parts.every(isValidName)) { this.host.status(`“${name}” is not a valid name`, 'err'); return; }
    const path = joinPath(where, parts.join('/'));
    if (p.exists(path) || p.findPath(path)) { this.host.status(`${path} exists already`, 'err'); return; }
    if (dir) { p.mkdir(path); this.select(path); }
    else { p.write(path, ''); this.select(path); this.host.openFile(path); }
  }

  rename() {
    const p = this.host.project();
    if (!p || !this.sel) return;
    const name = (prompt('New name:', baseOf(this.sel)) || '').trim();
    if (!name || name === baseOf(this.sel)) return;
    if (!isValidName(name)) { this.host.status(`“${name}” is not a valid name`, 'err'); return; }
    const to = joinPath(parentOf(this.sel), name);
    const wasMain = this.sel === this.host.mainPath();
    try { p.rename(this.sel, to); } catch (e) { this.host.status(e.message, 'err'); return; }
    if (wasMain && p.config.main) this.host.setMain(to);
    this.select(to);
  }

  remove() {
    const p = this.host.project();
    if (!p || !this.sel) return;
    if (this.sel === CONFIG_FILE ? !confirm(`Delete ${CONFIG_FILE}? The project's settings go back to the defaults.`) : !confirm(`Delete ${this.sel}${p.dirs.has(this.sel) ? ' and everything in it' : ''}?`)) return;
    p.remove(this.sel);
    this.sel = null;
    this.render();
  }

  async upload(files) {
    const p = this.host.project();
    if (!p || !files.length) return;
    const where = this.targetDir();
    let n = 0;
    for (const f of files) {
      if (f.size > 16 << 20) { this.host.status(`${f.name} is over 16 MB`, 'err'); continue; }
      p.write(joinPath(where, f.name), new Uint8Array(await f.arrayBuffer()));
      n++;
    }
    if (where) this.expanded.add(where);
    if (n) this.host.status(`Added ${n} file${n === 1 ? '' : 's'}${where ? ` to ${where}` : ''}`, 'ok');
    this.render();
  }
}
