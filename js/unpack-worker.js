// unpack-worker.js - unpacks a program outside the page's thread: { bytes } -> { out } (unpack()'s result) or { error }.
import { unpack } from './unpack.js';

onmessage = (e) => {
  try { postMessage({ out: unpack(e.data.bytes) }); } catch (err) { postMessage({ error: err.message }); }
};
postMessage({ ready: true }); // (the core is loaded with `await`: a message before that would be lost)
