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
