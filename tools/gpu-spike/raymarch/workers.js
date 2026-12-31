// The page: the raymarcher with its pixel loop spread over web workers. See worker.js and slices.js.
import { load } from './slices.js';
import { drawHighColour } from '../../../js/screen.js';

const PIXELS = 64000, BANK = 32768, CHUNK = 2000;

/** A renderer with `count` workers (0: the one machine, as PocketASM runs it). */
export async function renderer(count) {
  const s = await load();
  s.start();
  const workers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL('worker.js', import.meta.url), { type: 'module' });
    w.onmessage = () => resolve(w);
    w.onerror = (e) => reject(new Error(e.message || 'the worker did not start'));
  })));

  /** The pixels [from, to) on the workers: chunks to whoever is free (sky pixels are far cheaper than floor ones). */
  const parallel = (from, to) => new Promise((resolve) => {
    const mem = s.m.mem.buffer, at = s.m.mem.byteOffset;
    for (const w of workers) {
      const copy = mem.slice(at, at + 0x110000);
      w.postMessage({ frame: { mem: copy, r: s.m.cpu.r.slice(), s: s.m.cpu.s.slice() } }, [copy]);
    }
    let next = from, out = 0;
    const results = [];
    const give = (w) => {
      if (next >= to) return;
      const a = next;
      next = Math.min(to, a + CHUNK);
      out++;
      w.postMessage({ from: a, to: next });
    };
    for (const w of workers) {
      w.onmessage = ({ data }) => {
        results.push(data.writes);
        out--;
        give(w);
        if (!out && next >= to) {
          for (const writes of results) for (const x of writes) s.m.mem[x >>> 8] = x & 255;
          resolve();
        }
      };
      give(w);
    }
  });

  return {
    machine: s.m,
    /** Draws one frame; the machine is left at the next one's pixel 0. */
    async frame() {
      if (!count) s.pixels(1, PIXELS);
      else {
        await parallel(1, BANK);
        s.pixels(BANK, BANK + 1); // (switches the video bank)
        await parallel(BANK + 1, PIXELS - 1);
        s.pixels(PIXELS - 1, PIXELS); // (registers, flags and the values in memory as usual)
      }
      const picture = s.m.renderFrame(true);
      const pixels = picture.pixels.slice(), bits = picture.bits, ticks = s.m.mem[0]; // (copied before the next frame starts)
      s.next();
      return { pixels, bits, ticks };
    },
    close() { for (const w of workers) w.terminate(); },
  };
}

/** `frames` frames (after `warm` to get the code compiled): milliseconds a frame, and the last picture. */
export async function measure(count, frames = 10, warm = 4) {
  const r = await renderer(count);
  for (let i = 0; i < warm; i++) await r.frame();
  const t = performance.now();
  let last;
  for (let i = 0; i < frames; i++) last = await r.frame();
  const ms = (performance.now() - t) / frames;
  r.close();
  return { ms, pixels: Array.from(last.pixels) };
}

const canvas = document.getElementById('screen');
if (canvas) {
  const context = canvas.getContext('2d'), image = context.createImageData(320, 200), rgba = new Uint32Array(image.data.buffer);
  const select = document.getElementById('count'), status = document.getElementById('status');
  document.getElementById('cores').textContent = navigator.hardwareConcurrency;
  let run = 0;
  const show = async () => {
    const mine = ++run;
    status.textContent = 'Starting…';
    const r = await renderer(+select.value);
    let frames = 0, since = performance.now();
    while (mine === run) {
      const f = await r.frame();
      drawHighColour(rgba, f.pixels, f.bits);
      context.putImageData(image, 0, 0);
      frames++;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      if (now - since > 1000) {
        status.textContent = `${(frames * 1000 / (now - since)).toFixed(1)} frames per second`;
        frames = 0;
        since = now;
      }
    }
    r.close();
  };
  select.addEventListener('change', show);
  show();
}
