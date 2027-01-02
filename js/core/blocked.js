// core/blocked.js - files of a folder of the device that the browser doesn't let a page read or write (Chrome and Edge:
// "Name is not allowed", e.g. every .cfg file). They're kept in one .zip in the folder that was picked, under their
// paths, and get a handle that works like a file's, so disks and opened folders use them as any other file.
// The browser doesn't list the folder's own files of such a name, so those can't be seen at all.

import { makeZip, readZip } from '../zip.js';

export const BLOCKED_ZIP = 'pocketasm-blocked.zip';

const isBlocked = (e) => e?.name === 'TypeError' && /name is not allowed/i.test(e.message);
const fail = (name, message) => { throw Object.assign(new Error(message), { name }); };
const cache = new WeakMap(); // the folder's handle -> { stamp, files, damaged }

/** What the zip has: { files: path in lower case -> { path, data, mtime }, damaged: why it can't be read }. */
async function load(root) {
  let file;
  try { file = await (await root.getFileHandle(BLOCKED_ZIP)).getFile(); } catch (e) {
    if (e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError') return { files: new Map() };
    throw e;
  }
  const stamp = `${file.lastModified} ${file.size}`;
  let got = cache.get(root);
  if (got?.stamp === stamp) return got;
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    got = { stamp, files: new Map((await readZip(bytes)).map((f) => [f.path.toLowerCase(), f])) };
  } catch (e) { got = { stamp, files: new Map(), damaged: e.message }; }
  cache.set(root, got);
  return got;
}

// one change of a zip at a time, also between the page and its worker
let busy = Promise.resolve();
const turn = (f) => {
  const job = busy.then(() => (globalThis.navigator?.locks ? navigator.locks.request(BLOCKED_ZIP, f) : f()));
  busy = job.catch(() => {});
  return job;
};

/** Changes what the zip has (change(files) says whether it did) and writes it; an empty one is deleted. */
const update = (root, change) => turn(async () => {
  const { files, damaged } = await load(root);
  if (damaged) fail('InvalidStateError', `${BLOCKED_ZIP} can't be read (${damaged}): rename or delete it`);
  const next = new Map(files);
  if (!change(next)) return;
  cache.delete(root);
  if (!next.size) { await root.removeEntry(BLOCKED_ZIP); return; }
  const handle = await root.getFileHandle(BLOCKED_ZIP, { create: true });
  const w = await handle.createWritable();
  try { await w.write(makeZip([...next.values()])); } catch (e) { await w.abort?.().catch(() => {}); throw e; }
  await w.close();
});

/** The files of the zip that are in the folder `dir` ('' is the top), as folder entries: [[name, handle]]. */
export async function zippedIn(root, dir) {
  const at = dir ? dir.toLowerCase() + '/' : '';
  const out = [];
  for (const [key, { path }] of (await load(root)).files) {
    if (key.startsWith(at) && !key.slice(at.length).includes('/')) out.push([path.slice(at.length), zipHandle(root, path)]);
  }
  return out;
}

/** A file of the zip, with what's used of a FileSystemFileHandle. */
function zipHandle(root, path) {
  const key = path.toLowerCase(), name = path.slice(path.lastIndexOf('/') + 1);
  return {
    kind: 'file', name, zipped: true,
    async getFile() {
      const f = (await load(root)).files.get(key);
      if (!f) fail('NotFoundError', `${path} isn't in ${BLOCKED_ZIP}`);
      // (now(): for tests, which have no FileReaderSync)
      return Object.assign(new File([f.data], name, { lastModified: f.mtime }), { now: (from, to) => f.data.slice(from, to) });
    },
    async createWritable() {
      let data;
      return {
        async write(x) { data = x.arrayBuffer ? new Uint8Array(await x.arrayBuffer()) : x.slice(); },
        close: () => update(root, (files) => files.set(key, { path, data, mtime: Date.now() })),
      };
    },
  };
}

/**
 * dir.getFileHandle(name), and for a name the browser refuses, the file of the zip. path: where it is from the top
 * folder (`root`), with '/'.
 */
export async function fileHandle(root, dir, path, name, { create = false } = {}) {
  try { return await dir.getFileHandle(name, { create }); } catch (e) {
    if (!isBlocked(e)) throw e;
    const has = (await load(root)).files.get(path.toLowerCase());
    if (!has && !create) fail('NotFoundError', `${path} isn't there`);
    return zipHandle(root, has?.path ?? path);
  }
}

/** dir.removeEntry(name), also for a file of the zip; recursive: with the zip's files of that folder. */
export async function removeEntry(root, dir, path, name, options) {
  const key = path.toLowerCase();
  let failed;
  try { await dir.removeEntry(name, options); } catch (e) { if (!isBlocked(e)) failed = e; }
  if (failed && failed.name !== 'NotFoundError') throw failed;
  let had = false;
  await update(root, (files) => {
    for (const k of [...files.keys()]) if (k === key || (options?.recursive && k.startsWith(key + '/'))) had = files.delete(k);
    return had;
  });
  if (failed && !had) throw failed;
}
