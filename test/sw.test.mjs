// The service worker's share target (Android: share files to the installed app), run in a fake worker scope: the browser
// tests block service workers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadWorker() {
  const listeners = {};
  const stores = new Map();
  const caches = {
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const m = stores.get(name);
      return { put: async (url, res) => m.set(url, await res.arrayBuffer()), match: async () => undefined, addAll: async () => {} };
    },
    keys: async () => [...stores.keys()],
    delete: async (k) => stores.delete(k),
    match: async () => undefined,
  };
  const self = { addEventListener: (t, f) => (listeners[t] ||= []).push(f), registration: { scope: 'https://app.example/' }, skipWaiting: () => {}, clients: { claim: () => {} } };
  const ctx = vm.createContext({ self, caches, location: new URL('https://app.example/sw.js'), URL, Response, Request, fetch: async () => new Response('') });
  vm.runInContext(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), ctx);
  return { listeners, stores };
}

describe('service worker', () => {
  it('keeps shared files and opens the app to make a project of them', async () => {
    const { listeners, stores } = loadWorker();
    const form = new FormData();
    form.append('files', new File([new Uint8Array([0xc3])], 'GAME.COM'));
    form.append('files', new File(['hello'], 'read me.txt'));
    const request = new Request('https://app.example/share-target', { method: 'POST', body: form });
    let answer = null;
    for (const f of listeners.fetch) f({ request, respondWith: (p) => { answer = p; } });
    const res = await answer;
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), 'https://app.example/?share-target');
    const shared = stores.get('pocketasm-shared');
    assert.deepEqual([...shared.keys()], ['https://app.example/shared/GAME.COM', 'https://app.example/shared/read%20me.txt']);
    assert.deepEqual([...new Uint8Array(shared.get('https://app.example/shared/GAME.COM'))], [0xc3]);
  });

  it('leaves other requests to the app shell handler', () => {
    const { listeners } = loadWorker();
    let answered = 0;
    const request = new Request('https://app.example/share-target');
    listeners.fetch[0]({ request, respondWith: () => answered++ }); // a GET: not the share target
    assert.equal(answered, 0);
  });

  it('keeps the shared files when a new version cleans up old caches', async () => {
    const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
    assert.match(src, /k !== VERSION && k !== SHARED_CACHE/);
  });
});
