// explorer.js - the project's file tree (VS Code style): open files, create, rename, delete, upload, download. Below it, the
// project's disks (folders of this device, js/disks.js): their folders are read when they're opened. Everything works there,
// too, except that the main file belongs to the project; what is changed goes straight to the folder.

import { baseOf, parentOf, joinPath, isValidName, isTextFile, CONFIG_FILE } from './project.js';
import { isDosName } from './core/dosfs.js';
import { CP437 } from './cp437.js';
import { iconEl } from './icons.js';

const $ = (id) => document.getElementById(id);
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
const PROGRAM = /\.(com|exe|img)$/i, BATCH = /\.bat$/i, PREVIEW = 4096;
/** The first 512 bytes of a file (`total` bytes long) in hex and characters. */
function hexDump(data, total) {
  let text = '';
  for (let i = 0; i < Math.min(data.length, 512); i += 16) {
    const row = [...data.subarray(i, i + 16)];
    text += hex(i, 4) + '  ' + row.map((v) => hex(v, 2)).join(' ').padEnd(48) + ' ' + row.map((v) => (v >= 32 && v < 127 ? String.fromCharCode(v) : v >= 128 ? CP437[v] : '.')).join('') + '\n';
  }
  return text + (total > 512 ? '…' : '');
}

/**
 * host: { canAddDisks, disks(), listDisk(id, path), readDisk(id, path, max), openDiskProgram(id, path), runDisk(id, path), allowDisk(id), addDisk(), diskSettings(),
 *         openDiskText(id, path), diskTextOpen(id, path), isActiveOnDisk(id, path), changeOnDisk(id, what, path, ...), countOnDisk(id, path),
 *         project(), activePath(), mainPath(), openFile(path), openExe(path), setMain(path), download(name, data), status(msg, cls) }
 */
export class Explorer {
  constructor(host) {
    this.host = host;
    this.expanded = new Set(['']);
    this.sel = null;
    this.disk = null;          // selected on a disk: { id, path, dir, size }, instead of `sel`
    this.open = new Set();     // open folders of disks: `${id}|${path}`, and closed drives: '-C', `-${id}`
    this.lists = new Map();    // `${id}|${path}` -> { items } | { error } | { reading }
    this.timer = 0;
    $('ex-newfile').addEventListener('click', () => this.create(false));
    $('ex-newdir').addEventListener('click', () => this.create(true));
    $('ex-upload').addEventListener('click', () => $('ex-file').click());
    $('ex-file').addEventListener('change', (e) => this.upload([...e.target.files]).finally(() => { e.target.value = ''; }));
    $('ex-rename').addEventListener('click', () => this.rename());
    $('ex-delete').addEventListener('click', () => this.remove());
    $('ex-download').addEventListener('click', () => { if (this.disk) { this.downloadFromDisk(); return; } const p = this.host.project(); if (p && this.sel && p.files.has(this.sel)) this.host.download(baseOf(this.sel), p.read(this.sel)); });
    $('ex-main').addEventListener('click', () => { if (this.sel) this.host.setMain(this.sel); });
    $('ex-run').addEventListener('click', () => { if (this.disk) { this.host.runDisk(this.disk.id, this.disk.path); return; } if (this.sel) this.host.runFile(this.sel); });
  }

  reset() { this.expanded = new Set(['']); this.sel = this.disk = null; this.open.clear(); this.lists.clear(); this.render(); }
  refreshSoon() { clearTimeout(this.timer); this.timer = setTimeout(() => this.render(), 100); }

  /** The folder new files go to: the selected folder, or the folder of the selected file; else the project root. */
  targetDir() {
    const p = this.host.project();
    const s = this.sel;
    if (!p || !s || !p.exists(s)) return '';
    return p.dirs.has(s) ? s : parentOf(s);
  }

  select(path) {
    this.sel = path; this.disk = null;
    for (let d = parentOf(path); d; d = parentOf(d)) this.expanded.add(d);
    this.render();
  }

