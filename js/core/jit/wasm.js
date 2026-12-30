// A minimal WebAssembly binary writer: what the JIT's code generator needs (codegen.js).
export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, void: 0x40 };
export const OP = {
  unreachable: 0x00, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, br_if: 0x0d, br_table: 0x0e, return: 0x0f,
  call: 0x10, return_call_indirect: 0x13, drop: 0x1a, select: 0x1b, local_get: 0x20, local_set: 0x21, local_tee: 0x22,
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
  f64_load: 0x2b, f64_store: 0x39, f64_const: 0x44, f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_ge: 0x66,
  f64_abs: 0x99, f64_neg: 0x9a, f64_ceil: 0x9b, f64_floor: 0x9c, f64_trunc: 0x9d, f64_nearest: 0x9e, f64_sqrt: 0x9f,
  f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3,
  i32_trunc_f64_s: 0xaa, i64_trunc_f64_s: 0xb0, f64_convert_i32_s: 0xb7, f64_convert_i64_s: 0xb9, f32_demote_f64: 0xb6, f64_promote_f32: 0xbb,
  i32_reinterpret_f32: 0xbc, f32_reinterpret_i32: 0xbe,
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad,
};
export const uleb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
export const sleb = (n) => { const o = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
/** A growable byte buffer (no spreading of big arrays: function bodies can be large). */
class Bytes {
  constructor(n = 4096) { this.b = new Uint8Array(n); this.n = 0; }
  room(k) { if (this.n + k > this.b.length) { const nb = new Uint8Array(Math.max(this.b.length * 2, this.n + k)); nb.set(this.b.subarray(0, this.n)); this.b = nb; } }
  byte(x) { this.room(1); this.b[this.n++] = x; }
  bytes(a) { this.room(a.length); for (let i = 0; i < a.length; i++) this.b[this.n + i] = a[i]; this.n += a.length; }
  u(n) { do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; this.byte(x); } while (n); }
  str(s) { this.u(s.length); for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
  done() { return this.b.subarray(0, this.n); }
}

/**
 * module({ types: [[params], [results]], funcImports: [[module, name, type]], globals: [[type, initValue]] (mutable),
 * funcs: [{ type, locals: [[n, t]], body }], exports: [[name, funcIndex]], table }): the bytes of a module that also
 * imports one memory as env.mem (and with `table`, a function table as env.tbl). Function indices count the imported
 * functions first.
 */
export function module({ types, funcImports = [], globals = [], funcs, exports, table = false }) {
  const out = new Bytes(1024 + funcs.reduce((a, f) => a + f.body.length + 16, 0));
  const section = (id, fill) => { const s = new Bytes(); fill(s); out.byte(id); out.u(s.n); out.bytes(s.done()); };
  out.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0, 0, 0]);
  section(1, (s) => { s.u(types.length); for (const [p, r] of types) { s.byte(0x60); s.u(p.length); s.bytes(p); s.u(r.length); s.bytes(r); } });
  section(2, (s) => {
    s.u(funcImports.length + 1 + (table ? 1 : 0));
    for (const [m, n, t] of funcImports) { s.str(m); s.str(n); s.byte(0x00); s.u(t); }
    s.str('env'); s.str('mem'); s.byte(0x02); s.byte(0x00); s.u(1);
    if (table) { s.str('env'); s.str('tbl'); s.byte(0x01); s.byte(0x70); s.byte(0x00); s.u(0); } // funcref, min 0
  });
  section(3, (s) => { s.u(funcs.length); for (const f of funcs) s.u(f.type); });
  if (globals.length) section(6, (s) => { s.u(globals.length); for (const [t, v] of globals) { s.byte(t); s.byte(0x01); s.byte(t === T.i64 ? OP.i64_const : OP.i32_const); s.bytes(sleb(v)); s.byte(OP.end); } });
  section(7, (s) => { s.u(exports.length); for (const [n, i] of exports) { s.str(n); s.byte(0x00); s.u(i); } });
  section(10, (s) => {
    s.u(funcs.length);
    for (const f of funcs) {
      const b = new Bytes(f.body.length + 32);
      b.u(f.locals.length); for (const [n, t] of f.locals) { b.u(n); b.byte(t); }
      b.bytes(f.body); b.byte(OP.end);
      s.u(b.n); s.bytes(b.done());
    }
  });
  return out.done();
}
