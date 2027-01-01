// sw-update.js - app updates without mixing versions.
//
// A new version of the service worker installs in the background and then waits (sw.js doesn't skip waiting on its
// own): switching while the app runs would hand the page and its worker files of two versions (old app.js with a new
// worker.js and core, say), which break each other. So a waiting version is taken when the app starts: it activates,
// and the page reloads once, before the user has done anything.

/** After registering: if a new version is waiting (and an old one controls this page), switch to it and reload. */
export function takeWaitingUpdate(reg, container, reload) {
  if (!reg?.waiting || !container.controller) return false;
  let done = false;
  container.addEventListener('controllerchange', () => { if (!done) { done = true; reload(); } });
  reg.waiting.postMessage({ type: 'skipWaiting' });
  return true;
}

/**
 * Help → About → Check for updates: looks for a new version now (an app that is only woken doesn't, #193). Resolves to
 * 'unavailable' (no service worker here), 'current' or 'ready' (reloading brings the new one); throws when it can't
 * look, e.g. offline. stale: another window has switched to a new version already, and this page is still the old one.
 */
export async function checkForUpdate(container, { stale = false } = {}) {
  const reg = await container?.getRegistration();
  if (!reg) return 'unavailable';
  if (stale) return 'ready';
  await reg.update();
  const next = reg.installing;
  if (next) {
    await new Promise((resolve) => {
      const look = () => { if (next.state !== 'installing') resolve(); };
      next.addEventListener('statechange', look);
      look();
    });
    if (next.state === 'redundant') throw new Error('the new version couldn’t be downloaded');
  }
  return reg.waiting && container.controller ? 'ready' : 'current';
}
