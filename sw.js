// Cache-first app shell. Bump VERSION when files change so that clients pick up the update.
const VERSION = 'pocketasm-v77';
const SHELL = ['./', 'index.html', 'style.css', 'manifest.webmanifest', 'favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'js/app.js', 'js/asm.js', 'js/nasm.js', 'js/macros.js', 'js/x86.js', 'js/remote.js', 'js/core/machine.js', 'js/core/worker.js', 'js/core/pace.js', 'js/disks.js', 'js/core/dosfs.js', 'js/core/diskdrive.js', 'js/core/blocked.js', 'js/core/batch.js',
  'js/core/jit/jit.js', 'js/core/jit/x86.js', 'js/core/jit/codegen.js', 'js/core/jit/wasm.js',
  'js/core/loops/app.js', 'js/core/loops/pool.js', 'js/core/loops/runner.js', 'js/core/loops/helper.js', 'js/core/loops/web-helper.js', 'js/core/loops/state.js', 'js/core/loops/liveness.js',
  'js/core/pocketasm-core.wasm', 'js/audio-worklet.js', 'js/midi.js', 'js/cp437.js', 'js/editor.js', 'js/export.js',
  'js/examples.js', 'js/snippets.js', 'js/snippet-docs.js', 'js/files.js', 'js/help.js', 'js/screen.js', 'js/theme.js', 'js/project.js', 'js/explorer.js', 'js/landing.js', 'js/zip.js', 'js/disasm.js', 'js/simd.js', 'js/display.js', 'js/states.js', 'js/disasm-source.js', 'js/fingerprints.js', 'js/fingerprints-data.js', 'js/similar.js', 'js/similar-data.js', 'js/classify.js', 'js/classify-model.js', 'js/disasm-worker.js', 'js/packers.js', 'js/unpack.js', 'js/unpack-worker.js', 'js/collect.js', 'js/describe.js', 'js/params.js', 'js/exe-segments.js', 'js/descriptors.js', 'js/openurl.js', 'js/gamepad.js', 'js/typing.js', 'js/sections.js', 'js/folding.js', 'js/icons.js', 'js/menubar.js', 'js/sw-update.js', 'js/version.js', 'js/about.js',
  'docs/index.md', 'docs/getting-started.md', 'docs/projects.md', 'docs/assembler.md', 'docs/instructions.md', 'docs/machine.md', 'docs/bios-dos.md',
  'docs/debugger.md', 'docs/export.md', 'docs/snippets.md'];

// A new version installs, then waits until the app takes it at its next start (js/sw-update.js): switching while it
// runs would mix files of two versions. Its files come from the network, not the browser's HTTP cache (GitHub Pages
// lets that keep files for 10 minutes: a new version could otherwise store old copies of some of them).
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(new URL(u, location).href, { cache: 'reload' })))));
});
self.addEventListener('message', (e) => { if (e.data?.type === 'skipWaiting') self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== SHARED_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Android share target (manifest share_target): keep the shared files, then open the app, which makes a project of them
const SHARED_CACHE = 'pocketasm-shared';
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'POST' || url.origin !== location.origin || !url.pathname.endsWith('/share-target')) return;
  e.respondWith((async () => {
    const form = await e.request.formData();
    const cache = await caches.open(SHARED_CACHE);
    for (const f of form.getAll('files')) {
      if (typeof f === 'string') continue;
      await cache.put(new URL('shared/' + encodeURIComponent(f.name), self.registration.scope).href, new Response(f));
    }
    return Response.redirect(new URL('./?share-target', self.registration.scope).href, 303);
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match('index.html'))));
});
