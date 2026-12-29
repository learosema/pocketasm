// openurl.js - opens a project from an address: a GitHub repository, folder or file (via its API and raw files, which
// allow other sites to read them), or any file that its site lets other pages download (a .zip, a .com/.exe, …).
// Browsers only allow that when the site says so (CORS); for other sites, the error says to download it and use Import.

export const LIMITS = { files: 300, fileSize: 4 << 20, total: 32 << 20 };

/** GitHub address -> { owner, repo, ref, path, file } (file: a single file), or null. */
export function parseGitHub(url) {
  let u;
  try { u = new URL(url.trim()); } catch { return null; }
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (u.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
    return { owner: parts[0], repo: parts[1], ref: parts[2], path: parts.slice(3).join('/'), file: true };
  }
  if (u.hostname !== 'github.com' && u.hostname !== 'www.github.com') return null;
  if (parts.length < 2) return null;
  const [owner, repo0, kind, ref, ...rest] = parts;
  const repo = repo0.replace(/\.git$/, '');
  if (!kind) return { owner, repo, ref: 'HEAD', path: '', file: false };
  if ((kind === 'tree' || kind === 'blob' || kind === 'raw') && ref) return { owner, repo, ref, path: rest.join('/'), file: kind !== 'tree' };
  return null;
}

const enc = (path) => path.split('/').map(encodeURIComponent).join('/');
const rawUrl = (g, path) => `https://raw.githubusercontent.com/${encodeURIComponent(g.owner)}/${encodeURIComponent(g.repo)}/${encodeURIComponent(g.ref)}/${enc(path)}`;
const base = (p) => p.split('/').pop();

class OpenError extends Error {}

async function get(fetchFn, url, what) {
  let res;
  try { res = await fetchFn(url); } catch {
    throw new OpenError(`${what}: the site doesn't let other pages download it (or you're offline). Download it and use Import (a .zip works too).`);
  }
  if (res.status === 404) throw new OpenError(`${what}: not found (private repositories can't be opened)`);
  if (res.status === 403 || res.status === 429) {
    const left = res.headers?.get?.('x-ratelimit-remaining');
    throw new OpenError(left === '0' ? 'GitHub allows 60 directory listings per hour without signing in: try again later, or download the .zip and use Import' : `${what}: access denied (${res.status})`);
  }
  if (!res.ok) throw new OpenError(`${what}: the server answered ${res.status}`);
  return res;
}

/**
 * Downloads what an address points to. Resolves to { name, files: { path: Uint8Array }, zip?: Uint8Array, skipped }
 * (zip: a .zip to unpack, as Import does). `progress(done, total)` reports downloads.
 */
export async function openUrl(url, { fetch: fetchFn = globalThis.fetch.bind(globalThis), progress = () => {} } = {}) {
  const g = parseGitHub(url);
  if (g?.file) {
    const res = await get(fetchFn, rawUrl(g, g.path), base(g.path));
    const data = new Uint8Array(await res.arrayBuffer());
    return isZip(data) ? { name: base(g.path).replace(/\.zip$/i, ''), files: {}, zip: data, skipped: 0 } : { name: base(g.path).replace(/\.[^.]*$/, '') || g.repo, files: { [base(g.path)]: data }, skipped: 0 };
  }
  if (g) {
    const api = `https://api.github.com/repos/${encodeURIComponent(g.owner)}/${encodeURIComponent(g.repo)}/git/trees/${encodeURIComponent(g.ref)}?recursive=1`;
    const tree = await (await get(fetchFn, api, `${g.owner}/${g.repo}`)).json();
    const prefix = g.path ? g.path.replace(/\/$/, '') + '/' : '';
    let skipped = 0, total = 0;
    const want = [];
    for (const e of tree.tree || []) {
      if (e.type !== 'blob' || !e.path.startsWith(prefix)) continue;
      const rel = e.path.slice(prefix.length);
      if (rel.split('/').some((s) => s.startsWith('.'))) continue; // .git, .github, .gitignore …
      if (e.size > LIMITS.fileSize || want.length >= LIMITS.files || total + e.size > LIMITS.total) { skipped++; continue; }
      total += e.size;
      want.push({ path: e.path, rel });
    }
    if (!want.length) throw new OpenError(`${g.owner}/${g.repo}${g.path ? '/' + g.path : ''}: no files there`);
    const files = {};
    let done = 0;
    progress(0, want.length);
    // a few downloads at a time
    const queue = want.slice();
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let w; (w = queue.shift());) {
        const res = await get(fetchFn, rawUrl(g, w.path), w.rel);
        files[w.rel] = new Uint8Array(await res.arrayBuffer());
        progress(++done, want.length);
      }
    }));
    return { name: g.path ? base(g.path.replace(/\/$/, '')) : g.repo, files, skipped: skipped + (tree.truncated ? 1 : 0) };
  }
  let u;
  try { u = new URL(url.trim()); } catch { throw new OpenError('That is not a web address (it starts with https://)'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new OpenError('Only http(s) addresses can be opened');
  const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '') || 'download';
  const res = await get(fetchFn, u.href, name);
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.length > LIMITS.total) throw new OpenError(`${name}: over ${LIMITS.total >> 20} MB`);
  if (isZip(data)) return { name: name.replace(/\.zip$/i, ''), files: {}, zip: data, skipped: 0 };
  return { name: name.replace(/\.[^.]*$/, '') || 'download', files: { [/\.\w+$/.test(name) ? name : name + '.bin']: data }, skipped: 0 };
}

export const isZip = (d) => d.length >= 4 && d[0] === 0x50 && d[1] === 0x4b && d[2] === 3 && d[3] === 4;

/**
 * The file Run should start in a new project: a program (.exe, then .com, then .img; the shallowest, then by name) when
 * there is one, else null (Run then picks the first .asm file as usual). RUNME.BAT, else START.BAT, goes before the program,
 * unless it's in a deeper folder. Without an .exe or .com it doesn't count: next to sources it's rather a script for Windows.
 */
export function pickMain(paths) {
  const depth = (p) => p.split('/').length;
  const first = (re) => paths.filter((p) => re.test(p)).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))[0] ?? null;
  const program = first(/\.(exe|com)$/i);
  if (program) {
    for (const re of [/(^|\/)runme\.bat$/i, /(^|\/)start\.bat$/i]) {
      const bat = first(re);
      if (bat && depth(bat) <= depth(program)) return bat;
    }
  }
  return first(/\.exe$/i) ?? first(/\.com$/i) ?? first(/\.img$/i);
}
