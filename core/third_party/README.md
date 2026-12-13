# Third-party code in the emulator core

| Directory | What | Upstream | Pinned | Licence |
|-----------|------|----------|--------|---------|
| `ymfm/` | Yamaha FM sound chip emulation; PocketASM uses the YM3812 (OPL2). Only the files the OPL family needs are copied, unmodified. | https://github.com/aaronsgiles/ymfm | `81aec25` (2026-07-27) | BSD-3-Clause (`ymfm/LICENSE`) |
| `freedoom-genmidi/` | Licence of the General MIDI instrument bank in `core/src/genmidi_data.h`, generated from Freedoom's `lumps/genmidi` (`config.py` + `instruments/*.sbi`) by `core/tools/genmidi.mjs`. | https://github.com/freedoom/freedoom | `99f479d` (2025-06-11) | BSD-3-Clause (`freedoom-genmidi/COPYING`) |

To update the instrument bank: check out Freedoom at the new commit, then

```sh
node core/tools/genmidi.mjs /path/to/freedoom/lumps/genmidi <commit> > core/src/genmidi_data.h
```

The generator parses `config.py` as text; it does not run Freedoom's Python scripts.
