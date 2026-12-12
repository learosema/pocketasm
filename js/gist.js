// gist.js - load and save source code as GitHub gists (plain fetch against api.github.com)

const API = 'https://api.github.com';

export function parseGistId(input) {
  const s = String(input || '').trim();
  const m = /([0-9a-f]{20,40})(?:[/?#].*)?$/i.exec(s.replace(/\/raw.*$/, ''));
  return m ? m[1].toLowerCase() : null;
}

function headers(token) {
  const h = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function api(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...headers(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch { /* ignore */ }
    const err = new Error(`GitHub: ${res.status} ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

async function fileContent(f, token) {
  if (!f.truncated && typeof f.content === 'string') return f.content;
  const res = await fetch(f.raw_url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`Could not fetch ${f.filename}: ${res.status}`);
  return res.text();
}

/** Load a gist by id or URL. Returns {id, description, public, files: [{name, content}]}. */
export async function loadGist(idOrUrl, token) {
  const id = parseGistId(idOrUrl);
  if (!id) throw new Error('That does not look like a gist id or URL');
  const g = await api(`/gists/${id}`, { token });
  const files = [];
  for (const f of Object.values(g.files)) files.push({ name: f.filename, content: await fileContent(f, token) });
  return { id: g.id, description: g.description || '', public: g.public, files, url: g.html_url };
}

export const isAsmFile = (name) => /\.(asm|inc|s|fasm|com)$/i.test(name);

/** List the authenticated user's gists (newest first). */
export async function listGists(token, page = 1) {
  if (!token) throw new Error('A personal access token is needed to list your gists');
  const list = await api(`/gists?per_page=100&page=${page}`, { token });
  return list.map((g) => ({
    id: g.id,
    description: g.description || '',
    files: Object.keys(g.files),
    updated: g.updated_at,
    public: g.public,
    url: g.html_url,
  }));
}

/** Create a gist, or update one if `id` is given. Only the given file is touched. */
export async function saveGist({ token, id, description, filename, content, isPublic = false }) {
  if (!token) throw new Error('A personal access token with the "gist" scope is needed to save');
  if (!content) throw new Error('Nothing to save');
  const files = { [filename]: { content } };
  const g = id
    ? await api(`/gists/${id}`, { token, method: 'PATCH', body: { description, files } })
    : await api('/gists', { token, method: 'POST', body: { description, public: isPublic, files } });
  return { id: g.id, url: g.html_url };
}
