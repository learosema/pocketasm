# GPU spike (#227)

An experiment: can loops run as WebGPU shaders with the interpreter's exact results? WGSL has no 64-bit floats, so
`f64.wgsl` does them in 32-bit integers. `node tools/gpu-spike/test.mjs` checks it on this computer's GPU (Chrome;
`CHROMIUM=/path/to/chrome`) against JavaScript and the core.

## Third-party code

| File | What | Upstream | Licence |
|------|------|----------|---------|
| `f64.wgsl` (`atanf64`, `atan2f64`, `kcos`, `ksin`, `cosf64`) | ports of musl's math functions, so the shader gives the core's bits | https://musl.libc.org (Emscripten 7.0.5's copy); from FreeBSD's msun | MIT (`LICENSE-musl`); Sun Microsystems' notice in the file |

The rest of `f64.wgsl` (the arithmetic) is PocketASM's own.
