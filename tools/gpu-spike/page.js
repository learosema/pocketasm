// Runs in the test page: each operation on many operand pairs, on the GPU, compared with JavaScript and the core.
import { f64Constants } from './f64.js';
import { Machine } from '../../js/core/machine.js';

const OPS = ['add', 'sub', 'mul', 'div', 'sqrt', 'fromI32', 'fromF32', 'fist32', 'atan2', 'cos'];
const N = 1 << 18; // pairs per round

export async function test(rounds) {
  const adapter = await navigator.gpu.requestAdapter(), device = await adapter.requestDevice();
  const errors = [];
  device.onuncapturederror = (e) => errors.push(e.error.message);
  const lib = f64Constants(await (await fetch('f64.wgsl')).text());
  const core = new Machine().x;

  const f = new Float64Array(1), u = new Uint32Array(f.buffer), f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const words = (v) => { f[0] = v; return [u[0], u[1]]; };
  const value = (lo, hi) => { u[0] = lo; u[1] = hi; return f[0]; };
  const fist = (v) => { let n = Math.floor(v); const d = v - n; if (d > 0.5 || (d === 0.5 && n % 2)) n++; return n >= -2147483648 && n < 2147483648 ? n | 0 : -2147483648; };
  const expect = {
    add: (a, b) => words(a + b), sub: (a, b) => words(a - b), mul: (a, b) => words(a * b), div: (a, b) => words(a / b), sqrt: (a) => words(Math.sqrt(a)),
    fromI32: (a, b, w) => words(w[0] | 0), fromF32: (a, b, w) => { u32[0] = w[0]; return words(f32[0]); },
    fist32: (a) => [fist(a) >>> 0, 0], atan2: (a, b) => words(core.pa_jit_atan2(a, b)), cos: (a) => words(core.pa_jit_cos(a)),
  };

  let seed = 1;
  const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  const SPECIAL = [0, -0, 1, -1, 2, 0.5, Infinity, -Infinity, NaN, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MAX_VALUE, 2.2250738585072014e-308, 2.225073858507201e-308,
    2147483647, 2147483648, -2147483648, -2147483649, 2147483647.5, 2.5, 3.5, -2.5, Math.PI, -Math.PI, Math.PI / 2, Math.PI / 4, 3 * Math.PI / 4, 1 + 2 ** -52, 1 - 2 ** -53, 2 ** 66, 2 ** -27];
  /** Operands of many kinds: any bits, close exponents (cancellation), small integers and halves, angles, specials. */
  const operand = (near) => {
    switch (rnd() % 8) {
      case 0: return value(rnd(), rnd());
      case 1: return SPECIAL[rnd() % SPECIAL.length];
      case 2: return ((rnd() % 4001) - 2000) / 2;
      case 3: return (rnd() / 2 ** 32 - 0.5) * 8; // (angles for cos, the range of atan's cases)
      case 4: { const [lo, hi] = words(near); return value(lo ^ (rnd() & (rnd() % 2 ? 7 : 0xfffff)), hi ^ (rnd() % 2 ? 0x80000000 : 0)); }
      case 5: return value(rnd(), (rnd() & 0x800fffff) | ((rnd() % 3) << 20)); // (subnormal or nearly)
      case 6: return value(rnd() % 2 ? 0 : rnd(), (rnd() & 0x800fffff) | ((1023 + (rnd() % 80) - 40) << 20));
      default: return value(rnd(), (rnd() & 0x800fffff) | ((2040 + rnd() % 7) << 20)); // (nearly overflowing)
    }
  };

  const results = [];
  for (const op of OPS) {
    const call = { add: 'fadd(a, b)', sub: 'fsub(a, b)', mul: 'fmul(a, b)', div: 'fdiv(a, b)', sqrt: 'fsqrt(a)', fromI32: 'fromI32(bitcast<i32>(a.x))', fromF32: 'fromF32(a.x)',
      fist32: 'F(bitcast<u32>(fist32(a)), 0u)', atan2: 'atan2f64(a, b)', cos: 'cosf64(a).v' }[op];
    const code = lib + `
@group(0) @binding(0) var<storage, read> input: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> output: array<vec2u>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let a = input[id.x].xy; let b = input[id.x].zw;
  output[id.x] = ${call};
}`;
    const t0 = performance.now();
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
    const compileMs = performance.now() - t0;
    const input = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = device.createBuffer({ size: N * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: N * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [input, output].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    let wrong = 0, total = 0, skipped = 0, example = null;
    const data = new Uint32Array(N * 4), a = new Float64Array(N), b = new Float64Array(N);
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < N; i++) {
        a[i] = operand(1); b[i] = operand(a[i]);
        if (op === 'fromI32' || op === 'fromF32') { data[4 * i] = rnd() >>> (rnd() % 2 ? 0 : rnd() % 31); data[4 * i + 1] = 0; }
        else data.set(words(a[i]), 4 * i);
        data.set(words(b[i]), 4 * i + 2);
      }
      device.queue.writeBuffer(input, 0, data);
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(N / 64); pass.end();
      enc.copyBufferToBuffer(output, 0, read, 0, N * 8);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const got = new Uint32Array(read.getMappedRange().slice(0));
      read.unmap();
      for (let i = 0; i < N; i++) {
        // (cos above 5 pi / 4 is left to the CPU: ok = false in the shader)
        if (op === 'cos' && Math.abs(a[i]) > 3.9269 && !Number.isNaN(a[i])) { skipped++; continue; }
        const want = expect[op](a[i], b[i], data.subarray(4 * i, 4 * i + 2));
        total++;
        if (got[2 * i] === want[0] && got[2 * i + 1] === want[1]) continue;
        if (op !== 'fist32' && Number.isNaN(value(want[0], want[1])) && Number.isNaN(value(got[2 * i], got[2 * i + 1]))) continue;
        wrong++;
        example ??= { a: a[i], b: b[i], in: data[4 * i], want: value(want[0], want[1]), got: value(got[2 * i], got[2 * i + 1]) };
      }
    }
    results.push({ op, total, wrong, skipped, compileMs: Math.round(compileMs), example });
    if (errors.length) break;
  }
  return { gpu: [adapter.info?.vendor, adapter.info?.architecture].join(' '), results, errors };
}
