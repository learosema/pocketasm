// states.js - saved states of the emulated machine, per project, in IndexedDB (this browser only).
//
// slot 'resume': saved by itself when you leave a project (or the app) while its program runs or is paused; Run continues
// there the next time. Slots 1-4: saved and loaded by hand (Run → Saved states…, the run screen's disk button).
// A record: { key: `${projectId}/${slot}`, project, slot, savedAt, thumb (a small PNG data URL), program: { main, org,
// format, bytes }, state (the worker's saveState() with `mem` gzipped: coreId, mem, dos, output, files) }.

const DB = 'pocketasm-states';
export const SLOTS = ['1', '2', '3', '4'];

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('states', { keyPath: 'key' }).createIndex('project', 'project'); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('states', mode);
    const req = fn(t.objectStore('states'));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

export const putState = (rec) => tx('readwrite', (s) => s.put({ ...rec, key: `${rec.project}/${rec.slot}` }));
export const getState = (project, slot) => tx('readonly', (s) => s.get(`${project}/${slot}`));
export const deleteState = (project, slot) => tx('readwrite', (s) => s.delete(`${project}/${slot}`));
/** The project's states without their machine data (for the list): [{ slot, savedAt, thumb, program }]. */
export async function listStates(project) {
  const all = await tx('readonly', (s) => s.index('project').getAll(project));
  return (all || []).map(({ state, ...meta }) => meta);
}
export const deleteProjectStates = async (project) => { for (const s of await listStates(project)) await deleteState(project, s.slot); };

/** gzip (native, off the main thread's critical path): a machine's 32 MB are mostly zeros (~60 KB-3 MB). */
export async function gzip(bytes) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()); }
export async function gunzip(bytes) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); }

/** A thumbnail (160×120 PNG data URL) of a canvas. */
export function thumbnail(canvas) {
  const c = document.createElement('canvas');
  c.width = 160; c.height = 120;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(canvas, 0, 0, 160, 120);
  return c.toDataURL('image/png');
}
