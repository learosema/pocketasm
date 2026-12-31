# Third-party code in the emulator core

| Directory | What | Upstream | Pinned | Licence |
|-----------|------|----------|--------|---------|
| `ymfm/` | Yamaha FM sound chip emulation; PocketASM uses the YM3812 (OPL2). Only the files the OPL family needs are copied, unmodified. | https://github.com/aaronsgiles/ymfm | `81aec25` (2026-07-27) | BSD-3-Clause (`ymfm/LICENSE`) |
| `vga-fonts/` | The IBM VGA ROM fonts (code page 437) 8×8, 8×14 and 8×16 as raw bitmaps (`8X8.BIN`, `8X14.BIN`, `8X16.BIN`), turned into `core/src/font_data.h` by `core/tools/genfonts.mjs`. | https://github.com/learosema/pixelfedit (`src/fonts/`) | `95528ae` | MIT (`vga-fonts/LICENSE`) |
| `freedoom-genmidi/` | Licence of the General MIDI instrument bank in `core/src/genmidi_data.h`, generated from Freedoom's `lumps/genmidi` (`config.py` + `instruments/*.sbi`) by `core/tools/genmidi.mjs`. | https://github.com/freedoom/freedoom | `99f479d` (2025-06-11) | BSD-3-Clause (`freedoom-genmidi/COPYING`) |
| `musl/` | Licence of the C library that Emscripten links into the core's `.wasm` (math and string functions); its sources aren't copied here. Parts come from FreeBSD's msun, Copyright (C) 1993 by Sun Microsystems, Inc. | https://musl.libc.org | Emscripten `core/EMSDK_VERSION` | MIT (`musl/COPYRIGHT`) |

The site ships the built core, so `tools/build-site.mjs` puts all these licences into its `third-party-notices.txt`. A
new third-party part goes into this table and into that tool's list.

To update the instrument bank: check out Freedoom at the new commit, then

```sh
node core/tools/genmidi.mjs /path/to/freedoom/lumps/genmidi <commit> > core/src/genmidi_data.h
```

The generator parses `config.py` as text; it does not run Freedoom's Python scripts.

To regenerate the font header after changing the `.BIN` files:

```sh
node core/tools/genfonts.mjs > core/src/font_data.h
```
