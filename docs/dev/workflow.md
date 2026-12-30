# How PocketASM is worked on

Notes for anyone working on the code, people and coding agents alike. The help for users is the rest of `docs/`.

## Where the work is

- **Open work is in the [GitHub issues](https://github.com/learosema/pocketasm/issues).** Labels: `bug`,
  `enhancement`, `question` (a decision is open), `documentation`, `parked` (waits until a program needs it),
  `needs-lea` (a check on a real device: headless Chromium can't do it).
- **Decisions and findings go into the issue or the PR**, not into separate lists. A PR closes its issue
  (`Closes #n`).
- Deeper notes on a part of the code go in `docs/dev/` (for example [jit.md](jit.md)).

## The workflow

1. **Read the code first and find the cause.** Write the cause and the plan in the issue; open questions are marked ❓
   and asked before coding. Big items (a new subsystem, a port) are discussed first.
2. **One branch and one PR per item, into `develop`.** Never push to `main` directly. Bigger work goes in phases,
   one PR each.
3. **A regression test for each bug:** it fails without the fix and passes with it. Check that it really fails.
   Measure before fixing (speed, audio underruns, frames): numbers go in the PR.
4. **No version bumps in PRs.** The deploy writes the version (a TrunkVer) into `sw.js`'s cache name, so every
   deployed build is an update for installed browsers. `sw.js`'s `VERSION` in the repository stays as it is.
5. **CI green, then merge into `develop`**, without asking. Merge commits (`gh pr merge --merge`). Releases (`develop` to `main`) need Lea's yes.
6. **New behaviour that Lea didn't ask for is discussed first**, even when the idea comes out of a bug report. A no to
   one proposal isn't a yes to another version of it. Bug fixes and decided issues don't need another question.
7. **Bug fixes stay apart from design changes.** Fixes found in merged work get their own small PR from `develop`.

## Releases

- **`develop`** is the development version: every push is tested (`ci.yml`), built as **PocketASM (DEV)** and
  deployed to GitHub Pages (`pages.yml`, the domain in `CNAME`).
- **`main`** is the release: a push (a PR from `develop`) or a manual run of `release.yml` tests and builds, uploads
  the site to **pocketasm.app** by FTPS (lftp mirror: all files, then `sw.js`, then old files removed, so browsers
  never get a new service worker with old files), then publishes a GitHub release with the site as a .zip. The host is
  in the workflow (the provider's name, which the certificate is for); `FTP_USER`, `FTP_PASSWORD` and `FTP_DIR` are
  secrets. The job runs in the `pocketasm.app` environment, which only `main` can deploy to.
- **Versions are [TrunkVers](https://trunkver.org)** made from the commit: `20261226193012.0.0-g1152d3f-<run>-<attempt>`
  (commit time UTC, hash, CI run). `npm run build:site -- --channel dev|release` builds the site into `_site/`
  locally (`tools/build-site.mjs`); `js/version.js` holds the version for the app (`local` in the repository). The dev
  site is named "PocketASM (DEV)" and has the yellow icons of `icons/dev`: change both sets when the icon changes.

## Design

The UI design is Lea's. For layout or visual changes, **wireframes come first** and get Lea's remarks; only then the
code. Own ideas are labelled as suggestions. The rules so far:

- Phone: the tabs stay at the top. Desktop: no tab strip; a VS Code-like layout with a classic menu bar.
- No bottom panel. No stacks of scrollbars.
- The emulated screen gets its own window on desktop and its own screen on phones.
- Icons are SVG, never Unicode characters.

## No third-party software in the repo

PocketASM bundles no third-party programs: no games or demos as examples, and none as test fixtures in the repo or
CI. Tests use their own small programs. Check a project's licence (`gh api repos/O/R --jq .license.spdx_id`) instead of
assuming one. Trying real DOS programs locally to find emulator bugs is fine; nothing of them goes into the repo.

## Tools and tests

- **Dev container** (`.devcontainer/`, for GitHub Codespaces, VS Code or JetBrains): Node 22, Claude Code, and
  everything below in CI's versions (nasm, fasm, Unicorn, Chromium, emsdk), installed by `.devcontainer/setup.sh` on
  the first start (a few minutes: emsdk is ~1 GB). Then `npm test`, `npm run test:e2e` and `npm run build:core` work
  as they are.

- `npm test`: the unit tests (Node). The differential suites compare against nasm 2.16.03, fasm 1.73.32 and Unicorn
  2.1.4 (pinned with SHA-256 sums in `.github/workflows/ci.yml`; NASM 3.x encodes differently, so don't use it as the
  reference). Without the tools they skip, they don't fail. Without root: `apt-get download nasm fasm && dpkg -x
  <deb> root/`, then `root/usr/bin` on the PATH; Unicorn via `uv venv <dir> && uv pip install -p <dir> unicorn`, run
  with `PYTHON=<dir>/bin/python npm test`.
- **On Windows** everything runs, too: the tests in Git Bash, the core with emsdk (it gives the same bytes as on Linux).
  Get [nasm 2.16.03](https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/) and
  [fasm 1.73.32](https://flatassembler.net/fasmw17332.zip), and Unicorn with pip into a venv. Then put the folders of nasm
  and fasm first on the `PATH`, and set `FASM=<dir>/FASM.EXE`, `PYTHON=<venv>/Scripts/python.exe` and
  `CHROMIUM="C:/Program Files/Google/Chrome/Application/chrome.exe"`. With NASM 3 the comparisons are skipped. Git Bash
  takes a pattern like `/^UI …/` for a path: `MSYS_NO_PATHCONV=1`.
- `npm run test:e2e`: the browser tests (`test/e2e/`, `playwright-core` + a Chromium at `/usr/bin/chromium` or
  `CHROMIUM=`). They drive the app through `window.__pocketasm`. The machine runs in a Worker and the page sees
  snapshots, so **wait on state** (`waitForFunction`, `waitForStop`), never on fixed timeouts or `#status` text (the
  debounced auto-assemble rewrites it). `E2E_CPU_THROTTLE=6` slows the page down to find races; running three full
  suites at once finds the ones that only show under load. Add a browser test for each UI fix.
- **Faster locally (4 cores):** run the unit tests as two processes at once, each `node --test --test-concurrency=2`
  with every other file of `ls -S test/*.test.mjs` (under 2 minutes). Then run `test/e2e/ui.test.mjs` as three
  processes at once; C is the rest, so a new top-level `describe` lands there by itself:
  - A: `--test-name-pattern='/^UI \(browser\) (wide screen|settings and themes|desktop: menu bar.*?window|project settings)( |$)/'`
  - B: `--test-name-pattern='/^UI \(browser\) (phone without the File System Access API|projects|a folder of the device as project|MIDI|DOS files|\.exe output|running programs without source|opening programs from anywhere|game input)/'`
  - C: both patterns as `--test-skip-pattern`
- **Comparing with nasm:** `assemble()` in `js/asm.js` assembles FASM unless it gets `{ syntax: 'nasm' }`. Check a
  suspected difference with the matching assembler.
- **The core** (C++ → wasm): emsdk at the version in `core/EMSDK_VERSION`, then `npm run build:core` (put `$EMSDK`
  and `$EMSDK/upstream/emscripten` on the PATH). The build is byte-reproducible: commit the rebuilt
  `js/core/pocketasm-core.wasm`; `npm run check:core` after committing checks it. If CMake can't find Emscripten,
  delete `build/core`. Two PRs that rebuild the wasm conflict on it: merge one, rebase the other, rebuild.
- **Speed:** compare builds against each other, not against absolute numbers: copy `js/` twice, put `git show
  main:js/core/pocketasm-core.wasm` in one, run the same programs alternately (14+ runs). Under ~10% is noise on a
  laptop. Anything in `CPU::exec()`'s per-instruction path shows up (an extra store per instruction: ~3.5%).
- **The JIT:** differential twins (JIT off vs on, same instruction count, registers, first MB) must stay identical;
  see [jit.md](jit.md).
- **Debugging real programs:** a small Node script that loads `js/core/machine.js`, mounts a folder as C:
  (`Drive.put`, `m.dos.mount('C', d)`), loads the .EXE (`m.load(bytes, 0, { exe: true, path, cwd })`) and steps with
  `m.stepOne()`, logging interrupts, ports or a ring buffer of CS:IP. `m.renderFrame()` gives the picture.
- **Pitfalls:** a paused program can stop inside the BIOS (CS = F000): step back into the program before relying on
  CS:IP. CI's fonts are wider than most laptops': leave room in layout tests. Labels named like directives (`rq`, `rb`)
  don't assemble.
