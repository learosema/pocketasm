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

  // an app that is only woken from the background (iPad): coming back counts
  const { watchUpdates, AWAY_MS } = await import('../js/sw-update.js');
  const app = ({ waiting = null, idle = () => true } = {}) => {
    const target = () => { const l = {}; return { addEventListener: (t, f) => { (l[t] ??= []).push(f); }, fire: (t) => (l[t] || []).forEach((f) => f()) }; };
    const a = { time: 1e9, checks: 0, reloads: 0, page: { ...target(), visibilityState: 'visible' }, container: { ...target(), controller: {} } };
    const worker = () => ({ postMessage: () => a.container.fire('controllerchange') });
    a.reg = { ...target(), waiting: waiting && worker(), installing: null, update: async () => { a.checks++; } };
    a.install = () => {
      const w = { ...target(), state: 'installing' };
      a.reg.installing = w; a.reg.fire('updatefound');
      w.state = 'installed'; a.reg.installing = null; a.reg.waiting = worker(); w.fire('statechange');
    };
    a.away = (ms) => { a.page.visibilityState = 'hidden'; a.page.fire('visibilitychange'); a.time += ms; a.page.visibilityState = 'visible'; a.page.fire('visibilitychange'); };
    watchUpdates(a.reg, a.container, () => a.reloads++, { idle, page: a.page, now: () => a.time });
    return a;
  };
  it('coming back after a while looks for a new version and takes it before the first tap', () => {
    const a = app();
    a.page.fire('pointerdown');
    a.away(AWAY_MS);
    assert.equal(a.checks, 1);
    a.install();
    assert.equal(a.reloads, 1);
  });
  it('a version that comes after the first tap waits until the user was away for a while', () => {
    const a = app();
    a.page.fire('pointerdown');
    a.install();
    a.away(1000);
    assert.deepEqual([a.reloads, a.checks], [0, 0], 'a short look at another app changes nothing');
    a.away(AWAY_MS);
    assert.equal(a.reloads, 1);
  });
  it('a version that finishes loading right after the start is taken at once; one that waits already, too', () => {
    const a = app();
    a.install();
    assert.equal(a.reloads, 1);
    assert.equal(app({ waiting: true }).reloads, 1);
  });
  it('waits while a reload would lose something', () => {
    let idle = false;
    const a = app({ idle: () => idle });
    a.install(); a.away(AWAY_MS);
    assert.equal(a.reloads, 0);
    idle = true; a.away(AWAY_MS);
    assert.equal(a.reloads, 1);
  });
});