  render() {
    const p = this.host.project();
    const ul = $('ex-tree');
    ul.textContent = '';
    $('ex-title').textContent = 'Files'; // the project's name is in the header
    if (!p) return;
    const active = this.host.activePath(), main = this.host.mainPath(), disks = this.host.disks();
    // with disks, each drive has a heading
    const top = disks.length ? 1 : 0, closed = top && this.open.has('-C');
    if (top) ul.append(this.driveRow({ letter: 'C', name: p.name, note: 'project', icon: 'files', open: !closed, toggle: () => { this.disk = null; this.toggle('-C'); } }));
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
    if (!closed) {
      add('', top, true);
      if (ul.childElementCount === top) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No files yet.'; ul.append(li); }
    }
    for (const d of disks) this.renderDisk(ul, d);
    if (this.host.canAddDisks) {
      const li = document.createElement('li'), b = document.createElement('button');
      li.className = 'add'; li.setAttribute('role', 'none');
      b.type = 'button'; b.id = 'ex-adddisk'; b.title = 'Use a folder of this device as a drive (D:), however big it is';
      b.append(iconEl('plus', 12), ' Add a disk…');
      b.addEventListener('click', () => this.host.addDisk());
      li.append(b); ul.append(li);
    }
    this.renderSelection();
  }

  /* ------------------------------------------------------------ disks */

  toggle(key) { if (!this.open.delete(key)) this.open.add(key); this.render(); }

  /** A drive's heading: C: (the project) or a disk. */
  driveRow({ letter, name, note, icon, open, toggle, sel = false, disk = null }) {
    const li = document.createElement('li'), b = document.createElement('button');
    li.className = 'drive'; li.setAttribute('role', 'treeitem'); li.setAttribute('aria-expanded', String(open));
    b.type = 'button'; b.className = sel ? 'dr sel' : 'dr'; b.title = `Drive ${letter}: ${name}`;
    const l = document.createElement('b'), n = document.createElement('span'), s = document.createElement('small');
    l.textContent = `${letter}:`; n.className = 'fn'; n.textContent = name; s.textContent = note;
    b.append(iconEl(open ? 'chevronDown' : 'chevronRight', 12), iconEl(icon, 14), l, n, s);
    b.addEventListener('click', toggle);
    li.append(b);
    if (disk) {
      const more = document.createElement('button');
      more.type = 'button';
      if (disk.locked) { more.className = 'allow'; more.textContent = 'Allow…'; more.setAttribute('aria-label', `Allow ${letter}: ${name}`); more.addEventListener('click', () => this.host.allowDisk(disk.id)); }
      else { more.className = 'more'; more.title = `Settings of ${letter}: (letter, remove, trust)`; more.setAttribute('aria-label', more.title); more.append(iconEl('more')); more.addEventListener('click', () => this.host.diskSettings()); }
      li.append(more);
    }
    return li;
  }

