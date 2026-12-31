# GPU spike (#227)

An experiment: can loops run as WebGPU shaders with the interpreter's exact results? WGSL has no 64-bit floats, so
`f64.wgsl` does them in 32-bit integers. `node tools/gpu-spike/test.mjs` checks it on this computer's GPU (Chrome;
`CHROMIUM=/path/to/chrome`) against JavaScript and the core.

## Which loops qualify (`loops.js`, phase 1)

`node tools/gpu-spike/analyze.mjs program.com ...` runs each program, takes its hot loops and runs some of their
iterations out of order, with the counters (whatever changes by the same step each time) set by hand. It approves a
loop whose sampled iterations still write the same. That's a test, not a proof; and it rejects loops whose counters
aren't that simple (a float stepped by a float, a column that wraps into a row).

## Third-party code

| File | What | Upstream | Licence |
|------|------|----------|---------|
| `f64.wgsl` (`atanf64`, `atan2f64`, `kcos`, `ksin`, `cosf64`) | ports of musl's math functions, so the shader gives the core's bits | https://musl.libc.org (Emscripten 7.0.5's copy); from FreeBSD's msun | MIT (`LICENSE-musl`); Sun Microsystems' notice in the file |

The rest of `f64.wgsl` (the arithmetic) is PocketASM's own.
