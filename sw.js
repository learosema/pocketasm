// Cache-first app shell. Bump VERSION when files change so that clients pick up the update.
const VERSION = 'pocketasm-v27';
const SHELL = ['./', 'index.html', 'style.css', 'manifest.webmanifest', 'favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'js/app.js', 'js/asm.js', 'js/nasm.js', 'js/x86.js', 'js/remote.js', 'js/core/machine.js', 'js/core/worker.js', 'js/core/dosfs.js',
  'js/core/pocketasm-core.wasm', 'js/audio-worklet.js', 'js/midi.js', 'js/cp437.js', 'js/editor.js', 'js/export.js',
  'js/examples.js', 'js/snippets.js', 'js/files.js', 'js/help.js', 'js/screen.js', 'js/theme.js', 'js/project.js', 'js/explorer.js', 'js/landing.js', 'js/zip.js', 'js/disasm.js', 'js/icons.js', 'js/menubar.js',
  'docs/index.md', 'docs/getting-started.md', 'docs/projects.md', 'docs/assembler.md', 'docs/instructions.md', 'docs/machine.md', 'docs/bios-dos.md',
  'docs/debugger.md', 'docs/export.md', 'docs/snippets.md'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match('index.html'))));
});
