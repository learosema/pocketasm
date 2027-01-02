// The service worker's share target (Android: share files to the installed app), run in a fake worker scope: the browser
// tests block service workers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function loadWorker() {
  const listeners = {}, added = [], calls = { skipWaiting: 0 };
  const stores = new Map();
  const caches = {
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const m = stores.get(name);
      return { put: async (url, res) => m.set(url, await res.arrayBuffer()), match: async () => undefined, addAll: async (reqs) => { added.push(...reqs); } };
    },
    keys: async () => [...stores.keys()],
    delete: async (k) => stores.delete(k),
    match: async () => undefined,
  };
  const self = { addEventListener: (t, f) => (listeners[t] ||= []).push(f), registration: { scope: 'https://app.example/' }, skipWaiting: () => { calls.skipWaiting++; }, clients: { claim: () => {} } };
  const ctx = vm.createContext({ self, caches, location: new URL('https://app.example/sw.js'), URL, Response, Request, fetch: async () => new Response('') });
  vm.runInContext(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), ctx);
  return { listeners, stores, added, calls };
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

  it('installs a new version from the network (not stale HTTP-cached copies) and then waits', async () => {
    const { listeners, added, calls } = loadWorker();
    let p;
    listeners.install[0]({ waitUntil: (x) => { p = x; } });
    await p;
    assert.ok(added.length > 20 && added.every((r) => r instanceof Request && r.cache === 'reload'), 'every shell file fetched with cache: reload');
    assert.ok(added.some((r) => r.url.endsWith('js/core/pocketasm-core.wasm')));
    assert.equal(calls.skipWaiting, 0, 'no switching on its own (the app takes it at its next start)');
  });

  it('takes over when the app asks at its start', () => {
    const { listeners, calls } = loadWorker();
    listeners.message[0]({ data: { type: 'other' } });
    assert.equal(calls.skipWaiting, 0);
    listeners.message[0]({ data: { type: 'skipWaiting' } });
    assert.equal(calls.skipWaiting, 1);
  });

  it('keeps the shared files when a new version cleans up old caches', async () => {
    const src = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
    assert.match(src, /k !== VERSION && k !== SHARED_CACHE/);
  });
});

describe('app updates (sw-update.js)', async () => {
  const { takeWaitingUpdate } = await import('../js/sw-update.js');
  const fake = (controller) => {
    const l = {};
    return { controller, addEventListener: (t, f) => { l[t] = f; }, fire: (t) => l[t]?.() };
  };
  it('at the start, switches to a waiting version and reloads once', () => {
    const posted = [], c = fake({}); let reloads = 0;
    const reg = { waiting: { postMessage: (m) => posted.push(m) } };
    assert.equal(takeWaitingUpdate(reg, c, () => reloads++), true);
    assert.deepEqual(posted, [{ type: 'skipWaiting' }]);
    c.fire('controllerchange'); c.fire('controllerchange');
    assert.equal(reloads, 1);
  });
  it('does nothing without a waiting version, or on the first visit (nothing controls the page yet)', () => {
    let reloads = 0;
    assert.equal(takeWaitingUpdate({ waiting: null }, fake({}), () => reloads++), false);
    assert.equal(takeWaitingUpdate({ waiting: { postMessage() {} } }, fake(null), () => reloads++), false);
    assert.equal(reloads, 0);
  });
});

describe('Check for updates (sw-update.js)', async () => {
  const { checkForUpdate } = await import('../js/sw-update.js');
  const container = (reg, controller = {}) => ({ controller, getRegistration: async () => reg });
  const installing = (end) => {
    const w = { state: 'installing', addEventListener: (t, f) => { setTimeout(() => { w.state = end; f(); }); } };
    return w;
  };
  it('says whether a new version is there, after waiting for it to download', async () => {
    assert.equal(await checkForUpdate(container({ update: async () => {}, waiting: null })), 'current');
    const reg = { waiting: null, async update() { this.installing = installing('installed'); this.waiting = this.installing; } };
    assert.equal(await checkForUpdate(container(reg)), 'ready');
    const bad = { waiting: null, async update() { this.installing = installing('redundant'); } };
    await assert.rejects(checkForUpdate(container(bad)), /couldn’t be downloaded/);
  });
  it('without a service worker, offline, and when another window has switched already', async () => {
    assert.equal(await checkForUpdate(undefined), 'unavailable');
    assert.equal(await checkForUpdate(container(undefined)), 'unavailable');
    await assert.rejects(checkForUpdate(container({ update: async () => { throw new Error('offline'); } })), /offline/);
    assert.equal(await checkForUpdate(container({ update: async () => {} }), { stale: true }), 'ready');
  });
});
