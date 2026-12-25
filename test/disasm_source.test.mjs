// disasm-source.js: an executable becomes source that assembles back to exactly the same bytes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { disassembleToSource } from '../js/disasm-source.js';
import { assemble } from '../js/asm.js';
import { Machine } from '../js/core/machine.js';
import { EXAMPLES } from '../js/examples.js';
import { lines } from './instr_lines.mjs';
import { SIMD_BY_MN } from '../js/simd.js';
import { BUILTIN_SNIPPETS as SNIPPETS } from '../js/snippets.js';
import { ok, snippetProgram } from './helpers.mjs';

const roundTrip = (bytes, org = 0x100) => {
  const out = disassembleToSource(bytes, { org });
  const r = assemble(out.text, { syntax: 'nasm' });
  assert.deepEqual(r.errors, [], out.text);
  assert.deepEqual([...r.bytes], [...bytes], 'the same bytes');
  assert.ok(out.ok);
  return out;
};

describe('disassembling to source', () => {
  it('a small program: labels for jumps, calls, data and an interrupt handler; text in quotes', () => {
    const r = ok(`org 100h
  mov ah, 9
  mov dx, msg
  int 21h
  mov ax, 2509h
  mov dx, handler
  int 21h
  call sub1
  mov ax, [count]
  mov ax, 4C00h
  int 21h
sub1: inc word [count]
  ret
handler: iret
msg db 'Hello, world!', 13, 10, '$'
count dw 7
`);
    const out = roundTrip(r.bytes);
    assert.match(out.text, /mov {5}dx, dat_\w+/, 'the message is a label');
    assert.match(out.text, /call {4}loc_\w+/);
    assert.match(out.text, /mov {5}dx, loc_\w+/, 'the handler is code (found through INT 21h AH=25h)');
    assert.match(out.text, /^loc_\w+:\n {8}iret$/m);
    assert.match(out.text, /db 'Hello, world!'/);
    assert.equal(out.asDb, 0);
  });

  it('an instruction the assembler encodes differently becomes db with the instruction as a comment', () => {
    // 8B C3 is mov ax, bx too (the assembler writes 89 D8); EB 00 is a short jmp, E9 00 00 a near one
    const bytes = Uint8Array.from([0x8b, 0xc3, 0xe9, 0x00, 0x00, 0xb8, 0x00, 0x4c, 0xcd, 0x21]);
    const out = roundTrip(bytes);
    assert.match(out.text, /db 0x8b, 0xc3 {2}; mov ax,bx/);
    assert.match(out.text, /jmp {5}near loc_0105/);
    assert.equal(out.asDb, 1);
  });

  it('code it can’t follow stays data; bytes after the end of the program too', () => {
    // jmp [table]: the targets aren't followed
    const bytes = Uint8Array.from([0xff, 0x26, 0x06, 0x01, 0xcd, 0x20, 0x04, 0x01, 0x90, 0xc3, 0xff, 0xff]);
    const out = roundTrip(bytes);
    assert.match(out.text, /jmp {5}\[dat_0106\]/);
  });

  it('a prefix the text doesn\u2019t show (67h AC is lodsb too) becomes db; the plain lodsb stays', () => {
    const out = roundTrip(Uint8Array.from([0xac, 0x67, 0xac, 0xac, 0xc3]));
    assert.match(out.text, /db 0x67, 0xac {2}; lodsb/);
    assert.equal(out.asDb, 1);
  });

  it('a big file: thousands of short forward jumps stay short (written as short)', () => {
    let src = 'org 100h\n';
    for (let i = 0; i < 3000; i++) src += `  cmp ax, ${i}\n  jz .n${i}\n  inc ax\n.n${i}:\n`;
    src += '  ret\n';
    const out = roundTrip(ok(src).bytes);
    assert.equal(out.asDb, 0);
    assert.match(out.text, /jz {6}short loc_\w+/);
  });

  for (const ex of EXAMPLES) {
    it(`the example “${ex.id}” comes back byte for byte`, () => {
      const r = assemble(ex.code, { syntax: ex.syntax || 'nasm' });
      if (!r.ok || r.format === 'mz' || r.org !== 0x100) return; // .COM programs
      roundTrip(r.bytes);
    });
  }

  it('every snippet program comes back byte for byte', () => {
    let n = 0;
    for (const s of SNIPPETS) {
      const r = assemble(snippetProgram(s), { syntax: 'nasm' });
      if (!r.ok || r.org !== 0x100 || !r.bytes.length) continue;
      roundTrip(r.bytes); n++;
    }
    assert.ok(n > 20, `${n} snippets`);
  });

  it('round-trips every MMX/SSE/SSE2 form of the differential tests (as instructions, not db)', () => {
    const simd = [...lines].filter((l) => SIMD_BY_MN.has(l.split(' ')[0]) && !/target/.test(l));
    const r = assemble('org 100h\n' + simd.join('\n') + '\nret\n', { syntax: 'nasm' });
    assert.equal(r.errors.length, 0);
    const out = disassembleToSource(r.bytes, { org: 0x100 });
    const text = typeof out === 'string' ? out : out.source ?? out.text;
    const back = assemble(text, { syntax: 'nasm' });
    assert.deepEqual([...back.bytes], [...r.bytes]);
    assert.equal((text.match(/^\s*db /gm) || []).length, 0);
  });
});