  renderDisk(ul, d) {
    const root = `-${d.id}`, open = !d.locked && !this.open.has(root);
    ul.append(this.driveRow({ letter: d.letter, name: d.name, note: d.locked ? 'needs permission' : 'this device', icon: 'states', open, disk: d,
      sel: this.disk?.id === d.id && this.disk.root,
      toggle: () => {
        if (d.locked) { this.host.allowDisk(d.id); return; }
        // the first click selects it (new files go there), the next one closes it
        const again = this.disk?.id === d.id && this.disk.root;
        this.sel = null; this.disk = { id: d.id, letter: d.letter, path: '', dir: true, root: true };
        if (again || !open) this.toggle(root); else this.render();
      } }));
    const note = (depth, text, cls = '') => { const li = document.createElement('li'); li.className = `empty ${cls}`; li.style.paddingLeft = `${26 + depth * 14}px`; li.textContent = text; ul.append(li); };
    const add = (dir, depth) => {
      const got = this.list(d.id, dir);
      if (got.error) { note(depth, got.error, 'err'); return; }
      if (!got.items) { note(depth, 'Reading…'); return; }
      if (!got.items.length) note(depth, 'Empty');
      for (const e of got.items) {
        const li = document.createElement('li'), b = document.createElement('button'), key = `${d.id}|${e.path}`, isOpen = e.dir && this.open.has(key);
        li.setAttribute('role', 'treeitem');
        b.type = 'button'; b.style.paddingLeft = `${8 + depth * 14}px`;
        const sel = !e.hidden && this.disk?.id === d.id && this.disk.path === e.path;
        b.className = `${sel ? 'sel ' : ''}${e.hidden ? 'nodos ' : ''}${e.changed ? 'changed ' : ''}${!e.hidden && this.host.isActiveOnDisk(d.id, e.path) ? 'open' : ''}`;
        const tw = document.createElement('span'); tw.className = 'tw'; tw.setAttribute('aria-hidden', 'true');
        if (e.dir && !e.hidden) { tw.append(iconEl(isOpen ? 'chevronDown' : 'chevronRight', 12)); li.setAttribute('aria-expanded', String(isOpen)); }
        const fn = document.createElement('span'); fn.className = 'fn'; fn.textContent = e.name;
        b.append(tw, fn);
        if (e.changed) { const c = document.createElement('span'); c.className = 'chg'; c.append(iconEl('dot', 10)); b.append(c); }
        if (!e.dir && !e.hidden) { const s = document.createElement('span'); s.className = 'fs'; s.textContent = size(e.size); b.append(s); }
        b.title = e.hidden ? `${e.name}: not visible to DOS programs (not an 8.3 name)` : `${d.letter}:\\${e.path}${e.changed ? ' · changed by a program (in the copy only)' : ''}`;
        if (e.hidden) b.disabled = true; else b.addEventListener('click', () => this.clickDisk(d, e));
        li.append(b); ul.append(li);
        if (isOpen) add(e.path, depth + 1);
      }
    };
    if (open) add('', 1);
  }
  /** What a folder of a disk has, as far as it's known; reads it if nobody has yet. */
  list(id, dir) {
    const key = `${id}|${dir}`, have = this.lists.get(key);
    if (have && !have.old) return have;
    const now = { items: have?.items, reading: true }; // (the old list stays until the new one is there)
    this.lists.set(key, now);
    const order = (a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1);
    this.host.listDisk(id, dir).then((items) => ({ items: items.sort(order) }), (e) => ({ error: `Can't read it: ${e.message}` })).then((r) => {
      if (this.lists.get(key) !== now) return;
      this.lists.set(key, { ...r, old: now.old });
      this.refreshSoon();
    });
    return now;
  }
  /** Programs changed something, or the disks are others: the open folders are read again. */
  disksChanged() {
    const disks = this.host.disks();
    for (const [key, l] of this.lists) { const d = disks.find((x) => key.startsWith(`${x.id}|`)); if (d && !d.locked) l.old = true; else this.lists.delete(key); }
    if (this.disk && !disks.some((d) => d.id === this.disk.id && !d.locked)) this.disk = null;
    this.refreshSoon();
  }

  clickDisk(d, e) {
    const again = this.disk?.id === d.id && this.disk.path === e.path;
    this.sel = null;
    this.disk = { id: d.id, letter: d.letter, ...e };
    if (e.dir) {
      const key = `${d.id}|${e.path}`;
      if (this.open.has(key) && again) this.open.delete(key); else this.open.add(key);
    } else if (PROGRAM.test(e.path)) this.host.openDiskProgram(d.id, e.path); // its disassembly, in a tab of its own
    else if (isTextFile(e.path, null)) this.host.openDiskText(d.id, e.path).then(() => this.render());
    this.render();
  }
  async downloadFromDisk() {
    const { id, path, name } = this.disk;
    try { const f = await this.host.readDisk(id, path, Infinity); if (f) this.host.download(name, f.data); } catch (e) { this.host.status(`${name}: ${e.message}`, 'err'); }
  }
  /** The panel below the tree, for a file or folder on a disk. */
  async renderDiskSelection() {
    const s = this.disk;
    if (s.root) { $('ex-sel').hidden = true; return; }
    const list = this.lists.get(`${s.id}|${s.path.includes('\\') ? s.path.slice(0, s.path.lastIndexOf('\\')) : ''}`);
    const now = list?.items?.find((x) => x.path === s.path); // (its size can be another one now)
    const e = now ?? (!list?.items || list.old || list.reading ? s : null); // (just made: the list is still being read)
    $('ex-sel').hidden = !e;
    if (!e) { this.disk = null; return; }
    const program = !s.dir && PROGRAM.test(s.path);
    $('ex-name').textContent = `${s.letter}:\\${s.path}` + (s.dir ? '\\' : ` · ${size(e.size)}`);
    $('ex-main').hidden = true;
    $('ex-delete').hidden = false;
    $('ex-rename').hidden = s.dir; // (browsers can't rename a folder of the device)
    $('ex-download').hidden = s.dir;
    $('ex-run').hidden = !program && (s.dir || !BATCH.test(s.path));
    $('ex-run').title = 'Run this program (the main file stays)';
    const pre = $('ex-preview');
    if (s.dir || program || this.host.diskTextOpen(s.id, s.path)) { pre.hidden = true; return; }
    const f = await this.host.readDisk(s.id, s.path, PREVIEW).catch(() => null);
    if (this.disk !== s) return; // (something else is selected now)
    pre.hidden = !f || this.host.diskTextOpen(s.id, s.path);
    if (f) pre.textContent = isTextFile(s.path, f.data) ? new TextDecoder().decode(f.data) + (f.size > PREVIEW ? '\n…' : '') : hexDump(f.data, f.size);
  }

