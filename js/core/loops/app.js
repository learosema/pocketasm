// The loop finder in the app (#227, experimental): helpers in workers of their own, and a LoopRunner for the machine.
import { LoopPool } from './pool.js';
import { LoopRunner } from './runner.js';

const START_MS = 15000; // a worker that hasn't said it's ready by then won't

/** How many helpers this device gets: its cores but two (the emulator's and the page's), at most 8, 4 on a phone. */
export function helperCount(cores = navigator.hardwareConcurrency ?? 2, mobile = /Mobi|Android|iPhone|iPad/.test(navigator.userAgent)) {
  return Math.max(0, Math.min(cores - 2, mobile ? 4 : 8));
}

/** A helper worker as the pool wants it, once it's ready. */
function start() {
  const worker = new Worker(new URL('./web-helper.js', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    const give = (err) => { worker.terminate(); reject(err); };
    const late = setTimeout(() => give(new Error('a helper worker does not start')), START_MS);
    worker.onerror = (e) => { clearTimeout(late); give(new Error(e.message || 'a helper worker does not start')); };
    worker.onmessage = ({ data }) => {
      if (!data.ready) return;
      clearTimeout(late);
      resolve({ post: (d) => worker.postMessage(d), onmessage: (fn) => { worker.onmessage = (e) => fn(e.data); }, terminate: () => worker.terminate() });
    };
  });
}

/**
 * { runner, count, close() } for `machine`, or null if this device or browser can't (one core, or no workers inside
 * workers). `log(text)` hears which loops are tried.
 */
export async function createLoops(machine, log) {
  const count = helperCount();
  if (!count || typeof Worker === 'undefined') return null;
  const started = await Promise.allSettled(Array.from({ length: count }, start));
  const workers = started.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (workers.length < count) { for (const w of workers) w.terminate(); return null; }
  let next = 0;
  const pool = new LoopPool(() => workers[next++], count);
  const runner = new LoopRunner(machine, pool, { log });
  return { runner, count, close: () => { runner.close(); return pool.close(); } };
}
