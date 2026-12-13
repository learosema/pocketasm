// files.js - open and save source files.
// Uses the File System Access API where available (Chromium desktop, installed PWA): Save writes back to the opened file.
// Elsewhere (Firefox, Safari, Android): Open uses a file input, Save downloads the file.

const TYPES = [{ description: 'Assembly source', accept: { 'text/plain': ['.asm', '.inc', '.s', '.txt'] } }];
const ACCEPT = '.asm,.inc,.s,.txt,text/plain';

export const hasFileSystemAccess = () => typeof window !== 'undefined' && 'showOpenFilePicker' in window && 'showSaveFilePicker' in window;

const isAbort = (e) => e && e.name === 'AbortError';

/** Let the user pick a file. Resolves to { name, text, handle } (handle is null without FSA), or null if cancelled. */
export async function openFile() {
  if (hasFileSystemAccess()) {
    try {
      const [handle] = await window.showOpenFilePicker({ types: TYPES, multiple: false });
      const file = await handle.getFile();
      return { name: file.name, text: await file.text(), handle };
    } catch (e) { if (isAbort(e)) return null; throw e; }
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = ACCEPT; input.hidden = true;
    input.addEventListener('change', async () => {
      const file = input.files[0];
      input.remove();
      if (!file) { resolve(null); return; }
      try { resolve({ name: file.name, text: await file.text(), handle: null }); } catch (e) { reject(e); }
    });
    input.addEventListener('cancel', () => { input.remove(); resolve(null); });
    document.body.append(input);
    input.click();
  });
}

/**
 * Save `text`. With FSA, writes to `handle` (asking for permission again after a restart), or asks for a file
 * when there is no handle or `saveAs` is set. Without FSA, downloads the file as `name`.
 * Resolves to { name, handle, downloaded } or null if cancelled.
 */
export async function saveFile({ text, name, handle = null, saveAs = false }) {
  if (hasFileSystemAccess()) {
    try {
      if (!handle || saveAs) handle = await window.showSaveFilePicker({ suggestedName: name, types: TYPES });
      else if (handle.queryPermission && (await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') return null;
      }
      const w = await handle.createWritable();
      await w.write(text);
      await w.close();
      return { name: handle.name, handle, downloaded: false };
    } catch (e) { if (isAbort(e)) return null; throw e; }
  }
  download(name, text, 'text/plain');
  return { name, handle: null, downloaded: true };
}

/** Download data as a file (fallback for saving, and used by the export panel). */
export function download(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* The handle of the current file survives restarts in IndexedDB (handles can't go into localStorage). */

function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pocketasm', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kv(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => { d.close(); resolve(req.result); };
    tx.onerror = () => { d.close(); reject(tx.error); };
  });
}

export async function rememberHandle(handle) {
  try { await kv('readwrite', (s) => (handle ? s.put(handle, 'file') : s.delete('file'))); } catch { /* storage unavailable */ }
}

export async function recallHandle() {
  try { return (await kv('readonly', (s) => s.get('file'))) || null; } catch { return null; }
}
