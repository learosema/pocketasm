# PocketASM

An x86 assembler, emulator and step debugger that runs in the browser, built for programming on the go: write 16-bit
DOS programs, boot sectors and QBasic routines in NASM or FASM syntax, run them on an emulated PC with VGA graphics,
sound (PC speaker, Sound Blaster, AdLib, MIDI) and DOS files, and step through them in the debugger. Installable as an
app, works offline.

**[Documentation](docs/index.md)** (also in the app: **F1** or the **?** button): [getting started](docs/getting-started.md),
[projects](docs/projects.md), [assembler](docs/assembler.md), [instructions](docs/instructions.md), [the machine](docs/machine.md),
[BIOS and DOS](docs/bios-dos.md), [debugger](docs/debugger.md), [export](docs/export.md),
[snippets and examples](docs/snippets.md).

## Running it

The app is static files; the emulator core is C++ compiled to WebAssembly, and the built `.wasm` is committed, so a
plain checkout runs without any toolchain. The service worker needs `https` or `localhost`:

```sh
python3 -m http.server 8000      # then open http://localhost:8000
```

## Development

| Task | Command |
|------|---------|
| unit tests (Node 20+, `node:test`) | `npm test` |
| browser tests (headless Chrome/Chromium; `CHROMIUM=/path/to/chrome`) | `npm install && npm run test:e2e` |
| browser tests on a slowed-down CPU (finds races that only show on slow CI machines) | `E2E_CPU_THROTTLE=6 npm run test:e2e` |
| rebuild the emulator core after changing `core/src/*.cpp` | `npm run build:core` (needs [emsdk](https://emscripten.org/docs/getting_started/downloads.html) in the version from `core/EMSDK_VERSION`, and CMake) |
| check that the committed core is up to date | `npm run check:core` |
| regenerate `docs/instructions.md` after changing the assembler | `npm run docs:instructions` |

Commit the rebuilt `js/core/pocketasm-core.wasm` together with the C++ change; the build is reproducible and CI checks it.
Bump `VERSION` in `sw.js` when you change files, so installed copies update.

Some test suites compare against real tools and are skipped when the tool is missing: `nasm` (2.16.03), `fasm`
(1.73.32) and the Python module `unicorn` (2.1.4; `PYTHON=/path/to/python`). CI uses exactly these versions.

## Where things are

- `js/`: the app: `app.js` (UI), `project.js` (projects: files, saving, `pasm.json`, the DOS view), `explorer.js`,
  `landing.js` (list of projects), `zip.js`, `asm.js` + `nasm.js` (assembler, NASM→FASM conversion), `editor.js`,
  `screen.js` (text mode), `theme.js`, `remote.js` (the UI's view of the emulator), `help.js`, `midi.js`,
  `audio-worklet.js`, `files.js`, `export.js`, `snippets.js`, `examples.js`
- `js/core/`: the emulator side: `pocketasm-core.wasm` (built), `machine.js` (synchronous facade, also used by the
  tests), `worker.js` (runs the machine in a Web Worker), `dosfs.js` (DOS file system)
- `core/`: the C++ emulator (`src/`), its CMake build, third-party code (`third_party/`, see its README) and tools
- Third-party code and data: [core/third_party/README.md](core/third_party/README.md) lists them with their licences;
  the built site carries the licence texts in `third-party-notices.txt`
- `docs/`: the documentation (also shown in the app); `tools/`: generators; `test/`: unit and browser tests
