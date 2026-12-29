// Open URL: GitHub addresses, a repository through a fake fetch (no network in the tests), errors, the main file.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGitHub, openUrl, pickMain, LIMITS } from '../js/openurl.js';

const bytes = (s) => new TextEncoder().encode(s);
const response = (body, { status = 200, headers = {} } = {}) => ({
  ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  arrayBuffer: async () => (typeof body === 'string' ? bytes(body) : body).buffer,
  json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
});
/** A fake fetch serving `routes` (url -> response or a function); records the URLs asked for. */
function fakeFetch(routes) {
  const asked = [];
  const f = async (url) => {
    asked.push(url);
    const r = routes[url];
    if (r === undefined) return response('', { status: 404 });
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r() : r;
  };
  f.asked = asked;
  return f;
}

describe('Open URL', () => {
  it('understands GitHub addresses', () => {
    assert.deepEqual(parseGitHub('https://github.com/someone/game'), { owner: 'someone', repo: 'game', ref: 'HEAD', path: '', file: false });
    assert.deepEqual(parseGitHub('https://github.com/someone/game.git'), { owner: 'someone', repo: 'game', ref: 'HEAD', path: '', file: false });
    assert.deepEqual(parseGitHub('https://github.com/someone/game/tree/main/dos/bin'), { owner: 'someone', repo: 'game', ref: 'main', path: 'dos/bin', file: false });
    assert.deepEqual(parseGitHub('https://github.com/someone/game/blob/v1.0/GAME.COM'), { owner: 'someone', repo: 'game', ref: 'v1.0', path: 'GAME.COM', file: true });
    assert.deepEqual(parseGitHub('https://raw.githubusercontent.com/someone/game/HEAD/src/a.asm'), { owner: 'someone', repo: 'game', ref: 'HEAD', path: 'src/a.asm', file: true });
    assert.equal(parseGitHub('https://example.com/game.zip'), null);
    assert.equal(parseGitHub('https://github.com/someone'), null);
    assert.equal(parseGitHub('not a url'), null);
  });

  it('opens a GitHub repository: one listing, then the raw files (dot files left out)', async () => {
    const fetch = fakeFetch({
      'https://api.github.com/repos/someone/game/git/trees/HEAD?recursive=1': response({ tree: [
        { path: 'GAME.ASM', type: 'blob', size: 5 }, { path: 'GAME.COM', type: 'blob', size: 3 }, { path: 'data', type: 'tree' },
        { path: 'data/LEVEL 1.DAT', type: 'blob', size: 2 }, { path: '.gitignore', type: 'blob', size: 1 }, { path: '.github/ci.yml', type: 'blob', size: 1 },
      ] }),
      'https://raw.githubusercontent.com/someone/game/HEAD/GAME.ASM': response('ret\n'),
      'https://raw.githubusercontent.com/someone/game/HEAD/GAME.COM': response(new Uint8Array([0xb4, 0x4c, 0xc3])),
      'https://raw.githubusercontent.com/someone/game/HEAD/data/LEVEL%201.DAT': response('ab'),
    });
    const steps = [];
    const got = await openUrl('https://github.com/someone/game', { fetch, progress: (n, of) => steps.push(`${n}/${of}`) });
    assert.equal(got.name, 'game');
    assert.deepEqual(Object.keys(got.files).sort(), ['GAME.ASM', 'GAME.COM', 'data/LEVEL 1.DAT']);
    assert.deepEqual([...got.files['GAME.COM']], [0xb4, 0x4c, 0xc3]);
    assert.equal(fetch.asked.filter((u) => u.includes('api.github.com')).length, 1, 'one API call per repository');
    assert.deepEqual(steps.at(-1), '3/3');
  });

  it('opens a folder of a repository, relative to it', async () => {
    const fetch = fakeFetch({
      'https://api.github.com/repos/o/r/git/trees/main?recursive=1': response({ tree: [{ path: 'dos/A.EXE', type: 'blob', size: 2 }, { path: 'other/B.EXE', type: 'blob', size: 2 }] }),
      'https://raw.githubusercontent.com/o/r/main/dos/A.EXE': response('MZ'),
    });
    const got = await openUrl('https://github.com/o/r/tree/main/dos', { fetch });
    assert.deepEqual([got.name, Object.keys(got.files)], ['dos', ['A.EXE']]);
  });

  it('leaves out files over the limits and says so', async () => {
    const fetch = fakeFetch({
      'https://api.github.com/repos/o/r/git/trees/HEAD?recursive=1': response({ tree: [{ path: 'BIG.DAT', type: 'blob', size: LIMITS.fileSize + 1 }, { path: 'A.COM', type: 'blob', size: 1 }] }),
      'https://raw.githubusercontent.com/o/r/HEAD/A.COM': response(new Uint8Array([0xc3])),
    });
    const got = await openUrl('https://github.com/o/r', { fetch });
    assert.deepEqual([Object.keys(got.files), got.skipped], [['A.COM'], 1]);
  });

  it('opens single files and .zip files from GitHub and from other sites', async () => {
    const zip = new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]);
    const fetch = fakeFetch({
      'https://raw.githubusercontent.com/o/r/HEAD/TOOL.EXE': response('MZ..'),
      'https://example.com/files/demo.zip': response(zip),
      'https://example.com/get?id=7': response(new Uint8Array([1, 2])),
    });
    const one = await openUrl('https://github.com/o/r/blob/HEAD/TOOL.EXE', { fetch });
    assert.deepEqual([one.name, Object.keys(one.files)], ['TOOL', ['TOOL.EXE']]);
    const z = await openUrl('https://example.com/files/demo.zip', { fetch });
    assert.deepEqual([z.name, z.zip.length, Object.keys(z.files)], ['demo', 6, []]);
    const other = await openUrl('https://example.com/get?id=7', { fetch });
    assert.deepEqual(Object.keys(other.files), ['get.bin']);
  });

  it('explains blocked sites, rate limits and missing repositories', async () => {
    const fetch = fakeFetch({
      'https://scene.example/prod.zip': new TypeError('Failed to fetch'),
      'https://api.github.com/repos/o/limited/git/trees/HEAD?recursive=1': response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    });
    await assert.rejects(openUrl('https://scene.example/prod.zip', { fetch }), /doesn't let other pages download it.*use Import/);
    await assert.rejects(openUrl('https://github.com/o/limited', { fetch }), /60 directory listings per hour/);
    await assert.rejects(openUrl('https://github.com/o/missing', { fetch }), /not found \(private repositories/);
    await assert.rejects(openUrl('ftp://example.com/x', { fetch }), /Only http\(s\)/);
    await assert.rejects(openUrl('hello', { fetch }), /not a web address/);
  });

  it('picks a program as the main file: .exe, then .com, then .img; the shallowest', () => {
    assert.equal(pickMain(['a.asm', 'b.com', 'bin/c.exe', 'd.exe']), 'd.exe');
    assert.equal(pickMain(['src/a.asm', 'bin/GAME.COM', 'GAME.IMG']), 'bin/GAME.COM');
    assert.equal(pickMain(['boot.img', 'x.asm']), 'boot.img');
    assert.equal(pickMain(['a.asm', 'README']), null);
  });

  it('RUNME.BAT, else START.BAT, goes before the program it comes with (#98)', () => {
    assert.equal(pickMain(['GAME.EXE', 'START.BAT', 'RUNME.BAT']), 'RUNME.BAT');
    assert.equal(pickMain(['GAME.EXE', 'start.bat', 'INSTALL.BAT']), 'start.bat');
    assert.equal(pickMain(['bin/GAME.COM', 'Start.bat']), 'Start.bat');
    assert.equal(pickMain(['g/GAME.EXE', 'g/RUNME.BAT']), 'g/RUNME.BAT');
    assert.equal(pickMain(['GAME.EXE', 'tools/RUNME.BAT', 'START.BAT']), 'START.BAT');
    // not: other names, a deeper folder, no program
    assert.equal(pickMain(['GAME.EXE', 'GO.BAT', 'RESTART.BAT', 'START.BAT.TXT']), 'GAME.EXE');
    assert.equal(pickMain(['GAME.EXE', 'tools/START.BAT']), 'GAME.EXE');
    assert.equal(pickMain(['main.asm', 'start.bat']), null);
    assert.equal(pickMain(['boot.img', 'start.bat']), 'boot.img');
  });
});
