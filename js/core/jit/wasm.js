// A minimal WebAssembly binary writer: what the JIT's code generator needs (codegen.js).
export const T = { i32: 0x7f, i64: 0x7e, f64: 0x7c, void: 0x40 };
export const OP = {
  unreachable: 0x00, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, br_if: 0x0d, br_table: 0x0e, return: 0x0f,
  call: 0x10, drop: 0x1a, select: 0x1b, local_get: 0x20, local_set: 0x21, local_tee: 0x22,
  i32_load: 0x28, i32_load8_s: 0x2c, i32_load8_u: 0x2d, i32_load16_s: 0x2e, i32_load16_u: 0x2f,
  i32_store: 0x36, i32_store8: 0x3a, i32_store16: 0x3b,
  global_get: 0x23, global_set: 0x24,
  i64_load: 0x29, i64_store: 0x37,
  i32_const: 0x41, i64_const: 0x42,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a, i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i32_popcnt: 0x69, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_div_u: 0x6e, i32_rem_s: 0x6f, i32_rem_u: 0x70,
  i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotl: 0x77, i32_rotr: 0x78,
  i32_clz: 0x67, i32_ctz: 0x68,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_gt_s: 0x55, i64_gt_u: 0x56, i64_lt_s: 0x53,
  i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f, i64_div_u: 0x80, i64_rem_s: 0x81, i64_rem_u: 0x82,
  i64_and: 0x83, i64_or: 0x84, i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88,
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad,
};
export const uleb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
export const sleb = (n) => { const o = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
const vec = (items) => [...uleb(items.length), ...items.flat()];
const section = (id, bytes) => [id, ...uleb(bytes.length), ...bytes];
const str = (s) => [...uleb(s.length), ...[...s].map((c) => c.charCodeAt(0))];

/**
 * module({ types: [[params], [results]], funcImports: [[module, name, type]], globals: [[type, initValue]] (mutable),
 * funcs: [{ type, locals: [[n, t]], body }], exports: [[name, funcIndex]] }): the bytes of a module that also imports
 * one memory as env.mem. Function indices count the imported functions first.
 */
export function module({ types, funcImports = [], globals = [], funcs, exports }) {
  const typeSec = vec(types.map(([p, r]) => [0x60, ...vec(p.map((t) => [t])), ...vec(r.map((t) => [t]))]));
  const importSec = vec([...funcImports.map(([m, n, t]) => [...str(m), ...str(n), 0x00, ...uleb(t)]), [...str('env'), ...str('mem'), 0x02, 0x00, ...uleb(1)]]);
  const funcSec = vec(funcs.map((f) => uleb(f.type)));
  const globalSec = vec(globals.map(([t, v]) => [t, 0x01, t === T.i64 ? OP.i64_const : OP.i32_const, ...sleb(v), OP.end]));
  const exportSec = vec(exports.map(([n, i]) => [...str(n), 0x00, ...uleb(i)]));
  const codeSec = vec(funcs.map((f) => { const b = [...vec(f.locals.map(([n, t]) => [...uleb(n), t])), ...f.body, OP.end]; return [...uleb(b.length), ...b]; }));
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0, 0, 0, ...section(1, typeSec), ...section(2, importSec), ...section(3, funcSec),
    ...(globals.length ? section(6, globalSec) : []), ...section(7, exportSec), ...section(10, codeSec)]);
}
