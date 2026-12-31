// tools/build-site.mjs: the deployable site for GitHub Pages (dev) and pocketasm.app (release).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'pasm-site-'));
const build = (channel, env = {}) => {
  const out = join(tmp, channel);
  const log = execFileSync(process.execPath, ['tools/build-site.mjs', '--channel', channel, '--out', out], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '', ...env } });
  return { out, log, read: (f) => readFileSync(join(out, f), 'utf8') };
};

describe('build-site', () => {
  let dev, rel;
  before(() => { dev = build('dev', { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2' }); rel = build('release', { GITHUB_RUN_ID: '' }); }); // (CI sets GITHUB_RUN_ID itself)
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('names the version as a TrunkVer (commit time, hash, CI run) and writes it into sw.js and js/version.js', () => {
    const v = JSON.parse(dev.read('js/version.js').match(/VERSION = (\{.*\});/)[1]);
    assert.match(v.version, /^\d{14}\.0\.0-g[0-9a-f]{7}-123-2$/);
    assert.equal(v.channel, 'dev');
    assert.ok(dev.read('sw.js').includes(`const VERSION = 'pocketasm-${v.version}';`), 'the service worker cache name: each deploy is an update');
    assert.match(rel.read('js/version.js'), /-local","channel":"release"/);
  });

  it('calls the dev site "PocketASM (DEV)" and keeps GitHub Pages\' domain; the release is plain PocketASM', () => {
    assert.match(dev.read('index.html'), /<title>PocketASM \(DEV\)<\/title>/);
    assert.equal(JSON.parse(dev.read('manifest.webmanifest')).name, 'PocketASM (DEV)');
    assert.ok(existsSync(join(dev.out, 'CNAME')));
    assert.match(rel.read('index.html'), /<title>PocketASM<\/title>/);
    assert.equal(JSON.parse(rel.read('manifest.webmanifest')).name, 'PocketASM');
    assert.ok(!existsSync(join(rel.out, 'CNAME')));
  });

  it('gives the dev site its own icons, with the same names and sizes; the release keeps the normal ones', () => {
    const size = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];
    for (const f of ['favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png']) {
      const src = readFileSync(f), d = readFileSync(join(dev.out, f));
      assert.ok(readFileSync(join(rel.out, f)).equals(src), `release: ${f}`);
      assert.ok(!d.equals(src), `dev: ${f}`);
      if (f.endsWith('.png')) assert.deepEqual(size(d), size(src), f);
    }
    for (const s of [dev, rel]) assert.ok(!existsSync(join(s.out, 'icons/dev')));
  });

  it('carries the licences of every third-party part of the core', () => {
    const notices = rel.read('third-party-notices.txt');
    const parts = readdirSync('core/third_party', { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const { name } of parts) {
      const file = ['LICENSE', 'COPYING', 'COPYRIGHT'].find((f) => existsSync(join('core/third_party', name, f)));
      assert.ok(file, `${name}: no licence file`);
      assert.ok(notices.includes(readFileSync(join('core/third_party', name, file), 'utf8').trim()), `${name}: not in third-party-notices.txt`);
    }
    assert.match(notices, /Sun Microsystems/);
  });

  it('holds the app only: no tests, core sources, tools or developer docs; every file the service worker caches', () => {
    for (const f of ['test', 'core', 'tools', 'node_modules', 'package.json', 'docs/dev', '.github']) assert.ok(!existsSync(join(rel.out, f)), f);
    for (const f of ['index.html', 'js/core/pocketasm-core.wasm', 'docs/index.md', 'icons/icon-512.png']) assert.ok(existsSync(join(rel.out, f)), f);
  });
});
