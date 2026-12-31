// Loads f64.wgsl: every F64(number) becomes the constant's two 32-bit words.
export const f64Constants = (wgsl) => wgsl.replace(/\bF64\((-?[0-9][0-9.]*(?:e[+-]?\d+)?)\)/g, (_, n) => {
  const [lo, hi] = new Uint32Array(new Float64Array([+n]).buffer);
  return `vec2u(${lo}u, ${hi}u)`;
});
