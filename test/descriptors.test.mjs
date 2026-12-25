// The debugger's descriptor decoding (js/descriptors.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeDescriptor, decodeTable } from '../js/descriptors.js';

const d = (...w) => Uint8Array.from(w.flatMap((x) => [x & 0xff, x >> 8])); // four words, as in `dw` lines

describe('descriptors', () => {
  it('decodes code and data segments (base, limit with granularity, 16/32-bit, DPL)', () => {
    assert.equal(decodeDescriptor(d(0xffff, 0, 0x9a00, 0xcf)).text, 'code32 readable base 00000000 limit FFFFFFFF dpl 0');
    assert.equal(decodeDescriptor(d(0x0fff, 0x2000, 0xf201, 0)).text, 'data16 writable base 00012000 limit 00000FFF dpl 3');
    assert.match(decodeDescriptor(d(0xffff, 0, 0x1200, 0xcf)).text, /not present$/);
  });
  it('decodes gates and system descriptors', () => {
    assert.equal(decodeDescriptor(d(0x0254, 0x08, 0x8e00, 0x0001)).text, '386 interrupt gate → 0008:00010254 dpl 0');
    assert.equal(decodeDescriptor(d(0x1234, 0x08, 0xec01, 0x0001)).text, '386 call gate → 0008:00011234, 1 parameters dpl 3');
    assert.equal(decodeDescriptor(d(0, 0x30, 0x8500, 0)).text, 'task gate → TSS 0030 dpl 0');
    assert.equal(decodeDescriptor(d(0x67, 0x4000, 0x8b01, 0)).text, '386 TSS (busy) base 00014000 limit 00000067 dpl 0');
  });
  it('lists a table without its empty entries (but with the GDT\'s null entry)', () => {
    const t = decodeTable(Uint8Array.from([...d(0, 0, 0, 0), ...d(0xffff, 0, 0x9a00, 0xcf), ...d(0, 0, 0, 0), ...d(0xffff, 0, 0x9200, 0xcf)]));
    assert.deepEqual(t.map((e) => e.sel), [0, 8, 0x18]);
    assert.equal(decodeTable(Uint8Array.from([...d(0, 0, 0, 0), ...d(0x0254, 0x08, 0x8e00, 1)]), { idt: true }).length, 1);
  });
});
