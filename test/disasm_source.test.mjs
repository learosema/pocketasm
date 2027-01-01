// disasm-source.js: an executable becomes source that assembles back to exactly the same bytes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { disassembleToSource, DATA_APART } from '../js/disasm-source.js';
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
  it('a lot of data behind an .EXE goes into a file of its own that the source includes (#181)', () => {
    const exe = ok('..start:\n  mov ax, 4C00h\n  int 21h', { syntax: 'nasm', format: 'mz' }).bytes;
    const bytes = new Uint8Array(exe.length + DATA_APART).map((_, i) => exe[i] ?? i % 251);
    const out = disassembleToSource(bytes, { org: 0, name: 'DEMO.EXE', dataFile: 'DEMO.DAT' });
    assert.ok(out.ok);
    assert.match(out.text, /incbin 'DEMO\.DAT'/);
    assert.ok(out.text.length < 20000, `${out.text.length} characters`);
    assert.deepEqual([...out.dataBytes], [...bytes.subarray(exe.length)]);
    const r = assemble(out.text, { syntax: 'nasm', binary: () => out.dataBytes });
    assert.deepEqual(r.errors, []);
    assert.deepEqual([...r.bytes], [...bytes]);
    // less than that stays in the source
    const small = disassembleToSource(bytes.subarray(0, exe.length + 100), { org: 0, dataFile: 'DEMO.DAT' });
    assert.ok(small.ok && !small.dataBytes && !/incbin/.test(small.text));
  });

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
    const bytes = Uint8Array.from([0x8b, 0xc3, 0x89, 0xd8, 0xe9, 0x00, 0x00, 0xb8, 0x00, 0x4c, 0xcd, 0x21]);
    const out = roundTrip(bytes);
    assert.match(out.text, /db 0x8b, 0xc3 {2}; mov ax,bx/);
    assert.match(out.text, /jmp {5}near loc_0107/);
    assert.equal(out.asDb, 1);
  });

  it('parts of the program with different register encodings: a %pragma line at each change, not for a single odd one', () => {
    const near = [0x89, 0xd8, 0x31, 0xc0, 0x01, 0xd6, 0x29, 0xcb, 0x39, 0xf7], far = [0x8b, 0xc3, 0x33, 0xc0, 0x03, 0xf2, 0x2b, 0xd9, 0x3b, 0xfe];
    // the first part; call the second; the first again, with one odd instruction (8B C3)
    const code = [...near, 0xe8, 13, 0, 0x8b, 0xc3, ...near, 0xc3, ...far, 0xc3];
    const { text, asDb } = roundTrip(Uint8Array.from(code));
    assert.deepEqual(text.match(/^%pragma pocketasm regs \S+/gm), ['%pragma pocketasm regs r,rm']);
    assert.match(text, /^%pragma pocketasm regs r,rm.*\n(?:(?:;.*)?\n)*loc_\w+:\n +mov +ax, bx$/m, 'before the routine, not inside');
    assert.equal(asDb, 1);
    const back = roundTrip(Uint8Array.from([...far, ...near, 0xc3]));
    assert.deepEqual(back.text.match(/^%pragma pocketasm regs \S+/gm), ['%pragma pocketasm regs r,rm', '%pragma pocketasm regs rm,r']);
    assert.equal(back.asDb, 0);
  });

  it('registers encoded the other way in most of the program: a %pragma line instead of db (.COM and .EXE)', () => {
    // mov ax,bx / xor al,al / add ecx,edx / cmp si,di as 8B, 32, 66 03, 3B; one mov ax,bx as 89
    const code = [0x8b, 0xc3, 0x32, 0xc0, 0x66, 0x03, 0xca, 0x3b, 0xf7, 0x89, 0xd8, 0xb8, 0x00, 0x4c, 0xcd, 0x21];
    const exe = ok(`format MZ\nentry c:s\nsegment c\ns: db ${code.join(', ')}`, { syntax: 'fasm' }).bytes;
    for (const out of [roundTrip(Uint8Array.from(code)), exeRoundTrip(exe).out]) {
      assert.match(out.text, /^%pragma pocketasm regs r,rm/m);
      for (const re of [/^ +mov +ax, bx$/m, /^ +xor +al, al$/m, /^ +add +ecx, edx$/m, /^ +cmp +si, di$/m, /db 0x89, 0xd8 {2}; mov ax,bx/]) assert.match(out.text, re);
      assert.equal(out.asDb, 1);
    }
    assert.doesNotMatch(roundTrip(Uint8Array.from([0x89, 0xd8, 0x31, 0xc0, 0x8b, 0xc3, 0xc3])).text, /%pragma/);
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

describe('an .EXE: data named through DS', () => {
  const source = (body) => {
    const r = assemble(`format MZ\nentry main:start\nstack 100h\nsegment main\nstart:\n${body}`, { syntax: 'fasm' });
    assert.deepEqual(r.errors, []);
    return exeRoundTrip(r.bytes).out.text;
  };
  const EXIT = '\n mov ax, 4c00h\n int 21h\n';
  const DATA = "\nsegment data1\nmsg db 'Hello$'\ncount dw 1\nsegment data2\ndb 1, 2, 3\ntwo dw 2";
  const count = (t, re) => (t.match(re) || []).length;

  it('mov ds, ax: memory operands and the DS:DX of INT 21h; a port number in DX stays a number', () => {
    const t = source(` mov ax, data1\n mov ds, ax\n mov dx, msg\n mov ah, 9\n int 21h\n mov ax, [count]\n mov dx, 6\n out dx, al${EXIT}${DATA}`);
    assert.match(t, /mov {5}dx, dat_(\w{4})_0000 - s_\1\n/);
    assert.match(t, /mov {5}ax, \[dat_(\w{4})_0006 - s_\1\]/);
    assert.match(t, /mov {5}dx, 0x6\n/);
    assert.match(t, /dat_\w{4}_0000:\n {8}db 'Hello\$'\n\ndat_\w{4}_0006:/);
  });

  it('push / pop ds, push cs / pop ds, and the es: and cs: prefixes', () => {
    const t = source(` mov bx, data1\n push bx\n pop ds\n inc [count]\n push cs\n pop ds\n mov cx, [own]\n mov es, bx\n mov cx, [es:count]\n mov cx, [cs:own]${EXIT}own dw 5${DATA}`);
    assert.equal(count(t, /\[dat_\w{4}_0006 - s_/g), 1);
    assert.equal(count(t, /\[es:dat_\w{4}_0006 - s_/g), 1);
    assert.equal(count(t, /\[(cs:)?dat_0000_\w{4} - s_0000\]/g), 2);
  });

  it('in routines, and after a call: a routine that saves DS leaves it, one that changes it does not', () => {
    const t = source(` mov ax, data1\n mov ds, ax\n call keeps\n mov si, [count]\n call sets\n mov di, [two]${EXIT}
keeps: push bp\n mov bp, sp\n sub sp, 4\n push ds\n mov ax, data2\n mov ds, ax\n mov bx, [two]\n pop ds\n mov cx, [count]\n mov sp, bp\n pop bp\n ret
sets: mov ax, data2\n mov ds, ax\n ret${DATA}`);
    assert.match(t, /mov {5}si, \[dat_\w{4}_0006 - s_/);
    assert.match(t, /mov {5}di, \[dat_\w{4}_0003 - s_/, 'DS as the routine set it');
    assert.match(t, /mov {5}bx, \[dat_\w{4}_0003 - s_/);
    assert.match(t, /mov {5}cx, \[dat_\w{4}_0006 - s_/);
  });

  it('stays a number where DS isn\u2019t known: two callers with different segments, a call it can\u2019t follow', () => {
    const t = source(` mov ax, data1\n mov ds, ax\n call both\n mov ax, data2\n mov ds, ax\n call both\n call word [cs:ptr1]\n mov si, [two]${EXIT}both: mov cx, [3]\n ret\nptr1 dw both${DATA}`);
    assert.match(t, /mov {5}cx, \[0x3\]/);
    assert.match(t, /mov {5}si, \[0x3\]/);
  });

  it('claims only what the machine really has in DS and ES (random programs, compared step by step)', () => {
    let seed = 5;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const pick = (a) => a[rnd(a.length)];
    let labels = 0, claims = 0;
    const body = (k, depth, routines) => {
      const o = [];
      let pushed = 0;
      for (let i = 0; i < 8; i++) switch (rnd(8)) {
        case 0: { const r = pick(['ax', 'bx']); o.push(`mov ${r}, ${pick(['d0', 'd1'])}`, `mov ${pick(['ds', 'es'])}, ${r}`); break; }
        case 1: o.push(`push ${pick(['ds', 'es', 'cs', 'd1'])}`); pushed++; break;
        case 2: if (pushed) { o.push(`pop ${pick(['ds', 'es', 'bx'])}`); pushed--; } break;
        case 3: if (depth < 2) { const l = `l${labels++}`; o.push(`test byte [ss:0], ${1 << rnd(4)}`, `jz ${l}`, ...body(k, depth + 1, routines), `${l}:`); } break;
        case 4: case 5: if (k + 1 < routines) { const c = k + 1 + rnd(routines - k - 1); o.push(...(c % 3 === 2 ? ['push cs', `call r${c}`] : c % 3 ? ['push ax', `call r${c}`] : [`call r${c}`])); } break;
        case 6: o.push('inc byte [ss:0]'); break;
        case 7: o.push(`cmp word [${pick(['', 'es:'])}v], 3`); break;
      }
      while (pushed--) o.push(`pop ${pick(['ds', 'es', 'cx'])}`);
      return o;
    };
    for (let n = 0; n < 40; n++) {
      const routines = 1 + rnd(5);
      let src = ['format MZ', 'entry main:start', 'stack 400h', 'segment main', 'start:', ...body(-1, 0, routines), 'mov ax, 4c00h', 'int 21h'];
      for (let k = 0; k < routines; k++) {
        const frame = rnd(2);
        src.push(`r${k}:`, ...(frame ? ['push bp', 'mov bp, sp', 'sub sp, 6'] : []), ...body(k, 0, routines), ...(frame ? ['mov sp, bp', 'pop bp'] : []), k % 3 === 2 ? 'retf' : k % 3 ? 'ret 2' : 'ret');
      }
      src = [...src, 'segment d0', 'db 32 dup 1', 'segment d1', 'db 16 dup 2', 'v dw 1'].join('\n');
      const exe = assemble(src, { syntax: 'fasm' }).bytes, { out } = exeRoundTrip(exe);
      const m = new Machine();
      m.load(exe, 0, { exe: true });
      const base = m.cpu.s[1] - w16(exe, 0x16);
      for (let i = 0; i < 2000 && !m.exited; i++) {
        const st = out.segmentsAt.get((m.cpu.s[1] - base) * 16 + m.cpu.ip);
        for (const [k, s] of [['ds', 3], ['es', 0]]) if (typeof st?.[k] === 'number') { claims++; assert.equal((m.cpu.s[s] - base) & 0xffff, st[k], `${k} at ${m.cpu.ip.toString(16)}\n${src}`); }
        m.stepOne();
      }
    }
    assert.ok(claims > 1000, `${claims} claims`);
  });
});

describe('an .EXE: code nothing visible leads to', () => {
  const source = (body) => exeRoundTrip(ok(`format MZ\nentry main:start\nstack 100h\nsegment main\nstart:\n${body}`, { syntax: 'fasm' }).bytes).out;
  const MARK = '; \\(nothing visible leads here';

  it('routines called through pointers in the data, by their frame, and what follows known code', () => {
    const { text, guessed } = source(` mov ax, d\n mov ds, ax\n call word [ptrs]\n mov ax, 4c00h\n int 21h
tab db 'some text here', 0
f1: push bp\n mov bp, sp\n mov ax, [bp+4]\n call f3\n pop bp\n ret 2
f2: mov cx, 5\nagain: inc ax\n loop again\n ret
f3: shl ax, 1\n ret
segment d\nptrs dw f1, f2`);
    assert.match(text, new RegExp(`loc_\\w+: +${MARK}[^\n]+\\n +push +bp\\n +mov +bp, sp`));
    assert.match(text, new RegExp(`loc_\\w+: +${MARK}[^\n]+\\n +mov +cx, 0x5`));
    assert.match(text, /call +loc_\w+\n +pop +bp/, 'what they call is followed');
    assert.match(text, /db 'some text here', 0x0/);
    assert.equal(guessed, 2);
  });

  it('a far pointer the loader fixes up', () => {
    const { text, guessed } = source(` mov ax, 4c00h\n int 21h\ndb 'text'\nsegment code2\ndb 'more text'\nf: mov ax, 1\n add ax, bx\n retf\nsegment d\ndw f, code2`);
    assert.match(text, /mov +ax, 0x1\n +add +ax, bx\n +retf/);
    assert.equal(guessed, 1);
  });

  it('leaves data alone: text, zeros, tables, random bytes right after the code', () => {
    const exit = ' mov ax, 4c00h\n int 21h\n';
    for (const data of ["db 'Usage: PROGRAM [file] /S /H', 13, 10, '$'", 'db 200 dup 0', 'dw 1, 2, 3, 4, 5, 6, 7, 8, 100, 200, 300']) assert.equal(source(exit + data).guessed, 0, data);
    let seed = 3, bytes = 0, code = 0;
    const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed >>> 16 & 255; };
    for (let i = 0; i < 60; i++) { const o = source(`${exit}db ${Array.from({ length: 200 }, rnd).join(', ')}`); bytes += 200; code += o.code - 5; }
    assert.ok(code < bytes * 0.05, `${code} of ${bytes} random bytes taken for code`);
  });

  it('immediates in their long form are strict word, not db', () => {
    const image = [0x3d, 5, 0, 0x81, 0xc3, 5, 0, 0x68, 7, 0, 0x25, 0xf0, 0xff, 0x69, 0xc0, 3, 0, 0xb8, 0, 0x4c, 0xcd, 0x21];
    const exe = ok(`format MZ\nentry c:s\nsegment c\ns: db ${image.join(', ')}`, { syntax: 'fasm' }).bytes;
    const { out } = exeRoundTrip(exe);
    for (const re of [/cmp +ax, strict word 0x5/, /add +bx, strict word 0x5/, /push +strict word 0x7/, /and +ax, strict word 0xfff0/, /imul +ax, ax, strict word 0x3/]) assert.match(out.text, re);
    assert.equal(out.asDb, 0);
  });
});

it('many equal bytes in a row are one times line (.COM and .EXE), up to the next label', () => {
  const com = roundTrip(ok('org 100h\n mov al, [buf + 100]\n ret\nbuf: times 300 db 0\n db 1, 2').bytes);
  assert.match(com.text, /times 0x64 db 0x0\n\ndat_\w+:\n {8}times 0xc8 db 0x0\n {8}db 0x1, 0x2/);
  const { out } = exeRoundTrip(ok('format MZ\nentry c:s\nsegment c\ns: mov ax, 4c00h\n int 21h\n db 500 dup 0FFh', { syntax: 'fasm' }).bytes);
  assert.match(out.text, /times 0x1f4 db 0xff/);
});
