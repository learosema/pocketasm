# PocketASM

An x86 assembler, emulator and step debugger that runs entirely in the browser, built for programming on the go.
Static files, installable as a PWA, works offline after the first visit. The emulator core is C++ compiled to WebAssembly;
the built `.wasm` is committed, so a plain checkout runs without any toolchain.

## Features

- **Assembler (NASM or FASM syntax, switchable)** for 16-bit real mode plus the 386 register set (`eax`…, `66h`/`67h` prefixes, `movzx`, `movsx`, `shld`, `bswap`, …).
- **Emulator** (C++ → WebAssembly, running in a Web Worker so the UI stays responsive at any speed) with 1 MiB of memory, text mode 03h and **VGA mode 13h** (320×200×256) including the **VGA DAC** (ports `3C6`–`3C9`, 6-bit palette), retrace status `3DA`, keyboard port `60h`, an **8254 PIT** (ports `40h`–`43h`, all six modes, latch and read-back), an **8259 PIC** (`20h`/`21h`: masking, EOI, IRR/ISR) the **PC speaker** (PIT channel 2 + port `61h`, also bit-banged PWM), an **8237 DMA** controller, a **Sound Blaster 2.0** (DSP 2.01 at `220h`: 8-bit DMA single-cycle/auto-init/high-speed, direct DAC, IRQ 7, DMA 1; `BLASTER=A220 I7 D1 T3` in the environment), an **OPL2 / AdLib** FM chip at `388h` (and `228h`, via [ymfm](https://github.com/aaronsgiles/ymfm)) and an **MPU-401** in UART mode at `330h`.
- **BIOS/DOS services:** INT 10h (video, palette), INT 16h (keyboard), INT 21h (console I/O incl. buffered line input, file and directory functions, see below), INT 1Ah (tick counter, RTC time/date), INT 15h/86h (wait), INT 20h.
- **DOS files:** handle functions (create, open, read, write, seek, close, delete, rename, attributes, date/time, dup, IOCTL, extended open), directories (mkdir, rmdir, chdir, current directory), find first/next with wildcards, the devices CON, NUL, PRN and AUX. Drive **C:** is kept in the browser (IndexedDB); a folder of your device can be mounted as **D:** (Chromium-based browsers; changes are written back). The **Files** tab uploads, downloads, shows and deletes files. DOS names are 8.3 names.
- **Standard input/output:** the Run tab's *Standard input* box is read like `prog < file` (end of file at its end); when it's empty, standard input is the keyboard with DOS line editing. Standard output also goes to a console box under the screen. The *Command line* field goes into the PSP (80h).
- **Interrupts:** the timer (IRQ 0) and the keyboard (IRQ 1) go through the PIC like on a real PC. The BIOS INT 8 handler counts ticks at `0040:006C`, calls INT 1Ch and sends the EOI, so programs can hook INT 8/9/1Ch and chain to the old vector. A handler that forgets the EOI (`mov al, 20h` / `out 20h, al`) blocks further IRQs, as on real hardware. While INT 16h waits for a key, timer interrupts keep running; `hlt` waits for the next interrupt.
- **Debugger:** breakpoints (tap a line number), step into, step over, continue, `int3`, registers with change highlighting, flags, stack view, memory view (starts at the entry point, e.g. `cs:0100`; also `ds:0`, `a000:0`, `es:di`, …) with the current instruction's bytes highlighted, current-line highlight. Hardware interrupts that arrive during a step run invisibly to completion, so a step never lands in the BIOS timer handler. On phones, the Run tab shows the source lines around the current instruction.
- **Keys (Turbo Debugger style):** F7 step into, F8 step over, F9 run / pause, F2 toggle breakpoint on the cursor line, Ctrl+F2 restart, Ctrl+Enter assemble and run. F11/F10 also step into/over.
- **Speed:** Slow…Turbo set the CPU speed (instructions per video frame), so programs synced to the retrace or timer run at the same pace, like on a faster PC. *Slow-mo* slows down the whole machine to watch the code execute. The machine is paced by real time (70 virtual video frames per second), independent of the display's refresh rate.
- **Sound:** PC speaker, Sound Blaster and OPL2 are mixed sample-accurately and play through an AudioWorklet (the 🔊 button in the Run tab turns it off). Audio starts with the first run or step, as browsers require; Slow-mo is silent.
- **MIDI:** what a program sends to the MPU-401 (or with the DSP's MIDI commands) plays on a built-in General MIDI synth on its own OPL2 (instruments from [Freedoom's GENMIDI](https://github.com/freedoom/freedoom/tree/master/lumps/genmidi)), or goes to a real MIDI device via Web MIDI (*MIDI* list in the Run tab, Chromium-based browsers), or nowhere. *MIDI in* passes a device's input to the program.
- **Files:** Open / Save (Ctrl+O, Ctrl+S, Ctrl+Shift+S for save as). In Chromium-based browsers and the installed PWA, Save writes back to the opened file; elsewhere Open uploads and Save downloads. The installed PWA can open `.asm` files from the OS. The current source is also kept in localStorage and restored on the next start.
- **Export:** listing, hex dump, QBasic `DATA` lines (hex or decimal) with a `CALL ABSOLUTE` loader, QBasic base85 string (4 bytes → 5 characters, alphabet `CHR$(35)`…`CHR$(119)`), C array, `db` lines, `.COM` / `.BIN` download.
- **Snippets:** built-in snippets (COM skeleton, mode 13h, DAC, retrace, interrupts, …) and your own, with JSON import/export. Header lines such as `org 100h` are only inserted into an empty editor.

## Running it

The service worker needs `https` (or `localhost`). Any static host works:

```sh
python3 -m http.server 8000      # then open http://localhost:8000
```

For a phone: push the folder to GitHub Pages or Netlify (drag and drop the folder), open the URL, and use *Add to Home Screen*.

## Building the emulator core

Only needed when you change `core/src/*.cpp`. Needs [emsdk](https://emscripten.org/docs/getting_started/downloads.html)
(the version in `core/EMSDK_VERSION`; no root needed) and CMake:

```sh
source /path/to/emsdk/emsdk_env.sh
npm run build:core               # core/ -> build/core -> js/core/pocketasm-core.wasm
```

Commit the rebuilt `js/core/pocketasm-core.wasm` together with the C++ change. The build is reproducible;
CI rebuilds it (`npm run check:core`) and fails if the committed file is out of date.

## Language reference

Supported NASM subset:

- `bits 16`, `org`, `db`/`dw`/`dd`, `resb`/`resw`/`resd`, `times N db/dw/dd/nop`, `equ`, `%define`, `%assign`, `align`/`alignb`
- `%macro name N` … `%endmacro` with `%1`…`%9` and `%%local` labels
- local `.labels`, `$`, `$$`, numbers as `0x1F`, `1Fh`, `0b101`, `101b`, `'A'`
- NASM operator precedence (`|` `^` `&` `<<` `>>` `+` `-` `*` `/` `//` `%`)
- `section`, `global`, `extern`, `cpu` are accepted and ignored

Not supported: FPU, `bits 32`, `%include`, `%if`, anonymous labels (`@@`), 64-bit code.
`align` pads with `0x90`. NASM labels have no implicit operand size, so write `mov word [x], 5`.
FASM mode: `org`, `use16`, `db/dw/dd/rb/rw/rd`, `dup`, `equ` (textual), `=` constants, `macro … { }` with `local`, anonymous `@@`/`@b`/`@f`, sized data labels, FASM operator precedence (`shl`/`shr` bind tightest). Not supported: FPU, `use32`, `include`, `if`/`repeat`. Switching to FASM offers to convert the current NASM source; the built-in examples and snippets are inserted in the selected dialect.

## Program loading

| `org` | Where it is loaded |
|-------|--------------------|
| `100h` | DOS COM program: PSP at `1000:0`, `CS=DS=ES=SS=1000h`, `SP=FFFEh`. A plain `ret` ends the program (`0000` on the stack → `int 20h` in the PSP) |
| `7C00h` | boot sector style, loaded at segment `0` |
| other | raw at `1000:org` |

Limitation: in mode 13h, INT 10h teletype output is ignored (there is no font in graphics modes); INT 21h output is shown in a console box under the screen.

## QBasic export

Assemble with `org 0`, make the code position independent and end the routine with `retf`
(`retf 2*N` if QBasic passes N arguments). The exported loader does `DEF SEG = VARSEG(mc(0))`, POKEs the bytes and uses `CALL ABSOLUTE`.
The base85 decoder uses `DOUBLE` arithmetic because 85^5 overflows a QBasic `LONG`.

## Tests

The tests use the built-in `node:test` runner (Node 20+), no dependencies:

```sh
npm test                         # or: node --test test/*.test.mjs
node --test test/machine.test.mjs  # a single suite
```

The differential suites compare against real tools and are **skipped** when the tool is missing:

| Suite | Compares against | Needs |
|-------|------------------|-------|
| `nasm_mode`, `asm_vs_nasm` | examples, snippets and ~13,800 instruction variants vs nasm | `nasm` |
| `fasm_mode`, `asm_vs_fasm` | FASM-converted sources and ~13,400 instruction variants vs fasm | `nasm`, `fasm` (or `FASM=/path/to/fasm`) |
| `cpu_vs_unicorn` | ~4,200 CPU cases vs Unicorn (runs the wasm core) | `pip install unicorn` (or `PYTHON=/path/to/venv/python`) |

Browser tests for the UI (debugger, keys, speed, open/save, snippets, a11y) run in headless Chromium:

```sh
npm install                      # playwright-core (dev only; the app itself has no dependencies)
npm run test:e2e                 # uses the system Chrome/Chromium, or CHROMIUM=/path/to/chrome
```

They start their own static server and are skipped when `playwright-core` or Chromium is missing.

## Files

`index.html`, `style.css`, `sw.js`, `manifest.webmanifest`, `icons/`, and `js/`:
`asm.js` + `nasm.js` (assembler), `editor.js`, `app.js`, `remote.js` (the UI's view of the emulator), `audio-worklet.js` (sound output), `midi.js` (Web MIDI devices), `x86.js` (shared constants),
`files.js`, `export.js`, `snippets.js`, `examples.js`, `cp437.js`.

Emulator: `core/src/` (C++: `cpu.cpp`, `machine.cpp`, `pit.cpp`, `pic.h`, `dma.h`, `speaker.cpp`, `sb.cpp`, `opl.cpp`, `midisynth.cpp`, `api.cpp`; third-party code in `core/third_party/`, see its README; built with `core/CMakeLists.txt`) →
`js/core/pocketasm-core.wasm`, loaded by `js/core/machine.js` (a synchronous JS facade, also used by the Node tests) and run by `js/core/worker.js`. The DOS file system is `js/core/dosfs.js` (in memory, synchronous for the program); `js/core/drives.js` saves drive C: in IndexedDB and connects a mounted folder as D:.
Bump `VERSION` in `sw.js` when you change files, so installed copies update.