  click(e) {
    this.disk = null;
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
    if (this.disk && p) { this.renderDiskSelection(); return; }
    $('ex-rename').hidden = $('ex-delete').hidden = false;
    $('ex-run').title = 'Run this program (it becomes the main file)';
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
    pre.textContent = hexDump(data, data.length);
    pre.hidden = false;
  }

  /** The folder on a disk that new files go to (nothing of the project is selected). */
  diskDir() { const { path, dir } = this.disk; return dir ? path : path.slice(0, Math.max(0, path.lastIndexOf('\\'))); }
  /** Selects a file or folder on the disk that was just made. */
  selectOnDisk({ id, letter }, path, name, dir) {
    this.sel = null; this.disk = { id, letter, path, name, dir, size: 0 };
    this.open.delete(`-${id}`);
    for (let i = path.lastIndexOf('\\'); i > 0; i = path.lastIndexOf('\\', i - 1)) this.open.add(`${id}|${path.slice(0, i)}`);
    this.disksChanged();
    this.render();
  }
  async createOnDisk(dir) {
    const d = this.disk, where = this.diskDir();
    const name = (prompt(`${dir ? 'Folder' : 'File'} name (in ${d.letter}:\\${where}):`, dir ? '' : 'new.asm') || '').trim();
    if (!name || !this.dosName(name)) return;
    const done = await this.host.changeOnDisk(d.id, 'make', where, name, { folder: dir });
    if (!done) return;
    this.selectOnDisk(d, done.r, name, dir);
    if (!dir && isTextFile(name, null) && await this.host.openDiskText(d.id, done.r)) this.render();
  }
  async renameOnDisk() {
    const d = this.disk, name = (prompt('New name:', d.name) || '').trim();
    if (!name || name === d.name || !this.dosName(name)) return;
    const done = await this.host.changeOnDisk(d.id, 'rename', d.path, name);
    if (done) this.selectOnDisk(d, done.r, name, false);
  }
  async removeFromDisk() {
    const d = this.disk, what = `${d.letter}:\\${d.path}`;
    let inside = '';
    if (d.dir) {
      let n;
      try { n = await this.host.countOnDisk(d.id, d.path); } catch (e) { this.host.status(`${what}: ${e.message}`, 'err'); return; }
      if (n) inside = ` and everything in it (${n > 1000 ? 'over 1,000 files and folders' : `${n} ${n === 1 ? 'file or folder' : 'files and folders'}`})`;
    }
    if (!confirm(`Delete ${what}${inside}? It's deleted from the folder on this device; this can't be undone.`)) return;
    if (await this.host.changeOnDisk(d.id, 'remove', d.path)) { if (this.disk === d) this.disk = null; this.disksChanged(); }
  }
  dosName(name) {
    if (isDosName(name)) return true;
    this.host.status(`“${name}” isn't an 8.3 name (like GAME.ASM): DOS programs couldn't see it`, 'err');
    return false;
  }

  create(dir) {
    const p = this.host.project();
    if (!p) return;
    if (this.disk) { this.createOnDisk(dir); return; }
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
    if (this.disk) { this.renameOnDisk(); return; }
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
    if (this.disk) { this.removeFromDisk(); return; }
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
    if (this.disk) { await this.uploadToDisk(files); return; }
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
  async uploadToDisk(files) {
    const d = this.disk, where = this.diskDir();
    let n = 0;
    for (const f of files) {
      if (!this.dosName(f.name)) continue;
      if (await this.host.changeOnDisk(d.id, 'make', where, f.name, { data: new Uint8Array(await f.arrayBuffer()) })) n++;
    }
    if (n && n === files.length) this.host.status(`Added ${n} file${n === 1 ? '' : 's'} to ${d.letter}:\\${where}`, 'ok');
    if (n && where) this.open.add(`${d.id}|${where}`);
    this.disksChanged();
  }
}