// .EXE (round 7): the MZ header, the relocation table and the segments, exactly; jump tables (.COM and .EXE)
const EXE_SRC = `format MZ
entry main:start
stack 100h
segment main
start:  mov ax, text
        mov ds, ax
        mov dx, msg
        mov ah, 9
        int 21h
        call far main:sub1
        mov bx, 2
        cmp bx, 3
        ja done
        shl bx, 1
        jmp word [cs:bx + table]
done:   mov ax, 4c00h
        int 21h
table   dw c0, c1, c2, c3
c0:     inc ax
        jmp done
c1:     dec ax
        jmp done
c2:     neg ax
        jmp done
c3:     not ax
        jmp done
sub1:   retf
segment text
msg db 'Hello from the disassembly$'
ptr dw main`;
const w16 = (b, o) => b[o] | (b[o + 1] << 8);
/** The same program with another header layout: header size, where the relocation table is, what's around it. */
function relink(exe, { hdrSize, relAt, gap = [], pad = 0, order = (r) => r, csum = 0, ovl = 0, tail = [], normalize = false }) {
  const H = w16(exe, 8) * 16, n = w16(exe, 6), image = exe.subarray(H);
  let rel = Array.from({ length: n }, (_, i) => [w16(exe, w16(exe, 0x18) + 4 * i), w16(exe, w16(exe, 0x18) + 4 * i + 2)]);
  if (normalize) rel = rel.map(([o, s]) => { const lin = s * 16 + o; return [lin & 15, lin >> 4]; }); // offset 0-15, the rest in the segment
  rel = order(rel);
  const out = new Uint8Array(hdrSize + image.length + tail.length).fill(pad);
  out.set(exe.subarray(0, 0x1c));
  const put = (o, v) => { out[o] = v & 0xff; out[o + 1] = v >> 8; };
  const size = hdrSize + image.length;
  put(2, size % 512); put(4, Math.ceil(size / 512)); put(8, hdrSize / 16); put(0x12, csum); put(0x18, relAt); put(0x1a, ovl);
  out.set(gap, 0x1c);
  rel.forEach(([o, s], i) => { put(relAt + 4 * i, o); put(relAt + 4 * i + 2, s); });
  for (let o = Math.max(relAt, 0x1c + gap.length) + 4 * n; o < hdrSize; o++) out[o] = pad;
  out.set(image, hdrSize);
  out.set(tail, size);
  return out;
}
const exeRoundTrip = (bytes) => {
  const out = disassembleToSource(bytes, { org: 0, name: 'TEST.EXE' });
  const r = assemble(out.text, { syntax: 'nasm' });
  assert.deepEqual(r.errors, [], out.text);
  assert.ok(out.ok, 'reported identical');
  assert.deepEqual([...r.bytes], [...bytes], 'the same bytes');
  assert.equal(r.format, 'mz', 'assembles to an .exe');
  return { out, r };
};

