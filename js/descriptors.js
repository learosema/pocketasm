// descriptors.js - decodes protected-mode descriptors (GDT, LDT, IDT entries) for the debugger.

const SYS = {
  1: '286 TSS', 2: 'LDT', 3: '286 TSS (busy)', 4: '286 call gate', 5: 'task gate', 6: '286 interrupt gate', 7: '286 trap gate',
  9: '386 TSS', 11: '386 TSS (busy)', 12: '386 call gate', 14: '386 interrupt gate', 15: '386 trap gate',
};
const hex = (v, n) => (v >>> 0).toString(16).toUpperCase().padStart(n, '0');

/**
 * One 8-byte descriptor (bytes b at offset o): { empty } for a null entry, else { kind: 'code' | 'data' | 'system' |
 * 'gate', text, dpl, present }. Segments: base, limit (with granularity), 16/32-bit, type flags. Gates: selector:offset.
 */
export function decodeDescriptor(b, o = 0) {
  const lo = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const hi = (b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24)) >>> 0;
  if (!lo && !hi) return { empty: true, text: '(null)' };
  const access = (hi >>> 8) & 0xff, present = !!(access & 0x80), dpl = (access >> 5) & 3, type = access & 0x0f;
  const p = present ? '' : ' not present';
  if (access & 0x10) {
    const base = ((lo >>> 16) | ((hi & 0xff) << 16) | (hi & 0xff000000)) >>> 0;
    let limit = (lo & 0xffff) | (hi & 0xf0000);
    if (hi & 0x800000) limit = ((limit << 12) | 0xfff) >>> 0;
    const code = !!(type & 8), bits = hi & 0x400000 ? 32 : 16;
    const flags = code ? ['code' + bits, type & 2 ? 'readable' : 'execute-only', type & 4 ? 'conforming' : ''] : ['data' + bits, type & 2 ? 'writable' : 'read-only', type & 4 ? 'expand-down' : ''];
    return { kind: code ? 'code' : 'data', dpl, present, text: `${flags.filter(Boolean).join(' ')} base ${hex(base, 8)} limit ${hex(limit, 8)} dpl ${dpl}${p}` };
  }
  const name = SYS[type] || `reserved type ${type}`;
  if ([4, 5, 6, 7, 12, 14, 15].includes(type)) {
    const sel = lo >>> 16, off = type >= 12 && type !== 5 ? ((lo & 0xffff) | (hi & 0xffff0000)) >>> 0 : lo & 0xffff;
    const target = type === 5 ? `TSS ${hex(sel, 4)}` : `${hex(sel, 4)}:${type >= 12 ? hex(off, 8) : hex(off, 4)}`;
    const params = type === 4 || type === 12 ? `, ${hi & 0x1f} parameters` : '';
    return { kind: 'gate', dpl, present, text: `${name} → ${target}${params} dpl ${dpl}${p}` };
  }
  const base = ((lo >>> 16) | ((hi & 0xff) << 16) | (hi & 0xff000000)) >>> 0;
  let limit = (lo & 0xffff) | (hi & 0xf0000);
  if (hi & 0x800000) limit = ((limit << 12) | 0xfff) >>> 0;
  return { kind: 'system', dpl, present, text: `${name} base ${hex(base, 8)} limit ${hex(limit, 8)} dpl ${dpl}${p}` };
}

/** A table's entries as [{ sel (or vector), ...decodeDescriptor }], without the empty ones (except the null entry of a GDT). */
export function decodeTable(bytes, { idt = false } = {}) {
  const out = [];
  for (let i = 0; i + 8 <= bytes.length; i += 8) {
    const d = decodeDescriptor(bytes, i);
    if (d.empty && !(i === 0 && !idt)) continue;
    out.push({ index: i / 8, sel: i, ...d });
  }
  return out;
}
