#!/usr/bin/env node
// build-site.mjs - the deployable site: the app's files (no tests, core sources or tools) in one folder, with the
// version written in.   npm run build:site -- [--channel dev|release] [--out _site] [--version V]
//
// The version is a TrunkVer (https://trunkver.org): the commit's time, its hash and the CI run, e.g.
// 20261226193012.0.0-g1152d3f-12345678901-1. Sortable, valid semver, made from the commit: nobody bumps anything.
// It goes into sw.js (the service worker's cache name: each deploy is a new app version for installed browsers) and
// into js/version.js. The `dev` channel (GitHub Pages) is named "PocketASM (DEV)" and has the
// yellow icons of icons/dev, so both can be installed side by side; `release` is pocketasm.app.

import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const channel = arg('channel', 'dev');
if (!['dev', 'release'].includes(channel)) throw new Error(`--channel: dev or release, not ${channel}`);
const out = resolve(ROOT, arg('out', '_site'));

/** The TrunkVer of HEAD: commit time (UTC), short hash, CI run id and attempt (local builds: "local"). */
function trunkver(env = process.env) {
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  const t = new Date(+git('show', '-s', '--format=%ct', 'HEAD') * 1000).toISOString().replace(/\D/g, '').slice(0, 14);
  const build = env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || 1}` : 'local';
  return `${t}.0.0-g${git('rev-parse', '--short=7', 'HEAD')}-${build}`;
}
const version = arg('version', null) || trunkver();
if (!/^\d{14}\.0\.0-g[0-9a-f]{7,}-[\w-]+$/.test(version)) throw new Error(`not a TrunkVer: ${version}`);
const name = channel === 'dev' ? 'PocketASM (DEV)' : 'PocketASM';

// the app: these files and folders (docs/dev is for developers, CNAME is GitHub Pages' custom domain)
const FILES = ['index.html', 'style.css', 'sw.js', 'manifest.webmanifest', 'favicon.svg', 'icons', 'js', 'docs'];
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FILES) cpSync(join(ROOT, f), join(out, f), { recursive: true, filter: (src) => relative(ROOT, src) !== join('docs', 'dev') });
// the licences of the third-party code and data in the core's .wasm, which ask to come along with it
const NOTICES = [
  ['ymfm (FM sound chip)', 'https://github.com/aaronsgiles/ymfm', 'ymfm/LICENSE'],
  ['IBM VGA ROM fonts', 'https://github.com/learosema/pixelfedit', 'vga-fonts/LICENSE'],
  ['General MIDI instrument bank from Freedoom', 'https://github.com/freedoom/freedoom', 'freedoom-genmidi/COPYING'],
  ['musl C library (parts from FreeBSD msun, Copyright (C) 1993 by Sun Microsystems, Inc.: "Permission to use, copy, modify, and distribute this software is freely granted, provided that this notice is preserved.")', 'https://musl.libc.org', 'musl/COPYRIGHT'],
];
writeFileSync(join(out, 'third-party-notices.txt'), 'PocketASM contains the following third-party code and data.\n' + NOTICES.map(([what, url, file]) =>
  `\n${'='.repeat(78)}\n${what}\n${url}\n${'='.repeat(78)}\n\n${readFileSync(join(ROOT, 'core', 'third_party', file), 'utf8').trim()}\n`).join(''));
if (channel === 'dev' && existsSync(join(ROOT, 'CNAME'))) cpSync(join(ROOT, 'CNAME'), join(out, 'CNAME'));

// icons/dev has the same file names as the release's icons: on the dev site they take their place
if (channel === 'dev') {
  for (const f of readdirSync(join(ROOT, 'icons', 'dev'))) cpSync(join(ROOT, 'icons', 'dev', f), join(out, f === 'favicon.svg' ? f : join('icons', f)));
}
rmSync(join(out, 'icons', 'dev'), { recursive: true });

const edit = (file, fn) => { const p = join(out, file), s = readFileSync(p, 'utf8'), t = fn(s); if (t === s) throw new Error(`${file}: nothing replaced`); writeFileSync(p, t); };
edit('sw.js', (s) => s.replace(/const VERSION = '[^']*';/, `const VERSION = 'pocketasm-${version}';`));
edit('js/version.js', (s) => s.replace(/export const VERSION = \{[^}]*\};/, `export const VERSION = ${JSON.stringify({ version, channel })};`));
if (channel === 'dev') {
  edit('index.html', (s) => s.replace('<title>PocketASM</title>', `<title>${name}</title>`));
  edit('manifest.webmanifest', (s) => { const m = JSON.parse(s); m.name = name; m.short_name = 'PocketASM DEV'; return JSON.stringify(m, null, 2) + '\n'; });
}

// every file the service worker caches must be there (a missing one makes its install fail)
const shell = readFileSync(join(out, 'sw.js'), 'utf8').match(/const SHELL = \[([^\]]*)\]/)[1].match(/'[^']*'/g).map((q) => q.slice(1, -1));
const missing = shell.filter((f) => f !== './' && !existsSync(join(out, f)));
if (missing.length) throw new Error(`sw.js SHELL lists files the site doesn't have: ${missing.join(', ')}`);

const count = (d) => readdirSync(d).reduce((n, f) => n + (statSync(join(d, f)).isDirectory() ? count(join(d, f)) : 1), 0);
if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`, { flag: 'a' }); // (for the release step)
console.log(`${name} ${version} (${channel}): ${count(out)} files in ${relative(ROOT, out)}/`);
