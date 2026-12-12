import { loadGist, saveGist, listGists, parseGistId } from '../js/gist.js';
import assert from 'node:assert';
assert.equal(parseGistId('https://gist.github.com/learosema/0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef');
assert.equal(parseGistId('0123456789abcdef0123456789abcdef'), '0123456789abcdef0123456789abcdef');
assert.equal(parseGistId('hello'), null);
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, ...init });
  const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => 'big file content' });
  if (url.endsWith('/gists/aaaaaaaaaaaaaaaaaaaaaaaa') && (init.method || 'GET') === 'GET') return ok({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', description: 'd', public: false, html_url: 'u',
    files: { 'a.asm': { filename: 'a.asm', content: 'nop' }, 'big.asm': { filename: 'big.asm', truncated: true, raw_url: 'https://raw/x' } } });
  if (url === 'https://raw/x') return ok({});
  if (init.method === 'PATCH') return ok({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', html_url: 'u' });
  if (init.method === 'POST') return ok({ id: 'new', html_url: 'u2' });
  return ok([{ id: 'x', description: 'one', files: { 'f.asm': {} }, updated_at: '2026-01-01', public: true, html_url: 'h' }]);
};
const g = await loadGist('aaaaaaaaaaaaaaaaaaaaaaaa');
assert.deepEqual(g.files.map((f) => f.content), ['nop', 'big file content']);
await saveGist({ token: 't', id: 'aaaaaaaaaaaaaaaaaaaaaaaa', description: 'd', filename: 'a.asm', content: 'x' });
const patch = calls.find((c) => c.method === 'PATCH');
assert.deepEqual(JSON.parse(patch.body).files, { 'a.asm': { content: 'x' } });
assert.equal(patch.headers.Authorization, 'Bearer t');
await saveGist({ token: 't', description: 'd', filename: 'a.asm', content: 'x', isPublic: true });
assert.equal(JSON.parse(calls.at(-1).body).public, true);
assert.equal((await listGists('t'))[0].id, 'x');
await assert.rejects(() => saveGist({ id: 'a', filename: 'a', content: 'x' }), /token/);
console.log('gist tests passed');