describe('disassembling an .EXE to source', () => {
  const exe = assemble(EXE_SRC, { syntax: 'fasm' }).bytes;

  it('writes the header from labels, segments, seg_XXXX for relocated words, far calls and a jump table', () => {
    const { out } = exeRoundTrip(exe);
    const t = out.text;
    assert.match(t, /dw \(image_end - \$\$\) % 512/);
    assert.match(t, /dw \(reloc_end - reloc_table\) \/ 4/);
    assert.match(t, /dw loc_0000_0000 - s_0000\s+; IP/);
    assert.match(t, /seg_0004 equ \(s_0004 - image\) \/ 16/);
    assert.match(t, /mov {5}ax, seg_0004\n/);
    assert.match(t, /call {4}seg_0000:loc_0000_003a - s_0000/);
    assert.match(t, /jmp {5}\[cs:bx\+tab_0000_0024 - s_0000\]/);
    assert.match(t, /tab_0000_0024:\n {8}dw loc_0000_002c - s_0000, loc_0000_002f - s_0000, loc_0000_0032 - s_0000, loc_0000_0036 - s_0000/);
    assert.match(t, /dw seg_0000\n/, 'a relocated word in the data');
    assert.equal(out.segments, 2);
  });

  it('keeps header layouts other linkers write: 512-byte header, the table at 3Eh, bytes in the gap, padding, order, checksum, overlay, data after the program', () => {
    exeRoundTrip(relink(exe, { hdrSize: 512, relAt: 0x3e, gap: [1, 0, 0xfb, 0x30, 0x6a, 0x72], pad: 0 }));
    exeRoundTrip(relink(exe, { hdrSize: 64, relAt: 0x1e, gap: [0x01, 0x00], pad: 0x55, order: (r) => [...r].reverse(), normalize: true }));
    exeRoundTrip(relink(exe, { hdrSize: 48, relAt: 0x1c, csum: 0x1234, ovl: 0, tail: [...new TextEncoder().encode('appended data that the loader skips')] }));
  });

  it("takes DJGPP's header (no relocations, the table offset 0)", () => {
    const djgpp = relink(assemble("format MZ\nentry c:s\nsegment c\ns: mov ax, 4c00h\n int 21h", { syntax: 'fasm' }).bytes, { hdrSize: 32, relAt: 0 });
    const { out } = exeRoundTrip(djgpp);
    assert.match(out.text, /dw 0x0 +; the relocation table/);
  });

  it('runs: the assembled source is loaded as an .exe', () => {
    const { r } = exeRoundTrip(exe);
    const m = new Machine();
    m.load(r.bytes, 0, { exe: true });
    m.run(100000);
    assert.match(m.output, /Hello from the disassembly/);
  });
});

describe('jump tables', () => {
  it('in a .COM: jmp [table + bx] with a cmp before it: dw labels, and the code behind them', () => {
    const r = ok(`org 100h
  mov bx, 1
  cmp bx, 2
  ja done
  shl bx, 1
  jmp [table + bx]
done: ret
table dw h0, h1, h2
h0: inc ax
  jmp done
h1: dec ax
  jmp done
h2: neg ax
  jmp done`);
    const out = roundTrip(r.bytes);
    assert.match(out.text, /jmp {5}\[bx\+tab_010f\]/);
    assert.match(out.text, /tab_010f:\n {8}dw loc_0115, loc_0118, loc_011b/);
    assert.match(out.text, /loc_0118:\n {8}dec {5}ax/);
  });
});
