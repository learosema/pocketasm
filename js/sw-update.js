// sw-update.js - app updates without mixing versions.
//
// A new version of the service worker installs in the background and then waits (sw.js doesn't skip waiting on its
// own): switching while the app runs would hand the page and its worker files of two versions (old app.js with a new
// worker.js and core, say), which break each other. So a waiting version is taken when the app starts: it activates,
// and the page reloads once, before the user has done anything.
//
// An installed app rarely starts, above all on iPads and iPhones: the system wakes it from the background. So coming
// back to the app looks for a new version too, and coming back after a while counts as a start.

/** After registering: if a new version is waiting (and an old one controls this page), switch to it and reload. */
export function takeWaitingUpdate(reg, container, reload) {
  if (!reg?.waiting || !container.controller) return false;
  let done = false;
  container.addEventListener('controllerchange', () => { if (!done) { done = true; reload(); } });
  reg.waiting.postMessage({ type: 'skipWaiting' });
  return true;
}

export const AWAY_MS = 5 * 60000; // away for this long: coming back is like a start

/**
 * Takes new versions without asking: at the start, and when the user comes back after AWAY_MS, both only until the
 * first tap or key (so a version that finishes loading before that is taken at once; a later one waits for next time).
 * `idle()`: a reload would lose nothing now.
 */
export function watchUpdates(reg, container, reload, { idle, page = document, now = Date.now }) {
  let fresh = true, taken = takeWaitingUpdate(reg, container, reload), hiddenAt = 0, checkedAt = now();
  const take = () => { if (!taken && fresh && page.visibilityState !== 'hidden' && idle()) taken = takeWaitingUpdate(reg, container, reload); };
  const watch = (worker) => worker?.addEventListener('statechange', () => { if (worker.state === 'installed') take(); });
  watch(reg.installing);
  reg.addEventListener('updatefound', () => watch(reg.installing));
  for (const t of ['pointerdown', 'keydown']) page.addEventListener(t, () => { fresh = false; }, true);
  page.addEventListener('visibilitychange', () => {
    if (page.visibilityState === 'hidden') { hiddenAt = now(); return; }
    fresh = now() - hiddenAt >= AWAY_MS;
    take();
    if (taken || now() - checkedAt < AWAY_MS) return;
    checkedAt = now();
    reg.update().catch(() => {}); // (offline)
  });
}
